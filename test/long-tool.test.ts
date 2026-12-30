import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { visibleWidth } from "@earendil-works/pi-tui";
import * as pi from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";

import * as subagentsModule from "../pi-extension/subagents/index.ts";
import subagentDoneExtension from "../pi-extension/subagents/subagent-done.ts";
import {
  createSubagentActivityRecorder,
  readSubagentActivityFile,
  type SubagentActivityState,
} from "../pi-extension/subagents/activity.ts";
import { formatLongToolAdvice, formatLongToolLine } from "../pi-extension/subagents/long-tool-alert.ts";
import { createStatusState, parseStatusConfig } from "../pi-extension/subagents/status.ts";
import { readSessionState } from "../pi-extension/subagents/state.ts";
import { MAX_ARGS_PREVIEW_LENGTH, previewToolArgs } from "../pi-extension/subagents/tool-calls.ts";

const testApi = (subagentsModule as any).__test__;
const LIMIT = 180;
const SEC = 1000;

let dir: string;
let clock: number;
let savedConfig: any;
let sent: Array<{ message: any; options: any }>;
let activeTools: string[];
const parent = {
  sendMessage: (message: any, options: any) => sent.push({ message, options }),
  getActiveTools: () => activeTools,
} as any;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "long-tool-"));
  clock = 1_000_000;
  savedConfig = { ...testApi.statusConfig };
  Object.assign(testApi.statusConfig, { enabled: true, longToolSeconds: LIMIT });
  sent = [];
  activeTools = ["bash", "subagent", "subagent_message", "subagents_list"];
  testApi.runningSubagents.clear();
});

afterEach(() => {
  testApi.runningSubagents.clear();
  testApi.setPersistArtifactDir(null);
  Object.assign(testApi.statusConfig, savedConfig);
  rmSync(dir, { recursive: true, force: true });
});

/** A running subagent plus the recorder its own process would use. */
function child(id = "c1", over: Record<string, unknown> = {}) {
  const activityFile = join(dir, `${id}.json`);
  const rec = createSubagentActivityRecorder({ runningChildId: id, activityFile, now: () => clock });
  const running: any = {
    id,
    name: id,
    task: "t",
    blockId: `block-${id}`,
    startTime: clock,
    sessionFile: join(dir, `${id}.jsonl`),
    interactive: false,
    activityFile,
    statusState: createStatusState({ source: "pi", startTimeMs: clock }),
    ...over,
  };
  testApi.runningSubagents.set(id, running);
  rec.sessionStart();
  rec.agentStart();
  rec.turnStart(0);
  return { rec, running, activityFile };
}

function tick(advanceSeconds = 0): void {
  clock += advanceSeconds * SEC;
  testApi.checkSubagentStatus(parent, clock);
}

function readOk(file: string, id = "c1"): SubagentActivityState {
  const read = readSubagentActivityFile(file, id);
  assert.ok(read.ok, JSON.stringify(read));
  return read.activity;
}

function widgetRow(running: any): string {
  const realNow = Date.now;
  Date.now = () => clock;
  try {
    return testApi.renderSubagentWidgetLines([running], 90)[1];
  } finally {
    Date.now = realNow;
  }
}

