/** Director runs hold their worker slot until the worker's process is gone, not just its pane. */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { __setRexRunner, __setWaitSpawner } from "../pi-extension/subagents/rex.ts";
import { classifyReattach, launchProcessAlive } from "../pi-extension/subagents/state.ts";
import { createStatusState } from "../pi-extension/subagents/status.ts";
import * as subagentsModule from "../pi-extension/subagents/index.ts";

const testApi = (subagentsModule as any).__test__;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let dir: string;
let script: string;
let pidFile: string;
let worker: ChildProcess | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "director liveness-"));
  script = join(dir, "worker.sh");
  pidFile = join(dir, "run.pid");
  writeFileSync(script, "#!/bin/bash\nread -r _\n"); // runs until it is killed
});
afterEach(async () => {
  await kill();
  rmSync(dir, { recursive: true, force: true });
});

async function start() {
  worker = spawn("/bin/bash", [script], { stdio: ["pipe", "ignore", "ignore"] });
  await once(worker, "spawn");
  writeFileSync(pidFile, `${worker.pid}\n`);
}

async function kill() {
  if (!worker) return;
  const gone = once(worker, "exit");
  worker.kill("SIGKILL");
  worker = undefined;
  await gone;
}

describe("launchProcessAlive with a script", () => {
  it("accepts the launch script and rejects a reused PID", async () => {
    await start();
    assert.equal(launchProcessAlive(pidFile, script), true);
    writeFileSync(pidFile, String(process.pid));
    assert.equal(launchProcessAlive(pidFile), true);
    assert.equal(launchProcessAlive(pidFile, script), false);
    assert.equal(launchProcessAlive(join(dir, "none"), script), null);
  });
});

describe("classifyReattach with holdUnproven", () => {
  const classify = (blockExists: boolean | null, exitCode: number | null, processAlive: boolean | null) =>
    classifyReattach({ blockExists, exitCode, processAlive, holdUnproven: true });

  it("only calls a run lost when its process can't be running", () => {
    assert.equal(classify(false, null, true), "watch");
    assert.equal(classify(null, null, null), "watch");
    assert.equal(classify(false, null, false), "lost");
    assert.equal(classify(false, null, null), "lost");
    assert.equal(classify(null, null, false), "lost");
    assert.equal(classify(false, 0, true), "finished");
  });

  it("leaves ordinary runs as they were", () => {
    assert.equal(classifyReattach({ blockExists: false, exitCode: null, processAlive: true }), "lost");
    assert.equal(classifyReattach({ blockExists: null, exitCode: null, processAlive: null }), "lost");
  });
});

describe("watching a pane that goes away", () => {
  let waits: Array<(code: number, stdout: string, stderr?: string) => void>;
  let sent: any[];
  let restores: Array<() => void>;
  const savedBlock = process.env.REX_BLOCK;

  beforeEach(() => {
    waits = [];
    sent = [];
    delete process.env.REX_BLOCK;
    testApi.setLatestCtx(null);
    testApi.resetGroupContext();
    testApi.runningSubagents.clear();
    testApi.failedSubagents.clear();
    restores = [
      __setRexRunner(async () => ({ code: 1, stdout: "", stderr: "offline" })),
      __setWaitSpawner(() => {
        const child: any = Object.assign(new EventEmitter(), {
          stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {},
        });
        waits.push((code, stdout, stderr = "") => {
          child.stdout.emit("data", stdout);
          child.stderr.emit("data", stderr);
          child.emit("close", code);
        });
        return child;
      }),
    ];
  });
  afterEach(() => {
    for (const run of testApi.runningSubagents.values()) run.abortController?.abort("detach");
    testApi.runningSubagents.clear();
    testApi.failedSubagents.clear();
    // With nothing left to show, this stops the widget timer, which would keep the test process alive.
    testApi.setLatestCtx({ hasUI: true, ui: { setWidget() {} } });
    testApi.updateWidget();
    testApi.setLatestCtx(null);
    for (const restore of restores) restore();
    if (savedBlock !== undefined) process.env.REX_BLOCK = savedBlock;
  });

  function watch(director?: { runId: string; taskId?: string }) {
    const run: any = {
      id: "r1", name: "alpha", task: "t", blockId: "block:x", startTime: Date.now() - 60_000,
      sessionFile: join(dir, "s.jsonl"), launchScriptFile: script, pidFile, exitCodeFile: join(dir, "run.code"),
      interactive: false, director, statusState: createStatusState({ source: "pi", startTimeMs: Date.now() }),
    };
    testApi.runningSubagents.set(run.id, run);
    testApi.startWatching({ sendMessage: (m: any) => sent.push(m) }, run);
    return run;
  }
  async function until(check: () => boolean) {
    for (let i = 0; i < 200 && !check(); i++) await sleep(20);
    assert.ok(check(), "timed out");
  }
  const closed = [1, '{"block_id":"block:x"}', "Error: block closed"] as const;
  const missing = [3, "", 'Error: target "block:x" not found'] as const;

  for (const [kind, director] of [["task", { runId: "r1", taskId: "T1" }], ["ad hoc", { runId: "r1" }]] as const) {
    it(`holds a hand-closed ${kind} run until Rex frees the pane`, async () => {
      await start();
      const run = watch(director);
      run.onClosedByHand();
      await sleep(50);
      assert.equal(sent.length, 0);
      await kill();
      waits[0](...closed);
      await until(() => sent.length === 1);
      assert.equal(sent[0].details.status, "cancelled");
    });
  }

  it("continues normally when the close is undone", async () => {
    await start();
    const run = watch({ runId: "r1" });
    run.onClosedByHand();
    await kill();
    waits[0](0, '{"exit_code":0}');
    await until(() => sent.length === 1);
    assert.equal(sent[0].details.status, "completed");
  });

  it("rechecks a freed pane while the process is still ending, and stays cancelled", async () => {
    await start();
    watch({ runId: "r1" });
    waits[0](...closed);
    await until(() => waits.length === 2);
    assert.equal(sent.length, 0);
    await kill();
    waits[1](...missing);
    await until(() => sent.length === 1);
    assert.equal(sent[0].details.status, "cancelled");
  });

  it("holds a missing pane with a live process, then reports it lost", async () => {
    await start();
    watch({ runId: "r1" });
    waits[0](...missing);
    await until(() => waits.length === 2);
    assert.equal(sent.length, 0);
    await kill();
    waits[1](...missing);
    await until(() => sent.length === 1);
    assert.equal(sent[0].details.status, "lost");
  });

  it("stops holding when the watcher detaches", async () => {
    await start();
    const run = watch({ runId: "r1" });
    waits[0](...missing);
    await sleep(50);
    run.abortController.abort("detach");
    await sleep(400);
    assert.equal(waits.length, 1);
    assert.equal(sent.length, 0);
    assert.equal(testApi.runningSubagents.get("r1"), run);
  });

  it("still ends an ordinary run at once when its pane is closed by hand", async () => {
    await start();
    watch().onClosedByHand();
    await until(() => sent.length === 1);
    assert.equal(sent[0].details.status, "cancelled");
  });

  it("does not hand over a finished director run while its process lives", async () => {
    await start();
    const run = watch({ runId: "r1" });
    let done = false;
    const finishing = testApi.finishSubagent(run, { kind: "sentinel" }).then(() => (done = true));
    await sleep(300);
    assert.equal(done, false);
    await kill();
    await finishing;
  });
});
