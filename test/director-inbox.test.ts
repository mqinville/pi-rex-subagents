import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { Inbox, type Receipt } from "../pi-extension/subagents/director/delivery.ts";

// Permission bits don't stop root, and Windows ignores most of them.
const noPermissions = process.platform === "win32" || process.getuid?.() === 0;

const receipt = (runId: string): Receipt => ({
  runId, name: "alpha", summary: "done", status: "completed", exitCode: 0, elapsed: 1,
});

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "director-inbox-"));
  const results = join(dir, "director-results");
  t.after(() => {
    if (existsSync(results)) try { chmodSync(results, 0o700); } catch {}
    rmSync(dir, { recursive: true, force: true });
  });
  const inbox = new Inbox(dir);
  const warnings: string[] = [];
  const pending = (delivered: string[] = []) =>
    inbox.pending(new Set(delivered), m => warnings.push(m)).map(r => r.runId).sort();
  const path = (id: string) => join(results, `${id}.json`);
  return { dir, results, inbox, warnings, pending, path };
}

describe("Inbox.pending", () => {
  it("is silently empty before anything is saved", t => {
    const { pending, warnings } = setup(t);
    assert.deepEqual(pending(), []);
    assert.deepEqual(warnings, []);
  });

  it("returns saved receipts, removes delivered ones and ignores other files", t => {
    const { inbox, results, pending, path, warnings } = setup(t);
    const full = { ...receipt("a"), taskId: "T1", agent: "worker", sessionFile: "s.jsonl", extra: 1 };
    inbox.save(full);
    inbox.save(receipt("b"));
    writeFileSync(join(results, "c.json.tmp-1"), "{");
    assert.deepEqual(inbox.pending(new Set(["b"])), [full]);
    assert.equal(existsSync(path("b")), false);
    assert.deepEqual(pending(), ["a"]);
    assert.deepEqual(warnings, []);
  });

  it("keeps and reports each bad record while returning the good ones", t => {
    const { inbox, pending, path, warnings } = setup(t);
    inbox.save(receipt("good"));
    const bad: Record<string, string> = {
      truncated: '{"runId":"truncated", SECRET',
      empty: "",
      null: "null",
      array: "[]",
      number: "3",
      other: JSON.stringify(receipt("elsewhere")),
      "bad_id": JSON.stringify(receipt("bad_id")),
    };
    const fields: Record<string, unknown[]> = {
      runId: [undefined, 1],
      name: [undefined, null],
      summary: [undefined, {}],
      status: [undefined, false],
      taskId: [1, null],
      agent: [[]],
      sessionFile: [2],
      exitCode: [undefined, "0", null],
      elapsed: [undefined, "1"],
    };
    for (const [field, values] of Object.entries(fields)) {
      values.forEach((value, i) => {
        const id = `${field}-${i}`;
        bad[id] = JSON.stringify({ ...receipt(id), [field]: value });
      });
    }
    for (const [id, text] of Object.entries(bad)) writeFileSync(path(id), text);

    // Being listed as delivered doesn't make a bad record safe to remove.
    assert.deepEqual(pending(Object.keys(bad)), ["good"]);
    assert.equal(warnings.length, Object.keys(bad).length);
    for (const [id, text] of Object.entries(bad)) {
      assert.equal(readFileSync(path(id), "utf8"), text);
      assert.ok(warnings.some(w => w.includes(path(id))), id);
    }
    assert.ok(!warnings.join().includes("SECRET"));
  });

  it("skips a directory named like a record", t => {
    const { inbox, pending, path, warnings } = setup(t);
    inbox.save(receipt("good"));
    mkdirSync(path("dir"));
    assert.deepEqual(pending(["dir"]), ["good"]);
    assert.ok(existsSync(path("dir")));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /not a file/);
  });

  it("reports an inbox that isn't a directory", t => {
    const { results, pending, warnings } = setup(t);
    writeFileSync(results, "keep");
    assert.deepEqual(pending(), []);
    assert.equal(warnings.length, 1);
    assert.equal(readFileSync(results, "utf8"), "keep");
  });

  it("isolates an unreadable record", { skip: noPermissions }, t => {
    const { inbox, pending, path, warnings } = setup(t);
    inbox.save(receipt("good"));
    inbox.save(receipt("locked"));
    chmodSync(path("locked"), 0o000);
    assert.deepEqual(pending(["locked"]), ["good"]);
    assert.ok(existsSync(path("locked")));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /Cannot read/);
  });

  it("reports an unreadable inbox", { skip: noPermissions }, t => {
    const { inbox, results, pending, warnings } = setup(t);
    inbox.save(receipt("a"));
    chmodSync(results, 0o000);
    assert.deepEqual(pending(), []);
    assert.equal(warnings.length, 1);
  });

  it("continues when delivered records can't be removed", { skip: noPermissions }, t => {
    const { inbox, results, pending, path, warnings } = setup(t);
    for (const id of ["a", "b", "c"]) inbox.save(receipt(id));
    chmodSync(results, 0o500);
    assert.deepEqual(pending(["a", "b"]), ["c"]);
    assert.equal(warnings.length, 2);
    assert.ok(existsSync(path("a")) && existsSync(path("b")));
    chmodSync(results, 0o700);
    assert.deepEqual(pending(["a", "b"]), ["c"]);
    assert.ok(!existsSync(path("a")) && !existsSync(path("b")));
  });

  it("survives a missing or throwing warn callback", t => {
    const { inbox, path } = setup(t);
    inbox.save(receipt("good"));
    writeFileSync(path("bad"), "{");
    assert.equal(inbox.pending(new Set()).length, 1);
    assert.equal(inbox.pending(new Set(), () => { throw new Error("ui gone"); }).length, 1);
  });
});
