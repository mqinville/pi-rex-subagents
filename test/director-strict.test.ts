import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../pi-extension/subagents/director/tasks.ts";
import { Scheduler } from "../pi-extension/subagents/director/scheduler.ts";
import { fingerprint, type Evidence, type Verification } from "../pi-extension/subagents/director/strict.ts";
import { readReport, readReview, reviewInstructions, type Report, type ReviewReport } from "../pi-extension/subagents/director/reports.ts";
import { git } from "../pi-extension/subagents/director/worktree.ts";
import { checkout, review } from "../pi-extension/subagents/director/workspaces.ts";

const CHECKS = ["add(2, 2) returns 4", "tests pass"];
const fence = (value: unknown) => `Done.\n\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
const report = (taskId: string, extra: Partial<Report> = {}): Report =>
  ({ taskId, summary: "Implemented add", paths: ["add.js"], checks: ["npm test: all pass"], blockers: [], ...extra });

/** A project with one commit, and a board outside it. */
function fixture(t: TestContext, policy?: Verification) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-strict-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, "project");
  mkdirSync(project);
  const write = (name: string, content: string, cwd = project) => writeFileSync(join(cwd, name), content);
  const commit = (cwd = project) => {
    git(cwd, "add", "-A");
    git(cwd, "-c", "user.name=T", "-c", "user.email=t@example.org", "commit", "-qm", "work");
    return git(cwd, "rev-parse", "HEAD");
  };
  git(project, "init", "-q", "-b", "main");
  write(".gitignore", "ignored\n");
  write("add.js", "base");
  commit();
  const w = {
    root, project, write, commit,
    file: join(root, "director-tasks.json"),
    board: new Board(root, project),
    reload: () => (w.board = new Board(root, project)),
    /** Create and run a shared task to the point of review. */
    finished: (extra: Partial<Report> | null = {}, depends: string[] = []) => {
      const id = w.board.create({ title: "add", checks: CHECKS, files: ["add.js"], depends });
      w.board.start(id, `worker${id}`, "worker", `run${id}`);
      w.board.finish(`run${id}`, "completed", "done", extra ? report(id, extra) : undefined, extra ? undefined : "missing");
      return id;
    },
    revision: (id: string) => (w.board.snapshot(id), w.board.attempt(id)!.snapshot!),
    refused: (id: string, run: string, evidence: Evidence | undefined, reason: RegExp) => {
      const before = readFileSync(w.file, "utf8");
      assert.throws(() => w.board.verify(id, run, "ok", false, evidence), reason);
      assert.equal(readFileSync(w.file, "utf8"), before, "a refusal changes nothing");
    },
  };
  if (policy) w.board.setPolicy({ ...w.board.policy, verification: policy });
  return w;
}

const seen = (revision: string, extra: Evidence["observations"] = []): Evidence => ({
  revision,
  observations: [
    { check: CHECKS[0], result: "pass", observed: "read add.js: returns a + b" },
    { check: CHECKS[1], result: "pass", observed: "worker tester ran npm test: 3 of 3 passed" },
    ...extra,
  ],
});
const reviewed = (taskId: string, runId: string, revision: string, extra: Partial<ReviewReport> = {}) =>
  fence({ taskId, runId, revision, checks: CHECKS.map((check) => ({ check, result: "pass", observed: "ran it" })), blockers: [], ...extra });

test("without a policy nothing changes: no report needed, no new fields, old boards load", t => {
  const w = fixture(t);
  const id = w.finished(null);
  w.board.verify(id, "runT1", "looked at it");
  assert.equal(w.board.recordReview("r", "Rita", "completed", reviewed(id, "runT1", "a".repeat(40))), undefined);
  const saved = readFileSync(w.file, "utf8");
  assert.doesNotMatch(saved, /"(strict|snapshot|reviews|verification)"/);
  assert.equal(w.reload().attempt(id)?.status, "verified");
  assert.throws(() => w.board.checklist(id), /off; only the user/);
});

test("only the user's command sets the policy; it survives reload, pause and limits, and names earlier verifications", t => {
  const w = fixture(t);
  const id = w.finished(null);
  w.board.verify(id, "runT1", "looked at it");
  const scheduler = (board: Board) => new Scheduler(board, w.root, {
    available: () => true, lookup: () => undefined, busy: () => false, live: () => [], occupied: () => 0, profile: () => "", launch: assert.fail,
  }, { disabled: () => undefined, allows: () => true, refresh() {}, warn() {}, failed() {} });
  const s = scheduler(w.board);
  assert.doesNotMatch(s.status(), /strict/);
  assert.match(s.control("strict on"), /strict verification[^]*earlier without it: T1/);
  assert.match(s.control("strict review"), /strict verification \+ review/);
  for (const input of ["pause", "resume", "limit 3", "budget 5"]) s.control(input);
  assert.throws(() => s.control("strict maybe"), /on\|review\|off/);
  w.reload();
  assert.equal(w.board.policy.verification, "review");
  assert.match(scheduler(w.board).status(), /\+ review/);
  assert.match(w.board.show(), /verified without strict evidence/);
  scheduler(w.board).control("strict off");
  assert.equal(w.reload().policy.verification, undefined);

  const board = JSON.parse(readFileSync(w.file, "utf8"));
  board.policy.verification = "lenient";
  writeFileSync(w.file, JSON.stringify(board));
  assert.throws(() => w.reload(), /corrupt/);
});

test("refuses a report that is missing, malformed, blocked or without checks, whatever the director says", t => {
  const w = fixture(t, "strict");
  const cases: [string, RegExp][] = [
    ["All done!", /report is missing: the response does not end/],
    [fence("x").replace('"x"', "{oops"), /malformed: not valid JSON/],
    [fence({ ...report("T3"), checks: "npm test" }), /malformed: paths, checks and blockers/],
    [fence(report("T99")), /malformed: taskId names another task/],
    [fence(report("T5", { blockers: ["needs a key"] })), /reported a blocker: needs a key/],
    [fence(report("T6", { checks: [] })), /reported no checks/],
  ];
  for (const [i, [text, reason]] of cases.entries()) {
    const id = w.board.create({ title: "add", checks: CHECKS, files: ["add.js"] });
    const run = `r${i}`;
    w.board.start(id, `w${i}`, "worker", run);
    const read = readReport(id, text);
    if (typeof read === "string") w.board.finish(run, "completed", text, undefined, read);
    else w.board.finish(run, "completed", text, read);
    const revision = w.revision(id);
    assert.match(w.board.checklist(id), reason);
    w.refused(id, run, seen(revision), reason);
  }
});

test("needs one passing observation per check, distinct from the worker's claims", t => {
  const w = fixture(t, "strict");
  const id = w.finished();
  w.refused(id, "runT1", undefined, /no revision was reviewed/);
  const revision = w.revision(id);
  const with_ = (observations: any[]) => ({ revision, observations });
  const [one, two] = seen(revision).observations;
  w.refused(id, "runT1", undefined, /about no revision[^]*nothing observed for check "add/);
  w.refused(id, "runT1", with_([one]), /nothing observed for check "tests pass"[^]*use correct/);
  w.refused(id, "runT1", with_([one, two, { ...two, check: "lint" }]), /"lint" is not an acceptance check/);
  w.refused(id, "runT1", with_([one, two, { ...two, result: "fail" }]), /given 2 times[^]*failed/);
  w.refused(id, "runT1", with_([one, { ...two, observed: " NPM test:  all pass" }]), /repeats the worker's claim/);
  w.refused(id, "runT1", with_([one, { ...two, observed: "tests pass" }]), /repeats/);
  w.refused(id, "runT1", with_([one, { ...two, observed: " " }]), /what was observed/);
  w.refused(id, "runT1", with_([one, { ...two, result: "probably" }]), /"pass" or "fail"/);
  w.refused(id, "runT1", with_([one, { ...two, observed: "x".repeat(2001) }]), /over 2000/);
  assert.throws(() => w.board.verify(id, "runT1", " ", false, seen(revision)), /Evidence/);
  w.board.verify(id, "runT1", "checked", false, seen(revision));
  assert.match(w.reload().show(id), /Reported checks:\n- npm test: all pass[^]*Observed by the director at shared-[^]*\[pass\] tests pass: worker tester ran/);
});

test("a plausible wrong result stays blocked, is corrected, and only then unblocks its dependent, also across reloads", t => {
  const w = fixture(t, "strict");
  w.write("add.js", "return 4"); // passes the one test the worker ran
  const id = w.finished();
  const next = w.board.create({ title: "use add", checks: ["works"], files: ["use.js"], depends: [id] });
  const first = w.revision(id);
  const wrong = seen(first).observations.map((o, i) => i ? o : { ...o, result: "fail" as const, observed: "add(1, 1) also returns 4" });
  w.reload();
  w.refused(id, "runT1", { revision: first, observations: wrong }, /failed: add\(1, 1\) also returns 4/);
  assert.match(w.board.blocked(next)!, /unverified T1/);
  assert.throws(() => w.board.start(next, "N", "worker", "n"), /unverified T1/);

  w.board.start(id, "workerT1", "worker", "again", "add(1, 1) returns 4");
  w.write("add.js", "return a + b");
  w.board.finish("again", "completed", "fixed", report(id));
  w.reload();
  // Evidence about the rejected run or its files can't be carried over.
  w.refused(id, "runT1", seen(first), /not the latest attempt/);
  w.refused(id, "again", seen(first), /no revision was reviewed/);
  const second = w.revision(id);
  assert.notEqual(second, first);
  w.refused(id, "again", seen(first), /check again at that revision/);
  w.reload();
  w.board.verify(id, "again", "checked", false, seen(second));
  w.reload().start(next, "N", "worker", "n");
});

test("any later change in the shared checkout makes the evidence stale; ignored files don't", t => {
  const w = fixture(t, "strict");
  const id = w.finished();
  const revision = w.revision(id);
  const stale = () => w.refused(id, "runT1", seen(revision), /shared checkout changed/);
  w.write("other.js", "untracked");
  stale();
  rmSync(join(w.project, "other.js"));
  chmodSync(join(w.project, "add.js"), 0o755);
  stale();
  chmodSync(join(w.project, "add.js"), 0o644);
  rmSync(join(w.project, "add.js"));
  stale();
  symlinkSync("elsewhere", join(w.project, "add.js"));
  stale();
  rmSync(join(w.project, "add.js"));
  w.write("add.js", "base");
  // Hidden from git status, but not from the fingerprint.
  git(w.project, "update-index", "--assume-unchanged", "add.js");
  w.write("add.js", "hidden");
  stale();
  w.write("add.js", "base");
  w.write("ignored", "build output");
  w.board.verify(id, "runT1", "checked", false, seen(revision));
});

test("shared work waits for other shared runs, not for isolated ones", t => {
  const w = fixture(t, "strict");
  const id = w.finished();
  const revision = w.revision(id);
  const other = w.board.create({ title: "other", checks: ["x"], files: ["other.js"] });
  const alone = w.board.create({ title: "alone", checks: ["x"] });
  w.board.enqueue({ id: alone, owner: "I", agent: "worker", profile: "p", replaceMissing: false, resume: false, isolated: true });
  w.board.take(alone, "iso");
  w.board.start(other, "O", "worker", "o");
  assert.throws(() => w.board.snapshot(id), /waits until T2 \(O\)/);
  w.refused(id, "runT1", seen(revision), /waits until T2/);
  w.board.finish("o", "failed", "");
  w.board.verify(id, "runT1", "checked", false, seen(revision));
});

test("a fingerprint needs Git and refuses what it can't see into", t => {
  const w = fixture(t);
  assert.throws(() => fingerprint(w.root), /needs a Git checkout/);
  mkdirSync(join(w.project, "sub"));
  assert.equal(fingerprint(join(w.project, "sub")), fingerprint(w.project), "always the whole checkout");
  const before = fingerprint(w.project);
  w.write("add.js", "new");
  const changed = fingerprint(w.project);
  w.commit();
  assert.notEqual(changed, before);
  assert.notEqual(fingerprint(w.project), changed, "HEAD is part of it");
  const nested = join(w.project, "nested");
  mkdirSync(nested);
  git(nested, "init", "-q");
  w.write("x", "x", nested);
  w.commit(nested);
  assert.throws(() => fingerprint(w.project), /nested/);
});

test("an isolated run is tied to its commit; strict verification integrates nothing", t => {
  const w = fixture(t, "strict");
  const base = git(w.project, "rev-parse", "HEAD");
  const add = (depends: string[] = []) => {
    const id = w.board.create({ title: "add", checks: CHECKS, depends });
    w.board.enqueue({ id, owner: `o${id}`, agent: "worker", profile: "p", replaceMissing: false, resume: false, isolated: true });
    return id;
  };
  const id = add();
  const next = add([id]);
  w.board.take(id, "run");
  const space = checkout(w.board, "s", id, "run", false);
  w.write("add.js", "one", space.path);
  const first = w.commit(space.path);
  w.board.finish("run", "completed", "done", report(id));
  assert.throws(() => w.board.checklist(id), /clean, committed workspace/);
  assert.throws(() => w.board.snapshot(id), /commit is the revision/);
  review(w.board, "s", id);
  assert.match(w.board.checklist(id), new RegExp(`revision: ${first}`));
  w.write("add.js", "two", space.path);
  const second = w.commit(space.path);
  w.refused(id, "run", seen(first), /changed; review again/);
  review(w.board, "s", id);
  w.refused(id, "run", seen(first), new RegExp(`${second} was reviewed last`));
  w.board.verify(id, "run", "checked", false, seen(second));
  w.reload();
  assert.equal(w.board.attempt(id)?.approval, undefined);
  assert.equal(w.board.attempt(id)?.integrated, undefined);
  assert.equal(git(w.project, "rev-parse", "HEAD"), base);
  assert.match(w.board.blocked(next)!, /awaits integration of T1/);
});

test("an independent review counts only from an outsider's own result, for this run and revision", t => {
  const w = fixture(t, "review");
  const id = w.finished();
  const revision = w.revision(id);
  const record = (run: string, by: string, text: string, status = "completed") => w.board.recordReview(run, by, status, text);
  w.refused(id, "runT1", seen(revision), /no independent review/);
  assert.match(w.board.reviewerBrief(id), new RegExp(`${revision}[^]*runT1`));

  assert.equal(record("a", "Rita", "I found nothing wrong"), undefined);
  assert.match(record("b", "workerT1", reviewed(id, "runT1", revision))!, /not recorded: workerT1 worked on T1/);
  assert.match(record("c", "Rita", reviewed(id, "old", revision))!, /not recorded: it is about run old/);
  assert.match(record("d", "Rita", reviewed(id, "runT1", `shared-${"0".repeat(64)}`))!, /another revision/);
  assert.match(record("e", "Rita", reviewed(id, "runT1", revision), "failed")!, /ended as failed/);
  assert.match(record("f", "Rita", reviewed("T9", "runT1", revision))!, /names no task/);
  assert.match(record("g", "Rita", reviewed(id, "runT1", revision, { checks: [{ check: "x" }] as any }))!, /not recorded: every check/);
  w.refused(id, "runT1", seen(revision), /no independent review/);

  const failing = reviewed(id, "runT1", revision, { blockers: ["add(-1, 1) throws"] });
  assert.match(record("h", "Rita", failing)!, /recorded[^]*does not pass: blocker: add\(-1, 1\) throws/);
  assert.match(record("i", "Sam", reviewed(id, "runT1", revision))!, /passes/);
  // Another reviewer's approval doesn't outvote the objection, even if reviews become optional.
  w.refused(id, "runT1", seen(revision), /review by Rita does not pass/);
  w.board.setPolicy({ ...w.board.policy, verification: "strict" });
  w.refused(id, "runT1", seen(revision), /review by Rita does not pass/);
  w.board.setPolicy({ ...w.board.policy, verification: "review" });
  record("j", "Rita", reviewed(id, "runT1", revision, { checks: [{ check: CHECKS[0], result: "pass", observed: "ran it" }] }));
  w.refused(id, "runT1", seen(revision), /Rita does not pass: nothing observed/);

  record("k", "Rita", reviewed(id, "runT1", revision));
  w.reload();
  assert.match(record("k", "Rita", reviewed(id, "runT1", revision))!, /passes/);
  assert.equal(w.board.attempt(id)?.reviews?.length, 4, "a repeated delivery is not recorded twice");

  w.write("add.js", "changed");
  const later = w.revision(id);
  w.refused(id, "runT1", seen(later), /no independent review/);
  w.write("add.js", "base");
  w.board.verify(id, "runT1", "checked", false, seen(w.revision(id)));
  assert.match(record("l", "Sam", reviewed(id, "runT1", revision))!, /is verified, not awaiting review/);
  assert.equal(w.reload().attempt(id)?.status, "verified");
});

test("a saved strict verification that its evidence doesn't back is rejected on load", t => {
  const w = fixture(t, "review");
  const id = w.finished();
  const revision = w.revision(id);
  w.board.recordReview("r", "Rita", "completed", reviewed(id, "runT1", revision));
  w.board.verify(id, "runT1", "checked", false, seen(revision));
  const good = readFileSync(w.file, "utf8");
  for (const edit of [
    (a: any) => delete a.report,
    (a: any) => a.report.blockers.push("x"),
    (a: any) => (a.snapshot = `shared-${"0".repeat(64)}`),
    (a: any) => (a.strict.observations[0].result = "fail"),
    (a: any) => a.strict.observations.pop(),
    (a: any) => delete a.reviews,
    (a: any) => (a.strict = {}),
  ]) {
    const board = JSON.parse(good);
    edit(board.tasks[0].attempts[0]);
    writeFileSync(w.file, JSON.stringify(board));
    assert.throws(() => w.reload(), /corrupt/, String(edit));
  }
  writeFileSync(w.file, good);
  w.reload().reopen(id, "missed a case");
  assert.equal(w.reload().attempt(id)?.status, "needs correction");
});

test("the reviewer's example can be read back and does not pass as it is", () => {
  const text = reviewInstructions("T1", "run", "a".repeat(40), CHECKS);
  const read = readReview(text.slice(0, text.lastIndexOf("```") + 3));
  assert.ok(typeof read === "object");
  assert.deepEqual(read.checks.map((c) => [c.check, c.result]), CHECKS.map((c) => [c, "fail"]));
});
