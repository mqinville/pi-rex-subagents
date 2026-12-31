import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import * as subagentsModule from "../pi-extension/subagents/index.ts";
import subagentDoneExtension from "../pi-extension/subagents/subagent-done.ts";
import { interruptSubagent, type InterruptDeps } from "../pi-extension/subagents/interrupt.ts";
import { readSubagentActivityFile, type ActivityReadResult } from "../pi-extension/subagents/activity.ts";
import { createStatusState } from "../pi-extension/subagents/status.ts";
import { legacyWorker } from "./legacy-worker.ts";
import { liveWorker } from "./live-worker.ts";
import { askingMarkerPath } from "../pi-extension/subagents/ask-user.ts";

const testApi = (subagentsModule as any).__test__;

function activity(phase: "starting" | "active" | "waiting" | "done", extra: Record<string, unknown> = {}): ActivityReadResult {
  return {
    ok: true,
    activity: {
      version: 1,
      runningChildId: "c1",
      createdAt: 0,
      updatedAt: 0,
      sequence: 1,
      latestEvent: "tool_execution_start",
      phase,
      agentActive: phase === "active",
      turnActive: phase === "active",
      providerActive: false,
      toolActive: phase === "active",
      ...(phase === "active" ? { activeScope: "tool", toolName: "bash" } : {}),
      ...extra,
    } as any,
  };
}

/**
 * Fake I/O with an event log. `phases` is the sequence of activity reads; the
 * last one repeats. The clock advances by the sleep time.
 */
function fakeDeps(phases: ActivityReadResult[], over: Partial<InterruptDeps> = {}) {
  const log: string[] = [];
  let clock = 0;
  let i = 0;
  const deps: InterruptDeps = {
    readActivity: () => {
      const r = phases[Math.min(i++, phases.length - 1)];
      log.push(`read:${r.ok ? r.activity.phase : r.reason}`);
      return r;
    },
    isAsking: () => false,
    sendEscape: async () => {
      log.push("escape");
    },
    deliver: async (m) => {
      log.push(`deliver:${m}`);
      return { ok: true };
    },
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    timeoutMs: 1_000,
    pollMs: 100,
    ...over,
  };
  return { deps, log };
}

