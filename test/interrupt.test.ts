import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import * as subagentsModule from "../pi-extension/subagents/index.ts";
import subagentDoneExtension from "../pi-extension/subagents/subagent-done.ts";
import { interruptSubagent, requestStop, type InterruptDeps } from "../pi-extension/subagents/interrupt.ts";
import { InboxWorker } from "../pi-extension/subagents/inbox-worker.ts";
import { closeInbox } from "../pi-extension/subagents/inbox.ts";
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
    requestStop: async () => {
      log.push("stop");
      return "stopping";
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
    assert.equal(out.stopTaken, true);
    assert.equal(out.messageDelivered, false);
    assert.deepEqual(log, ["read:active", "stop", "read:active", "read:waiting"]);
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
    assert.deepEqual(log, ["read:active", "stop", "read:active", "read:active", "read:waiting", "deliver:do X instead"]);
    assert.match(out.text, /Wait for its next result/);
  });

  it("reports failure, sends nothing more, and does not ask again when the stop is not confirmed in time", async () => {
    const { deps, log } = fakeDeps([activity("active")]);
    const out = await interruptSubagent({ name: "w", inbox: true }, "new plan", deps);
    assert.equal(out.status, "not-confirmed");
    assert.equal(out.messageDelivered, false);
    assert.equal(log.filter((e) => e === "stop").length, 1);
    assert.equal(log.some((e) => e.startsWith("deliver")), false);
    assert.match(out.text, /NOT confirmed/);
    assert.match(out.text, /message was not sent/);
  });

  it("idle without a message: no stop request, nothing sent", async () => {
    const { deps, log } = fakeDeps([activity("waiting")]);
    const out = await interruptSubagent({ name: "w", inbox: true }, undefined, deps);
    assert.equal(out.status, "idle");
    assert.deepEqual(log, ["read:waiting"]);
    assert.match(out.text, /nothing to interrupt/);
  });

  it("idle with a message: no stop request, message delivered as a normal steer, and says so", async () => {
    const { deps, log } = fakeDeps([activity("waiting")]);
    const out = await interruptSubagent({ name: "w", inbox: true }, "next step", deps);
    assert.equal(out.status, "idle");
    assert.equal(out.stopTaken, false);
    assert.equal(out.messageDelivered, true);
    assert.deepEqual(log, ["read:waiting", "deliver:next step"]);
    assert.match(out.text, /still sent, the same as with subagent_message: accepted/);
  });

  it("parked on a question: nothing sent, points to subagent_message / ask_user_question", async () => {
    for (const read of [activity("waiting"), { ok: false, reason: "missing" } as const]) {
      const { deps, log } = fakeDeps([read], { isAsking: () => true });
      const out = await interruptSubagent({ name: "w", inbox: true }, "x", deps);
      assert.equal(out.status, "asking");
      assert.equal(log.length, 1, "only looked");
      assert.match(out.text, /ask_question/);
      assert.match(out.text, /ask_user_question/);
    }
  });

  it("working while its question is open (its own subagent's result): stopped, but a message is not sent as the answer", async () => {
    for (const message of [undefined, "new plan"]) {
      const { deps, log } = fakeDeps([activity("active"), activity("waiting")], { isAsking: () => true });
      const out = await interruptSubagent({ name: "w", inbox: true }, message, deps);
      assert.equal(out.status, "interrupted");
      assert.equal(out.stopTaken, true);
      assert.equal(out.messageDelivered, false);
      assert.deepEqual(log, ["read:active", "stop", "read:waiting"]);
      assert.match(out.text, /confirmed stopped.*question is still open/);
      assert.equal(/Your message was not sent/.test(out.text), message !== undefined);
    }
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

  it("reports a failed stop request and sends nothing", async () => {
    const { deps, log } = fakeDeps([activity("active")], {
      requestStop: async () => {
        throw new Error("no such inbox");
      },
    });
    const out = await interruptSubagent({ name: "w", inbox: true }, "x", deps);
    assert.equal(out.status, "error");
    assert.equal(out.stopTaken, false);
    assert.equal(log.some((e) => e.startsWith("deliver")), false);
    assert.match(out.text, /no such inbox/);
  });

  it("does not send the message if the subagent asked a question as it stopped", async () => {
    let asking = false;
    const { deps, log } = fakeDeps([activity("active"), activity("waiting")], {
      isAsking: () => asking,
      requestStop: async () => {
        asking = true;
        return "stopping";
      },
    });
    const out = await interruptSubagent({ name: "w", inbox: true }, "x", deps);
    assert.equal(out.status, "interrupted");
    assert.match(out.text, /question is still open.*message was not sent/);
    assert.equal(log.some((e) => e.startsWith("deliver")), false);
  });

  for (const [answer, status, text] of [
    ["conversation", "other-conversation", /different conversation.*Nothing was stopped/],
    ["later", "not-taken", /next one has begun\. Nothing was stopped/],
    ["unanswered", "not-taken", /withdrawn.*Nothing was stopped/],
    ["expired", "not-taken", /withdrawn.*Nothing was stopped/],
    ["identity", "not-taken", /not the run it was meant for.*Nothing was stopped/],
    ["closed", "finished", /exiting\. Nothing was stopped/],
  ] as const) {
    it(`the worker answers "${answer}": nothing is confirmed and the message is not sent`, async () => {
      const { deps, log } = fakeDeps([activity("active"), activity("waiting")], { requestStop: async () => answer });
      const out = await interruptSubagent({ name: "w", inbox: true }, "x", deps);
      assert.equal(out.status, status);
      assert.equal(out.stopTaken, false);
      assert.match(out.text, text);
      assert.match(out.text, /message was not sent/);
      assert.deepEqual(log, ["read:active"]);
    });
  }

  it("stopped by itself meanwhile: the message goes as a normal one, unless it now asks a question", async () => {
    let asking = false;
    const { deps, log } = fakeDeps([activity("active")], { isAsking: () => asking, requestStop: async () => "idle" });
    assert.equal((await interruptSubagent({ name: "w", inbox: true }, "x", deps)).status, "idle");
    assert.deepEqual(log, ["read:active", "deliver:x"]);
    deps.requestStop = async () => { asking = true; return "idle"; };
    assert.equal((await interruptSubagent({ name: "w", inbox: true }, "y", deps)).status, "asking");
    assert.equal(log.includes("deliver:y"), false);
  });

  it("says nested children keep running when the agent can spawn", async () => {
    const { deps } = fakeDeps([activity("active"), activity("waiting")]);
    const out = await interruptSubagent({ name: "w", inbox: true, canSpawn: true }, undefined, deps);
    assert.match(out.text, /were not stopped/);
  });
});

