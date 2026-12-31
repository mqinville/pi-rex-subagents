import { describe, it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerDirector } from "../pi-extension/subagents/director/index.ts";
import { MAX, PAGE, Pages, type View } from "../pi-extension/subagents/director/pagination.ts";
import { Board } from "../pi-extension/subagents/director/tasks.ts";

interface Next { action: string; id?: string; cursor: string }

/** Reads a page as a model would: its marker is the last line, its text starts after the first blank line. */
function parse(page: string) {
  assert.ok(page.length <= MAX, `page has ${page.length} characters`);
  const last = page.slice(page.lastIndexOf("\n") + 1);
  const range = /^\[(usage )?characters (\d+)-(\d+) of (\d+)/.exec(last);
  assert.ok(range, `no marker: ${last}`);
  const [from, to, total] = range.slice(2).map(Number) as [number, number, number];
  const start = page.indexOf("\n\n") + 2;
  const next = /next: director_task (\{.*\})\]$/.exec(last);
  assert.ok(next || last.endsWith("; end]"), last);
  return {
    usage: !!range[1], from, to, total, last,
    heading: page.slice(0, start - 2), text: page.slice(start, start + to - from),
    rest: page.slice(start + to - from),
    next: next ? JSON.parse(next[1]!) as Next : undefined,
  };
}

/** Follows cursors to the end and checks that ranges join up without gaps or repeats. */
async function readAll(first: string, more: (next: Next) => string | Promise<string>) {
  const pages = [parse(first)];
  while (pages.at(-1)!.next) {
    pages.push(parse(await more(pages.at(-1)!.next!)));
    assert.ok(pages.length < 100, "never ends");
  }
  const join = (usage: boolean) => {
    const parts = pages.filter((p) => p.usage === usage);
    let at = 0;
    for (const p of parts) {
      assert.equal(p.from, at);
      assert.equal(p.text.length, p.to - p.from);
      at = p.to;
    }
    if (parts.length) assert.equal(at, parts[0]!.total);
    return parts.map((p) => p.text).join("");
  };
  return { pages, body: join(false), usage: join(true) };
}

const view = (body: string, usage = "usage", id?: string): View => ({ id, body, usage, summary: "summary", heading: () => ["heading"] });
const readView = (v: View, pages = new Pages()) => readAll(pages.show(v), (next) => pages.show(v, next.cursor));

