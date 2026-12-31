/** Preparing a run writes what its process needs and starts nothing; opening it holds its name and slot throughout. */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import subagentsExtension, * as subagentsModule from "../pi-extension/subagents/index.ts";
import { inboxRuns, readRun } from "../pi-extension/subagents/inbox.ts";
import {
  LaunchRefused, prepareLaunch, prepareResume, type AgentDefinition, type ParentSession, type Sandbox,
} from "../pi-extension/subagents/lifecycle/launch.ts";
import { __setRexRunner, __setWaitSpawner } from "../pi-extension/subagents/rex.ts";
import {
  loadoutSidecarPath, readSubagentLoadout, registerName, resolveNameInRegistry, writeSubagentLoadout, type SubagentLoadout,
} from "../pi-extension/subagents/session.ts";
import { FakeRex } from "./fake-rex.ts";

const testApi = (subagentsModule as any).__test__;
const VARS = ["REX_BLOCK", "REX_BIN_DIR", "PI_REX_SUBAGENTS_STATE_DIR", "PI_CODING_AGENT_DIR", "PI_SUBAGENT_SESSION"];

let dir: string;
let env: Array<readonly [string, string | undefined]>;
beforeEach(() => {
  env = VARS.map((name) => [name, process.env[name]] as const);
  dir = mkdtempSync(join(tmpdir(), "lifecycle-launch-"));
  process.env.PI_CODING_AGENT_DIR = dir;
  delete process.env.PI_SUBAGENT_SESSION;
});
afterEach(() => {
  for (const [name, value] of env) value === undefined ? delete process.env[name] : (process.env[name] = value);
  rmSync(dir, { recursive: true, force: true });
});

const agent: AgentDefinition = { name: "worker", tools: "read", autoExit: true, body: "Be brief.", disableModelInvocation: false };
const loadout: SubagentLoadout = {
  agent: "worker", toolAllowlist: "read,ask_question", model: "m", thinking: null, systemPromptMode: null, identity: null,
  spawnable: ["scout"], autoExit: false, cwd: null, agentDir: null, childExtensions: [],
};
const artifacts = () => join(dir, "artifacts", "p1");
const parent = (): ParentSession & { sessionFile: string } => ({
  sessionId: "p1", sessionFile: join(dir, "p1.jsonl"), artifactDir: artifacts(), cwd: dir, groupEnv: { PI_REX_SUBAGENTS_GROUP: "g" }, live: [],
});
const applied: SubagentLoadout[] = [];
const sandbox: Sandbox = { childExtensions: ["/login.ts"], apply: (parts, l) => { applied.push(l); parts.push("--tools", l.toolAllowlist!); } };
const refusing: Sandbox = { childExtensions: [], apply() { throw new Error("no extension provides web_search"); } };

/** A finished worker's session, with the snapshot a resume needs. */
function finished(name: string, extra: Partial<SubagentLoadout> = {}) {
  const sessionFile = join(dir, `${name}.jsonl`);
  writeFileSync(sessionFile, '{"type":"session","id":"s1"}\n{"type":"message"}\n');
  writeSubagentLoadout(sessionFile, { ...loadout, ...extra });
  registerName(artifacts(), name, { sessionFile, sessionId: "s1", agent: "worker", runId: "old", outcome: "completed" });
  return resolveNameInRegistry(artifacts(), name)!;
}

