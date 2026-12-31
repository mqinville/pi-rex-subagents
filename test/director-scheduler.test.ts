import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { buildLaunchScript } from "../pi-extension/subagents/index.ts";
import { readSessionState, sessionStatePath } from "../pi-extension/subagents/state.ts";
import { Board, type Ticket } from "../pi-extension/subagents/director/tasks.ts";
import { Scheduler, type Workers } from "../pi-extension/subagents/director/scheduler.ts";
import { registerDirector } from "../pi-extension/subagents/director/index.ts";

function scratch(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "schedule-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(t: TestContext) {
  const dir = scratch(t);
  const board = new Board(dir);
  const live = new Map<string, string>();
  const launches: string[] = [];
  const warnings: string[] = [];
  const workers: Workers = {
    available: () => true, lookup: () => undefined, busy: owner => live.has(owner),
    live: () => [...live.keys()].map(name => ({ name, sessionFile: join(dir, name) })),
    occupied: () => live.size, profile: () => "same",
    launch: async (ticket, _, { runId }, commit) => {
      commit();
      assert.ok(!live.has(ticket.owner));
      live.set(ticket.owner, runId);
      launches.push(ticket.id);
    },
  };
  const hooks = { disabled: (): string | undefined => undefined, allows: () => true, refresh() {},
    warn: (s: string) => warnings.push(s), failed: (s: string) => warnings.push(s) };
  const scheduler = new Scheduler(board, dir, workers, hooks);
  let jobs = 0;
  function add(depends: string[] = [], files = [`job${++jobs}`]) {
    const id = board.create({ title: "job", checks: ["test"], depends, files });
    const ticket: Ticket = { id, owner: id, agent: "worker", profile: "same", resume: false, replaceMissing: false };
    board.enqueue(ticket);
    return id;
  }
  function finish(id: string, status = "completed") {
    const run = live.get(id)!;
    live.delete(id);
    assert.ok(board.finish(run, status, "result"));
    return run;
  }
  return { scheduler, dir, board, workers, hooks, live, add, finish, launches, warnings };
}

test("one drain survives concurrent wakes, reservations, simultaneous completions and stale receipts", async t => {
  const { scheduler, workers, add, finish, live, board, launches } = fixture(t);
  const ids = Array.from({ length: 6 }, () => add());
  const pending = Promise.withResolvers<void>();
  const start = workers.launch;
  workers.launch = async (...args) => { await start(...args); await pending.promise; };
  const drain = scheduler.wake();
  await Promise.resolve();
  assert.equal(scheduler.wake(), drain);
  assert.equal(live.size, 1);
  pending.resolve();
  await drain;
  assert.deepEqual(launches, ids.slice(0, 2));
  assert.match(scheduler.gate()!, /no free slots/);
  const run = finish(ids[0], "failed");
  const first = scheduler.wake();
  finish(ids[1], "cancelled");
  assert.equal(board.finish(run, "completed", "stale"), false);
  await Promise.all([first, scheduler.wake(), scheduler.wake()]);
  assert.deepEqual(launches, ids.slice(0, 4));
  assert.equal(live.size, 2);
  assert.deepEqual(board.queue.map(q => q.id), ids.slice(4));
});

test("verification, reopening and overlap are re-evaluated, not cached as ready", async t => {
  const { scheduler, add, finish, board, launches } = fixture(t);
  const a = add();
  const b = add([a], ["dir"]);
  const c = add([], ["dir/test"]);
  await scheduler.wake();
  const run = finish(a);
  await scheduler.wake();
  assert.match(board.blocked(b)!, /unverified/);
  board.verify(a, run, "checked");
  await scheduler.wake();
  assert.match(board.blocked(b)!, /overlaps/);
  board.reopen(a, "wrong");
  finish(c);
  await scheduler.wake();
  assert.deepEqual(launches, [a, c]);
  board.enqueue({ id: a, owner: a, agent: "worker", reason: "fix", resume: true, replaceMissing: false, profile: "same" });
  await scheduler.wake();
  board.verify(a, finish(a), "fixed");
  await scheduler.wake();
  assert.deepEqual(launches, [a, c, a, b]);
});

test("shared tasks without files run one at a time, in queue order", async t => {
  const { scheduler, add, finish, launches } = fixture(t);
  const [a, b, c, d] = [add([], []), add([], []), add(), add()];
  await scheduler.wake();
  assert.deepEqual(launches, [a]);
  finish(a);
  await scheduler.wake();
  assert.deepEqual(launches, [a, b]);
  finish(b);
  await scheduler.wake();
  assert.deepEqual(launches, [a, b, c, d]);
});

