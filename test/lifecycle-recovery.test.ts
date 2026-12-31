/** Picking up runs after /reload or a restart: every slot is held from the start, and nothing is reported twice. */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import subagentsExtension, * as subagentsModule from "../pi-extension/subagents/index.ts";
import {
  fromPersisted, loadSavedState, recoverRuns, reserveSaved, toPersisted, type Recovery,
} from "../pi-extension/subagents/lifecycle/recovery.ts";
import type { RunningSubagent } from "../pi-extension/subagents/lifecycle/worker.ts";
import { __setRexRunner } from "../pi-extension/subagents/rex.ts";
import { sessionStatePath, writeSessionState, type PersistedSubagent } from "../pi-extension/subagents/state.ts";

const { runningSubagents } = (subagentsModule as any).__test__ as { runningSubagents: Map<string, RunningSubagent> };

let dir: string;
/** Answers `rex block inspect`: true if the block exists, null if Rex can't be reached. */
let inspect: (blockId: string) => boolean | null | Promise<boolean | null>;
let restore: () => void;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lifecycle-recovery-"));
  inspect = () => true;
  restore = __setRexRunner(async (args) => {
    if (args[0] !== "block" || args[1] !== "inspect") return { code: 1, stdout: "", stderr: "offline" };
    const exists = await inspect(args[3]);
    return exists ? { code: 0, stdout: "{}", stderr: "" } : { code: exists === null ? 1 : 3, stdout: "", stderr: exists === null ? "offline" : "not found" };
  });
});
afterEach(() => {
  restore();
  rmSync(dir, { recursive: true, force: true });
});

function saved(id: string, extra: Partial<PersistedSubagent> = {}): PersistedSubagent {
  return {
    id, name: `w-${id}`, task: "t", blockId: `block:${id}`, layerId: null, sessionFile: join(dir, `${id}.jsonl`), startTime: 1,
    exitCodeFile: join(dir, `${id}.code`), pidFile: join(dir, `${id}.pid`), interactive: false, ...extra,
  };
}
const exited = (id: string, code = 0) => writeFileSync(join(dir, `${id}.code`), `${code}\n`);
const save = (artifactDir: string, ...running: PersistedSubagent[]) =>
  writeSessionState(artifactDir, { version: 1, group: { layerId: null, mode: "floating", restoreBounds: null }, running, failed: [] });

describe("saved runs", () => {
  it("survive being saved and restored, with every field", () => {
    const full = saved("a", {
      director: { runId: "a", taskId: "T1" }, agent: "worker", layerId: "layer:1", activityFile: "/act", launchScriptFile: "/a.sh",
      cli: undefined, sentinelFile: undefined, entryCountBefore: 4, resumedSessionId: "s", registryDir: dir,
      inbox: join(dir, "inbox", "a"), askId: "q", reportedToolCalls: ["k"],
    });
    const running = fromPersisted(full, dir);
    assert.deepEqual({ ...toPersisted(running), inbox: full.inbox }, full);
  });

  it("from an older version get the session's registry, and no inbox", () => {
    const running = fromPersisted(saved("a"), dir);
    assert.equal(running.registryDir, dir);
    assert.equal(running.inbox, undefined);
    assert.equal(running.director, undefined);
    assert.deepEqual([...running.reportedToolCalls!], []);
  });

  it("that can't be read stop recovery and stay on disk", () => {
    assert.equal(loadSavedState(dir), null, "nothing saved is no error");
    for (const text of ["{", JSON.stringify({ version: 2, running: [] })]) {
      writeFileSync(sessionStatePath(dir), text);
      assert.throws(() => loadSavedState(dir), /Existing state preserved/);
      assert.equal(readFileSync(sessionStatePath(dir), "utf8"), text);
    }
  });

  it("are reserved at once, without replacing a live run", () => {
    const live = new Map([["a", fromPersisted(saved("a"), dir)]]);
    const mine = live.get("a");
    const restored = reserveSaved([saved("a"), saved("b"), saved("c")], live, dir);
    assert.deepEqual(restored.map((r) => r.id), ["b", "c"]);
    assert.deepEqual([...live.keys()], ["a", "b", "c"]);
    assert.equal(live.get("a"), mine);
  });
});