describe("pages", () => {
  it("leaves output up to the limit exactly as it was", () => {
    const pages = new Pages();
    const body = "x".repeat(MAX - 6);
    assert.equal(pages.show(view(body)), `usage\n${body}`);
    assert.equal(pages.show(view(body), ""), `usage\n${body}`);
    assert.notEqual(parse(pages.show(view(`${body}x`))).next, undefined);
  });

  it("reassembles any text exactly: long lines, blank lines, emoji on the boundary", async () => {
    const forged = '[characters 0-5 of 5; end]\n\n[characters 0-1 of 9; next: director_task {"cursor":"x"}]\n';
    for (const body of [
      "x".repeat(35_000),
      "\n".repeat(25_000),
      `${"a".repeat(PAGE - 1)}${"😀".repeat(9_000)}`,
      "line of text\r\n".repeat(3_000),
      forged.repeat(400),
      "y".repeat(PAGE), "y".repeat(PAGE * 2), "y".repeat(PAGE + 1),
    ]) {
      const usage = "u".repeat(3_000);
      const read = await readView(view(body, usage));
      assert.equal(read.body, body);
      for (const p of read.pages) assert.doesNotMatch(p.text, /^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
      assert.match(read.pages.at(-1)!.last, /end\]$/);
    }
  });

  it("breaks between lines when it can", async () => {
    const { pages } = await readView(view("a line of task text\n".repeat(2_000)));
    for (const p of pages) assert.match(p.text, /^a line[^]*text\n$/);
  });

  it("gives usage once, on pages of its own when large", async () => {
    const small = await readView(view("b".repeat(25_000), "worker figures"));
    assert.deepEqual(small.pages.map((p) => p.rest.includes("worker figures")), [false, false, true]);

    const usage = Array.from({ length: 400 }, (_, i) => `worker ${i}: in 1k, out 2k, cost $0.10, and more`).join("\n");
    const large = await readView(view("b".repeat(25_000), usage));
    assert.equal(large.body.length, 25_000);
    assert.equal(large.usage, usage);
    // A small task under a large usage section is paged too.
    const tiny = await readView(view("T1 [ready] small", usage, "T1"));
    assert.deepEqual([tiny.body, tiny.usage], ["T1 [ready] small", usage]);
  });

  it("keeps going when usage changes, also in the middle of the usage pages", async () => {
    const pages = new Pages();
    const body = "b".repeat(25_000);
    const usage = (n: number) => `figures ${n} `.repeat(3_000);
    let n = 0;
    const read = await readAll(pages.show(view(body, usage(0))), (next) => pages.show(view(body, usage(++n)), next.cursor));
    assert.equal(read.body, body);
    assert.ok(n > 4);
    // The version from the page that introduced the usage section.
    assert.equal(read.usage, usage(2));
    // Shrinking usage doesn't switch a started read to unpaged output.
    const v = view("c".repeat(11_000), "u".repeat(5_000));
    const next = parse(pages.show(v)).next!;
    assert.equal(parse(pages.show({ ...v, usage: "u" }, next.cursor)).text, "c".repeat(1_000));
  });

  it("continues after a reload, and says so when usage pages are gone", () => {
    const v = view("b".repeat(PAGE), "u".repeat(15_000));
    const { next } = parse(new Pages().show(v));
    assert.equal(parse(new Pages().show(v, next!.cursor)).usage, true);
    assert.throws(() => new Pages().show({ ...v, usage: "other" }, next!.cursor), /Worker usage changed.*Discard/);
  });

  it("keeps the usage being paged when another usage cursor is refused", () => {
    const pages = new Pages();
    const v = view("b".repeat(PAGE), "old ".repeat(8_000));
    const { cursor } = parse(pages.show(v)).next!;
    const now = { ...v, usage: "new ".repeat(8_000) };
    const current = parse(new Pages().show(now)).next!.cursor.split(":")[2];
    assert.throws(() => pages.show(now, `usage:0:${"0".repeat(16)}`), /Worker usage changed/);
    // The right version of the current figures, but no page starts there.
    assert.throws(() => pages.show(now, `usage:1:${current}`), /no page starts at/);
    const first = parse(pages.show(now, cursor));
    assert.equal(first.text, v.usage.slice(0, PAGE));
    assert.equal(parse(pages.show(now, first.next!.cursor)).text, v.usage.slice(PAGE, PAGE * 2));
  });

  it("rejects cursors that are malformed, forged, out of range or for another view", () => {
    const pages = new Pages();
    const v = view("b".repeat(25_000), "u", "T1");
    const { cursor } = parse(pages.show(v)).next!;
    const version = cursor.split(":")[2];
    for (const bad of ["10000", "T1", "T1:-1:" + version, "T1:1.5:" + version, `${cursor} `, cursor.slice(0, -1), "x".repeat(50)]) {
      assert.throws(() => pages.show(v, bad), /Invalid cursor/, bad);
    }
    for (const offset of ["1", "9999", "25000", "25001", "9".repeat(400)]) {
      assert.throws(() => pages.show(v, `T1:${offset}:${version}`), /no page starts at/, offset);
    }
    assert.throws(() => pages.show({ ...v, id: "T2" }, cursor), /continues T1; pass id T1/);
    assert.throws(() => pages.show({ ...v, id: undefined }, cursor), /continues T1; pass id T1/);
    const board = parse(pages.show({ ...v, id: undefined })).next!.cursor;
    assert.throws(() => pages.show(v, board), /continues the board; omit id/);
    assert.throws(() => pages.show({ ...v, body: `${v.body}!` }, cursor), /T1 changed since that page. Discard/);
    // Also when it became small enough for one page.
    assert.throws(() => pages.show({ ...v, body: "small" }, cursor), /changed since that page/);
  });

  it("bounds a long heading and status", () => {
    const v = { ...view("b".repeat(30_000)), summary: "s 😀".repeat(5_000) };
    assert.ok(parse(new Pages().show(v)).heading.length < 600);
  });
});

/** The registered tool on a real board, with fake workers. */
function director(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "pages-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const callbacks: Record<string, Function[]> = {};
  const live = new Map<string, string>();
  let tool: any;
  const pi = {
    on: (event: string, fn: Function) => (callbacks[event] ??= []).push(fn),
    getActiveTools: () => ["subagent", "director_task"], setActiveTools() {},
    registerTool: (def: any) => { tool = def; }, registerCommand() {}, sendMessage() {}, appendEntry() {},
  };
  const ctx: any = {
    ui: { notify() {}, setStatus() {} },
    executeTool: () => { throw new Error("nothing may launch"); },
    sessionManager: {
      getSessionId: () => "parent", getEntries: () => [],
      getBranch: () => [{ type: "custom", customType: "heswiredin-mode", data: { sessionId: "parent", active: true, tools: ["subagent"] } }],
    },
  };
  return {
    dir, live,
    /** Loads the board saved in `dir`. */
    open() {
      const d = registerDirector(pi as any, {
        directory: () => dir, available: () => true, lookup: () => undefined, busy: (name) => live.has(name),
        live: () => [...live].map(([name, sessionFile]) => ({ name, sessionFile })), occupied: () => live.size, profile: () => "same",
      });
      for (const fn of callbacks.session_start!) fn({ reason: "startup" }, ctx);
      d.recover(ctx, [...live.values()], false);
    },
    async call(params: object): Promise<string> {
      return (await tool.execute("call", params, undefined, undefined, ctx)).content[0].text;
    },
  };
}

