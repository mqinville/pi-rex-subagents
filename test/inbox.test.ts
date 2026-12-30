/**
 * The message inbox: protocol, the worker's side against a stand-in for pi, and
 * the parent's steering on top. Failures are injected where one side stops:
 * before accepting, after accepting, and while the transcript is written.
 */
import { describe, it, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createInbox, INBOX_ENTRY, inTranscript, listInbox, MAX_MESSAGE_BYTES, MAX_PENDING, messageState, moveMessage, pendingCount,
  postMessage, processInstance, readMessage, settleInbox, withdrawMessage, type InboxAddress, type PostOptions,
} from "../pi-extension/subagents/inbox.ts";
import { InboxWorker } from "../pi-extension/subagents/inbox-worker.ts";
import subagentDoneExtension from "../pi-extension/subagents/subagent-done.ts";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import { createWorkspace, git } from "../pi-extension/subagents/director/worktree.ts";
import { createStatusState } from "../pi-extension/subagents/status.ts";
import { legacyWorker } from "./legacy-worker.ts";

const parentApi = (subagentsModule as any).__test__;
/** An idle worker may have read a message by the time the call returns. */
const taken = (d: { state: string }) => assert.match(d.state, /^(accepted|read)$/);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One run: its inbox, a stand-in for the worker's pi, and the parent's view of it. */
function setup(t: TestContext, over: Partial<InboxAddress> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "inbox-")));
  const dir = join(root, "inbox");
  createInbox(dir);
  const session = join(root, "worker.jsonl");
  writeFileSync(session, `${JSON.stringify({ type: "session", id: "s" })}\n`);
  const me: InboxAddress = { run: "r1", parent: "p1", session, task: null, workspace: null, ...over };

  const entries: any[] = [];
  const persist = (entry: any) => {
    entries.push(entry);
    appendFileSync(session, `${JSON.stringify(entry)}\n`);
  };
  const s = {
    root, dir, me, session, entries, persist,
    idle: true, alive: true as boolean | null, awaiting: false, answered: 0, aborted: false, file: session,
    /** Texts pi was given, each with whether it started a turn. */
    sent: [] as Array<{ text: string; turn: boolean }>,
    rejects: false,
    rejected: 0,
    workers: [] as InboxWorker[],
    probe: { alive: () => s.alive, sessionFile: session },
    ctx: {
      isIdle: () => s.idle,
      get signal() { return s.aborted ? AbortSignal.abort() : undefined; },
      ui: { setStatus() {} },
      sessionManager: { getSessionFile: () => s.file, getEntries: () => entries },
    } as any,
    /** Start (or, with "reload", restart) the worker's side. */
    serve(reason = "startup") {
      const worker = new InboxWorker({
        sendMessage(m: any, o: any) {
          s.sent.push({ text: m.content, turn: !!o.triggerTurn });
          if (s.rejects) return;
          persist({ type: "custom_message", ...m });
          if (o.triggerTurn) s.idle = false;
        },
      } as any, dir, me, { awaitingAnswer: () => s.awaiting, accepted: () => { s.awaiting = false; s.answered++; }, rejected: () => { s.rejected++; } });
      s.workers.push(worker);
      worker.start(s.ctx, reason);
      return worker;
    },
    /** What pi does with the entries a boundary handler returns. */
    boundary(worker: InboxWorker, outcome = "completed") {
      const result = worker.boundary({ outcome, entries: [] });
      for (const entry of result?.entries ?? []) persist(entry);
      return result;
    },
    post: (text: string, opts: PostOptions = {}, to: Partial<InboxAddress> = {}) =>
      postMessage(dir, { ...me, ...to }, text, s.probe, { acceptMs: 3000, startMs: 60, ...opts }),
    state: (id: string) => messageState(dir, id, s.probe),
    texts: () => entries.filter((e) => e.customType === INBOX_ENTRY).map((e) => e.content),
    files: () => listInbox(dir).map((m) => m.state + (m.reason ? `:${m.reason}` : "")),
  };
  t.after(() => {
    for (const w of s.workers) w.shutdown("reload");
    rmSync(root, { recursive: true, force: true });
  });
  return s;
}

/** A worker that finished its first turn and waits. */
function idleWorker(t: TestContext, over?: Partial<InboxAddress>) {
  const s = setup(t, over);
  const worker = s.serve();
  worker.runStarted();
  worker.runEnded();
  worker.settled(false);
  return { s, worker };
}

