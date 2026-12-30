import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerDirector } from "../pi-extension/subagents/director/index.ts";
import { Inbox } from "../pi-extension/subagents/director/delivery.ts";
import { Board } from "../pi-extension/subagents/director/tasks.ts";

function session(dir: string, active: boolean, delivered: string[] = []) {
  const sent: any[] = [];
  const starts: Function[] = [];
  const ctx = {
    ui: { notify() {}, setStatus() {} },
    sessionManager: {
      getSessionId: () => "parent",
      getBranch: () => [{ type: "custom", customType: "heswiredin-mode", data: { active, sessionId: "parent", tools: ["subagent"] } }],
      getEntries: () => delivered.map(runId => ({ type: "custom_message", customType: "subagent_result", details: { runId } })),
    },
  } as any;
  const director = registerDirector({
    on: (name: string, fn: Function) => { if (name === "session_start") starts.push(fn); },
    registerTool() {}, registerCommand() {}, getActiveTools: () => [], getAllTools: () => [], setActiveTools() {},
    sendMessage: (msg: unknown, opts: unknown) => sent.push({ msg, opts }),
  } as any, {
    directory: () => dir, available: () => true, lookup: () => undefined, busy: () => false,
    live: () => [], occupied: () => 0, profile: () => "unchanged",
  });
  for (const fn of starts) fn({ reason: "reload" }, ctx);
  return { director, sent, ctx };
}

const receipt = { name: "alpha", taskId: "T1", runId: "a1", summary: "draft", status: "completed", elapsed: 1, exitCode: 0 };

test("recover a crash between receipt, board update and queued steer without double application", t => {
  const dir = mkdtempSync(join(tmpdir(), "director-inbox-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const board = new Board(dir);
  board.create({ title: "draft", checks: ["inspect"] });
  board.start("T1", "alpha", "worker", "a1");
  const inbox = new Inbox(dir);
  inbox.save(receipt);
  const first = session(dir, true);
  assert.ok(first.director.recover(first.ctx, ["a1"], true).has("a1"));
  assert.equal(first.sent.length, 1);
  assert.equal(first.sent[0].opts.triggerTurn, true);
  const restored = new Board(dir);
  assert.match(restored.show(), /awaiting review/);
  restored.verify("T1", "a1", "inspected");
  const next = session(dir, true);
  next.director.recover(next.ctx, [], false);
  assert.equal(next.sent[0].opts.triggerTurn, false, "restart does not auto-run a turn");
  assert.match(new Board(dir).show(), /verified/);
  const acknowledged = session(dir, true, ["a1"]);
  // Legacy results didn't carry parentSessionId. Even a fork can have its
  // own already-delivered receipts; accounting provenance must not replay them.
  acknowledged.ctx.sessionManager.getHeader = () => ({ parentSession: "/original" });
  acknowledged.director.recover(acknowledged.ctx, [], true);
  assert.equal(acknowledged.sent.length, 0);
  assert.deepEqual(inbox.pending(new Set()), []);
});

test("late director results remain visible after off without waking the unrestricted agent", t => {
  const dir = mkdtempSync(join(tmpdir(), "director-off-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { director, sent } = session(dir, false);
  director.notify(receipt, true);
  assert.equal(sent[0].opts.triggerTurn, false);
  assert.equal(sent[0].msg.details.taskId, "T1");
});

test("interrupted dispatch fails visibly and never becomes verified", t => {
  const dir = mkdtempSync(join(tmpdir(), "director-orphan-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const board = new Board(dir);
  board.create({ title: "draft", checks: ["inspect"] });
  board.start("T1", "alpha", "worker", "a1");
  const { director, ctx } = session(dir, true);
  director.recover(ctx, [], false);
  assert.match(new Board(dir).show("T1"), /failed[\s\S]*Interrupted during dispatch/);
});
