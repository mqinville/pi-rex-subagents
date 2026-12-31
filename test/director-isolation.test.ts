import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board, type Ticket } from "../pi-extension/subagents/director/tasks.ts";
import { Scheduler } from "../pi-extension/subagents/director/scheduler.ts";
import { git } from "../pi-extension/subagents/director/worktree.ts";
import { planIntegration, integrate } from "../pi-extension/subagents/director/integration.ts";
import { checkout, review, workspaceCommand } from "../pi-extension/subagents/director/workspaces.ts";

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-policy-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const parent = join(root, "project");
  mkdirSync(parent);
  const board = new Board(root, parent);
  const add = (isolated: boolean, depends: string[] = [], files = ["same"]) => {
    const id = board.create({ title: "feature", checks: ["works"], files, depends });
    const ticket: Ticket = { id, owner: `owner${id}`, agent: "worker", profile: "ok", resume: false, replaceMissing: false, isolated };
    board.enqueue(ticket);
    return ticket;
  };
  const commit = (cwd: string, content: string) => {
    writeFileSync(join(cwd, "same"), content);
    git(cwd, "add", "same");
    git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "feature");
    return git(cwd, "rev-parse", "HEAD");
  };
  const init = () => { git(parent, "init", "-q", "-b", "main"); return commit(parent, "base"); };
  function verified() {
    const base = init();
    const { id } = add(true);
    board.take(id, "run");
    const w = checkout(board, "s", id, "run", false);
    const head = commit(w.path, "worker");
    board.finish("run", "completed", "ok");
    assert.throws(() => board.verify(id, "run", "test"), /review/);
    assert.match(review(board, "s", id), /\+worker/);
    board.verify(id, "run", "test");
    return { id, head, base, w };
  }
  return { board, parent, root, init, commit, add, verified };
}

test("overlap applies only within shared checkouts, also after restoring queued tickets", t => {
  const { board, root, add } = fixture(t);
  const a = add(false), b = add(false), c = add(true), d = add(true);
  board.take(a.id, "one");
  assert.match(board.blocked(b.id)!, /overlaps/);
  board.take(c.id, "two");
  const restored = new Board(root);
  assert.equal(restored.blocked(d.id), undefined);
  restored.take(d.id, "three");
  restored.finish("one", "completed", "done");
  assert.equal(restored.blocked(b.id), undefined);
  assert.throws(() => board.take(d.id, "stale"), /another pi/);
});

test("undeclared files block only shared checkouts", t => {
  const { board, add } = fixture(t);
  const shared = add(false, [], []), other = add(false), c = add(true, [], []), d = add(true, [], []);
  board.take(c.id, "one");
  board.take(shared.id, "two");
  assert.match(board.blocked(other.id)!, /declares no files/);
  assert.equal(board.blocked(d.id), undefined);
  board.take(d.id, "three");
});

test("capacity and cancellation allocate nothing, creation and launch failures consume one ticket each without fallback", async t => {
  const { board, root, init, add } = fixture(t);
  board.setPolicy({ limit: 1, paused: false });
  const a = add(true), b = add(true), c = add(true), d = add(false);
  let occupied = 1;
  const started: string[] = [];
  const scheduler = new Scheduler(board, root, {
    available: () => true, lookup: () => undefined, busy: () => false, live: () => [], occupied: () => occupied, profile: () => "ok",
    launch: async (ticket, _message, assignment, take) => {
      take();
      started.push(ticket.id);
      if (ticket.id === c.id) init();
      if (ticket.isolated) checkout(board, "s", ticket.id, assignment.runId, false);
      if (ticket.id === c.id) throw new Error("Rex unavailable");
      occupied++;
    },
  }, { disabled: () => undefined, allows: () => true, refresh() {}, warn: assert.fail, failed() {} });
  await scheduler.wake();
  assert.deepEqual(started, []);
  board.cancel(a.id);
  assert.ok(!readdirSync(root).some(name => name.startsWith("project.pi-")));
  occupied = 0;
  await scheduler.wake();
  assert.deepEqual(started, [b.id, c.id, d.id]);
  assert.equal(board.attempt(b.id)?.outcome, "launch failed");
  assert.equal(board.attempt(c.id)?.outcome, "launch failed");
  assert.ok(board.attempt(c.id)?.workspace);
  assert.equal(board.attempt(d.id)?.status, "running");
  assert.equal(board.queue.length, 0);
});