describe("delivery", () => {
  it("is accepted by the worker, then read, as two separate facts", async (t) => {
    const s = setup(t);
    const worker = s.serve();
    worker.runStarted();
    s.idle = false;

    const sent = await s.post("do this");
    assert.equal(sent.state, "accepted");
    assert.deepEqual(s.texts(), [], "accepted is not read");
    assert.equal(s.state(sent.id).state, "accepted");
    assert.deepEqual(pendingCount(s.dir), { queued: 0, accepted: 1 });

    const result = s.boundary(worker);
    assert.equal(result?.continue, true);
    assert.deepEqual(s.texts(), ["do this"]);
    assert.equal(s.entries[0].details.id, sent.id, "the transcript entry is the receipt");
    worker.reconcile();
    assert.deepEqual(s.files(), ["read"]);
    assert.equal(s.state(sent.id).state, "read");
    assert.equal(s.boundary(worker), undefined, "delivered once");
  });

  it("starts a turn when the worker is idle", async (t) => {
    const { s } = idleWorker(t);
    taken(await s.post("wake up"));
    await pause(10);
    assert.deepEqual(s.sent, [{ text: "wake up", turn: true }]);
  });

  it("keeps text literal and private", async (t) => {
    const { s } = idleWorker(t);
    for (const text of ["!rm -rf /", "/quit", "two\nlines \"$HOME\" ✓"]) {
      s.idle = true;
      await s.post(text);
      await pause(10);
      assert.equal(s.texts().at(-1), text);
    }
    assert.equal(statSync(s.dir).mode & 0o777, 0o700);
    for (const file of readdirSync(s.dir)) assert.equal(statSync(join(s.dir, file)).mode & 0o777, 0o600, file);
  });

  it("before the worker is up: queued, then accepted, and read only after its first task has begun", async (t) => {
    const s = setup(t);
    const sent = await s.post("early");
    assert.equal(sent.state, "queued");
    const worker = s.serve();
    assert.equal(s.state(sent.id).state, "accepted");
    await pause(20);
    assert.deepEqual(s.sent, [], "it must not take the place of the first task");
    worker.runStarted();
    s.boundary(worker);
    assert.deepEqual(s.texts(), ["early"]);
  });

  it("waits for a worker that comes up during the call", async (t) => {
    const s = setup(t);
    const sending = s.post("hello", { startMs: 1000 });
    await pause(60);
    s.serve();
    assert.equal((await sending).state, "accepted");
  });

  it("keeps the order of concurrent and earlier messages", async (t) => {
    const s = setup(t);
    const worker = s.serve();
    worker.runStarted();
    s.idle = false;
    const running: any = { id: "r1", name: "w", inbox: s.dir, sessionFile: s.session, registryDir: "/artifacts/p1", ...legacyWorker("r1", s.root) };
    const texts = Array.from({ length: 8 }, (_, i) => `step ${i}`);
    const results = await Promise.all(texts.map((text) => parentApi.steerSubagent(running, text)));
    assert.ok(results.every((r: any) => r.ok && r.delivery.state === "accepted"));
    assert.equal(new Set(results.map((r: any) => r.delivery.id)).size, 8);
    s.boundary(worker);
    assert.deepEqual(s.texts(), texts);
  });

  it("holds messages while pi is busy compacting, then delivers", async (t) => {
    const { s } = idleWorker(t);
    s.idle = false; // compaction: no run, but not idle
    assert.equal((await s.post("later")).state, "accepted");
    await pause(20);
    assert.deepEqual(s.sent, []);
    s.idle = true;
    await pause(1100); // the safety scan
    assert.deepEqual(s.texts(), ["later"]);
  });
});