describe("long tool alert", () => {
  it("sends one alert past the limit, none at it, and no repeats", () => {
    const { rec } = child();
    rec.toolExecutionStart("t1", "bash", { command: "grep -rln x /tmp" });
    tick(LIMIT);
    assert.equal(sent.length, 0);
    tick(1);
    assert.equal(sent.length, 1);
    const { message, options } = sent[0];
    assert.equal(message.customType, "subagent_status");
    assert.deepEqual(options, { triggerTurn: true, deliverAs: "steer" });
    assert.match(message.content, /• c1: bash running for 3m — grep -rln x \/tmp/);
    for (let i = 0; i < 5; i++) tick(600);
    assert.equal(sent.length, 1);
  });

  it("does not reset the clock on progress updates", () => {
    const { rec } = child();
    rec.toolExecutionStart("t1", "bash", { command: "x" });
    clock += 100 * SEC;
    rec.toolCall();
    rec.toolExecutionUpdate();
    tick(81);
    assert.equal(sent.length, 1);
  });

  it("alerts again for a second long call, even if the provider reuses the id", () => {
    const { rec } = child();
    for (const id of ["t1", "t2", "t2"]) {
      rec.toolExecutionStart(id, "bash", { command: "x" });
      tick(LIMIT + 1);
      rec.toolExecutionEnd(id);
      tick(1);
    }
    assert.equal(sent.length, 3);
  });

  it("ending a long call unmarks the row and does not wake the parent", () => {
    const { rec, running } = child();
    rec.toolExecutionStart("t1", "bash", { command: "x" });
    tick(LIMIT);
    assert.doesNotMatch(widgetRow(running), /long-running/);
    tick(1);
    assert.match(widgetRow(running), /long-running · bash 3m/);
    rec.toolExecutionEnd("t1");
    tick(1);
    assert.doesNotMatch(widgetRow(running), /long-running/);
    assert.equal(sent.length, 1);
  });

  it("reports a hung call when another starts later or ends first", () => {
    const { rec, activityFile } = child();
    rec.toolExecutionStart("hung", "bash", { command: "hang" });
    clock += SEC;
    rec.toolExecutionStart("quick", "read", { path: "a" });
    assert.equal(readOk(activityFile).toolCalls?.length, 2);
    clock += SEC;
    rec.toolExecutionEnd("quick");
    const activity = readOk(activityFile);
    assert.equal(activity.toolActive, true);
    assert.equal(activity.toolName, "bash");
    tick(LIMIT);
    assert.equal(sent.length, 1);
    assert.match(sent[0].message.content, /bash running.*hang/);
    assert.doesNotMatch(sent[0].message.content, /read running/);
  });

  it("lists every call that crosses the limit at once in a single message", () => {
    for (let i = 0; i < 6; i++) child(`c${i}`).rec.toolExecutionStart("t", "bash", { command: `cmd-${i}` });
    tick(LIMIT + 1);
    assert.equal(sent.length, 1);
    for (let i = 0; i < 6; i++) assert.match(sent[0].message.content, new RegExp(`cmd-${i}`));
  });

  it("never wakes the parent for interactive subagents, but marks the row", () => {
    const { rec, running } = child("c1", { interactive: true });
    rec.toolExecutionStart("t1", "bash", { command: "x" });
    tick(LIMIT + 1);
    assert.equal(sent.length, 0);
    assert.match(widgetRow(running), /long-running/);
  });

  for (const off of [{ enabled: false }, { longToolSeconds: 0 }]) {
    it(`does nothing with ${JSON.stringify(off)}`, () => {
      Object.assign(testApi.statusConfig, off);
      const { rec, running } = child();
      rec.toolExecutionStart("t1", "bash", { command: "x" });
      tick(LIMIT * 100);
      assert.equal(sent.length, 0);
      assert.doesNotMatch(widgetRow(running), /long-running/);
    });
  }

  it("ignores ask_user_question, claude agents, and children that already exited", () => {
    child("asks").rec.toolExecutionStart("t", "ask_user_question", {});
    child("claude", { cli: "claude", statusState: createStatusState({ source: "claude", startTimeMs: clock }) }).rec.toolExecutionStart("t", "bash", {});
    const exitCodeFile = join(dir, "exit");
    writeFileSync(exitCodeFile, "137\n");
    child("killed", { exitCodeFile }).rec.toolExecutionStart("t", "bash", {});
    tick(LIMIT + 1);
    assert.equal(sent.length, 0);
  });

  it("does not repeat an alert after a reload, and still reports a new call", () => {
    testApi.setPersistArtifactDir(dir);
    const { rec } = child();
    rec.toolExecutionStart("t1", "bash", { command: "x" });
    tick(LIMIT + 1);
    assert.equal(sent.length, 1);

    // What the next module load does: rebuild from the state file.
    const persisted = readSessionState(dir)!.running[0];
    testApi.runningSubagents.clear();
    testApi.runningSubagents.set("c1", testApi.fromPersisted(persisted));
    tick(60);
    assert.equal(sent.length, 1);

    rec.toolExecutionStart("t2", "bash", { command: "y" });
    tick(LIMIT + 1);
    assert.equal(sent.length, 2);
    assert.match(sent[1].message.content, /— y/);
    assert.doesNotMatch(sent[1].message.content, /— x/);
  });

  it("reads state files and activity files from older versions", () => {
    const { running, activityFile, rec } = child();
    rec.toolExecutionStart("t1", "bash", { command: "x" });
    const { toolCalls: _dropped, ...old } = readOk(activityFile);
    writeFileSync(activityFile, JSON.stringify(old));
    tick(LIMIT * 10);
    assert.equal(sent.length, 0);
    assert.equal(running.activityRead.ok, true);
    assert.equal(running.statusState.currentKind, "active");

    const { reportedToolCalls: _none, ...oldState } = testApi.toPersisted(running);
    assert.equal(testApi.fromPersisted(oldState).reportedToolCalls.size, 0);
  });
});