describe("stop requests (parent and worker)", () => {
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const to = { run: "r1", parent: "p1", session: "/s/worker.jsonl" };
  let dir = "";
  let workers: InboxWorker[] = [];
  /** What the worker's pi would say. */
  let pi: { idle: boolean; file: string; aborts: number; signal: AbortSignal | undefined };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "stop-test-"));
    workers = [];
    pi = { idle: true, file: to.session, aborts: 0, signal: undefined };
  });
  afterEach(() => {
    for (const w of workers) w.shutdown("reload");
    rmSync(dir, { recursive: true, force: true });
  });

  function serve(reason = "startup") {
    const worker = new InboxWorker({ sendMessage() {} } as any, dir, { ...to, task: null, workspace: null },
      { question: () => undefined, accepted() {}, rejected() {} });
    workers.push(worker);
    worker.start({
      isIdle: () => pi.idle, abort: () => { pi.aborts++; }, get signal() { return pi.signal; }, ui: { setStatus() {} },
      sessionManager: { getSessionFile: () => pi.file, getEntries: () => [] },
    } as any, reason);
    return worker;
  }
  async function begin(worker: InboxWorker) {
    pi.idle = false;
    worker.runStarted();
    await pause(5);
  }
  function settle(worker: InboxWorker) {
    worker.runEnded(false);
    pi.idle = true;
    worker.settled(false);
  }
  const stop = (seenAt = Date.now(), opts = {}, over = {}) => requestStop(dir, { ...to, ...over }, seenAt, { answerMs: 3000, ...opts });
  /** A request the way a parent that died while waiting leaves it. */
  const orphan = (fields: object) =>
    writeFileSync(join(dir, "stop-orphan.new"), JSON.stringify({ ...to, seenAt: Date.now(), expiresAt: Date.now() + 5000, ...fields }));

  it("stops the turn in progress, once, and leaves nothing behind", async () => {
    await begin(serve());
    assert.equal(await stop(), "stopping");
    await pause(1100);
    assert.equal(pi.aborts, 1);
    assert.deepEqual(readdirSync(dir), ["hello.json"]);
  });

  it("refuses once the pane shows another conversation, also when it was switched after the request", async () => {
    await begin(serve());
    pi.file = "/s/the-users-own.jsonl";
    assert.equal(await stop(), "conversation");
    pi.file = to.session;
    const pending = stop();
    pi.file = "/s/the-users-own.jsonl"; // before the worker has looked
    assert.equal(await pending, "conversation");
    assert.equal(pi.aborts, 0);
  });

  it("a request left over from before a switch does not stop the other conversation", async () => {
    const own = serve();
    await begin(own);
    own.shutdown("new");
    const pending = stop();
    await pause(20);
    pi.file = "/s/the-users-own.jsonl";
    await begin(serve("new"));
    assert.equal(await pending, "conversation");
    assert.equal(pi.aborts, 0);
  });

  it("does not stop a later turn of the same conversation, running or about to start", async () => {
    const worker = serve();
    await begin(worker);
    const seenAt = Date.now();
    settle(worker);
    pi.idle = false; // preparing the next run; agent_start has not fired
    assert.equal(await stop(seenAt), "later");
    await pause(5);
    await begin(worker);
    assert.equal(await stop(seenAt), "later");
    assert.equal(pi.aborts, 0);
    assert.equal(await stop(), "stopping", "an interrupt called now is meant for it");
  });

  it("a retry belongs to the turn it repeats", async () => {
    const worker = serve();
    await begin(worker);
    const seenAt = Date.now();
    worker.runEnded(false);
    await pause(5);
    await begin(worker);
    assert.equal(await stop(seenAt), "stopping");
  });

  it("a turn that is already stopping can be asked again", async () => {
    const worker = serve();
    await begin(worker);
    pi.signal = AbortSignal.abort();
    worker.runEnded(true);
    assert.equal(await stop(), "stopping");
  });

  it("nothing running", async () => {
    settle(serve());
    assert.equal(await stop(), "idle");
    assert.equal(pi.aborts, 0);
  });

  it("a request that got no answer in time is withdrawn, and one whose parent died expires", async () => {
    assert.equal(await stop(Date.now(), { answerMs: 50 }), "unanswered");
    assert.deepEqual(readdirSync(dir), []);
    const worker = serve();
    await begin(worker);
    orphan({ expiresAt: Date.now() - 1 });
    await pause(1100);
    assert.equal(pi.aborts, 0);
    assert.ok(existsSync(join(dir, "stop-orphan.expired")));
  });

  it("is withdrawn when the call is aborted, or the worker is exiting", async () => {
    assert.equal(await stop(Date.now(), { signal: AbortSignal.abort() }), "unanswered");
    const pending = stop();
    closeInbox(dir);
    assert.equal(await pending, "closed");
    assert.equal(await stop(), "closed");
    assert.deepEqual(readdirSync(dir), ["closed"]);
  });

  it("refuses requests for another run, parent or session, and unreadable ones", async () => {
    await begin(serve());
    for (const over of [{ run: "r0" }, { parent: "p0" }, { session: "/s/other.jsonl" }]) assert.equal(await stop(Date.now(), {}, over), "identity");
    writeFileSync(join(dir, "stop-torn.new"), "{");
    orphan({ seenAt: undefined });
    await pause(1100);
    assert.ok(existsSync(join(dir, "stop-torn.identity")) && existsSync(join(dir, "stop-orphan.identity")));
    assert.equal(pi.aborts, 0);
  });

  it("an interrupt that waited behind earlier messages does not stop a turn that began meanwhile", async (t) => {
    t.after(() => testApi.runningSubagents.clear());
    const worker = serve();
    await begin(worker);
    const running = {
      id: "r1", name: "w", task: "", blockId: "block:1", startTime: 0, sessionFile: to.session, inbox: dir, registryDir: join(dir, "p1"),
      interactive: false, statusState: createStatusState({ source: "pi", startTimeMs: 0 }),
    };
    testApi.runningSubagents.set("r1", running);
    let release = () => {};
    const earlier = testApi.inOrder(running, () => new Promise<void>((r) => { release = r; }));
    let delivered = 0;
    const interrupt = testApi.handleSubagentInterrupt({ name: "w", message: "x" }, { deps: {
      readActivity: () => activity("active"), isAsking: () => false, deliver: async () => { delivered++; return { ok: true }; }, timeoutMs: 300,
    } });
    await pause(5);
    settle(worker);
    await begin(worker);
    release();
    await earlier;
    const r = await interrupt;
    assert.equal(pi.aborts, 0);
    assert.equal(r.details.status, "not-taken");
    assert.match(r.details.error, /next one has begun\. Nothing was stopped/);
    assert.equal(delivered, 0);
  });

  it("the tool uses it: a switched pane is refused and no key is sent", async (t) => {
    const calls: string[][] = [];
    t.after((await import("../pi-extension/subagents/rex.ts")).__setRexRunner(async (args) => {
      calls.push(args);
      return { code: 0, stdout: "", stderr: "" };
    }));
    t.after(() => testApi.runningSubagents.clear());
    mkdirSync(join(dir, "p1"));
    await begin(serve());
    testApi.runningSubagents.set("r1", {
      id: "r1", name: "w", task: "", blockId: "block:1", startTime: 0, sessionFile: to.session, inbox: dir, registryDir: join(dir, "p1"),
      interactive: false, statusState: createStatusState({ source: "pi", startTimeMs: 0 }),
    });
    const interrupt = (phases: ActivityReadResult[]) =>
      testApi.handleSubagentInterrupt({ name: "w" }, { deps: { readActivity: () => (phases.length > 1 ? phases.shift()! : phases[0]), isAsking: () => false } });
    pi.file = "/s/the-users-own.jsonl";
    const refused = await interrupt([activity("active")]);
    assert.equal(refused.details.status, "other-conversation");
    assert.ok(refused.details.error);
    assert.equal(pi.aborts, 0);
    pi.file = to.session;
    assert.equal((await interrupt([activity("active"), activity("waiting")])).details.status, "interrupted");
    assert.equal(pi.aborts, 1);
    assert.deepEqual(calls, []);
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

  it("waiting on a question (asking marker) is refused without a stop request", async () => {
    const r1 = makeRunning();
    running.set("a1", r1);
    writeFileSync(askingMarkerPath(r1.sessionFile), "1");
    const { deps, log } = fakeDeps([activity("waiting")]);
    delete (deps as any).isAsking; // use the real marker check
    const r = await testApi.handleSubagentInterrupt({ name: "worker", message: "x" }, { deps });
    assert.equal(r.details.status, "asking");
    assert.equal(r.details.stopTaken, false);
    assert.deepEqual(log, ["read:waiting"]);
  });

  it("success keeps the subagent running and registered (no completion or failure reported)", async () => {
    running.set("a1", makeRunning());
    const { deps, log } = fakeDeps([activity("active"), activity("waiting")]);
    const r = await testApi.handleSubagentInterrupt({ name: "worker", message: "go on" }, { deps });
    assert.equal(r.details.status, "interrupted");
    assert.equal(r.details.messageDelivered, true);
    assert.equal(r.details.error, undefined);
    assert.deepEqual(log, ["read:active", "stop", "read:waiting", "deliver:go on"]);
    assert.ok(running.has("a1"), "interrupted subagent stays in the running set");
    assert.equal(failed.has("worker"), false);
  });

  it("the default deliver path uses the inbox; nothing goes to the pane", async (t) => {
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
    const r = await testApi.handleSubagentInterrupt({ name: "worker", message: "new plan" }, { deps });
    assert.equal(r.details.status, "interrupted");
    assert.equal(r.details.messageDelivered, true);
    assert.deepEqual(live.texts, ["new plan"]);
    assert.deepEqual(calls, []);
  });

  it("an older worker gets no stop request: its pane may show another conversation", async () => {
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