describe("prepareLaunch", () => {
  it("writes the loadout, task and inbox, but no script", () => {
    const { worker, script, cwd } = prepareLaunch({ agent: "worker", name: "ann", task: "do it" }, agent, undefined, parent(), sandbox);
    assert.equal(cwd, dir);
    assert.ok(!existsSync(worker.launchScriptFile));
    assert.ok(!("blockId" in worker));

    const saved = readSubagentLoadout(worker.sessionFile, "worker")!;
    assert.deepEqual(saved, applied.at(-1), "what is applied is what a resume replays");
    assert.deepEqual([saved.toolAllowlist, saved.childExtensions, saved.cwd], ["read,ask_question", ["/login.ts"], dir]);
    assert.equal(readRun(worker.inbox!)?.sessionFile, worker.sessionFile);
    assert.match(readFileSync(join(artifacts(), "context", `ann-${worker.id}.md`), "utf8"), /Be brief\.[\s\S]*do it/);

    assert.match(script, /'--tools' 'read,ask_question'/);
    for (const [key, value] of Object.entries({
      PI_SUBAGENT_NAME: "ann", PI_SUBAGENT_ID: worker.id, PI_SUBAGENT_SESSION: worker.sessionFile, PI_SUBAGENT_PARENT: "p1",
      PI_SUBAGENT_INBOX: worker.inbox!, PI_SUBAGENT_AUTO_EXIT: "1", PI_REX_SUBAGENTS_GROUP: "g",
    })) assert.ok(script.includes(`export ${key}='${value}'\n`), key);
    assert.doesNotMatch(script, /not committed/, "nobody would release an ordinary run");
  });

  it("gives a director run its own ID and a script that waits", () => {
    const { worker, script } = prepareLaunch({ agent: "worker", name: "ann", task: "t" }, agent, { runId: "run-7", taskId: "T1" }, parent(), sandbox);
    assert.equal(worker.id, "run-7");
    assert.ok(script.indexOf("run-7.pid.go") < script.indexOf("export PI_SUBAGENT_ID="), "waits before anything else");
    assert.match(script, /export PI_SUBAGENT_TASK='T1'/);
  });

  it("leaves no session or inbox if a tool has no extension", () => {
    assert.throws(() => prepareLaunch({ agent: "worker", name: "ann", task: "t" }, agent, undefined, parent(), refusing), /web_search/);
    assert.deepEqual(inboxRuns(artifacts()), []);
    const sessions = readdirSync(join(dir, "sessions"), { recursive: true }) as string[];
    assert.deepEqual(sessions.filter((f) => f.includes(".json")), []);
  });

  it("refuses another worker's checkout, whether that one is live or finished", () => {
    const mine = { id: "w1", path: join(dir, "wt") };
    const launch = (p: ParentSession & { sessionFile: string }) => () =>
      prepareLaunch({ agent: "worker", task: "t", cwd: join(dir, "wt", "src") }, agent, undefined, p, sandbox);
    assert.throws(launch({ ...parent(), live: [{ director: { runId: "r", workspace: mine } } as any] }), /inside isolated workspace w1/);
    registerName(artifacts(), "bob", { sessionFile: "/b.jsonl", sessionId: null, workspace: mine });
    assert.throws(launch(parent()), /inside isolated workspace w1/);
  });
});

describe("prepareResume", () => {
  const resume = (entry = finished("ann"), opts: { scheduled?: boolean; with?: Sandbox; loadout?: Partial<SubagentLoadout> } = {}) =>
    prepareResume({ name: "ann", message: "go on ", entry, loadout: { ...loadout, ...opts.loadout }, scheduled: !!opts.scheduled }, undefined, parent(), opts.with ?? sandbox);

  it("replays the snapshot in the same conversation, as a new run", () => {
    const entry = finished("ann");
    const { worker, script } = resume(entry);
    assert.equal(worker.sessionFile, entry.sessionFile);
    assert.notEqual(worker.id, "old");
    assert.deepEqual([worker.entryCountBefore, worker.resumedSessionId, worker.interactive, worker.task], [2, "s1", false, "go on "]);
    assert.match(script, /export PI_SUBAGENT_ALLOWED='scout'/);
    assert.match(script, /export PI_SUBAGENT_AUTO_EXIT='1'/, "a resumed worker always ends by itself");
  });

  it("notes the message, so a repeated call is recognized; the board does that for its own", () => {
    assert.deepEqual([readRun(resume().worker.inbox!)].map((r) => [r?.resumedWith, r?.entriesBefore]), [["go on", 2]]);
    assert.equal(readRun(resume(undefined, { scheduled: true }).worker.inbox!)?.resumedWith, undefined);
  });

  it("tells a refusal from a failure", () => {
    assert.throws(() => resume(undefined, { with: refusing }), (e) => e instanceof LaunchRefused && /web_search/.test(e.message));
    assert.throws(() => resume(undefined, { loadout: { workspace: "w1" } }), (e) => e instanceof LaunchRefused && /only its director task/.test(e.message));
    assert.deepEqual(inboxRuns(artifacts()), []);
    const entry = finished("ann");
    writeFileSync(join(artifacts(), "subagent-resume"), "in the way");
    assert.throws(() => resume(entry), (e) => !(e instanceof LaunchRefused));
  });
});