test("a parked worker holds its slot; a launch rejection frees the next slot", async t => {
  const { scheduler, add, workers, live, warnings, launches, board } = fixture(t);
  live.set("question", "parked");
  const [a, b, c] = [add(), add(), add()];
  const start = workers.launch;
  workers.launch = async (...args) => {
    if (args[0].id === a) throw new Error("provider offline");
    await start(...args);
  };
  await scheduler.wake();
  assert.match(warnings[0], /provider offline/);
  assert.match(board.show(a), /launch failed/);
  assert.deepEqual(launches, [b]);
  live.delete("question");
  await scheduler.wake();
  assert.deepEqual(launches, [b, c]);
});

test("shutdown drains only the already committed launch; startup accounts for reattached workers", async t => {
  const { scheduler, add, workers, hooks, dir, launches, finish } = fixture(t);
  const [a, b, c] = [add(), add(), add()];
  const pending = Promise.withResolvers<void>();
  const start = workers.launch;
  workers.launch = async (...args) => { await start(...args); await pending.promise; };
  void scheduler.wake();
  await Promise.resolve();
  const stopping = scheduler.stop();
  pending.resolve();
  await stopping;
  assert.deepEqual(launches, [a]);
  hooks.disabled = () => "director off";
  const board = new Board(dir);
  const fresh = new Scheduler(board, dir, workers, hooks);
  await fresh.wake();
  assert.deepEqual(launches, [a]);
  hooks.disabled = () => undefined;
  await Promise.all([fresh.wake(), scheduler.wake()]);
  assert.deepEqual(launches, [a, b]);
  fresh.control(`cancel ${c}`);
  await fresh.wake();
  assert.equal(new Board(dir).queue.length, 0);
});

test("shutdown detaches a pending permission dialog; its late approval cannot consume the ticket", async t => {
  const { workers, scheduler, dir, add, launches } = fixture(t);
  const id = add();
  const permission = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const start = workers.launch;
  workers.launch = async (...args) => { entered.resolve(); await permission.promise; await start(...args); };
  const drain = scheduler.wake();
  await entered.promise;
  await scheduler.stop();
  permission.resolve();
  await drain;
  assert.deepEqual(launches, []);
  assert.equal(new Board(dir).queue[0].id, id);
});

test("a permission prompt cannot bypass a later cancellation or profile change", async t => {
  const { workers, scheduler, board, add, launches } = fixture(t);
  const first = add();
  const second = add();
  const permission = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const start = workers.launch;
  workers.launch = async (...args) => { entered.resolve(); await permission.promise; await start(...args); };
  const drain = scheduler.wake();
  await entered.promise;
  board.cancel(first);
  workers.profile = () => "new toolset";
  permission.resolve();
  await drain;
  assert.deepEqual(launches, []);
  assert.match(scheduler.status(), /cancel and reauthorize/);
  board.cancel(second);
  await scheduler.wake();
  assert.equal(scheduler.gate(), undefined);
});

test("late permission cannot claim a replacement, even an otherwise identical ticket", async t => {
  const { workers, scheduler, board, add, launches } = fixture(t);
  const id = add();
  const original = board.queue[0];
  const replacement = { ...original, authorization: "new" };
  const acknowledgements: Ticket[] = [];
  const start = workers.launch;
  workers.launch = async (...args) => {
    acknowledgements.push(args[0]);
    if (acknowledgements.length === 1) {
      board.cancel(id);
      board.enqueue(replacement);
      assert.throws(() => board.take(id, "stale", original), /authorization changed/);
    }
    await start(...args);
  };
  await scheduler.wake();
  assert.deepEqual(acknowledgements, [original, replacement]);
  assert.deepEqual(launches, [id]);
});