describe("interruptSubagent (core)", () => {
  it("interrupts an active subagent, confirms the stop, and stays parked without a message", async () => {
    const { deps, log } = fakeDeps([activity("active"), activity("active"), activity("waiting")]);
    const out = await interruptSubagent({ name: "w", inbox: true }, undefined, deps);
    assert.equal(out.status, "interrupted");
    assert.equal(out.escapeSent, true);
    assert.equal(out.messageDelivered, false);
    assert.deepEqual(log, ["read:active", "escape", "read:active", "read:waiting"]);
    assert.match(out.text, /confirmed stopped/);
    assert.match(out.text, /parked/);
    assert.match(out.text, /subagent_message/);
    assert.match(out.text, /`bash` tool/);
  });

  it("delivers the message only after the stop is confirmed", async () => {
    const { deps, log } = fakeDeps([activity("active"), activity("active"), activity("active"), activity("waiting")]);
    const out = await interruptSubagent({ name: "w", inbox: true }, "  do X instead  ", deps);
    assert.equal(out.status, "interrupted");
    assert.equal(out.messageDelivered, true);
    assert.deepEqual(log, ["read:active", "escape", "read:active", "read:active", "read:waiting", "deliver:do X instead"]);
    assert.match(out.text, /Wait for its next result/);
  });

  it("reports failure, sends nothing more, and does not re-press Escape when the stop is not confirmed in time", async () => {
    const { deps, log } = fakeDeps([activity("active")]);
    const out = await interruptSubagent({ name: "w", inbox: true }, "new plan", deps);
    assert.equal(out.status, "not-confirmed");
    assert.equal(out.messageDelivered, false);
    assert.equal(log.filter((e) => e === "escape").length, 1);
    assert.equal(log.some((e) => e.startsWith("deliver")), false);
    assert.match(out.text, /NOT confirmed/);
    assert.match(out.text, /message was not sent/);
  });

  it("idle without a message: no Escape, nothing sent", async () => {
    const { deps, log } = fakeDeps([activity("waiting")]);
    const out = await interruptSubagent({ name: "w", inbox: true }, undefined, deps);
    assert.equal(out.status, "idle");
    assert.deepEqual(log, ["read:waiting"]);
    assert.match(out.text, /nothing to interrupt/);
  });

  it("idle with a message: no Escape, message delivered as a normal steer, and says so", async () => {
    const { deps, log } = fakeDeps([activity("waiting")]);
    const out = await interruptSubagent({ name: "w", inbox: true }, "next step", deps);
    assert.equal(out.status, "idle");
    assert.equal(out.escapeSent, false);
    assert.equal(out.messageDelivered, true);
    assert.deepEqual(log, ["read:waiting", "deliver:next step"]);
    assert.match(out.text, /still sent, the same as with subagent_message: accepted/);
  });

  it("waiting on a question: nothing sent, points to subagent_message / ask_user_question", async () => {
    const { deps, log } = fakeDeps([activity("active")], { isAsking: () => true });
    const out = await interruptSubagent({ name: "w", inbox: true }, "x", deps);
    assert.equal(out.status, "asking");
    assert.deepEqual(log, []);
    assert.match(out.text, /ask_question/);
    assert.match(out.text, /ask_user_question/);
  });

  it("finished during the wait (auto-exit completed on its own): no message, result still arrives", async () => {
    const { deps, log } = fakeDeps([activity("active"), activity("done")]);
    const out = await interruptSubagent({ name: "w", inbox: true }, "x", deps);
    assert.equal(out.status, "finished");
    assert.equal(log.some((e) => e.startsWith("deliver")), false);
    assert.match(out.text, /normal result is on the way/);
  });

  it("already done: nothing to interrupt", async () => {
    const { deps, log } = fakeDeps([activity("done")]);
    const out = await interruptSubagent({ name: "w", inbox: true }, "x", deps);
    assert.equal(out.status, "finished");
    assert.deepEqual(log, ["read:done"]);
  });

  it("refuses Claude Code subagents without touching the pane", async () => {
    const { deps, log } = fakeDeps([activity("active")]);
    const out = await interruptSubagent({ name: "c", cli: "claude" }, "x", deps);
    assert.equal(out.status, "unsupported");
    assert.deepEqual(log, []);
  });

  it("refuses when the activity file can't be read", async () => {
    const { deps, log } = fakeDeps([{ ok: false, reason: "missing" }]);
    const out = await interruptSubagent({ name: "w", inbox: true }, "x", deps);
    assert.equal(out.status, "unknown-state");
    assert.deepEqual(log, ["read:missing"]);
  });

  it("reports a Rex failure to send Escape and sends nothing", async () => {
    const { deps, log } = fakeDeps([activity("active")], {
      sendEscape: async () => {
        throw new Error("no such block");
      },
    });
    const out = await interruptSubagent({ name: "w", inbox: true }, "x", deps);
    assert.equal(out.status, "error");
    assert.equal(out.escapeSent, false);
    assert.equal(log.some((e) => e.startsWith("deliver")), false);
    assert.match(out.text, /no such block/);
  });

  it("does not send the message if the subagent asked a question as it stopped", async () => {
    let asking = false;
    const { deps, log } = fakeDeps([activity("active"), activity("waiting")], {
      isAsking: () => asking,
      sendEscape: async () => {
        asking = true;
      },
    });
    const out = await interruptSubagent({ name: "w", inbox: true }, "x", deps);
    assert.equal(out.status, "asking");
    assert.equal(log.some((e) => e.startsWith("deliver")), false);
  });

  it("says nested children keep running when the agent can spawn", async () => {
    const { deps } = fakeDeps([activity("active"), activity("waiting")]);
    const out = await interruptSubagent({ name: "w", inbox: true, canSpawn: true }, undefined, deps);
    assert.match(out.text, /were not stopped/);
  });
});

