/** Handing over a finished run: nothing is lost if this pi stops, or a write fails, at any point in between. */
import { describe, it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deliver } from "../pi-extension/subagents/lifecycle/delivery.ts";
import { collectResult, discardSidecars, outcomeDetail, recordOutcome } from "../pi-extension/subagents/lifecycle/result.ts";
import type { RunningSubagent, SubagentResult } from "../pi-extension/subagents/lifecycle/worker.ts";
import { registerName, resolveNameInRegistry } from "../pi-extension/subagents/session.ts";
import { createStatusState } from "../pi-extension/subagents/status.ts";

function scratch(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "lifecycle-delivery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const worker = (extra: Partial<RunningSubagent> = {}): RunningSubagent => ({
  id: "r1", name: "ann", task: "do it", agent: "worker", blockId: "block:1", startTime: Date.now(),
  sessionFile: "/none.jsonl", interactive: false, statusState: createStatusState({ source: "pi", startTimeMs: 0 }), ...extra,
});
const done: SubagentResult = { name: "ann", task: "do it", summary: "all good", exitCode: 0, elapsed: 3, status: "completed" };

/** Delivers `running` and lists what happened, in order. */
function handOver(running: RunningSubagent, opts: { director?: boolean; settle?: () => void } = {}) {
  const steps: string[] = [];
  const sent: any[] = [];
  const receipts: any[] = [];
  const step = (name: string) => () => void steps.push(name);
  const run = () => deliver(
    { sendMessage: (message: any, options: any) => (steps.push("send"), sent.push({ message, options })) } as any,
    running, done,
    {
      director: opts.director ? {
        settle(receipt) { steps.push("settle"); opts.settle?.(); receipts.push(receipt); },
        notify: (receipt, triggerTurn) => (steps.push("notify"), receipts.push({ notified: receipt, triggerTurn })),
        wake: step("wake"),
      } : undefined,
      retire: step("retire"),
      retired: step("retired"),
      parentSessionId: () => (steps.push("parent"), "p1"),
      triggerTurn: false,
    },
  );
  return { steps, sent, receipts, run };
}

describe("deliver", () => {
  it("saves a director's receipt before the run is retired and its slot reused", () => {
    const { steps, sent, receipts, run } = handOver(worker({ director: { runId: "r1", taskId: "T1" } }), { director: true });
    run();
    assert.deepEqual(steps, ["settle", "retire", "wake", "retired", "notify"]);
    assert.equal(sent.length, 0, "the director words its own message");
    assert.deepEqual(receipts[0], { ...done, runId: "r1", taskId: "T1", agent: "worker" });
    assert.deepEqual(receipts[1], { notified: receipts[0], triggerTurn: false });
  });

  it("keeps the run and its slot if the receipt can't be saved", () => {
    const { steps, run } = handOver(worker({ director: { runId: "r1" } }), {
      director: true, settle() { throw new Error("disk full"); },
    });
    assert.throws(run, /disk full/);
    assert.deepEqual(steps, ["settle"]);
  });

  it("sends an ordinary result to the conversation, and leaves retiring to its watcher", () => {
    const { steps, sent, run } = handOver(worker(), { director: true });
    run();
    assert.deepEqual(steps, ["wake", "retired", "parent", "send"]);
    assert.deepEqual(sent[0].options, { triggerTurn: false, deliverAs: "steer" });
    assert.equal(sent[0].message.customType, "subagent_result");
    assert.match(sent[0].message.content, /^Sub-agent "ann" completed \(3s\)\.\n\nall good\n\nFollow up with subagent_message/);
    assert.deepEqual(sent[0].message.details, {
      name: "ann", task: "do it", agent: "worker", parentSessionId: "p1", exitCode: 0, elapsed: 3, status: "completed", sessionFile: undefined,
    });
  });

  it("works without a director, as in a nested subagent", () => {
    const { steps, run } = handOver(worker());
    run();
    assert.deepEqual(steps, ["retired", "parent", "send"]);
  });
});

describe("collectResult", () => {
  const pane = () => {
    const did: string[] = [];
    return { did, close: async () => void did.push("close"), forget: () => void did.push("forget"), keep: (why: string) => void did.push(`keep: ${why}`) };
  };

  it("closes the pane after a success only", async () => {
    for (const [outcome, status, did] of [
      [{ kind: "exited", exitCode: 0 }, "completed", "close"],
      [{ kind: "exited", exitCode: 2 }, "failed", "keep: exit code 2"],
      [{ kind: "closed" }, "cancelled", "forget"],
      [{ kind: "cancelled" }, "cancelled", "close"],
      [{ kind: "lost" }, "lost", "forget"],
    ] as const) {
      const p = pane();
      assert.equal((await collectResult(worker(), outcome, p)).status, status);
      assert.deepEqual(p.did, [did]);
    }
  });

  it("leaves the worker's error record until the run is retired", async (t) => {
    const sessionFile = join(scratch(t), "s.jsonl");
    writeFileSync(`${sessionFile}.exit`, JSON.stringify({ type: "error", errorMessage: "overloaded" }));
    const p = pane();
    const running = worker({ sessionFile });
    const result = await collectResult(running, { kind: "exited", exitCode: 0 }, p);
    assert.deepEqual([result.status, result.exitCode, result.errorMessage], ["failed", 1, "overloaded"]);
    assert.deepEqual(p.did, ["keep: provider/agent error"]);
    assert.ok(existsSync(`${sessionFile}.exit`), "a crash now must still find it");
    discardSidecars(running, result);
    assert.ok(!existsSync(`${sessionFile}.exit`));
  });
});

it("an outcome is recorded only for the run that owns the name", (t) => {
  const dir = scratch(t);
  registerName(dir, "ann", { sessionFile: "/s.jsonl", sessionId: null, runId: "r2" });
  const old = worker({ registryDir: dir, sessionFile: "/s.jsonl" });
  recordOutcome(old, "failed", outcomeDetail({ ...done, status: "failed", exitCode: 1 }));
  assert.equal(resolveNameInRegistry(dir, "ann")!.outcome, undefined);
  recordOutcome({ ...old, id: "r2" }, "failed", outcomeDetail({ ...done, status: "failed", exitCode: 1 }));
  assert.equal(resolveNameInRegistry(dir, "ann")!.outcomeDetail, "exit code 1");
});