describe("/reload while a subagent runs", () => {
  it("does not touch the stale ctx once detached (this used to crash pi)", async () => {
    const handlers: Record<string, Function[]> = {};
    const noop = () => {};
    const api = {
      on: (event: string, fn: Function) => (handlers[event] ??= []).push(fn),
      registerTool: noop, registerCommand: noop, registerShortcut: noop, registerMessageRenderer: noop,
      getAllTools: () => [], getActiveTools: () => [], sendMessage: noop,
    } as any;
    subagentsModule.default(api);
    let stale = false;
    let hasUI = true;
    let staleUses = 0;
    const ctx = {
      get hasUI() {
        if (stale) {
          staleUses++;
          throw new Error("stale ctx");
        }
        return hasUI;
      },
      ui: { setWidget: noop, notify: noop },
      sessionManager: { getSessionId: () => "s", getSessionDir: () => dir, getBranch: () => [] },
    };
    const rexBlock = process.env.REX_BLOCK;
    delete process.env.REX_BLOCK; // session_start then skips its Rex setup
    const rejections: unknown[] = [];
    const onRejection = (e: unknown) => rejections.push(e);
    process.on("unhandledRejection", onRejection);
    try {
      for (const fn of handlers.session_start) await fn({ reason: "startup" }, ctx);
      const { running } = child();
      testApi.startWatching(api, running);
      for (const fn of handlers.session_shutdown) await fn({ reason: "reload" }, ctx);
      stale = true;
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(staleUses, 0);
      assert.deepEqual(rejections, []);
    } finally {
      process.off("unhandledRejection", onRejection);
      stale = hasUI = false; // the module keeps this ctx for later tests
      if (rexBlock !== undefined) process.env.REX_BLOCK = rexBlock;
    }
  });
});