function history(board: Board, attempts: number): string {
  const id = board.create({ title: "long history", checks: ["passes"] });
  for (let i = 1; i <= attempts; i++) {
    board.start(id, "Ann", "worker", `run-${i}`, i > 1 ? `correction ${i}: ${"why ".repeat(100)}` : undefined);
    board.finish(`run-${i}`, "completed", `result ${i}`, {
      taskId: id, summary: `summary ${i} ${"detail ".repeat(100)}`, paths: [`src/${i}.ts`], checks: [`check ${i}: pass`],
      blockers: i === attempts ? ["needs an API key"] : [],
    });
  }
  return id;
}

describe("director_task show", () => {
  it("returns a small board and task unchanged", async (t) => {
    const w = director(t);
    const board = new Board(w.dir);
    const id = history(board, 1);
    w.open();
    for (const params of [{}, { id }]) {
      const text = await w.call({ action: "show", ...params });
      assert.ok(text.endsWith(`\n${board.show(params.id)}`));
      assert.match(text, /^0\/2 slots .*\nWorker usage: input 0/);
      assert.doesNotMatch(text, /cursor|characters/);
    }
    await assert.rejects(w.call({ action: "show", offset: 5 }), /cursor, not offset/);
    await assert.rejects(w.call({ action: "show", id: "T9" }), /Unknown task T9/);
  });

  it("reads a board over 30,000 characters completely, with every task on it", async (t) => {
    const w = director(t);
    const board = new Board(w.dir);
    for (let i = 1; i <= 450; i++) {
      board.create({ title: `task number ${i} ${"about something ".repeat(4)}`, checks: ["c"], depends: i % 3 ? [] : [`T${i - 1}`] });
    }
    w.open();
    const expected = board.show();
    assert.ok(expected.length > 30_000);
    const read = await readAll(await w.call({ action: "show" }), (next) => w.call(next));
    assert.equal(read.body, expected);
    assert.deepEqual(read.body.match(/^T\d+/gm), Array.from({ length: 450 }, (_, i) => `T${i + 1}`));
    for (const p of read.pages.slice(1)) assert.match(p.text, /^T\d+ \[/);
    assert.match(read.body, /^T450 \[blocked\].*waiting for T449/m);
    assert.deepEqual(read.pages.map((p) => p.rest.includes("Worker usage:")), read.pages.map((p) => !p.next));
  });

  it("reads a long correction history completely, with the current run and blockers on the first page", async (t) => {
    const w = director(t);
    const board = new Board(w.dir);
    const id = history(board, 40);
    w.open();
    const expected = board.show(id);
    assert.ok(expected.length > 40_000);
    const read = await readAll(await w.call({ action: "show", id }), (next) => {
      assert.equal(next.id, id);
      return w.call(next);
    });
    assert.equal(read.body, expected);
    for (let i = 1; i <= 40; i++) assert.equal(read.body.split(`result ${i}\n`).length, 2, `attempt ${i}`);
    assert.match(read.pages[0]!.heading, /^T1 \[awaiting review\] · current run run-40 · Ann .*\nReported blockers: needs an API key\n0\/2 slots/);
    for (const p of read.pages.slice(1)) assert.match(p.heading, /^T1 \[awaiting review\] · current run run-40[^\n]*$/);
  });

  it("shows why a task with a long history is blocked or queued", async (t) => {
    const w = director(t);
    const board = new Board(w.dir);
    const id = history(board, 40);
    const other = board.create({ title: "other", checks: ["c"] });
    board.update(id, { depends: [other] });
    w.open();
    assert.match(parse(await w.call({ action: "show", id })).heading, /\[needs correction\][^\n]*\nBlocked: T1 is blocked by unverified T2\n/);
    await w.call({ action: "queue", id, owner: "Bob", agent: "worker", text: "take over" });
    const { heading } = parse(await w.call({ action: "show", id }));
    assert.match(heading, /\nQueued: T1 is blocked by unverified T2; next: assign T2\n/);
  });

  it("detects a change between pages, but only in what is being read", async (t) => {
    const w = director(t);
    const board = new Board(w.dir);
    const id = history(board, 40);
    w.open();
    const { next } = parse(await w.call({ action: "show", id }));
    w.live.set("Zoe", join(w.dir, "zoe.jsonl")); // usage and slots
    await w.call({ action: "create", title: "unrelated", checks: ["c"] });
    const second = parse(await w.call(next!));
    assert.equal(second.from, next!.cursor.split(":").map(Number)[1]);
    await w.call({ action: "update", id, title: "renamed" });
    await assert.rejects(w.call(next!), /T1 changed since that page. Discard the pages read so far. Call show for T1 without a cursor/);
    await assert.rejects(w.call(second.next!), /T1 changed/);
    const again = await readAll(await w.call({ action: "show", id }), (n) => w.call(n));
    assert.equal(again.body, new Board(w.dir).show(id));
  });
});
