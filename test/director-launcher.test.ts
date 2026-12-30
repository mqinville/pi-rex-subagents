import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import { createWorkspace, git, type Workspace } from "../pi-extension/subagents/director/worktree.ts";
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

test("root-bound task work is not resumed from another directory", t => {
  const root = scratch(t);
  const resume = (cwd: string, requireRoot?: boolean) => () => checkResumeWorkspace(
    { sessionFile: "/s.jsonl", sessionId: null },
    { ...loadout, cwd, workspace: undefined },
    { runId: "r", taskId: "T1", requireRoot },
    { session: "parent", owner: "ann", artifactDir: root, cwd: root },
  );
  assert.throws(resume(join(root, "sub"), true), /must run in/);
  assert.doesNotThrow(resume(root, true));
  assert.doesNotThrow(resume(join(root, "sub")));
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

/** A real workspace and an ungated script that records where it ran. */
function isolated(t: TestContext) {
  const dir = realpathSync(scratch(t));
  const parent = join(dir, "it's a repo");
  mkdirSync(parent);
  git(parent, "init", "--quiet");
  git(parent, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "--allow-empty", "-m", "base");
  const w: Workspace = createWorkspace(parent, "parent", "T1", "ann", "r1");
  const out = join(dir, "out");
  const exit = join(dir, "exit");
  const script: string = buildLaunchScript({
    header: [], env: {}, workspace: w, pidFile: join(dir, "pid"), exitCodeFile: exit,
    argv: ["/bin/sh", "-c", `echo "$PWD:\${GIT_DIR-}\${GIT_WORK_TREE-}\${GIT_INDEX_FILE-}" > "$0"`, out],
  });
  const run = () => spawnSync("/bin/bash", ["-c", script], {
    cwd: dir, timeout: 10_000,
    env: { ...process.env, GIT_DIR: "/x", GIT_WORK_TREE: "/y", GIT_INDEX_FILE: "/z" },
  });
  const refused = () => {
    assert.equal(run().status, 1);
    assert.equal(readFileSync(exit, "utf8"), "1\n");
    assert.ok(!existsSync(out), "Pi must not start");
  };
  return { dir, parent, w, out, run, refused };
}

test("an isolated script runs in its own checkout, without inherited Git redirects", t => {
  const { w, out, run } = isolated(t);
  const result = run();
  assert.equal(result.status, 0, String(result.stderr));
  assert.equal(readFileSync(out, "utf8"), `${w.path}:\n`);
});

const commit = (cwd: string) =>
  git(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "--allow-empty", "-m", "more");

const changes: Record<string, (s: ReturnType<typeof isolated>) => void> = {
  "a missing checkout": ({ w }) => rmSync(w.path, { recursive: true }),
  "a plain directory": ({ w }) => { renameSync(w.path, `${w.path}-old`); mkdirSync(w.path); },
  "a copy with the same .git pointer": ({ w }) => {
    renameSync(w.path, `${w.path}-old`);
    cpSync(`${w.path}-old`, w.path, { recursive: true });
  },
  "another repository": ({ w }) => {
    renameSync(w.path, `${w.path}-old`);
    mkdirSync(w.path);
    git(w.path, "init", "--quiet");
  },
  "a replaced Git directory": ({ w }) => {
    renameSync(w.admin, `${w.admin}-old`);
    cpSync(`${w.admin}-old`, w.admin, { recursive: true });
  },
  "a redirected .git pointer": ({ w }) => writeFileSync(join(w.path, ".git"), `gitdir: ${w.common}\n`),
  "a redirected back pointer": ({ w }) => writeFileSync(join(w.admin, "gitdir"), "/elsewhere/.git\n"),
  "a redirected common directory": ({ w }) => writeFileSync(join(w.admin, "commondir"), ".\n"),
  "a changed marker": ({ w }) => writeFileSync(join(w.admin, "pi-workspace.json"), "{}"),
  "a moved HEAD": ({ w }) => commit(w.path),
  "a checked-out branch": ({ w }) => git(w.path, "checkout", "--quiet", "-b", "work"),
};

for (const [what, change] of Object.entries(changes)) {
  test(`an isolated script does not start Pi with ${what}`, t => {
    const s = isolated(t);
    change(s);
    s.refused();
  });
}