describe("in-flight call tracking", () => {
  it("clears calls when the turn, the agent or the session ends", () => {
    const enders: Array<[string, (r: ReturnType<typeof createSubagentActivityRecorder>) => void]> = [
      ["turn end", (r) => r.turnEnd(0)],
      ["agent end", (r) => r.agentEndWaiting()],
      ["agent done", (r) => r.agentEndDone()],
      ["quit", (r) => r.sessionShutdown("quit")],
      ["reload", (r) => r.sessionShutdown("reload")],
    ];
    for (const [label, end] of enders) {
      const { rec, activityFile } = child();
      rec.toolExecutionStart("t1", "bash", { command: "x" });
      end(rec);
      const activity = readOk(activityFile);
      assert.deepEqual(activity.toolCalls, [], label);
      assert.equal(activity.toolActive, false, label);
    }
  });

  it("drops calls made by a tool when that tool ends, and late events don't revive an idle agent", () => {
    const { rec, activityFile } = child();
    rec.toolExecutionStart("p", "codemode", {});
    rec.toolExecutionStart("p/1", "bash", { command: "orphan" }, "p");
    assert.equal(readOk(activityFile).toolCalls?.length, 2);
    rec.toolExecutionEnd("p");
    assert.deepEqual(readOk(activityFile).toolCalls, []);
    rec.agentEndWaiting();
    rec.toolExecutionStart("p/2", "bash", { command: "late" }, "p");
    rec.toolExecutionUpdate();
    rec.toolExecutionEnd("p/1");
    const activity = readOk(activityFile);
    assert.equal(activity.phase, "waiting");
    assert.deepEqual(activity.toolCalls, []);
  });

  it("keeps the file valid with very long ids and hostile names", () => {
    const { rec, activityFile } = child();
    const a = `${"x".repeat(400)}a`;
    rec.toolExecutionStart(a, "ba\nsh", { command: "1" });
    rec.toolExecutionStart(`${"x".repeat(400)}b`, "bash", { command: "2" });
    assert.equal(new Set(readOk(activityFile).toolCalls?.map((c) => c.toolCallId)).size, 2);
    rec.toolExecutionEnd(a);
    assert.deepEqual(readOk(activityFile).toolCalls?.map((c) => c.argsPreview), ["2"]);
  });

  it("rejects malformed toolCalls", () => {
    const { activityFile } = child();
    const good = readOk(activityFile);
    for (const toolCalls of ["x", [1], [{ toolCallId: "a", toolName: "b" }], [{ toolCallId: "a", startedAt: 1 }]]) {
      writeFileSync(activityFile, JSON.stringify({ ...good, toolCalls }));
      assert.equal(readSubagentActivityFile(activityFile, "c1").ok, false, JSON.stringify(toolCalls));
    }
  });

  it("previews arguments on one short, clean line", () => {
    assert.equal(previewToolArgs({ command: "cd /tmp &&\n\t\x1b[31mls\x1b[0m\x07  -l", timeout: 5 }), "cd /tmp && ls -l");
    assert.equal(previewToolArgs({ path: "a b", n: 2, o: { k: 1 } }), 'path=a b n=2 o={"k":1}');
    assert.equal(previewToolArgs({ command: "y".repeat(1e6) })?.length, MAX_ARGS_PREVIEW_LENGTH);
    assert.equal(previewToolArgs({}), undefined);
    assert.equal(previewToolArgs(undefined), undefined);
    const circular: any = {};
    circular.self = circular;
    assert.equal(previewToolArgs(circular), undefined);
  });

  it("matches the events a real pi session emits", async () => {
    const activityFile = join(dir, "real.json");
    const env = { PI_SUBAGENT_ID: "real", PI_SUBAGENT_ACTIVITY_FILE: activityFile };
    const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    Object.assign(process.env, env);
    const faux = fauxProvider({ provider: "faux" });
    const started = new Set<string>();
    const ended: Array<{ id: string; left: string[] }> = [];
    try {
      const loader = new pi.DefaultResourceLoader({
        cwd: dir,
        agentDir: dir,
        noExtensions: true,
        extensionFactories: [
          (api) => {
            subagentDoneExtension(api);
            api.registerProvider(faux.provider as any);
            api.on("tool_execution_start", (e) => void started.add(e.toolCallId));
            api.on("tool_call", (e) =>
              e.toolCallId === "blocked" ? { block: true, reason: "no" } : undefined,
            );
            api.on("tool_execution_end", (e) => {
              const left = readOk(activityFile, "real").toolCalls!.map((c) => c.toolCallId);
              ended.push({ id: e.toolCallId, left });
            });
          },
        ],
      });
      await loader.reload();
      const { session } = await pi.createAgentSession({
        cwd: dir,
        agentDir: dir,
        model: faux.getModel() as any,
        modelRuntime: await pi.ModelRuntime.create({ authPath: join(dir, "a.json"), modelsPath: join(dir, "m.json") }),
        resourceLoader: loader,
        sessionManager: pi.SessionManager.inMemory(dir),
        settingsManager: pi.SettingsManager.inMemory({ compaction: { enabled: false } }),
      });
      const bash = (id: string, command: string) => fauxToolCall("bash", { command }, { id });
      faux.setResponses([
        fauxAssistantMessage(
          [
            bash("slow", "sleep 30"),
            bash("quick", "true"),
            bash("fails", "exit 3"),
            bash("blocked", "true"),
            fauxToolCall("bash", { nope: 1 }, { id: "invalid" }),
            fauxToolCall("ghost", {}, { id: "unknown" }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("done"),
      ]);
      const run = session.prompt("go");
      while (ended.length < 5) await new Promise((r) => setTimeout(r, 20));
      const during = readOk(activityFile, "real");
      assert.deepEqual(during.toolCalls?.map((c) => [c.toolCallId, c.argsPreview]), [["slow", "sleep 30"]]);
      assert.equal(during.phase, "active");
      await session.abort();
      await run;
      assert.deepEqual(ended.map((e) => e.id).sort(), [...started].sort());
      assert.equal(started.size, 6);
      for (const { id, left } of ended) assert.ok(!left.includes(id), `${id} still in flight after its end`);
      assert.deepEqual(readOk(activityFile, "real").toolCalls, []);
      session.dispose();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe("long tool alert text", () => {
  const call = { toolCallId: "t", toolName: "bash", startedAt: 0, argsPreview: "z".repeat(MAX_ARGS_PREVIEW_LENGTH) };
  const alerts = [{ name: "r", blockId: "blk", call }];

  it("shortens only the preview to fit 120 characters", () => {
    const line = formatLongToolLine("researcher", call, 200 * SEC);
    assert.equal(line.length, 120);
    assert.match(line, /^researcher: bash running for 3m — z+…$/);
    const toolName = `mcp_${"t".repeat(60)}`;
    const long = formatLongToolLine("n".repeat(72), { ...call, toolName }, 200 * SEC);
    assert.ok(long.includes("n".repeat(72)) && long.includes(`${toolName} running for 3m`));
  });

  it("says what the issue requires", () => {
    const text = formatLongToolAdvice(alerts, new Set(["bash", "subagent_message"]));
    assert.match(text, /Look first: check what the call is running and its recent output/);
    assert.match(text, /intentional, for example a dev server or a watch command/);
    assert.match(text, /elapsed time alone does not prove/);
    assert.match(text, /subagent_message does not cancel a running tool call/);
    assert.match(text, /only after the call finishes/);
    assert.match(text, /rex capture -b blk/);
  });

  it("names only tools that are available", () => {
    const names = ["subagent_status", "subagent_interrupt", "subagent_message"];
    for (let mask = 0; mask < 8; mask++) {
      const have = new Set(names.filter((_, i) => mask & (1 << i)));
      const text = formatLongToolAdvice(alerts, have);
      for (const name of names) assert.equal(text.includes(name), have.has(name), `${name} with ${[...have]}`);
      assert.doesNotMatch(text, /rex capture/);
    }
  });

  it("uses the tools active when the alert is sent", () => {
    const { rec } = child();
    rec.toolExecutionStart("t1", "bash", { command: "x" });
    tick(LIMIT + 1);
    activeTools.push("subagent_interrupt");
    rec.toolExecutionStart("t2", "bash", { command: "x" });
    tick(LIMIT + 1);
    assert.deepEqual(sent.map((s) => s.message.content.includes("subagent_interrupt")), [false, true]);
  });

  it("shows the advice only when expanded, within the width", () => {
    pi.initTheme();
    let renderer: any;
    const noop = () => {};
    subagentsModule.default({
      on: noop, registerTool: noop, registerCommand: noop, registerShortcut: noop, getAllTools: () => [],
      registerMessageRenderer: (name: string, r: any) => name === "subagent_status" && (renderer = r),
    } as any);
    const theme = { fg: (_: string, t: string) => t, bg: (_: string, t: string) => t, bold: (t: string) => t };
    const message = { details: { lines: ["the line"], overflow: 0, advice: "the advice" } };
    const out = (expanded: boolean, width = 80) => renderer(message, { expanded }, theme).render(width);
    assert.match(out(true).join("\n"), /the line[\s\S]*the advice/);
    assert.doesNotMatch(out(false).join("\n"), /the advice/);
    for (const line of out(true, 8)) assert.ok(visibleWidth(line) <= 8);
  });
});

describe("status.longToolSeconds", () => {
  it("defaults to 180 and accepts 0 and positive numbers", () => {
    const parse = (v?: unknown) =>
      parseStatusConfig({ status: { enabled: true, ...(v === undefined ? {} : { longToolSeconds: v }) } }).longToolSeconds;
    assert.equal(parse(), 180);
    assert.equal(parse(0), 0);
    assert.equal(parse(30), 30);
  });

  it("rejects negative and non-numeric values", () => {
    for (const bad of [-1, "180", null, true, [], NaN, Infinity]) {
      assert.throws(
        () => parseStatusConfig({ status: { enabled: true, longToolSeconds: bad } }, "config.json"),
        /config\.json: status\.longToolSeconds must be a number of seconds, 0 or more/,
        String(bad),
      );
    }
  });
});