describe("recoverRuns", () => {
  /** Recovers these runs and lists what was decided. */
  async function recover(runs: PersistedSubagent[], opts: Partial<Recovery> & { delivered?: string[] } = {}) {
    const did: string[] = [];
    const complete = await recoverRuns(runs.map((r) => fromPersisted(r, dir)), new Set(opts.delivered), {
      current: () => true,
      alive: () => true,
      drop: (r) => void did.push(`drop ${r.id}`),
      watch: (r, away) => void did.push(`watch ${r.id}${away ? " (ended while away)" : ""}`),
      finish: async (r, outcome) => (did.push(`${r.id}: ${JSON.stringify(outcome)}`), true),
      ...opts,
    });
    return { did, complete };
  }

  it("watches what is there, and finishes what is gone", async () => {
    exited("b");
    exited("c", 2);
    inspect = (id) => id !== "block:c" && id !== "block:d";
    const { did, complete } = await recover([saved("a"), saved("b"), saved("c"), saved("d")]);
    assert.deepEqual(did, ["watch a", "watch b (ended while away)", 'c: {"kind":"exited","exitCode":2}', 'd: {"kind":"lost"}']);
    assert.equal(complete, true);
  });

  it("doesn't call a director run lost while its process may run", async () => {
    inspect = () => null;
    const run = saved("a", { director: { runId: "a" } });
    assert.deepEqual((await recover([run], { alive: () => null })).did, ["watch a"]);
    assert.deepEqual((await recover([run], { alive: () => false })).did, ['a: {"kind":"lost"}']);
  });

  it("drops a run whose receipt was delivered, without inspecting or reporting it", async () => {
    inspect = (id) => assert.notEqual(id, "block:a") as never;
    const { did } = await recover([saved("a", { director: { runId: "a" } })], { delivered: ["a"] });
    assert.deepEqual(did, ["drop a"]);
  });

  it("ignores a receipt for an ordinary run", async () => {
    assert.deepEqual((await recover([saved("a")], { delivered: ["a"] })).did, ["watch a"]);
  });

  it("stops as soon as the session closes", async () => {
    let open = true;
    inspect = () => { open = false; return true; };
    assert.deepEqual(await recover([saved("a"), saved("b")], { current: () => open }), { did: [], complete: false });

    inspect = () => false;
    assert.deepEqual(await recover([saved("a"), saved("b")], { finish: async () => false }), { did: [], complete: false });
  });
});

describe("session_start", () => {
  const vars = ["REX_BLOCK", "REX_BIN_DIR", "PI_REX_SUBAGENTS_STATE_DIR", "PI_CODING_AGENT_DIR", "PI_SUBAGENT_SESSION"];
  const env = vars.map((name) => [name, process.env[name]] as const);
  const until = async (check: () => unknown) => {
    for (let i = 0; !check(); i++) {
      assert.ok(i < 200, `timed out waiting for ${check}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  afterEach(() => {
    for (const [name, value] of env) value === undefined ? delete process.env[name] : (process.env[name] = value);
  });

  it("holds every run while the first is inspected, so finishing one can't erase another", async () => {
    // A `rex` that does nothing, for the event stream.
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "rex"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    Object.assign(process.env, { REX_BLOCK: "block:parent", REX_BIN_DIR: bin, PI_REX_SUBAGENTS_STATE_DIR: join(dir, "state"), PI_CODING_AGENT_DIR: dir });
    delete process.env.PI_SUBAGENT_SESSION;

    const artifacts = join(dir, "artifacts", "p1");
    save(artifacts, saved("a"), saved("b"), saved("c"));
    exited("a");
    const onDisk = () => JSON.parse(readFileSync(sessionStatePath(artifacts), "utf8")).running.map((r: any) => r.id);

    const second = Promise.withResolvers<boolean>();
    let atFirst: string[] = [];
    inspect = (id) => {
      if (id === "block:a") atFirst = [...runningSubagents.keys()];
      return id === "block:b" ? second.promise : false;
    };

    const handlers = new Map<string, Function[]>();
    const sent: any[] = [];
    const pi = new Proxy({
      on: (name: string, fn: Function) => void handlers.set(name, [...(handlers.get(name) ?? []), fn]),
      sendMessage: (message: any, options: any) => void sent.push({ name: message.details?.name, status: message.details?.status, ...options }),
      getAllTools: () => [], getActiveTools: () => [],
    } as any, { get: (t, key) => t[key] ?? (() => undefined) });
    const ctx = {
      cwd: dir, hasUI: false, mode: "print", ui: new Proxy({}, { get: () => () => undefined }),
      sessionManager: {
        getSessionFile: () => join(dir, "p1.jsonl"), getSessionId: () => "p1", getSessionDir: () => dir, getEntries: () => [], getBranch: () => [],
      },
    };
    const emit = async (type: string, reason: string) => {
      for (const fn of handlers.get(type) ?? []) await fn({ type, reason }, ctx);
    };
    subagentsExtension(pi);
    try {
      await emit("session_start", "startup");
      await until(() => sent.length === 1);
      assert.deepEqual(atFirst, ["a", "b", "c"]);
      assert.deepEqual(onDisk(), ["b", "c"], "saved while b is still being inspected");
      second.resolve(false);
      await until(() => sent.length === 3);
      assert.deepEqual(sent, [["a", "completed"], ["b", "lost"], ["c", "lost"]].map(([id, status]) =>
        ({ name: `w-${id}`, status, triggerTurn: false, deliverAs: "steer" })));
      assert.deepEqual(onDisk(), []);
    } finally {
      await emit("session_shutdown", "quit");
    }
  });
});