test("verified dependency stays blocked through interrupted integration; exact endpoint reconciles without replay", async t => {
  const { board, root, verified, add, parent } = fixture(t);
  const { id, w, head, base } = verified();
  const child = add(true, [id]);
  assert.match(board.blocked(child.id)!, /integration/);
  const plan = planIntegration(w, head);
  board.approve(id, board.attempt(id)!, plan);
  assert.throws(() => board.reopen(id, "retry"), /pending/);
  assert.equal(new Board(root).uncertain, id);
  integrate(w, plan); // simulate death between Git success and the board write
  const restored = new Board(root);
  assert.match(restored.blocked(child.id)!, /integration/);
  const answer = await workspaceCommand(restored, "s", `integrate ${id} ${head}`, () => {}, assert.fail);
  assert.match(answer, /Recovered/);
  assert.match(await workspaceCommand(restored, "s", `review ${id}`, () => {}, assert.fail), /Eligible for cleanup/);
  assert.equal(restored.blocked(child.id), undefined);
  git(parent, "switch", "--detach", base);
  assert.match(restored.blocked(child.id)!, /requires/);
  assert.throws(() => restored.take(child.id, "wrong-base"), /requires/);
  git(parent, "switch", "main");
  restored.take(child.id, "next");
  assert.equal(checkout(restored, "s", child.id, "next", false).base, head);
});

test("review compares actual snapshots independently of declarations and shows reversals hidden by a base diff", t => {
  const { board, verified, add, commit, parent } = fixture(t);
  const { id } = verified();
  commit(parent, "parent update");
  const job = add(true);
  board.take(job.id, "another");
  const w = checkout(board, "s", job.id, "another", false);
  commit(parent, "later");
  git(w.path, "merge", "--ff-only", "main");
  commit(w.path, "parent update");
  board.finish("another", "completed", "ok");
  assert.match(review(board, "s", job.id), /Fast-forward diff from current parent[^]*-later/);
  commit(w.path, "another");
  assert.ok(review(board, "s", job.id).includes(`${id} (reviewed changes)`));
});

test("a lost approval at the original endpoint expires, and an altered head cannot consume a dialog", async t => {
  const { board, verified, commit, parent } = fixture(t);
  const { id, w, head, base } = verified();
  const input = `integrate ${id} ${head}`;
  board.approve(id, board.attempt(id)!, planIntegration(w, head));
  assert.match(await workspaceCommand(board, "s", input, () => {}, assert.fail), /cleared/);
  assert.equal(board.uncertain, undefined);
  await assert.rejects(workspaceCommand(board, "other", input, () => {}, assert.fail), /session/);
  await assert.rejects(workspaceCommand(board, "s", input, () => {}, async () => {
    commit(w.path, "changed after dialog");
    return true;
  }), /reconcile/);
  assert.equal(git(parent, "rev-parse", "HEAD"), base);
  assert.ok(!board.attempt(id)?.integrated);
  await assert.rejects(workspaceCommand(board, "s", `cleanup ${id}`, () => {}, assert.fail), /Unintegrated/);
});

test("dirty corrections reuse the checkout; outdated dependencies require a fresh isolated owner", t => {
  const { board, init, add, parent, commit } = fixture(t);
  init();
  const shared = add(false);
  board.take(shared.id, "first");
  board.finish("first", "completed", "ok");
  board.verify(shared.id, "first", "check", true);
  const job = add(true, [shared.id]);
  board.take(job.id, "second");
  const original = checkout(board, "s", job.id, "second", false);
  writeFileSync(join(original.path, "work"), "pending");
  board.finish("second", "completed", "needs commit");
  const retry = { ...job, resume: true, reason: "commit changes" };
  board.enqueue(retry);
  board.take(job.id, "third");
  assert.deepEqual(checkout(board, "s", job.id, "third", true), original);
  board.permit(job.id, "third", original);
  assert.throws(() => board.permit(job.id, "second", original), /changed/);
  board.finish("third", "completed", "ok");
  board.reopen(shared.id, "new prerequisite");
  board.start(shared.id, shared.owner, shared.agent, "fourth", "fix");
  const advanced = commit(parent, "updated prerequisite");
  board.finish("fourth", "completed", "ok");
  board.verify(shared.id, "fourth", "tested", true);
  board.enqueue(retry);
  assert.match(board.blocked(job.id)!, /fresh isolated/);
  board.cancel(job.id);
  assert.throws(() => board.enqueue({ ...retry, isolated: false }), /workspace|shared/);
  board.enqueue({ ...job, replaceMissing: true, owner: "replacement", reason: "new base" });
  board.take(job.id, "fifth");
  const replacement = checkout(board, "s", job.id, "fifth", false);
  assert.equal(replacement.base, advanced);
  assert.notEqual(replacement.id, original.id);
  assert.ok(readdirSync(original.path).includes("work"));
});

test("shared prerequisites need a clean commit for isolated work but not for shared work", t => {
  const { board, parent, init, add } = fixture(t);
  init();
  const a = add(false);
  board.take(a.id, "run");
  board.finish("run", "completed", "report");
  writeFileSync(join(parent, "pending"), "local");
  assert.throws(() => board.verify(a.id, "run", "test", true), /uncommitted/);
  board.verify(a.id, "run", "test");
  assert.equal(board.blocked(add(false, [a.id]).id), undefined);
  assert.match(board.blocked(add(true, [a.id]).id)!, /checkpoint/);
});