describe("refusals", () => {
  for (const [field, value] of Object.entries({ run: "r0", parent: "p0", session: "/other.jsonl", task: "T9", workspace: "w9" })) {
    it(`another ${field} is refused and never read`, async (t) => {
      const { s } = idleWorker(t);
      const sent = await s.post("not for you", {}, { [field]: value });
      assert.deepEqual([sent.state, sent.reason], ["failed", "identity"]);
      assert.deepEqual(s.sent, []);
    });
  }

  it("a message for an earlier process of the same run is refused", async (t) => {
    const s = setup(t);
    writeFileSync(join(s.dir, "hello.json"), JSON.stringify({ v: 1, instance: "1-1" }));
    const sending = s.post("stale");
    rmSync(join(s.dir, "hello.json")); // even if the record of that process is gone
    s.serve();
    assert.equal((await sending).reason, "identity");
  });

  it("a second process never serves a run's inbox", async (t) => {
    const s = setup(t);
    writeFileSync(join(s.dir, "hello.json"), JSON.stringify({ v: 1, instance: "1-1" }));
    s.serve();
    const sent = await s.post("hi", { acceptMs: 50 });
    assert.deepEqual([sent.state, sent.reason], ["failed", "unresponsive"]);
    assert.deepEqual(s.files(), ["withdrawn"]);
  });

  it("another conversation in the pane gets nothing", async (t) => {
    const { s } = idleWorker(t);
    s.file = join(s.root, "other.jsonl");
    assert.equal((await s.post("hi")).reason, "conversation");
    s.file = s.session;
    taken(await s.post("hi again"));
  });

  it("a replaced checkout is refused", async (t) => {
    const cwd = process.cwd();
    t.after(() => process.chdir(cwd));
    const s = setup(t, { workspace: "w1" });
    const checkout = join(s.root, "checkout");
    mkdirSync(checkout);
    process.chdir(checkout);
    s.serve();
    assert.equal((await s.post("fine")).state, "accepted");
    renameSync(checkout, `${checkout}-old`);
    mkdirSync(checkout);
    assert.equal((await s.post("wrong place")).reason, "workspace");
  });

  it("malformed files are refused without disturbing others", async (t) => {
    const s = setup(t);
    const good = await s.post("good");
    const bad = ["not json", "{}", JSON.stringify({ ...readMessage(s.dir, listInbox(s.dir)[0].file), id: randomUUID() })];
    bad.forEach((content, i) => writeFileSync(join(s.dir, `00001${i}-${randomUUID()}.new`), content));
    writeFileSync(join(s.dir, "../evil.new"), "x");
    writeFileSync(join(s.dir, "stray.txt"), "x");
    s.serve();
    assert.equal(s.state(good.id).state, "accepted");
    assert.deepEqual(s.files(), ["accepted", "refused:malformed", "refused:malformed", "refused:malformed"]);
  });

  it("an answer is refused once the question was answered elsewhere", async (t) => {
    const { s } = idleWorker(t);
    s.awaiting = true;
    taken(await s.post("SQLite", { answer: true }));
    assert.equal(s.answered, 1);
    assert.equal((await s.post("Redis", { answer: true })).reason, "answered");
  });

  it("limits size and unread messages, and forgets old settled ones", async (t) => {
    const s = setup(t);
    assert.equal((await s.post("x".repeat(MAX_MESSAGE_BYTES + 1))).reason, "large");
    for (let i = 0; i < MAX_PENDING; i++) await s.post(`m${i}`, { startMs: 0 });
    assert.equal((await s.post("one more", { startMs: 0 })).reason, "full");
    const worker = s.serve();
    worker.runStarted();
    s.boundary(worker);
    worker.reconcile();
    s.idle = false;
    for (let i = 0; i < 25; i++) {
      await s.post(`n${i}`);
      s.boundary(worker);
      worker.reconcile();
    }
    assert.ok(listInbox(s.dir).length <= 51);
    assert.equal(s.texts().length, MAX_PENDING + 25);
  });
});