describe("handleSubagentInterrupt (name resolution, own session only)", () => {
  const running = testApi.runningSubagents as Map<string, any>;
  const failed = testApi.failedSubagents as Map<string, any>;
  let dir = "";

  function makeRunning(overrides: Record<string, unknown> = {}) {
    return {
      id: "a1",
      name: "worker",
      task: "",
      blockId: "block:pane-1",
      startTime: 0,
      sessionFile: join(dir, "worker.jsonl"),
      inbox: join(dir, "inbox"),
      interactive: false,
      statusState: createStatusState({ source: "pi", startTimeMs: 0 }),
      ...overrides,
    };
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "interrupt-test-"));
    running.clear();
    failed.clear();
  });
  afterEach(() => {
    running.clear();
    failed.clear();
    rmSync(dir, { recursive: true, force: true });
  });

  it("unknown name lists the running names and touches nothing", async () => {
    running.set("a1", makeRunning());
    running.set("b2", makeRunning({ id: "b2", name: "scout" }));
    const { deps, log } = fakeDeps([activity("active")]);
    const r = await testApi.handleSubagentInterrupt({ name: "ghost" }, { knownNames: () => [], deps });
    assert.match(r.content[0].text, /No running subagent named "ghost"/);
    assert.match(r.content[0].text, /worker, scout/);
    assert.equal(r.details.status, "unknown");
    assert.deepEqual(log, []);
  });

  it("finished name (in this session's registry) says it is finished and that subagent_message resumes it", async () => {
    const r = await testApi.handleSubagentInterrupt({ name: "old" }, { knownNames: () => ["old"] });
    assert.equal(r.details.status, "finished");
    assert.match(r.content[0].text, /has finished/);
    assert.match(r.content[0].text, /subagent_message\(\{ name: "old"/);
  });

  it("a failed subagent counts as finished", async () => {
    failed.set("broke", { name: "broke", blockId: "block:x", reason: "exit code 1", finishedAt: 0 });
    const r = await testApi.handleSubagentInterrupt({ name: "broke" }, { knownNames: () => [] });
    assert.equal(r.details.status, "finished");
    assert.match(r.content[0].text, /exit code 1/);
  });

  it("never reaches another session's subagents: a name known only elsewhere is unknown here", async () => {
    // Another session's registry knows "theirs"; this session's does not, and
    // nothing by that name is in this process's running map.
    const { deps, log } = fakeDeps([activity("active")]);
    const r = await testApi.handleSubagentInterrupt(
      { name: "theirs" },
      { knownNames: () => ["mine"], deps },
    );
    assert.equal(r.details.status, "unknown");
    assert.deepEqual(log, []);
  });

  it("waiting on a question (asking marker) is refused without Escape", async () => {
    const r1 = makeRunning();
    running.set("a1", r1);
    writeFileSync(askingMarkerPath(r1.sessionFile), "1");
    const { deps, log } = fakeDeps([activity("active")]);
    delete (deps as any).isAsking; // use the real marker check
    const r = await testApi.handleSubagentInterrupt({ name: "worker", message: "x" }, { deps });
    assert.equal(r.details.status, "asking");
    assert.equal(r.details.escapeSent, false);
    assert.deepEqual(log, []);
  });

  it("success keeps the subagent running and registered (no completion or failure reported)", async () => {
    running.set("a1", makeRunning());
    const { deps, log } = fakeDeps([activity("active"), activity("waiting")]);
    const r = await testApi.handleSubagentInterrupt({ name: "worker", message: "go on" }, { deps });
    assert.equal(r.details.status, "interrupted");
    assert.equal(r.details.messageDelivered, true);
    assert.equal(r.details.error, undefined);
    assert.deepEqual(log, ["read:active", "escape", "read:waiting", "deliver:go on"]);
    assert.ok(running.has("a1"), "interrupted subagent stays in the running set");
    assert.equal(failed.has("worker"), false);
  });

  it("the default deliver path uses the inbox; only Escape goes to the pane", async (t) => {
    const calls: string[][] = [];
    t.after((await import("../pi-extension/subagents/rex.ts")).__setRexRunner(async (args) => {
      calls.push(args);
      return { code: 0, stdout: "", stderr: "" };
    }));
    const live = liveWorker("a1", dir, join(dir, "worker.jsonl"));
    t.after(live.stop);
    running.set("a1", makeRunning(live.fields));
    const { deps } = fakeDeps([activity("active"), activity("waiting")]);
    delete (deps as any).deliver;
    delete (deps as any).sendEscape;
    const r = await testApi.handleSubagentInterrupt({ name: "worker", message: "new plan" }, { deps });
    assert.equal(r.details.status, "interrupted");
    assert.equal(r.details.messageDelivered, true);
    assert.deepEqual(live.texts, ["new plan"]);
    assert.deepEqual(calls.map((a) => [a[0], a.at(-1)]), [["send-key", "escape"]]);
  });

  it("an older worker gets no Escape: its pane may show another conversation", async () => {
    running.set("a1", makeRunning({ ...legacyWorker("a1", dir, "active"), inbox: undefined }));
    for (const message of [undefined, "new plan"]) {
      const { deps, log } = fakeDeps([activity("active"), activity("waiting")]);
      const r = await testApi.handleSubagentInterrupt({ name: "worker", message }, { deps });
      assert.equal(r.details.status, "unsupported");
      assert.match(r.details.error, /older version.*Nothing was sent.*press Escape there/);
      assert.deepEqual(log, []);
    }
  });

  it("failure to confirm is reported as an error in details", async () => {
    running.set("a1", makeRunning());
    const { deps } = fakeDeps([activity("active")]);
    const r = await testApi.handleSubagentInterrupt({ name: "worker", message: "x" }, { deps });
    assert.equal(r.details.status, "not-confirmed");
    assert.ok(r.details.error);
    assert.ok(running.has("a1"));
  });
});

