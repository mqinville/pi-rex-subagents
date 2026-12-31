/** Wait reasons, stall notices and bounded fairness of the director queue (#12), on a clock the tests control. */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board, type Ticket } from "../pi-extension/subagents/director/tasks.ts";
import { ContextChanged, Scheduler, type Clock, type Workers } from "../pi-extension/subagents/director/scheduler.ts";
import { git } from "../pi-extension/subagents/director/worktree.ts";
import { planIntegration, integrate } from "../pi-extension/subagents/director/integration.ts";
import { checkout, review } from "../pi-extension/subagents/director/workspaces.ts";

const MINUTE = 60_000;

class FakeClock implements Clock {
  time = 0;
  timers = new Set<{ at: number; fn: () => void }>();
  /** How often a timer ran: polling would show here. */
  fired = 0;
  now() { return this.time; }
  after(ms: number, fn: () => void) {
    const timer = { at: this.time + ms, fn };
    this.timers.add(timer);
    return () => { this.timers.delete(timer); };
  }
  advance(minutes: number) {
    const end = this.time + minutes * MINUTE;
    for (;;) {
      const next = [...this.timers].filter(t => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.timers.delete(next);
      this.time = Math.max(this.time, next.at);
      this.fired++;
      next.fn();
    }
    this.time = end;
  }
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "stalls-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const board = new Board(dir);
  const clock = new FakeClock();
  const live = new Map<string, string>();
  const launches: string[] = [];
  const warnings: string[] = [];
  const workers: Workers = {
    available: () => true, lookup: () => undefined, busy: owner => live.has(owner),
    live: () => [...live.keys()].map(name => ({ name, sessionFile: join(dir, name) })),
    occupied: () => live.size, profile: () => "same",
    launch: async (ticket, _, { runId }, commit) => {
      commit();
      live.set(ticket.owner, runId);
      launches.push(ticket.id);
    },
  };
  const state: { disabled?: string; connected: boolean; reason?: string } = { connected: true };
  const hooks = {
    disabled: () => state.disabled, connected: () => state.connected, disconnectedReason: () => state.reason,
    allows: () => true, refresh() {}, warn: (s: string) => { warnings.push(s); }, failed: (s: string) => { warnings.push(s); },
  };
  const scheduler = new Scheduler(board, dir, workers, hooks, clock);
  let jobs = 0;
  const create = (files = [`job${++jobs}`], depends: string[] = []) => board.create({ title: "job", checks: ["test"], files, depends });
  function queue(id: string, extra: Partial<Ticket> = {}) {
    board.enqueue({ id, owner: `w${id}`, agent: "worker", profile: "same", resume: false, replaceMissing: false, authorization: `auth-${id}`, ...extra });
    return id;
  }
  const add = (files?: string[], depends?: string[], extra?: Partial<Ticket>) => queue(create(files, depends), extra);
  async function finish(id: string, status = "completed") {
    const run = live.get(`w${id}`)!;
    live.delete(`w${id}`);
    assert.ok(board.finish(run, status, "result"));
    await scheduler.wake();
    return run;
  }
  const stalls = () => warnings.filter(w => w.startsWith("Queue stalled"));
  return { board, clock, live, launches, warnings, workers, state, hooks, scheduler, create, queue, add, finish, stalls };
}

test("the board says why each task waits and what to do, never 'can start' without a slot", async t => {
  const { board, scheduler, create, queue, add, finish, live, state } = fixture(t);
  const [a, b] = [add(), add(["src"])];
  const slots = add();
  const files = add(["src/x"]);
  const review = add(undefined, [a]);
  const unassigned = create();
  const deep = create(undefined, [unassigned]);
  const chain = add(undefined, [deep]);
  const behindQueued = add(undefined, [chain]);
  await scheduler.wake();
  assert.match(board.show(slots), /no free slot \(2\/2 in use: wT1, wT2\); next: wait for a worker to finish, answer or close/);
  assert.match(board.show(files), /T4 overlaps files of running T2: src\/x; next: wait for wT2 to finish T2/);
  assert.match(board.show(review), /unverified T1; next: wait for wT1 to finish T1/);
  assert.match(board.show(chain), /unverified T7; next: assign T6\n/, "the first step, not the direct dependency");
  assert.match(board.show(behindQueued), /unverified T8\n/, "a queued prerequisite explains itself");
  assert.doesNotMatch(board.show(), /can start/);

  await finish(a);
  assert.match(board.show(review), /next: review T1, then verify or correct it/);
  await finish(slots, "failed");
  live.set("wT4", "old pane");
  await finish(b);
  assert.match(board.show(files), /wT4's previous process is still open; next: wait for wT4 to exit/);
  board.reopen(await (async () => { board.verify(a, board.current(a)!.runId, "ok"); return a; })(), "wrong");
  assert.match(board.show(review), /next: correct T1/);

  scheduler.control("pause");
  const extra = add();
  assert.match(board.show(extra), /dispatch is paused: user hold; \/heswiredin resume/);
  scheduler.control("resume");
  state.connected = false;
  assert.match(board.show(extra), /disconnected; next: reconnect \(restored; use director_task show/);
  state.reason = "session branch changed; use /heswiredin reconnect";
  assert.match(board.show(extra), /next: reconnect \(session branch changed/);
  assert.match(scheduler.status(), /paused: session branch changed/);
  state.connected = true;
  assert.doesNotMatch(scheduler.status(), /branch changed/, "the reason only counts while disconnected");
  assert.match(board.show(extra), /can start/);
});

test("an unreviewed prerequisite is announced once, for all tasks behind it, and cleared by progress", async t => {
  const { board, clock, scheduler, add, finish, stalls, launches } = fixture(t);
  const a = add();
  const [b, c] = [add(undefined, [a]), add(undefined, [a])];
  await scheduler.wake();
  const run = await finish(a);
  clock.advance(9);
  await scheduler.wake();
  assert.deepEqual(stalls(), [], "waking doesn't announce early or restart the clock");
  clock.advance(1);
  assert.equal(stalls().length, 1);
  assert.match(stalls()[0], /T2, T3 waiting for 10m: .*unverified T1\. Next: review T1/);
  assert.match(scheduler.status(), /· 1 stalled$/);
  assert.match(scheduler.status(true), /Stalled: T2, T3 waiting for 10m/);

  const fired = clock.fired;
  for (let i = 0; i < 20; i++) { clock.advance(60); await scheduler.wake(); }
  assert.equal(stalls().length, 1, "never repeated");
  assert.equal(clock.fired, fired, "and nothing keeps running");
  assert.equal(clock.timers.size, 0);

  board.verify(a, run, "ok");
  await Promise.all([scheduler.wake(), scheduler.wake()]);
  assert.deepEqual(launches, [a, b, c], "recovery starts each task once");
  assert.doesNotMatch(scheduler.status(), /stalled/);
  clock.advance(60);
  assert.equal(stalls().length, 1);
});

test("the same task stalling again in a new run is announced again", async t => {
  const { clock, scheduler, add, queue, finish, stalls } = fixture(t);
  const a = add();
  add(undefined, [a]);
  await scheduler.wake();
  await finish(a);
  clock.advance(10);
  assert.equal(stalls().length, 1);
  queue(a, { reason: "fix it", resume: true });
  await scheduler.wake();
  await finish(a, "failed");
  clock.advance(9);
  assert.equal(stalls().length, 1, "a fresh clock");
  clock.advance(1);
  assert.equal(stalls().length, 2);
  assert.match(stalls()[1], /Next: correct T1/);
});

test("intentional holds are never stalls: clocks restart after them and old notices stay old", async t => {
  const { clock, scheduler, add, finish, stalls, warnings, state } = fixture(t);
  const a = add();
  add(undefined, [a]);
  await scheduler.wake();
  await finish(a);
  clock.advance(9);
  for (const [on, off] of [
    [() => scheduler.control("pause"), () => scheduler.control("resume")],
    [() => { state.disabled = "director off"; }, () => { state.disabled = undefined; }],
  ]) {
    on();
    await scheduler.wake();
    clock.advance(600);
    assert.deepEqual(stalls(), []);
    assert.equal(clock.timers.size, 0, "no timer while held");
    off();
    await scheduler.wake();
    clock.advance(9);
    assert.deepEqual(stalls(), []);
  }
  assert.equal(warnings.filter(w => w.includes("user hold")).length, 1);
  clock.advance(1);
  assert.equal(stalls().length, 1);
  scheduler.control("pause");
  await scheduler.wake();
  scheduler.control("resume");
  await scheduler.wake();
  clock.advance(600);
  assert.equal(stalls().length, 1, "holding and resuming doesn't repeat it");
});

test("switching the mode off without a wake doesn't let an armed timer announce anything", async t => {
  const { clock, scheduler, add, finish, stalls, state } = fixture(t);
  const a = add();
  add(undefined, [a]);
  await scheduler.wake();
  await finish(a);
  state.disabled = "director off";
  clock.advance(600);
  assert.deepEqual(stalls(), []);
});

test("busy slots get longer, and any run that ends restarts the clock", async t => {
  const { clock, scheduler, add, finish, stalls } = fixture(t);
  const [a, b] = [add(), add(), add(), add()];
  await scheduler.wake();
  clock.advance(29);
  await finish(a);
  clock.advance(29);
  assert.deepEqual(stalls(), []);
  clock.advance(1);
  assert.equal(stalls().length, 1);
  assert.match(stalls()[0], /T4 waiting for 30m: no free slot \(2\/2 in use/);
  await finish(b);
  assert.doesNotMatch(scheduler.status(), /stalled/);
});

test("disconnection and an uncertain integration are announced once; a failing notice is harmless", async t => {
  const { board, clock, scheduler, add, stalls, state, hooks } = fixture(t);
  add();
  state.connected = false;
  await scheduler.wake();
  clock.advance(100);
  assert.equal(stalls().length, 1);
  assert.match(stalls()[0], /Next: reconnect/);
  state.connected = true;
  Object.defineProperty(board, "uncertain", { get: () => "T9" });
  state.disabled = "Reconcile T9 with /heswiredin integrate before dispatch";
  const warn = hooks.warn;
  hooks.warn = s => { warn(s); throw new Error("stale context"); };
  await scheduler.wake();
  clock.advance(100);
  assert.equal(stalls().length, 2);
  assert.match(stalls()[1], /Next: reconcile T9/);
  assert.doesNotMatch(scheduler.status(), /stale context/);
});

test("a launch waiting for permission is explained and isn't a stall; stopping cancels the timer", async t => {
  const { board, clock, scheduler, add, finish, workers, stalls } = fixture(t);
  const a = add();
  await scheduler.wake();
  await finish(a);
  const [b, c, d] = [add(), add(), add(undefined, [a])];
  const start = workers.launch;
  const entered = Promise.withResolvers<void>();
  const permission = Promise.withResolvers<void>();
  workers.launch = async () => { entered.resolve(); await permission.promise; throw new ContextChanged(); };
  const drain = scheduler.wake();
  await entered.promise;
  assert.match(board.show(b), /being authorized and launched/);
  assert.match(board.show(c), /next after T2 is authorized and launched/);
  workers.launch = start;
  permission.resolve();
  await drain;
  assert.match(board.show(d), /review T1/);
  await scheduler.wake();
  assert.ok(clock.timers.size === 1);
  await scheduler.stop();
  assert.equal(clock.timers.size, 0);
  await scheduler.wake();
  clock.advance(600);
  assert.deepEqual(stalls(), []);
});

test("a whole-checkout task is passed by one set of slots at most, across a reload, then goes next", async t => {
  const { board, scheduler, add, finish, launches, live } = fixture(t);
  const first = add();
  const writer = add([]);
  const narrow = Array.from({ length: 8 }, () => add());
  await scheduler.wake();
  assert.deepEqual(launches, [first, narrow[0]]);
  await finish(first);
  assert.deepEqual(launches, [first, narrow[0], narrow[1]]);
  await finish(narrow[0]);
  assert.equal(launches.length, 3, "passed twice with two slots: the rest wait");
  assert.match(board.show(narrow[2]), /T5 waits behind T2, which needs the same files and was already passed 2 times/);
  assert.equal(new Board(join((board as any).path, "..")).queue[0].bypassed, 2);
  await finish(narrow[1]);
  assert.equal(launches.at(-1), writer);
  assert.equal(live.size, 1);
  await finish(writer);
  assert.deepEqual(launches.slice(-2), [narrow[2], narrow[3]], "then parallel again");
});

test("disjoint and isolated work keeps every slot while a passed task waits", async t => {
  const { board, scheduler, add, finish, launches, live } = fixture(t);
  const a = add(["src/a"]);
  const waiting = add(["src"]);
  const [b, c, d] = ["src/b", "src/c", "src/d"].map(f => add([f]));
  const others = [add(["docs"]), add([], [], { isolated: true }), add(["web"]), add(["api"])];
  await scheduler.wake();
  assert.deepEqual(launches, [a, b]);
  await finish(a);
  assert.deepEqual(launches, [a, b, c]);
  await finish(b);
  assert.equal(launches.at(-1), others[0], "conflicting T5 waits, disjoint work doesn't");
  await finish(others[0], "failed");
  assert.equal(launches.at(-1), others[1]);
  await finish(others[1], "failed");
  await finish(others[2], "failed");
  assert.equal(launches.at(-1), others[3]);
  assert.equal(live.size, 2, "no slot was idle");
  assert.equal(board.queue[0].bypassed, 2, "only conflicting work counts");
  await finish(c);
  assert.equal(launches.at(-1), waiting);
  assert.ok(board.queue.some(q => q.id === d));
});

test("being passed only counts while files are the only obstacle; prioritizing still wins", async t => {
  const { board, scheduler, add, finish, launches } = fixture(t);
  const a = add();
  const writer = add([], [a]);
  const narrow = Array.from({ length: 8 }, () => add());
  await scheduler.wake();
  await finish(a);
  for (const id of narrow.slice(0, 3)) await finish(id);
  assert.equal(board.queue[0].id, writer);
  assert.equal(board.queue[0].bypassed, undefined, "an unverified prerequisite holds nobody else up");
  board.verify(a, board.current(a)!.runId, "ok");
  await finish(narrow[3]);
  await finish(narrow[4]);
  await finish(narrow[5]);
  assert.equal(board.queue[0].bypassed, 2);
  assert.match(board.show(narrow[7]), /waits behind T2/);
  board.prioritize(narrow[7]);
  await scheduler.wake();
  assert.equal(launches.at(-1), narrow[7], "an explicit order overrides the reservation");
  assert.equal(board.queue[0].bypassed, 2);
});

test("a stream of later tasks that keep passing is one stall, not a new one per worker", async t => {
  const { clock, scheduler, add, finish, stalls } = fixture(t);
  scheduler.control("limit 4");
  const running = [add()];
  add([]);
  await scheduler.wake();
  for (let i = 0; i < 4; i++) {
    running.push(add());
    await scheduler.wake();
    clock.advance(8);
    await finish(running.shift()!);
  }
  assert.equal(stalls().length, 1);
  assert.match(stalls()[0], /T2 waiting for 30m: T2 can't share the checkout/);
});

test("shared dependencies are visited once, however many paths lead to them", async t => {
  const { board, scheduler, create, add } = fixture(t);
  const ids = [create(), create()];
  while (ids.length < 36) ids.push(create(undefined, ids.slice(-2)));
  const last = add(undefined, ids.slice(-2));
  const started = performance.now();
  await scheduler.wake();
  assert.match(board.show(last), /next: assign T1, or assign T2\n|next: assign T2, or assign T1\n/);
  assert.ok(performance.now() - started < 3000, "millions of paths would take far longer");
});

test("a passed task whose checkout isn't ready holds nobody back, until it is", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "stalls-git-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const parent = join(root, "project");
  mkdirSync(parent);
  const commit = (cwd: string, content: string) => {
    writeFileSync(join(cwd, "base"), content);
    git(cwd, "add", "base");
    git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", content);
  };
  git(parent, "init", "-q", "-b", "main");
  commit(parent, "base");
  const board = new Board(root, parent);
  const add = (files: string[], depends: string[] = [], isolated = false) => {
    const id = board.create({ title: "job", checks: ["test"], files, depends });
    board.enqueue({ id, owner: `w${id}`, agent: "worker", profile: "same", resume: false, replaceMissing: false, isolated });
    return id;
  };
  const dep = add(["base"], [], true);
  board.take(dep, "dep");
  const workspace = checkout(board, "s", dep, "dep", false)!;
  commit(workspace.path, "worker");
  board.finish("dep", "completed", "done");
  review(board, "s", dep);
  board.verify(dep, "dep", "ok");
  const plan = planIntegration(workspace, board.attempt(dep)!.reviewed!);
  board.approve(dep, board.attempt(dep)!, plan);
  integrate(workspace, plan);
  board.integrationResult(dep, board.attempt(dep)!);

  const first = add(["first"]);
  board.take(first, "first");
  const writer = add([], [dep]);
  const [a, b, c, d] = ["a", "b", "c", "d"].map(f => add([f]));
  const passed = () => board.queue.find(q => q.id === writer)?.bypassed;
  const dirt = join(parent, "dirt");

  writeFileSync(dirt, "");
  board.take(a, "a");
  assert.equal(passed(), undefined, "passing doesn't count while the checkout is dirty");
  rmSync(dirt);
  board.take(b, "b");
  board.take(c, "c");
  assert.equal(passed(), 2);
  assert.match(board.blocked(d)!, /waits behind/);
  await null; // the answer is kept for one synchronous pass
  writeFileSync(dirt, "");
  assert.equal(board.blocked(d), undefined, "disjoint work goes on: the writer couldn't start anyway");
  await null;
  rmSync(dirt);
  assert.match(board.blocked(d)!, /waits behind/);

  const more = Array.from({ length: 40 }, (_, i) => add([`more${i}`]));
  const started = performance.now();
  for (const id of more) assert.match(board.blocked(id)!, /waits behind/);
  assert.ok(performance.now() - started < 2500, "one Git check for the whole pass, not one per task");
});
