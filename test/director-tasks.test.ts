import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { Board, type Report } from "../pi-extension/subagents/director/tasks.ts";

let dir: string;
let board: Board;
const file = () => join(dir, "director-tasks.json");
const report = (taskId: string, extra: Partial<Report> = {}): Report => ({
  taskId,
  summary: "did it",
  paths: ["src/a.ts"],
  checks: ["npm test: pass"],
  blockers: [],
  ...extra,
});
const add = (title: string, extra: { files?: string[]; depends?: string[] } = {}) =>
  board.create({ title, checks: ["tests pass"], ...extra });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "director-tasks-"));
  board = new Board(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("task board", () => {
  it("runs the demo: reject, reload, correct, verify, unblock", () => {
    add("A", { files: ["src/a.ts"] });
    add("B", { files: ["src/b.ts"] });
    add("Tests", { depends: ["T1", "T2"] });
    assert.equal(board.summary(), "3 tasks: 2 ready, 1 blocked");

    board.start("T1", "Ann", "worker", "r1");
    board.start("T2", "Bob", "worker", "r2");
    assert.deepEqual(board.running(), ["r1", "r2"]);
    assert.equal(board.finish("r1", "completed", "done", report("T1")), true);
    assert.equal(board.finish("r2", "completed", "done", report("T2")), true);
    board.verify("T2", "r2", "ran the tests");
    assert.throws(() => board.start("T3", "Cid", "worker", "r3"), /blocked by unverified T1$/);

    board.start("T1", "Ann", "worker", "r4", "handle empty input");
    board = new Board(dir);
    assert.deepEqual(board.running(), ["r4"]);
    assert.equal(board.finish("r1", "failed", "late"), false);
    assert.equal(board.finish("r4", "completed", "fixed", report("T1")), true);
    assert.throws(() => board.verify("T1", "r1", "old"), /not the latest attempt/);
    board.verify("T1", "r4", "ran it with empty input");
    assert.throws(() => board.verify("T1", "r4", "again"), /T1 is verified, not awaiting review/);

    assert.equal(board.summary(), "3 tasks: 1 ready, 2 verified");
    board.start("T3", "Cid", "worker", "r5");
    assert.match(board.show("T1"), /Attempt 1 \[awaiting review\][^]*Attempt 2 \[verified\][^]*handle empty input/);
  });

  it("puts checks, files, shared brief and correction in the worker brief", () => {
    add("A", { files: ["./src//a.ts"] });
    board.setBrief("Keep it small");
    const first = board.start("T1", "Ann", "worker", "r1");
    for (const part of ["T1: A", "tests pass", "- src/a.ts", "Keep it small"]) assert.ok(first.includes(part), part);
    assert.ok(!first.includes("Correction"));
    board.finish("r1", "completed", "", report("T1"));
    assert.match(board.start("T1", "Ann", "worker", "r2", "wrong name"), /Correction[^]*wrong name/);
  });

  it("requires a reason and the same worker for a retry", () => {
    add("A");
    assert.throws(() => board.start("T1", "Ann", "worker", "r1", "fix"), /no earlier attempt/);
    board.start("T1", "Ann", "worker", "r1");
    assert.throws(() => board.start("T1", "Ann", "worker", "r2", "fix"), /already running/);
    board.finish("r1", "failed", "crashed");
    assert.throws(() => board.start("T1", "Ann", "worker", "r2", " "), /give a correction/);
    assert.throws(() => board.start("T1", "Bob", "worker", "r2", "fix"), /same worker: Ann/);
    assert.throws(() => board.start("T1", "Ann", "scout", "r2", "fix"), /same worker/);
    assert.throws(() => board.start("T1", "Ann", "worker", "r1", "fix"), /already used/);
    assert.deepEqual(board.current("T1"), { owner: "Ann", agent: "worker", runId: "r1" });
    board.start("T1", "Ann", "worker", "r2", "fix");
    assert.equal(board.current("T1")?.runId, "r2");
  });

  it("never verifies on finish, flags bad reports, and fails other outcomes", () => {
    const cases: Array<[string, any, RegExp]> = [
      ["completed", undefined, /\[awaiting review\][^]*Report: missing/],
      ["completed", { taskId: "T2" }, /\[awaiting review\][^]*Report: malformed/],
      ["completed", report("T99"), /\[awaiting review\][^]*another task \(T99\)/],
      ["cancelled", report("T4"), /\[failed\][^]*Outcome: cancelled[^]*Report: did it/],
      ["", undefined, /\[failed\]/],
    ];
    cases.forEach(([status, rep, expected], i) => {
      const id = add(`task ${i}`);
      board.start(id, `w${i}`, "worker", `r${i}`);
      assert.equal(board.finish(`r${i}`, status, "said so", rep), true);
      assert.match(board.show(id), expected);
    });
    assert.throws(() => board.verify("T4", "r3", "ok"), /T4 is failed/);
  });

  it("ignores duplicate and unknown results", () => {
    add("A");
    board.start("T1", "Ann", "worker", "r1");
    board.finish("r1", "completed", "first", report("T1"));
    const before = readFileSync(file(), "utf8");
    assert.equal(board.finish("r1", "failed", "second"), false);
    assert.equal(board.finish("nope", "completed", "x"), false);
    assert.equal(readFileSync(file(), "utf8"), before);
  });

  it("rejects cycles and unknown dependencies without changing anything", () => {
    add("A");
    add("B", { depends: ["T1"] });
    const before = board.show();
    assert.throws(() => board.update("T1", { depends: ["T2"] }), /cycle: T1 → T2 → T1/);
    assert.throws(() => board.update("T1", { depends: ["T1"] }), /cycle/);
    assert.throws(() => add("C", { depends: ["T9"] }), /Unknown dependency T9/);
    assert.throws(() => add("C", { depends: ["T3"] }), /cycle/);
    assert.equal(board.show(), before);
    assert.equal(new Board(dir).show(), before);
    assert.equal(add("C"), "T3");
  });

  it("does not verify a report from before the task was edited", () => {
    add("A");
    add("B");
    board.start("T1", "Ann", "worker", "r1");
    assert.throws(() => board.update("T1", { title: "X" }), /running and can't be changed/);
    board.finish("r1", "completed", "", report("T1"));
    assert.throws(() => board.verify("T1", "r1", " "), /Evidence/);

    board.update("T1", { title: " A ", checks: ["tests pass"] }); // nothing changed
    assert.match(board.show("T1"), /^T1 \[awaiting review\]/);
    for (const [i, edit] of [{ checks: ["lint passes"] }, { title: "A2" }, { files: ["a"] }, { depends: ["T2"] }].entries()) {
      board.update("T1", edit);
      board = new Board(dir);
      assert.throws(() => board.verify("T1", `r${i + 1}`, "ok"), /needs correction, not awaiting review/);
      if (edit.depends) break;
      assert.throws(() => board.start("T1", "Ann", "worker", "next"), /give a correction/);
      const brief = board.start("T1", "Ann", "worker", `r${i + 2}`, "task changed");
      assert.match(brief, /lint passes/);
      board.finish(`r${i + 2}`, "completed", "", report("T1"));
    }
    assert.throws(() => board.start("T1", "Ann", "worker", "r9", "task changed"), /blocked by unverified T2/);
  });

  it("reopens a verified task and everything built on it, keeping history", () => {
    // T1 ← T2 ← T3, T1 ← T4 (in review), T1 ← T5 (failed), T3 ← T6 (not started), T7 unrelated
    add("A");
    add("B", { depends: ["T1"] });
    add("C", { depends: ["T2"] });
    add("D", { depends: ["T1"] });
    add("E", { depends: ["T1"] });
    add("F", { depends: ["T3"] });
    add("G");
    for (const id of ["T1", "T2", "T3", "T7"]) {
      board.start(id, `w${id}`, "worker", `r${id}`);
      board.finish(`r${id}`, "completed", "", report(id));
      board.verify(id, `r${id}`, `checked ${id}`);
    }
    board.start("T4", "wT4", "worker", "rT4");
    board.finish("rT4", "completed", "", report("T4"));
    board.start("T5", "wT5", "worker", "rT5");
    board.finish("rT5", "failed", "");

    board.start("T6", "wT6", "worker", "rT6");
    const before = readFileSync(file(), "utf8");
    assert.throws(() => board.reopen("T1", "wrong"), /while T6 is running/);
    assert.equal(readFileSync(file(), "utf8"), before);
    board.finish("rT6", "failed", "");

    assert.throws(() => board.reopen("T1", " "), /Reason/);
    assert.throws(() => board.reopen("T4", "x"), /awaiting review, not verified/);
    board.reopen("T1", "misses an edge case");
    board = new Board(dir);
    assert.equal(board.summary(), "7 tasks: 4 needs correction, 1 verified, 2 failed");
    assert.match(board.show("T3"), /Evidence: checked T3\nNo longer counts: T1 was reopened: misses an edge case/);
    assert.throws(() => board.reopen("T1", "again"), /not verified/);
    assert.throws(() => board.verify("T4", "rT4", "ok"), /needs correction/);
    assert.throws(() => board.start("T2", "wT2", "worker", "n2", "redo"), /blocked by unverified T1/);

    assert.throws(() => board.start("T1", "wT1", "worker", "n1"), /give a correction/);
    assert.throws(() => board.start("T1", "Bob", "worker", "n1", "fix"), /same worker/);
    board.start("T1", "wT1", "worker", "n1", "fix the edge case");
    board.finish("n1", "completed", "", report("T1"));
    board.verify("T1", "n1", "checked again");
    assert.match(board.show("T1"), /Attempt 1 \[needs correction\][^]*checked T1[^]*Attempt 2 \[verified\]/);
    assert.match(board.show("T2"), /^T2 \[needs correction\]/);
    board.start("T2", "wT2", "worker", "n2", "redo on the new T1");
  });

  it("lets another worker take over only after a failed launch or a lost run", () => {
    for (const [i, outcome] of ["launch failed", "lost", "failed", "cancelled", "completed"].entries()) {
      const id = add(outcome);
      board.start(id, `a${i}`, "worker", `r${i}`);
      board.finish(`r${i}`, outcome, "");
      const retry = (reason?: string) => board.start(id, `b${i}`, "scout", `n${i}`, reason);
      assert.throws(() => retry(), /give a correction/);
      if (i < 2) {
        assert.match(retry("worker is gone"), new RegExp(`Taking over[^]*"${outcome}"[^]*worker is gone`));
        assert.equal(board.current(id)?.owner, `b${i}`);
        // The takeover is an ordinary attempt: from here on it's bound to the new worker.
        board.finish(`n${i}`, "completed", "", report(id));
        assert.throws(() => board.start(id, `a${i}`, "worker", `m${i}`, "fix"), /same worker: b/);
      } else {
        assert.throws(() => retry("prefer another"), /same worker/);
      }
    }
  });

  it("replaces a missing worker on any correction, with a reason", () => {
    for (const [i, prepare] of [
      (id: string) => board.finish(`r${id}`, "completed", "", report(id)),
      (id: string) => board.finish(`r${id}`, "failed", ""),
      (id: string) => {
        board.finish(`r${id}`, "completed", "", report(id));
        board.verify(id, `r${id}`, "ok");
        assert.throws(() => board.start(id, "New", "worker", "n", "gone", true), /already verified/);
        board.reopen(id, "wrong");
      },
    ].entries()) {
      const id = add(`task ${i}`, { files: [`${i}.ts`] });
      board.start(id, `old${i}`, "worker", `r${id}`);
      assert.throws(() => board.start(id, "New", "worker", "n", "gone", true), /already running/);
      prepare(id);
      assert.throws(() => board.start(id, `new${i}`, "worker", `n${id}`, "gone"), /same worker/);
      assert.throws(() => board.start(id, `new${i}`, "worker", `n${id}`, " ", true), /give a correction/);
      assert.match(board.start(id, `new${i}`, "worker", `n${id}`, "session deleted", true), /Taking over[^]*session deleted/);
      assert.equal(board.owns(`old${i}`), false);
      assert.equal(board.owns(`new${i}`), true);
    }
    // A fresh worker under the old name also has to be told it's taking over.
    board.finish("nT1", "completed", "", report("T1"));
    assert.match(board.start("T1", "new0", "worker", "again", "session deleted", true), /Taking over/);
  });

  it("knows which workers it manages", () => {
    add("A");
    assert.equal(board.owns("Ann"), false);
    board.start("T1", "Ann", "worker", "r1");
    assert.equal(board.owns("Ann"), true);
    board.finish("r1", "completed", "", report("T1"));
    board.verify("T1", "r1", "ok");
    board = new Board(dir);
    assert.equal(board.owns("Ann"), true);
    assert.equal(board.owns("Bob"), false);
  });

  it("finds the worker's last real run past corrections that failed to launch", () => {
    add("A");
    assert.equal(board.workerRun("T1"), undefined);
    board.start("T1", "Ann", "worker", "r1");
    assert.equal(board.workerRun("T1"), "r1");
    board.finish("r1", "completed", "", report("T1"));
    for (const run of ["r2", "r3"]) {
      board.start("T1", "Ann", "worker", run, "fix it");
      board.finish(run, "launch failed", "");
      board = new Board(dir);
      assert.equal(board.current("T1")?.runId, run);
      assert.equal(board.workerRun("T1"), "r1");
    }
    board.start("T1", "Ann", "worker", "r4", "fix it");
    board.finish("r4", "failed", "");
    assert.equal(board.workerRun("T1"), "r4");

    // A replacement that never launched has no session; the old worker's run isn't its own.
    board.start("T1", "Bob", "worker", "r5", "Ann is gone", true);
    board.finish("r5", "launch failed", "");
    assert.equal(board.workerRun("T1"), undefined);
    assert.throws(() => board.workerRun("T9"), /Unknown task/);
  });

  it("keeps running tasks off each other's files and workers", () => {
    add("dir", { files: ["src/ui/"] });
    board.start("T1", "Ann", "worker", "r1");
    for (const path of ["src/ui/x.ts", "SRC/UI", "src", ".", "src/**/*.ts", "*.md"]) {
      const id = add(path, { files: [path] });
      assert.throws(() => board.start(id, "Bob", "worker", "r2"), /overlaps files of running T1/, path);
    }
    const free = add("free", { files: ["src/ui-kit/x.ts", "app/[id]/page.tsx"] });
    assert.throws(() => board.start(free, "Ann", "worker", "r2"), /Ann is still running T1/);
    board.start(free, "Bob", "worker", "r2");
    const route = add("route", { files: ["app/[slug]/page.tsx", "src/ui"] });
    board.finish("r1", "completed", "", report("T1"));
    board.start(route, "Cid", "worker", "r3");
    assert.throws(() => add("abs", { files: ["/etc/x"] }), /inside the project/);
    assert.throws(() => add("up", { files: ["src/../../x"] }), /inside the project/);
  });

  it("runs a task without declared files alone in the shared checkout", () => {
    add("omitted");
    add("empty", { files: [] });
    add("scoped", { files: ["src/a.ts"] });
    board.start("T1", "Ann", "worker", "r1");
    assert.throws(() => board.start("T2", "Bob", "worker", "r2"), /T2 can't share the checkout with running T1/);
    assert.throws(() => board.start("T3", "Bob", "worker", "r2"), /running T1: T1 declares no files/);
    board.finish("r1", "completed", "", report("T1"));
    board.start("T3", "Bob", "worker", "r2");
    assert.throws(() => board.start("T2", "Cid", "worker", "r3"), /running T3: T2 declares no files/);
    board.update("T2", { files: ["src/b.ts"] });
    board.start("T2", "Cid", "worker", "r3");
    assert.match(board.show("T1"), /Files: none declared \(whole project/);
  });

  it("applies that to saved boards, also when two such tasks already run", () => {
    add("A", { files: ["a"] });
    add("B", { files: ["b"] });
    add("C", { files: ["c"] });
    board.start("T1", "Ann", "worker", "r1");
    board.start("T2", "Bob", "worker", "r2");
    // As an older version could have left it.
    const old = JSON.parse(readFileSync(file(), "utf8"));
    for (const task of old.tasks) task.files = [];
    writeFileSync(file(), JSON.stringify(old, null, 2));
    board = new Board(dir);
    assert.deepEqual(board.running(), ["r1", "r2"]);
    assert.match(board.blocked("T3")!, /running T1/);
    board.finish("r1", "completed", "", report("T1"));
    assert.match(board.blocked("T3")!, /running T2/);
    board.finish("r2", "completed", "", report("T2"));
    board.start("T3", "Cid", "worker", "r3");
  });

  it("rejects empty titles and checks", () => {
    assert.throws(() => board.create({ title: " ", checks: ["x"] }), /Title/);
    assert.throws(() => board.create({ title: "A", checks: [] }), /at least one/);
    assert.throws(() => board.show("T1"), /Unknown task T1/);
    assert.equal(board.summary(), "No tasks");
  });

  it("fails closed on a corrupt board and leaves the file alone", () => {
    add("A");
    add("B", { depends: ["T1"] });
    board.start("T1", "Ann", "worker", "r1");
    const good = JSON.parse(readFileSync(file(), "utf8"));
    const broken = (edit: (s: any) => void) => {
      const s = structuredClone(good);
      edit(s);
      return JSON.stringify(s);
    };
    for (const raw of [
      "",
      "{",
      "null",
      broken((s) => (s.version = 2)),
      broken((s) => (s.tasks[0].depends = ["T2"])),
      broken((s) => (s.tasks[1].id = "T1")),
      broken((s) => (s.tasks[0].attempts[0].status = "done")),
      broken((s) => (s.tasks[0].attempts[0].status = "verified")),
      broken((s) => (s.tasks[0].attempts[0].status = "needs correction")),
      broken((s) => (s.tasks[1].attempts = [{ ...s.tasks[0].attempts[0], runId: "r2" }])), // T1 isn't verified
      broken((s) => (s.tasks[1].attempts = structuredClone(s.tasks[0].attempts))),
    ]) {
      writeFileSync(file(), raw);
      assert.throws(() => new Board(dir), /is corrupt/, raw);
      assert.equal(readFileSync(file(), "utf8"), raw);
    }
  });

  it("keeps the old state when saving fails and leaves no temp files", () => {
    add("A");
    assert.deepEqual(readdirSync(dir), ["director-tasks.json"]);
    rmSync(file());
    mkdirSync(file()); // rename onto a directory fails
    assert.throws(() => board.start("T1", "Ann", "worker", "r1"));
    assert.deepEqual(board.running(), []);
    assert.throws(() => new Board(dir), /Cannot read task board/);
  });

  it("does not share the caller's report object", () => {
    add("A");
    board.start("T1", "Ann", "worker", "r1");
    const mine = report("T1");
    board.finish("r1", "completed", "", mine);
    mine.summary = "changed";
    assert.match(board.show("T1"), /Report: did it/);
  });
});