describe("auto-exit subagent after an interrupt (subagent-done.ts)", () => {
  function setup(dir: string) {
    const handlers = new Map<string, Array<(...a: any[]) => void>>();
    const saved: Record<string, string | undefined> = {};
    const env = {
      PI_SUBAGENT_SESSION: join(dir, "s.jsonl"),
      PI_SUBAGENT_NAME: "scout",
      PI_SUBAGENT_AGENT: "scout",
      PI_SUBAGENT_AUTO_EXIT: "1",
      PI_SUBAGENT_ID: "child-1",
      PI_SUBAGENT_ACTIVITY_FILE: join(dir, "activity.json"),
    };
    for (const [k, v] of Object.entries(env)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
    subagentDoneExtension({
      on(e: string, h: any) {
        if (!handlers.has(e)) handlers.set(e, []);
        handlers.get(e)!.push(h);
      },
      registerTool() {}, registerCommand() {}, registerMessageRenderer() {}, registerShortcut() {},
      sendUserMessage() {}, sendMessage() {}, getAllTools() { return []; },
    } as any);
    const emit = (e: string, ...args: any[]) => (handlers.get(e) ?? []).forEach((h) => h(...args));
    const restore = () => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    };
    return { emit, restore, env };
  }

  it("is not reported as completed or failed: no shutdown, no .exit sidecar, parked as waiting; the next normal turn auto-exits", () => {
    const dir = mkdtempSync(join(tmpdir(), "interrupt-autoexit-"));
    const { emit, restore, env } = setup(dir);
    try {
      emit("agent_start");
      emit("tool_execution_start", { toolCallId: "t1", toolName: "bash" });
      // Escape: the tool is cancelled, the run ends aborted.
      emit("tool_execution_end", { toolCallId: "t1", toolName: "bash" });
      emit("agent_end", { messages: [{ role: "assistant", stopReason: "aborted" }] });
      let shutdown = false;
      emit("agent_settled", { aborted: true }, { shutdown() { shutdown = true; } });

      assert.equal(shutdown, false, "an interrupted auto-exit subagent must not exit");
      assert.equal(existsSync(`${env.PI_SUBAGENT_SESSION}.exit`), false, "no failure sidecar");
      const read = readSubagentActivityFile(env.PI_SUBAGENT_ACTIVITY_FILE, "child-1");
      assert.ok(read.ok);
      assert.equal(read.activity.phase, "waiting", "parked, not done");

      // New instructions arrive; that turn completes normally → auto-exit works again.
      emit("input");
      emit("agent_start");
      emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
      let shutdown2 = false;
      emit("agent_settled", { aborted: false }, { shutdown() { shutdown2 = true; } });
      assert.equal(shutdown2, true, "auto-exit resumes after the follow-up turn");
    } finally {
      restore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
