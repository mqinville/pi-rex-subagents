import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import {
  loadoutSidecarPath,
  readSubagentLoadout,
  registerName,
  resolveNameInRegistry,
  type SubagentLoadout,
} from "../pi-extension/subagents/session.ts";

const { buildLaunchScript, checkResumeWorkspace, assertOutsideWorkspaces } = (subagentsModule as any).__test__;

function scratch(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "director-launcher-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const loadout: SubagentLoadout = {
  agent: "worker", toolAllowlist: null, model: null, thinking: null, systemPromptMode: null,
  identity: null, spawnable: null, autoExit: true, cwd: "/repo/wt", agentDir: null, workspace: "w1",
};
const workspace = { id: "w1", path: "/repo/wt", session: "parent", owner: "ann", task: "T1" };
const entry = { sessionFile: "/s.jsonl", sessionId: null, workspace: { id: "w1", path: "/repo/wt" } };

test("an isolated session is never resumed raw, by another session or worker, or elsewhere", t => {
  const run = { session: "parent", owner: "ann", artifactDir: scratch(t), cwd: "/repo" };
  const resume = (e: object, l: object, w?: object, r: object = {}) => () =>
    checkResumeWorkspace(e, l, w && { runId: "r2", taskId: "T1", workspace: w }, { ...run, ...r });
  const shared = { ...loadout, cwd: "/repo", workspace: undefined };
  const sharedEntry = { ...entry, workspace: undefined };

  // Director off: claim() yields no assignment at all, or one without a workspace.
  assert.throws(resume(entry, loadout), /only its director task/);
  assert.throws(() => checkResumeWorkspace(entry, loadout, { runId: "r2" }, run), /only its director task/);
  // Either record alone is enough to refuse.
  assert.throws(resume(sharedEntry, loadout), /only its director task/);
  assert.throws(resume(entry, shared), /only its director task/);

  assert.throws(resume(sharedEntry, shared, workspace), /did not run there/);
  assert.throws(resume(entry, { ...loadout, workspace: "w2" }, workspace), /did not run there/);
  assert.throws(resume(entry, { ...loadout, cwd: "/repo" }, workspace), /did not run there/);
  assert.throws(resume(entry, loadout, { ...workspace, path: "/elsewhere" }), /did not run there/);
  assert.throws(resume(entry, loadout, workspace, { session: "other" }), /another session/);
  assert.throws(resume(entry, loadout, workspace, { owner: "bob" }), /belongs to worker ann/);
  assert.throws(resume(entry, loadout, { ...workspace, task: "T2" }), /belongs to task T2/);

  assert.doesNotThrow(resume(sharedEntry, shared));
});

test("an owned checkout stays off limits to other workers, even after its name is reused", t => {
  const dir = scratch(t);
  const path = join(dir, "wt");
  mkdirSync(join(path, "src"), { recursive: true });
  registerName(dir, "ann", { sessionFile: "/a.jsonl", sessionId: null, workspace: { id: "w1", path } });
  registerName(dir, "ann", { sessionFile: "/b.jsonl", sessionId: null });
  assert.equal(resolveNameInRegistry(dir, "ann")!.workspace, undefined);

  for (const cwd of [path, join(path, "src")]) {
    assert.throws(() => assertOutsideWorkspaces(dir, cwd), /inside isolated workspace w1/);
    assert.throws(() => assertOutsideWorkspaces(dir, cwd, "w2"), /inside isolated workspace w1/);
    assert.doesNotThrow(() => assertOutsideWorkspaces(dir, cwd, "w1"));
  }
  assert.doesNotThrow(() => assertOutsideWorkspaces(dir, dir));
  assert.doesNotThrow(() => assertOutsideWorkspaces(dir, `${path}-other`));
});

test("the loadout keeps the workspace id and rejects an unusable one", t => {
  const file = join(scratch(t), "s.jsonl");
  const read = (value: object) => {
    writeFileSync(loadoutSidecarPath(file), JSON.stringify(value));
    return readSubagentLoadout(file, "worker");
  };
  assert.equal(read(loadout)?.workspace, "w1");
  assert.equal(read({ ...loadout, workspace: "" }), null);
  assert.equal(read({ ...loadout, workspace: null }), null);
  assert.equal(read({ ...loadout, cwd: null }), null);
  assert.ok(read({ ...loadout, workspace: undefined }));
});

test("an isolated script runs only at the checkout root, without inherited Git redirects", t => {
  const dir = scratch(t);
  const path = join(dir, "it's a checkout");
  const out = join(dir, "out");
  const exit = join(dir, "exit");
  mkdirSync(path); // validated, so present, when a real script is written
  const script = buildLaunchScript({
    header: [], env: {}, cwd: path, isolated: true, pidFile: join(dir, "pid"), exitCodeFile: exit,
    argv: ["/bin/sh", "-c", `echo "$(pwd -P):\${GIT_DIR-}\${GIT_WORK_TREE-}\${GIT_INDEX_FILE-}" > '${out}'`],
  });
  const run = () => spawnSync("/bin/bash", ["-c", script], {
    cwd: dir, timeout: 3000,
    env: { ...process.env, GIT_DIR: "/x", GIT_WORK_TREE: "/y", GIT_INDEX_FILE: "/z" },
  });

  rmSync(path, { recursive: true });
  assert.equal(run().status, 1); // missing
  assert.equal(readFileSync(exit, "utf8"), "1\n");
  mkdirSync(path);
  assert.equal(run().status, 1); // a plain directory is not the checkout
  assert.ok(!existsSync(out));
  writeFileSync(join(path, ".git"), "gitdir: elsewhere\n");
  assert.equal(run().status, 0);
  assert.match(readFileSync(out, "utf8"), /it's a checkout:\n$/);
});