test("unknown cost and threshold block new assignments and ad hoc starts, even after restart", async t => {
  const { scheduler, dir, board, add, launches, workers, hooks } = fixture(t);
  const file = join(dir, "session.jsonl");
  writeFileSync(join(dir, "subagent-registry.json"), JSON.stringify({ paid: { sessionFile: file } }));
  const price = (total: number) => writeFileSync(file, `{"type":"session"}\n${JSON.stringify({ type: "usage", usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: { total } } })}\n`);
  price(0);
  const a = add();
  scheduler.control("budget 0.5");
  await scheduler.wake();
  assert.match(scheduler.gate()!, /unknown/);
  price(0.5);
  const fresh = new Scheduler(new Board(dir), dir, workers, hooks);
  await fresh.wake();
  assert.match(fresh.gate()!, /reached/);
  assert.deepEqual(launches, []);
  fresh.control("pause");
  fresh.control("budget off");
  await fresh.wake();
  assert.match(fresh.gate()!, /user hold/);
  fresh.control("resume");
  await fresh.wake();
  assert.deepEqual(launches, [a]);
});

test("permission checks run at dispatch; raw worker calls share the gate only while on", async t => {
  const { dir, workers, live } = fixture(t);
  const callbacks: Record<string, Function[]> = {};
  let active = ["subagent"];
  let tool: any, command: any;
  const pi = {
    on: (event: string, fn: Function) => (callbacks[event] ??= []).push(fn),
    getActiveTools: () => active, setActiveTools: (tools: string[]) => { active = tools; },
    getAllTools: () => ["subagent", "director_task"].map(name => ({ name })),
    registerTool: (def: any) => { tool = def; }, registerCommand: (_: string, def: any) => { command = def; }, appendEntry() {}, sendMessage() {},
  };
  const ctx: any = { isIdle: () => true, hasPendingMessages: () => false, ui: { notify() {}, setStatus() {} },
    sessionManager: { getSessionId: () => "parent", getEntries: () => [], getBranch: () => [] } };
  const director = registerDirector(pi as any, { ...workers, directory: () => dir });
  for (const fn of callbacks.session_start) fn({}, ctx);
  director.recover(ctx, [], false);
  await command.handler("on", ctx);
  await command.handler("limit 1", ctx);
  live.set("parked", "live");
  assert.throws(() => director.claim("raw"), /no free slots/);
  let permission = "allow";
  ctx.executeTool = (name: string, args: any) => {
    if (permission === "deny") return { isError: true, result: { content: [{ type: "text", text: "denied" }] } };
    const assignment = director.scheduled("call/1", name, permission === "mutate" ? { ...args, agent: "other" } : args)!;
    live.set(args.name, assignment.runId);
    return { result: { details: { id: assignment.runId } } };
  };
  const execute = (p: object) => tool.execute("call", p, undefined, undefined, ctx);
  await execute({ action: "create", title: "work", checks: ["check"], files: ["work"] });
  const params = { action: "assign", id: "T1", agent: "worker", owner: "new" };
  await execute(params);
  permission = "deny";
  live.clear();
  director.wake();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(new Board(dir).show("T1"), /launch failed[\s\S]*denied/);
  permission = "mutate";
  await execute({ ...params, text: "try again" });
  assert.match(new Board(dir).show("T1"), /changed during authorization/);
  assert.equal(live.size, 0);
  permission = "allow";
  live.set("parked", "live");
  await execute({ ...params, text: "authorized" });
  assert.equal(new Board(dir).queue.length, 1);
  await command.handler("off", ctx);
  assert.equal(director.claim("raw"), undefined);
  live.clear();
  director.wake();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(live.size, 0);
  live.set("parked", "live");
  await command.handler("on", ctx);
  live.clear();
  ctx.sessionManager.getBranch = () => [{ type: "custom", customType: "heswiredin-mode", data: { active: true, sessionId: "parent", tools: ["subagent"] } }];
  for (const fn of callbacks.session_tree) fn({}, ctx);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(live.size, 0, "branch navigation must disconnect the executor");
  await execute({ action: "show" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(live.size, 1);

  // Abort the parent tool before session_shutdown, while the permission
  // extension is still waiting for its own shutdown handler.
  live.clear();
  await execute({ action: "create", title: "second", checks: ["check"], files: ["second"] });
  const abort = new AbortController();
  const entered = Promise.withResolvers<void>();
  const dialog = Promise.withResolvers<void>();
  ctx.executeTool = async (name: string, args: any) => {
    entered.resolve();
    await dialog.promise;
    return director.scheduled("last/1", name, args);
  };
  const result = tool.execute("last", { ...params, id: "T2", owner: "later" }, abort.signal, undefined, ctx);
  await entered.promise;
  abort.abort();
  await assert.rejects(result, /abort/i);
  for (const fn of callbacks.session_shutdown) await fn({}, ctx);
  dialog.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(new Board(dir).queue[0].id, "T2");
});

test("denies duplicate queued names, missing registry after restart and exact decimal thresholds", async t => {
  const { scheduler, dir, board, add, launches, workers, hooks } = fixture(t);
  const a = add();
  const b = board.create({ title: "job", checks: ["test"] });
  assert.throws(() => board.enqueue({ ...board.queue[0], id: b }), /reserved/);
  const file = join(dir, "session.jsonl");
  const registry = join(dir, "subagent-registry.json");
  writeFileSync(registry, JSON.stringify({ [a]: { sessionFile: file } }));
  writeFileSync(file, `{"type":"session"}\n` + (JSON.stringify({ type: "usage", usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cost: { total: 0.1 } } }) + "\n").repeat(10));
  scheduler.control("budget 1");
  await scheduler.wake();
  assert.match(scheduler.gate()!, /reached/);
  assert.deepEqual(launches, []);
  board.take(a, "run");
  board.finish("run", "completed", "done");
  rmSync(registry);
  const fresh = new Scheduler(new Board(dir), dir, workers, hooks);
  assert.match(fresh.gate()!, /unknown/);
  assert.match(fresh.status(true), /missing prior sessions/);
});

test("rejects ambiguous persisted worker identities before restoring capacity", t => {
  const dir = scratch(t);
  const run = { id: "run", name: "worker", blockId: "block:1", sessionFile: "/session" };
  const load = (...running: object[]) => {
    writeFileSync(sessionStatePath(dir), JSON.stringify({ version: 1, running }));
    return readSessionState(dir);
  };
  assert.ok(load(run), "legacy worker");
  assert.equal(load(run, run), null);
  assert.equal(load(run, { ...run, id: "different" }), null);
  assert.equal(load({ ...run, director: { runId: "stale" } }), null);
});

test("recovered queue waits for a new Pi tool context and respects that runtime's permissions", async t => {
  const { dir, add, workers, board } = fixture(t);
  const id = add();
  board.setPolicy({ limit: 1, budget: 1, paused: false });
  const callbacks: Record<string, Function[]> = {};
  let tool: any;
  const warnings: string[] = [];
  const pi = {
    on: (event: string, fn: Function) => (callbacks[event] ??= []).push(fn),
    getActiveTools: () => ["subagent", "director_task"], setActiveTools() {},
    registerTool: (def: any) => { tool = def; }, registerCommand() {}, sendMessage() {},
  };
  const ctx: any = { ui: { notify: (s: string) => warnings.push(s), setStatus() {} },
    sessionManager: { getSessionId: () => "parent", getHeader: () => ({ parentSession: "/original" }),
      getEntries: () => [undefined, "original"].map(parentSessionId => ({ type: "custom_message", customType: "subagent_result", details: { parentSessionId, sessionFile: "/inherited" } })),
      getBranch: () => [
      { type: "custom", customType: "heswiredin-mode", data: { sessionId: "parent", active: true, tools: ["subagent"] } },
    ] } };
  const director = registerDirector(pi as any, { ...workers, directory: () => dir });
  for (const fn of callbacks.session_start) fn({ reason: "startup" }, ctx);
  director.recover(ctx, [], false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(new Board(dir).queue.length, 1);
  assert.match(warnings[0], /reconnect/);
  let calls = 0;
  ctx.executeTool = () => { calls++; return { isError: true, result: { content: [{ type: "text", text: "permission denied" }] } }; };
  await tool.execute("new-call", { action: "show" }, undefined, undefined, ctx);
  director.wake();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  assert.match(new Board(dir).show(id), /launch failed[\s\S]*permission denied/);
});

test("a gated Rex script needs a one-shot commit permit, including after an ambiguous launch", t => {
  const dir = scratch(t);
  const permit = join(dir, "worker.pid.go");
  const script = buildLaunchScript({ header: [], env: {}, gated: true, pidFile: join(dir, "worker.pid"),
    exitCodeFile: join(dir, "exit"), argv: ["/bin/sh", "-c", `echo launched >> '${join(dir, "log")}'`] });
  const run = () => spawnSync("/bin/bash", ["-c", script.replace("i<600", "i<1")], { timeout: 3000 });
  assert.equal(run().status, 125);
  assert.ok(!existsSync(join(dir, "log")));
  mkdirSync(permit);
  assert.equal(run().status, 0);
  assert.equal(run().status, 125);
  assert.equal(readFileSync(join(dir, "log"), "utf8"), "launched\n");
});
