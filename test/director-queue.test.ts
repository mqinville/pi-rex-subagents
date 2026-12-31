import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { Board, type Ticket } from "../pi-extension/subagents/director/tasks.ts";

let root: string;
let dir: string;
let board: Board;
const file = () => join(dir, "director-tasks.json");
const saved = () => readFileSync(file(), "utf8");
const add = (title: string, extra: { files?: string[]; depends?: string[] } = {}) =>
  board.create({ title, checks: ["tests pass"], ...extra });
const ticket = (id: string, extra: Partial<Ticket> = {}): Ticket => ({
  id,
  owner: `w${id}`,
  agent: "worker",
  replaceMissing: false,
  resume: false,
  profile: "abc123",
  ...extra,
});
const ids = () => board.queue.map((t) => t.id);
const complete = (id: string, runId: string) => {
  board.start(id, `w${id}`, "worker", runId);
  board.finish(runId, "completed", "done");
};
/** The call throws and neither memory nor disk changes. */
const refused = (fn: () => unknown, message: RegExp) => {
  const before = [saved(), board.show(), JSON.stringify(board.queue)];
  assert.throws(fn, message);
  assert.deepEqual([saved(), board.show(), JSON.stringify(board.queue)], before);
};

beforeEach(() => {
  dir = root = mkdtempSync(join(tmpdir(), "director-queue-"));
  board = new Board(dir);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("board queue", () => {
  it("keeps order across reloads, prioritizes and cancels", () => {
    for (const title of ["A", "B", "C"]) board.enqueue(ticket(add(title)));
    board.prioritize("T3");
    board = new Board(dir);
    assert.deepEqual(ids(), ["T3", "T1", "T2"]);
    assert.deepEqual(board.queue[0], ticket("T3"));
    board.cancel("T1");
    assert.deepEqual(ids(), ["T3", "T2"]);
    for (const call of [board.cancel, board.prioritize]) refused(() => call.call(board, "T1"), /T1 is not queued/);
    refused(() => board.take("T1", "r1"), /T1 is not queued/);
  });

  it("hands out copies", () => {
    add("A");
    const mine = ticket("T1");
    board.enqueue(mine);
    mine.owner = "changed";
    (board.queue as Ticket[])[0]!.owner = "changed";
    (board.queue as Ticket[]).pop();
    board.policy.limit = 99;
    assert.deepEqual(board.queue, [ticket("T1")]);
    assert.equal(board.policy.limit, 2);
  });

  it("previews exactly what start and take return, also while blocked", () => {
    add("A", { files: ["src"] });
    add("B", { files: ["src/b.ts"], depends: ["T1"] });
    board.setBrief("Keep it small");
    const before = saved();
    const preview = board.preview(ticket("T2"));
    assert.equal(saved(), before);
    board.enqueue(ticket("T2"));
    assert.equal(board.preview(ticket("T2")), preview);
    refused(() => board.take("T2", "r2"), /blocked by unverified T1$/);

    const first = board.preview(ticket("T1"));
    assert.equal(board.start("T1", "wT1", "worker", "r1"), first);
    board.finish("r1", "completed", "");
    board.verify("T1", "r1", "ok");
    assert.equal(board.take("T2", "r2"), preview);

    board.finish("r2", "completed", "");
    const fix = ticket("T2", { reason: " wrong name ", resume: true });
    const correction = board.preview(fix);
    assert.match(correction, /## Correction[^]*wrong name/);
    board.enqueue(fix);
    assert.equal(board.preview(fix), correction);
    assert.equal(board.take("T2", "r3"), correction);

    board.finish("r3", "failed", "");
    const takeover = ticket("T2", { owner: "New", reason: "session deleted", replaceMissing: true });
    const prompt = board.preview(takeover);
    assert.match(prompt, /Taking over[^]*"failed"/);
    board.enqueue(takeover);
    assert.equal(board.take("T2", "r4"), prompt);
    assert.equal(board.current("T2")?.owner, "New");
  });

  it("takes a ticket and starts it in one write", () => {
    add("A");
    add("B");
    board.enqueue(ticket("T1"));
    board.enqueue(ticket("T2"));
    refused(() => board.take("T1", " "), /Run ID/);
    board.take("T1", "r1");
    refused(() => board.take("T2", "r1"), /already used for T1/);
    refused(() => board.take("T1", "r2"), /not queued/);
    board = new Board(dir);
    assert.deepEqual(ids(), ["T2"]);
    assert.deepEqual(board.running(), ["r1"]);

    rmSync(file());
    mkdirSync(file()); // rename onto a directory fails
    assert.throws(() => board.take("T2", "r2"));
    assert.deepEqual(ids(), ["T2"]);
    assert.deepEqual(board.running(), ["r1"]);
  });

  it("reports dependencies, overlaps and a busy owner as blockers, and rechecks them on take", () => {
    add("A", { files: ["src"] });
    add("B", { files: ["src/b.ts"] });
    add("C", { depends: ["T1"] });
    add("D");
    board.enqueue(ticket("T2"));
    board.enqueue(ticket("T4", { owner: "wT1" }));
    assert.equal(board.blocked("T2"), undefined);
    assert.match(board.blocked("T3")!, /unverified T1/); // not queued
    board.start("T1", "wT1", "worker", "r1");
    assert.match(board.blocked("T2")!, /overlaps files of running T1: src\/b.ts/);
    refused(() => board.take("T2", "r2"), /overlaps files/);
    assert.match(board.blocked("T4")!, /wT1 is still running T1/);
    refused(() => board.take("T4", "r4"), /still running T1/);
    board.finish("r1", "completed", "");
    assert.equal(board.blocked("T2"), undefined);
    assert.equal(board.blocked("T4"), undefined);
    assert.throws(() => board.blocked("T9"), /Unknown task/);
  });

  it("locks queued tasks and the brief until the ticket is gone", () => {
    add("A", { files: ["a"] });
    add("B", { files: ["b"] });
    board.setBrief("old");
    board.enqueue(ticket("T1"));
    refused(() => board.start("T1", "wT1", "worker", "r1"), /T1 is queued/);
    refused(() => board.update("T1", { title: "X" }), /T1 is queued/);
    refused(() => board.verify("T1", "r1", "ok"), /T1 is queued/);
    refused(() => board.enqueue(ticket("T1")), /T1 is queued/);
    refused(() => board.setBrief("new"), /brief can't change/);
    board.update("T2", { title: "B2" });
    board.start("T2", "wT2", "worker", "r2");
    board.cancel("T1");
    board.setBrief("new");
    board.update("T1", { title: "X" });
    assert.match(board.start("T1", "wT1", "worker", "r1"), /T1: X[^]*new/);
  });

  it("rejects a result for good once its correction is queued", () => {
    add("A");
    complete("T1", "r1");
    board.enqueue(ticket("T1", { reason: "handle empty input", resume: true }));
    refused(() => board.verify("T1", "r1", "ok"), /T1 is queued/);
    board.cancel("T1");
    board = new Board(dir);
    refused(() => board.verify("T1", "r1", "ok"), /needs correction, not awaiting review/);
    assert.match(board.show("T1"), /No longer counts: a correction was queued: handle empty input/);
  });

  it("keeps the attempt a ticket was made for until the ticket is gone", () => {
    add("A");
    complete("T1", "r1");
    const fix = ticket("T1", { reason: "fix", resume: true });
    const authorized = board.preview(fix);
    board.enqueue(fix);
    assert.equal(board.finish("r1", "failed", "late"), false);
    refused(() => board.start("T1", "wT1", "worker", "r2", "other fix"), /T1 is queued/);
    refused(() => board.reopen("T1", "x"), /not verified/);
    assert.equal(board.current("T1")?.runId, "r1");
    assert.equal(board.preview(fix), authorized);
  });

  it("judges a ticket by the task as it is when queued, not when previewed", () => {
    add("A");
    complete("T1", "r1");
    const fix = ticket("T1", { reason: "fix", resume: true });
    board.preview(fix);
    board.start("T1", "New", "worker", "r2", "session deleted", true);
    refused(() => board.enqueue(fix), /already running/);
    board.finish("r2", "completed", "");
    refused(() => board.enqueue(fix), /same worker: New/);
    board.verify("T1", "r2", "ok");
    refused(() => board.enqueue(fix), /already verified/);
  });

  it("applies the rules of start when queueing", () => {
    add("A");
    refused(() => board.enqueue(ticket("T9")), /Unknown task/);
    refused(() => board.enqueue(ticket("T1", { reason: "fix" })), /no earlier attempt/);
    refused(() => board.enqueue(ticket("T1", { resume: true })), /only resume/);
    refused(() => board.enqueue(ticket("T1", { owner: " " })), /Owner/);
    refused(() => board.enqueue(ticket("T1", { agent: "" })), /Agent/);
    refused(() => board.enqueue(ticket("T1", { profile: "" })), /Profile/);
    refused(() => board.enqueue(ticket("T1", { resume: undefined })), /Invalid ticket/);
    board.start("T1", "wT1", "worker", "r1");
    refused(() => board.enqueue(ticket("T1", { reason: "fix" })), /already running/);
    board.finish("r1", "completed", "");
    refused(() => board.enqueue(ticket("T1", { reason: " " })), /give a correction/);
    refused(() => board.enqueue(ticket("T1", { owner: "Bob", reason: "fix" })), /same worker/);
    refused(
      () => board.enqueue(ticket("T1", { reason: "fix", replaceMissing: true, resume: true })),
      /only resume/,
    );
    board.verify("T1", "r1", "ok");
    refused(() => board.enqueue(ticket("T1", { reason: "fix" })), /already verified/);
  });

  it("blocks queued dependents again when their dependency is reopened", () => {
    add("A");
    add("B", { depends: ["T1"] });
    complete("T1", "r1");
    board.verify("T1", "r1", "ok");
    board.enqueue(ticket("T2"));
    assert.equal(board.blocked("T2"), undefined);
    board.reopen("T1", "wrong");
    board = new Board(dir);
    assert.deepEqual(ids(), ["T2"]);
    refused(() => board.take("T2", "r2"), /blocked by unverified T1/);
  });

  it("shows position, owner and blocker", () => {
    add("A");
    add("B", { depends: ["T1"] });
    board.enqueue(ticket("T2", { owner: "Bob" }));
    board.enqueue(ticket("T1", { owner: "Ann" }));
    assert.match(board.show(), /T1 \[ready\] A \(queued #2 for Ann \(worker\), can start\)/);
    assert.match(board.show(), /T2 \[blocked\] B \(queued #1 for Bob \(worker\), T2 is blocked by unverified T1\)/);
    assert.match(board.show("T2"), /Queue: queued #1 for Bob .*unverified T1/);
  });
});

describe("board policy", () => {
  it("defaults to two workers and persists changes", () => {
    assert.deepEqual(board.policy, { limit: 2, paused: false });
    board.setPolicy({ limit: 3, budget: 0.5, paused: true });
    board = new Board(dir);
    assert.deepEqual(board.policy, { limit: 3, budget: 0.5, paused: true });
    board.setPolicy({ limit: 1, paused: false });
    assert.equal(new Board(dir).policy.budget, undefined);
  });

  it("rejects bad values", () => {
    add("A");
    for (const limit of [0, -1, 1.5, NaN, Infinity, 2 ** 53, "2" as any]) {
      refused(() => board.setPolicy({ limit, paused: false }), /Policy needs/);
    }
    for (const budget of [0, -1, NaN, Infinity, "5" as any, null as any]) {
      refused(() => board.setPolicy({ limit: 2, budget, paused: false }), /Policy needs/);
    }
    refused(() => board.setPolicy({ limit: 2 } as any), /Policy needs/);
  });
});

describe("saved queue and policy", () => {
  it("loads boards from before the queue without rewriting them", () => {
    add("A");
    const { queue: _q, policy: _p, ...old } = JSON.parse(saved());
    const raw = JSON.stringify(old);
    writeFileSync(file(), raw);
    board = new Board(dir);
    assert.deepEqual(board.queue, []);
    assert.deepEqual(board.policy, { limit: 2, paused: false });
    assert.equal(saved(), raw);
    board.enqueue(ticket("T1"));
    assert.deepEqual(new Board(dir).queue, [ticket("T1")]);
  });

  it("fails closed on corrupt entries and leaves the file alone", () => {
    for (const title of ["queued", "in review", "running", "verified"]) add(title, { files: [title] });
    complete("T2", "r2");
    board.start("T3", "wT3", "worker", "r3");
    complete("T4", "r4");
    board.verify("T4", "r4", "ok");
    board.enqueue(ticket("T1"));
    board.setPolicy({ limit: 2, budget: 5, paused: false });
    const good = JSON.parse(saved());
    const edits: Array<(s: any) => void> = [
      (s) => (s.queue = null),
      (s) => (s.queue = {}),
      (s) => (s.queue = [null]),
      (s) => s.queue.push(s.queue[0]),
      (s) => (s.queue[0].id = "T9"),
      (s) => (s.queue[0].owner = " "),
      (s) => delete s.queue[0].agent,
      (s) => (s.queue[0].profile = ""),
      (s) => delete s.queue[0].replaceMissing,
      (s) => (s.queue[0].resume = "no"),
      (s) => (s.queue[0].resume = true), // nothing to resume
      (s) => (s.queue[0].reason = ""),
      (s) => (s.queue[0].reason = "fix"), // nothing to correct
      (s) => (s.queue[0].extra = 1),
      (s) => s.queue.push(ticket("T2", { reason: "fix" })), // still awaiting review
      (s) => s.queue.push(ticket("T3", { reason: "fix" })),
      (s) => s.queue.push(ticket("T4", { reason: "fix" })),
      (s) => (s.policy = null),
      (s) => (s.policy = []),
      (s) => (s.policy.limit = 0),
      (s) => (s.policy.limit = 1.5),
      (s) => delete s.policy.limit,
      (s) => (s.policy.budget = 0),
      (s) => (s.policy.budget = null),
      (s) => (s.policy.budget = "5"),
      (s) => delete s.policy.paused,
      (s) => (s.policy.extra = 1),
    ];
    const raws = edits.map((edit) => {
      const s = structuredClone(good);
      edit(s);
      return JSON.stringify(s);
    });
    raws.push(JSON.stringify(good).replace('"budget":5', '"budget":1e999')); // parses as Infinity
    for (const raw of raws) {
      writeFileSync(file(), raw);
      assert.throws(() => new Board(dir), /is corrupt/, raw);
      assert.equal(saved(), raw);
    }
    writeFileSync(file(), JSON.stringify(good));
    assert.deepEqual(new Board(dir).queue, [ticket("T1")]);
  });
});

describe("two parents on one board", () => {
  const lock = () => `${file()}.lock`;

  it("refuses to save over another parent's changes", () => {
    add("A");
    board.enqueue(ticket("T1"));
    const other = new Board(dir);
    other.take("T1", "r1");
    refused(() => board.take("T1", "r2"), /changed by another pi session/);
    refused(() => board.setPolicy({ limit: 3, paused: false }), /changed by another/);
    assert.equal(existsSync(lock()), false);
    assert.deepEqual(new Board(dir).running(), ["r1"]);
    other.finish("r1", "completed", ""); // the winner carries on
    board = new Board(dir);
    board.verify("T1", "r1", "ok");
  });

  it("refuses when the file appeared or disappeared", () => {
    const other = new Board(dir); // both loaded before there was a file
    add("A");
    assert.throws(() => other.create({ title: "B", checks: ["x"] }), /changed by another/);
    rmSync(file());
    assert.throws(() => add("B"), /changed by another/);
    assert.equal(existsSync(file()), false);
  });

  it("fails closed on a lock that's already there and never removes it", () => {
    add("A");
    writeFileSync(lock(), "");
    refused(() => board.enqueue(ticket("T1")), /locked by another pi session.*remove .*\.lock/);
    assert.equal(existsSync(lock()), true);
    rmSync(lock());
    board.enqueue(ticket("T1"));
    assert.equal(existsSync(lock()), false);
  });

  it("releases the lock after a refused change", () => {
    add("A");
    refused(() => board.cancel("T1"), /not queued/);
    assert.equal(existsSync(lock()), false);
  });

  it("creates a missing directory", () => {
    dir = join(dir, "not", "there");
    board = new Board(dir);
    add("A");
    assert.equal(new Board(dir).summary(), "1 task: 1 ready");
  });
});