describe("retry and duplicates", () => {
  it("a frozen worker: withdrawn for certain, and never read after it wakes up", async (t) => {
    const s = setup(t);
    writeFileSync(join(s.dir, "hello.json"), JSON.stringify({ v: 1, instance: processInstance() }));
    const sent = await s.post("urgent", { acceptMs: 80 });
    assert.deepEqual([sent.state, sent.reason], ["failed", "unresponsive"]);
    const worker = s.serve("reload"); // it runs again
    await pause(20);
    assert.equal(s.boundary(worker), undefined);
    assert.deepEqual(s.sent, []);

    const again = await s.post("urgent");
    taken(again);
    assert.notEqual(again.id, sent.id, "a withdrawn message can safely be sent anew");
    await pause(20);
    assert.deepEqual(s.texts(), ["urgent"]);
  });

  it("exactly one side wins a race for a message", async (t) => {
    const s = setup(t);
    const { id } = await s.post("race");
    const file = listInbox(s.dir)[0];
    assert.equal(moveMessage(s.dir, file, "accepted"), true);
    assert.equal(moveMessage(s.dir, file, "withdrawn"), false);
    assert.equal(withdrawMessage(s.dir, id, "unresponsive", s.probe).state, "accepted");
  });

  it("the same text while the first is unread is the same message", async (t) => {
    const s = setup(t);
    const worker = s.serve();
    worker.runStarted();
    s.idle = false;
    const first = await s.post("continue");
    const second = await s.post("continue");
    assert.deepEqual([second.id, second.repeated], [first.id, true]);
    s.boundary(worker);
    worker.reconcile();
    assert.deepEqual(s.texts(), ["continue"]);
    assert.notEqual((await s.post("continue")).id, first.id, "once read and reported, it is a new instruction");
  });

  it("a call whose outcome was lost can be repeated without repeating the instruction", async (t) => {
    const { s } = idleWorker(t);
    const lost = await s.post("deploy"); // …and the parent crashes before noting this
    await pause(10);
    const reported = new Set<string>();
    const retry = await s.post("deploy", { reported: (id) => reported.has(id) });
    assert.deepEqual([retry.id, retry.state, retry.repeated], [lost.id, "read", true]);
    assert.deepEqual(s.texts(), ["deploy"]);
    reported.add(lost.id);
    s.idle = true;
    assert.equal((await s.post("deploy", { reported: (id) => reported.has(id) })).repeated, undefined);
  });

  it("a duplicated message id is delivered once", async (t) => {
    const s = setup(t);
    const { id } = await s.post("once");
    const [file] = listInbox(s.dir);
    writeFileSync(join(s.dir, `000002-${id}.new`), readFileSync(join(s.dir, file.file)));
    const worker = s.serve();
    worker.runStarted();
    s.boundary(worker);
    assert.deepEqual(s.texts(), ["once"]);
    // Also when only the transcript still knows it, on whatever branch.
    writeFileSync(join(s.dir, `000003-${id}.new`), JSON.stringify({ ...s.me, v: 1, id, createdAt: 1, text: "once" }));
    s.boundary(worker);
    assert.deepEqual(s.texts(), ["once"]);
    assert.ok(s.files().includes("refused:duplicate"));
  });

  it("survives /reload of the worker between accepting and reading", async (t) => {
    const s = setup(t);
    const worker = s.serve();
    worker.runStarted();
    s.idle = false;
    const { id } = await s.post("keep me");
    worker.shutdown("reload");
    s.idle = true;
    const next = s.serve("reload");
    await pause(10);
    assert.deepEqual(s.texts(), ["keep me"]);
    next.reconcile();
    assert.equal(s.state(id).state, "read");
  });

  it("reports a message pi never took, instead of sending it again", async (t) => {
    const { s, worker } = idleWorker(t);
    s.rejects = true;
    const { id } = await s.post("lost in pi");
    await pause(10);
    const now = Date.now;
    t.after(() => { Date.now = now; });
    Date.now = () => now() + 11_000;
    worker.reconcile();
    assert.deepEqual([s.state(id).state, s.state(id).reason], ["failed", "rejected"]);
    assert.equal(s.sent.length, 1);
    assert.equal(s.rejected, 1, "the worker gets to decide about its exit again");
  });
});