describe("resuming through the tool", () => {
  let fake: FakeRex;
  let restores: Array<() => void>;
  const tools = new Map<string, any>();
  const handlers = new Map<string, Function[]>();
  let ctx: any;

  beforeEach(() => {
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "rex"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    fake = new FakeRex();
    Object.assign(process.env, { REX_BLOCK: fake.mainBlock, REX_BIN_DIR: bin, PI_REX_SUBAGENTS_STATE_DIR: join(dir, "state") });
    restores = [
      __setRexRunner(fake.runner),
      __setWaitSpawner(() => ({ stdout: { on() {} }, stderr: { on() {} }, on() {}, once() {}, kill() {} }) as any), // never ends
    ];
    tools.clear();
    handlers.clear();
    const pi = {
      on: (name: string, fn: Function) => void handlers.set(name, [...(handlers.get(name) ?? []), fn]),
      registerTool: (tool: any) => void tools.set(tool.name, tool),
      getAllTools: () => [], getActiveTools: () => [],
    };
    ctx = {
      cwd: dir, hasUI: false, mode: "print", ui: new Proxy({}, { get: () => () => undefined }),
      sessionManager: {
        getSessionFile: () => join(dir, "p1.jsonl"), getSessionId: () => "p1", getSessionDir: () => dir, getEntries: () => [], getBranch: () => [],
      },
    };
    subagentsExtension(new Proxy(pi as any, { get: (t, key) => t[key] ?? (() => undefined) }));
    testApi.resetGroupContext();
  });
  afterEach(async () => {
    for (const fn of handlers.get("session_shutdown") ?? []) await fn({ reason: "quit" }, ctx);
    for (const restore of restores) restore();
    testApi.setLatestCtx(null);
  });
  const send = (name: string, message: string) => tools.get("subagent_message").execute("c1", { name, message }, undefined, undefined, ctx);
  const scripts = () => existsSync(join(artifacts(), "subagent-scripts")) ? readdirSync(join(artifacts(), "subagent-scripts")) : [];

  it("starts one process for two calls at once, and holds the name until the run is live", async () => {
    finished("ann", { cwd: dir });
    fake.delayMs = 5;
    const first = send("ann", "one");
    assert.ok(testApi.reservedNames.has("ann"));
    await assert.rejects(send("ann", "two"), /already starting/);
    const { details } = await first;
    assert.equal(details.status, "started");
    assert.ok(!testApi.reservedNames.has("ann"));
    assert.equal(testApi.runningSubagents.get(details.id).name, "ann");
    assert.deepEqual(scripts(), [basename(details.launchScriptFile)]);
    const entry = resolveNameInRegistry(artifacts(), "ann")!;
    assert.deepEqual([entry.runId, entry.outcome], [details.id, undefined]);
  });

  it("frees the name and removes the inbox if no pane opens", async () => {
    finished("ann", { cwd: dir });
    restores.push(__setRexRunner(async () => ({ code: 1, stdout: "", stderr: "offline" })));
    assert.match((await send("ann", "one")).details.error, /Failed to open a Rex pane to resume "ann"/);
    assert.equal(testApi.reservedNames.size + testApi.runningSubagents.size, 0);
    assert.deepEqual(inboxRuns(artifacts()), []);
    assert.equal(resolveNameInRegistry(artifacts(), "ann")!.runId, "old", "the finished run still owns the name");
  });

  it("is refused without a snapshot", async () => {
    const { sessionFile } = finished("ann");
    rmSync(loadoutSidecarPath(sessionFile));
    assert.match((await send("ann", "one")).details.error, /no sandbox snapshot/);
    assert.deepEqual(scripts(), []);
  });
});