describe("shutdown, crashes and recovery", () => {
  it("a message found while settling starts another turn instead of an exit", async (t) => {
    const s = setup(t);
    const worker = s.serve();
    worker.runStarted();
    s.idle = false;
    const { id } = await s.post("just in time");
    worker.runEnded();
    s.idle = true;
    assert.equal(worker.settled(false), true);
    assert.deepEqual(s.texts(), ["just in time"]);
    s.idle = false;
    worker.close();
    assert.equal(s.state(id).state, "read");
  });

  it("a message handed to pi moments before settling also prevents the exit", async (t) => {
    const { s, worker } = idleWorker(t);
    s.rejects = true; // pi has not started the turn yet
    await s.post("in flight");
    await pause(10);
    assert.equal(s.sent.length, 1);
    assert.equal(worker.settled(false), true);
  });

  it("after the decision to exit nothing is accepted, and the sender knows", async (t) => {
    const { s, worker } = idleWorker(t);
    worker.close();
    const sent = await s.post("too late");
    assert.deepEqual([sent.state, sent.reason], ["failed", "closing"]);
    assert.deepEqual(s.sent, []);
  });

  it("closing while a message is on its way withdraws it", async (t) => {
    const s = setup(t);
    writeFileSync(join(s.dir, "hello.json"), JSON.stringify({ v: 1, instance: "1-1" }));
    const sending = s.post("almost");
    writeFileSync(join(s.dir, "closed"), "");
    assert.deepEqual((({ state, reason }) => [state, reason])(await sending), ["failed", "closing"]);
    assert.deepEqual(s.files(), ["withdrawn"]);
  });

  it("accepted, then the worker quits without reading: given back", async (t) => {
    const s = setup(t);
    const worker = s.serve();
    worker.runStarted();
    s.idle = false;
    const { id } = await s.post("unread");
    worker.shutdown("quit");
    s.alive = false;
    assert.deepEqual([s.state(id).state, s.state(id).reason], ["failed", "ended"]);
    assert.deepEqual(settleInbox(s.dir, s.probe), [{ id, text: "unread", state: "failed" }]);
  });

  it("killed after accepting: the transcript alone decides", async (t) => {
    const s = setup(t);
    s.serve().runStarted();
    s.idle = false;
    const { id } = await s.post("critical");
    s.alive = false;
    assert.equal(s.state(id).state, "failed", "never entered the conversation");
    const line = JSON.stringify({ type: "custom_message", customType: INBOX_ENTRY, content: "critical", details: { id } });
    for (const cut of [line.length - 1, line.length - 5, 70]) {
      writeFileSync(s.session, line.slice(0, cut));
      assert.equal(s.state(id).state, "uncertain", "a half-written entry proves nothing");
    }
    writeFileSync(s.session, `${line}\n`);
    assert.equal(s.state(id).state, "read");
    assert.deepEqual(settleInbox(s.dir, s.probe), []);
    rmSync(s.session);
    assert.equal(s.state(id).state, "uncertain", "an unreadable transcript proves nothing");
  });

  it("a process that may still be running keeps its message unsettled", async (t) => {
    const s = setup(t);
    s.serve().runStarted();
    s.idle = false;
    const { id } = await s.post("hm");
    s.alive = null;
    assert.equal(s.state(id).state, "accepted");
    assert.deepEqual(settleInbox(s.dir, s.probe).map((m) => m.state), ["uncertain"]);
  });

  it("lost inbox records are uncertain, not failed", (t) => {
    const s = setup(t);
    rmSync(s.dir, { recursive: true });
    assert.equal(s.state(randomUUID()).state, "uncertain");
    assert.deepEqual(settleInbox(s.dir, s.probe), []);
  });

  it("nothing is sent to a process that has ended", async (t) => {
    const s = setup(t);
    s.alive = false;
    assert.equal((await s.post("anyone?")).reason, "exited");
    assert.deepEqual(s.files(), []);
  });

  it("mentioning an id is not a receipt for it", (t) => {
    const s = setup(t);
    const id = randomUUID();
    s.persist({ type: "message", message: { role: "assistant", content: `about ${id}` } });
    assert.equal(inTranscript(s.session, id), false);
  });
});

describe("interrupts", () => {
  it("Escape keeps accepted messages for the next one, in order", async (t) => {
    const s = setup(t);
    const worker = s.serve();
    worker.runStarted();
    s.idle = false;
    await s.post("first");
    worker.runEnded();
    s.idle = true;
    assert.equal(worker.settled(true), false, "a stopped worker stays stopped");
    await pause(1100);
    assert.deepEqual(s.sent, []);
    await s.post("second");
    await pause(10);
    assert.deepEqual(s.sent, [{ text: "first", turn: false }, { text: "second", turn: true }]);
  });

  it("a message sent after the stop, before pi has settled, is not parked with it", async (t) => {
    const s = setup(t);
    const worker = s.serve();
    worker.runStarted();
    s.idle = false;
    s.aborted = true;
    await s.post("new plan");
    worker.runEnded();
    s.idle = true;
    assert.equal(worker.settled(true), true);
    assert.deepEqual(s.texts(), ["new plan"]);
  });

  it("an aborted or failed turn does not take messages", async (t) => {
    const s = setup(t);
    const worker = s.serve();
    worker.runStarted();
    s.idle = false;
    await s.post("wait");
    assert.equal(s.boundary(worker, "aborted"), undefined);
    assert.equal(s.boundary(worker, "error"), undefined);
    assert.ok(s.boundary(worker));
  });
});

describe("the worker extension (subagent-done.ts)", () => {
  function load(t: TestContext) {
    const s = setup(t);
    const saved = { ...process.env };
    t.after(() => {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
    });
    Object.assign(process.env, {
      PI_SUBAGENT_INBOX: s.dir, PI_SUBAGENT_ID: "r1", PI_SUBAGENT_PARENT: "p1", PI_SUBAGENT_SESSION: s.session, PI_SUBAGENT_AUTO_EXIT: "1",
    });
    const handlers = new Map<string, Function>();
    const tools = new Map<string, any>();
    let exits = 0;
    const pi: any = {
      on: (e: string, fn: Function) => handlers.set(e, fn),
      registerTool: (tool: any) => tools.set(tool.name, tool),
      registerShortcut() {}, getAllTools: () => [],
      sendMessage: (m: any, o: any) => {
        s.sent.push({ text: m.content, turn: !!o.triggerTurn });
        if (!s.rejects) s.persist({ type: "custom_message", ...m });
      },
    };
    subagentDoneExtension(pi);
    const ctx = { ...s.ctx, isIdle: () => s.idle, ui: { setStatus() {}, setWidget() {} }, shutdown: () => exits++ };
    const fire = (type: string, event: object = {}) => handlers.get(type)?.({ type, ...event }, ctx);
    t.after(() => fire("session_shutdown", { reason: "reload" }));
    fire("session_start", { reason: "startup" });
    fire("agent_start");
    s.idle = false;
    const settle = (stopReason = "stop", aborted = false) => {
      fire("agent_end", { messages: [{ role: "assistant", stopReason }] });
      s.idle = true;
      return fire("agent_settled", { aborted });
    };
    return { s, fire, settle, tools, exits: () => exits };
  }

  it("takes messages at turn boundaries and exits once none are left", async (t) => {
    const w = load(t);
    await w.s.post("more work");
    const { entries } = w.fire("turn_end", { outcome: "completed", entries: [] });
    assert.equal(entries.length, 1);
    entries.forEach(w.s.persist);
    w.settle();
    assert.equal(w.exits(), 1);
    assert.ok(existsSync(join(w.s.dir, "closed")));
  });

  it("does not exit past a message that arrived after the last boundary", async (t) => {
    const w = load(t);
    await w.s.post("last minute");
    w.settle();
    assert.equal(w.exits(), 0);
    assert.deepEqual(w.s.texts(), ["last minute"]);
    w.settle();
    assert.equal(w.exits(), 1);
  });

  it("exits after all if pi rejects the message it stayed for", async (t) => {
    const w = load(t);
    w.s.rejects = true;
    const { id } = await w.s.post("rejected");
    w.settle();
    assert.equal(w.exits(), 0);
    const now = Date.now;
    t.after(() => { Date.now = now; });
    Date.now = () => now() + 11_000;
    await pause(1100);
    assert.equal(w.exits(), 1);
    assert.equal(w.s.state(id).reason, "rejected");
  });

  it("a failed run still exits, and gives the message back", async (t) => {
    const w = load(t);
    const { id } = await w.s.post("unlucky");
    w.settle("error");
    assert.equal(w.exits(), 1);
    assert.deepEqual([w.s.state(id).state, w.s.state(id).reason], ["failed", "ended"]);
  });

  it("only a message accepted after ask_question answers it", async (t) => {
    const w = load(t);
    await w.s.post("unrelated");
    await w.tools.get("ask_question").execute("c", { question: "Which?" });
    w.fire("turn_end", { outcome: "completed", entries: [] }).entries.forEach(w.s.persist);
    w.settle();
    assert.equal(w.exits(), 0, "still waiting for the answer");
    assert.ok(existsSync(`${w.s.session}.asking`));
    await w.s.post("That one", { answer: true });
    assert.ok(!existsSync(`${w.s.session}.asking`));
    await pause(10);
    assert.deepEqual(w.s.texts(), ["unrelated", "That one"]);
  });
});

describe("the parent's side", () => {
  const running = (s: ReturnType<typeof setup>, over: object = {}): any => ({
    id: "r1", name: "w", task: "", blockId: "block:1", startTime: 0, inbox: s.dir, sessionFile: s.session,
    registryDir: "/artifacts/p1", ...legacyWorker("r1", s.root), ...over,
  });
  const typed: string[] = [];
  const type = async (_block: string, text: string) => { typed.push(text); };

  it("never types into the pane of a worker with an inbox, whatever happens", async (t) => {
    typed.length = 0;
    const s = setup(t);
    s.serve().close();
    const r = await parentApi.steerSubagent(running(s), "hi", type);
    assert.match(r.error, /NOT delivered.*finished and is exiting/);
    rmSync(s.dir, { recursive: true });
    assert.match((await parentApi.steerSubagent(running(s), "hi", type)).error, /was not sent/);
    assert.deepEqual(typed, []);
  });

  it("types to older workers only while their process is known to be reading", async (t) => {
    typed.length = 0;
    const s = setup(t);
    const old = running(s, { inbox: undefined });
    const code = join(s.root, "code");
    const refused = async (over: object) => assert.match((await parentApi.steerSubagent({ ...old, ...over }, "hi", type)).error, /Nothing was sent/);
    await refused({ pidFile: undefined });
    await refused({ launchScriptFile: "/some/other/script.sh" }); // the PID was reused
    await refused({ activityFile: join(s.root, "missing") });
    writeFileSync(code, "0\n");
    await refused({ exitCodeFile: code });
    assert.deepEqual(typed, []);

    assert.deepEqual(await parentApi.steerSubagent(old, "hi", type), { ok: true });
    await parentApi.steerSubagent(old, "!rm -rf /", type);
    await parentApi.steerSubagent({ ...old, cli: "claude", activityFile: undefined }, "/quit", type);
    assert.deepEqual(typed.map((x) => x.trim()), ["hi", "Message:\n!rm -rf /", "Message:\n/quit"]);
  });

  it("sends nothing once an isolated worker's checkout is not its own", async (t) => {
    const s = setup(t);
    const repo = join(s.root, "repo");
    mkdirSync(repo);
    git(repo, "init", "--quiet");
    git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "--allow-empty", "-m", "base");
    const workspace = createWorkspace(repo, "p1", "T1", "w", "r0");
    s.me.task = "T1";
    s.me.workspace = workspace.id;
    s.serve();
    const run = running(s, { director: { runId: "r1", taskId: "T1", workspace } });
    assert.equal((await parentApi.steerSubagent(run, "go")).delivery.state, "accepted");
    git(workspace.path, "checkout", "--quiet", "-b", "oops");
    assert.equal((await parentApi.steerSubagent(run, "detach again")).delivery.state, "accepted", "a wrong branch can be corrected");
    for (const other of [{ owner: "x" }, { session: "p2" }, { task: "T2" }]) {
      const r = await parentApi.steerSubagent({ ...run, director: { ...run.director, workspace: { ...workspace, ...other } } }, "go");
      assert.match(r.error, /was not sent: Refused isolated workspace/);
    }
    renameSync(workspace.path, `${workspace.path}-moved`);
    assert.match((await parentApi.steerSubagent(run, "go on")).error, /was not sent/);
    assert.equal(listInbox(s.dir).length, 2);
  });

  it("shows unread messages in subagent_status", async (t) => {
    const s = setup(t);
    s.serve().runStarted();
    s.idle = false;
    await s.post("one");
    parentApi.runningSubagents.set("r1", running(s, { statusState: createStatusState({ source: "pi", startTimeMs: 0 }) }));
    t.after(() => parentApi.runningSubagents.clear());
    assert.match(parentApi.handleSubagentStatus({}, "/artifacts/p1").text, /1 message accepted but not read yet/);
  });

  it("tells the parent about unread messages before the result, without a turn", async (t) => {
    const s = setup(t);
    s.serve().runStarted();
    s.idle = false;
    await s.post("never read");
    const sent: any[] = [];
    const run = running(s, { pidFile: join(s.root, "gone.pid") });
    writeFileSync(run.pidFile, "999999");
    parentApi.reportUnread({ sendMessage: (m: any, o: any) => sent.push([m, o]) }, run);
    assert.equal(sent.length, 1);
    assert.match(sent[0][0].content, /"w" ended without reading a message.*\n• "never read": not delivered/);
    assert.deepEqual(sent[0][1], { triggerTurn: false });
    assert.ok(!existsSync(s.dir), "the inbox of a finished run is removed");
  });
});

test("a persisted run keeps its inbox; one from before has none", () => {
  const { toPersisted, fromPersisted } = parentApi;
  const base = { id: "a", name: "w", task: "", blockId: "b", startTime: 0, sessionFile: "/s", interactive: false };
  assert.equal(fromPersisted(toPersisted({ ...base, inbox: "/i" })).inbox, "/i");
  assert.equal(fromPersisted(toPersisted(base)).inbox, undefined);
});
