import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  integrate,
  integrated,
  planIntegration,
  withIntegrationLock,
  type Plan,
} from "../pi-extension/subagents/director/integration.ts";
import { createWorkspace, type Workspace } from "../pi-extension/subagents/director/worktree.ts";

let root: string;
let parent: string;
let w: Workspace;

const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trimEnd();
const head = (cwd: string) => sh(cwd, "rev-parse", "HEAD");
const read = (path: string) => readFileSync(join(parent, path), "utf8");

function put(cwd: string, path: string, text: string) {
  mkdirSync(dirname(join(cwd, path)), { recursive: true });
  writeFileSync(join(cwd, path), text);
}

function commit(cwd: string, files: Record<string, string> = {}): string {
  for (const [path, text] of Object.entries(files)) put(cwd, path, text);
  sh(cwd, "add", "-A", "-f");
  sh(cwd, "commit", "-q", "--allow-empty", "-m", "change");
  return head(cwd);
}

/** The refusal must leave the parent's branch, index and tracked files alone. */
function refuses(call: () => unknown, reason: RegExp) {
  const before = [head(parent), sh(parent, "status", "--porcelain")];
  assert.throws(call, reason);
  assert.deepEqual([head(parent), sh(parent, "status", "--porcelain")], before);
}

const lockFile = () => join(w.common, "pi-integration.lock");

/** Runs `call` with a git that first runs `script` whenever `command` is used. $GIT is the real one. */
function withGit(command: string, script: string, call: () => void) {
  const bin = join(root, "bin");
  const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\nGIT='${real}'\ncase " $* " in *" ${command} "*)\n${script}\n;; esac\nexec "$GIT" "$@"\n`,
    { mode: 0o755 },
  );
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    call();
  } finally {
    process.env.PATH = path;
  }
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "director-integration-")));
  parent = join(root, "repo");
  mkdirSync(parent);
  sh(parent, "init", "-q", "-b", "main");
  sh(parent, "config", "user.name", "Test");
  sh(parent, "config", "user.email", "test@example.invalid");
  sh(parent, "config", "commit.gpgSign", "false");
  commit(parent, { "a.txt": "a\n", "b.txt": "b\n", "dir/x.txt": "x\n", ".gitignore": "*.log\ncache\ncache/\n" });
  w = createWorkspace(parent, "session", "T1", "Ann", "run");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("integration", () => {
  it("fast-forwards to exactly the reviewed commit", () => {
    const reviewed = commit(w.path, { "new/file.txt": "new\n" });
    const before = head(parent);
    const plan = planIntegration(w, reviewed);
    assert.deepEqual([plan.parent, plan.branch, plan.target, plan.head], [before, "refs/heads/main", reviewed, reviewed]);
    assert.equal(head(parent), before);
    assert.equal(integrated(w, plan), false);

    integrate(w, plan);
    assert.equal(head(parent), reviewed);
    assert.equal(read("new/file.txt"), "new\n");
    assert.equal(integrated(w, plan), true);
    assert.equal(existsSync(join(w.common, "pi-integration.lock")), false);
    refuses(() => integrate(w, plan), /out of date: parent/);
  });

  it("merges when the parent moved on, whatever the branch's merge options are", () => {
    const reviewed = commit(w.path, { "a.txt": "worker\n" });
    const mine = commit(parent, { "b.txt": "parent\n" });
    sh(parent, "config", "branch.main.mergeOptions", "--squash --no-ff -s ours");
    const plan = planIntegration(w, reviewed);
    integrate(w, plan);
    assert.equal(head(parent), plan.target);
    assert.equal(sh(parent, "show", "-s", "--format=%P %s"), `${mine} ${reviewed} Merge T1 by Ann`);
    assert.deepEqual([read("a.txt"), read("b.txt")], ["worker\n", "parent\n"]);
    assert.equal(integrated(w, plan), true);
  });

  it("accepts work the parent already contains without changing anything", () => {
    const reviewed = commit(w.path, { "a.txt": "worker\n" });
    sh(parent, "merge", "-q", "--ff-only", reviewed);
    const later = commit(parent, { "b.txt": "later\n" });
    const plan = planIntegration(w, reviewed);
    assert.equal(plan.target, later);
    integrate(w, plan);
    assert.equal(head(parent), later);
    assert.equal(integrated(w, plan), true);
  });

  it("names the conflicting paths", () => {
    const reviewed = commit(w.path, { "a.txt": "worker\n", "dir/x.txt": "worker\n", "b.txt": "same\n" });
    commit(parent, { "a.txt": "parent\n", "dir/x.txt": "parent\n", "b.txt": "same\n" });
    refuses(() => planIntegration(w, reviewed), /conflicts with refs\/heads\/main in: a\.txt, dir\/x\.txt$/);
  });

  it("refuses unreviewed or uncommitted worker changes", () => {
    const reviewed = commit(w.path, { "a.txt": "worker\n" });
    const plan = planIntegration(w, reviewed);
    refuses(() => planIntegration(w, reviewed.slice(0, 10)), /full commit ID/);
    put(w.path, "a.txt", "more\n");
    refuses(() => integrate(w, plan), /uncommitted/);
    commit(w.path);
    refuses(() => integrate(w, plan), /not at the reviewed commit/);
  });

  it("refuses a parent that changed since approval", () => {
    const plan = planIntegration(w, commit(w.path, { "a.txt": "worker\n" }));
    put(parent, "untracked.txt", "mine");
    refuses(() => integrate(w, plan), /uncommitted/);
    rmSync(join(parent, "untracked.txt"));
    sh(parent, "checkout", "-q", "-b", "other");
    refuses(() => integrate(w, plan), /out of date: branch/);
    sh(parent, "checkout", "-q", "--detach");
    refuses(() => integrate(w, plan), /not on a branch/);
    sh(parent, "checkout", "-q", "main");
    commit(parent, { "b.txt": "parent\n" });
    refuses(() => integrate(w, plan), /out of date: parent/);
  });

  it("refuses hidden edits, unfinished operations and shared branches", () => {
    const reviewed = commit(w.path, { "a.txt": "worker\n" });
    sh(parent, "update-index", "--assume-unchanged", "a.txt");
    put(parent, "a.txt", "hidden edit\n");
    refuses(() => planIntegration(w, reviewed), /index flags/);
    assert.equal(read("a.txt"), "hidden edit\n");
    sh(parent, "update-index", "--no-assume-unchanged", "a.txt");
    sh(parent, "checkout", "-q", "a.txt");

    writeFileSync(join(parent, ".git/MERGE_HEAD"), `${reviewed}\n`);
    refuses(() => planIntegration(w, reviewed), /unfinished Git operation/);
    rmSync(join(parent, ".git/MERGE_HEAD"));

    sh(parent, "worktree", "add", "-q", "--force", join(root, "second"), "main");
    refuses(() => planIntegration(w, reviewed), /more than one worktree/);
  });

  it("refuses a forged plan", () => {
    const reviewed = commit(w.path, { "a.txt": "worker\n" });
    commit(parent, { "b.txt": "parent\n" });
    const plan = planIntegration(w, reviewed);
    const forged = sh(parent, "commit-tree", plan.tree, "-p", plan.parent, "-m", "one parent");
    refuses(() => integrate(w, { ...plan, target: forged }), /not the planned result/);
    refuses(() => integrate(w, { ...plan, tree: sh(parent, "rev-parse", "HEAD^{tree}") }), /out of date: tree/);
    refuses(() => integrate(w, { ...plan, extra: "x" } as Plan), /not valid/);
    refuses(() => integrate(w, { ...plan, target: "--help" }), /not valid/);
  });

  // [name, what the worker commits, what the parent ignores]
  const collisions: [string, string, string][] = [
    ["file over file", "keep.log", "keep.log"],
    ["file over directory", "cache", "cache/data"],
    ["directory over file", "cache/data", "cache"],
    ["nested file", "cache/deep/data", "cache/deep/data"],
  ];
  for (const [name, added, ignored] of collisions) {
    it(`keeps ignored files: ${name}`, () => {
      const plan = planIntegration(w, commit(w.path, { [added]: "worker\n" }));
      put(parent, ignored, "precious\n");
      refuses(() => planIntegration(w, plan.head), /not tracked by Git and would be overwritten/);
      refuses(() => integrate(w, plan), /not tracked by Git and would be overwritten/);
      assert.equal(read(ignored), "precious\n");
    });
  }

  it("keeps an ignored file inside a tracked directory that becomes a file", () => {
    rmSync(join(w.path, "dir"), { recursive: true });
    const reviewed = commit(w.path, { dir: "now a file\n" });
    put(parent, "dir/keep.log", "precious\n");
    refuses(() => planIntegration(w, reviewed), /dir\/keep\.log in the parent/);
    rmSync(join(parent, "dir/keep.log"));
    integrate(w, planIntegration(w, reviewed));
    assert.equal(read("dir"), "now a file\n");
  });

  it("does not write through an ignored symlink", () => {
    const outside = join(root, "outside");
    mkdirSync(outside);
    const reviewed = commit(w.path, { "cache/data": "worker\n" });
    symlinkSync(outside, join(parent, "cache"));
    refuses(() => planIntegration(w, reviewed), /cache in the parent/);
    assert.deepEqual(readdirSync(outside), []);
  });

  it("allows ignored files that are not in the way, and renames that only change case", () => {
    put(parent, "cache/data", "precious\n");
    put(parent, "dir/keep.log", "precious\n");
    renameSync(join(w.path, "a.txt"), join(w.path, "tmp"));
    sh(w.path, "rm", "-q", "--cached", "a.txt");
    renameSync(join(w.path, "tmp"), join(w.path, "A.txt"));
    integrate(w, planIntegration(w, commit(w.path)));
    assert.ok(readdirSync(parent).includes("A.txt"));
    assert.deepEqual([read("cache/data"), read("dir/keep.log")], ["precious\n", "precious\n"]);
  });

  it("runs no hooks and stops at a lock left by another integration", () => {
    const plan = planIntegration(w, commit(w.path, { "a.txt": "worker\n" }));
    const lock = lockFile();
    writeFileSync(lock, "1\n");
    refuses(() => integrate(w, plan), /Another integration is running/);
    assert.equal(existsSync(lock), true);
    rmSync(lock);
    for (const hook of ["post-merge", "reference-transaction"]) {
      writeFileSync(join(parent, ".git/hooks", hook), `#!/bin/sh\ntouch '${join(root, "ran")}'\n`, { mode: 0o755 });
    }
    integrate(w, plan);
    assert.equal(existsSync(join(root, "ran")), false);
  });

  it("moves nothing when the parent switches branch just before the update", () => {
    const plan = planIntegration(w, commit(w.path, { "a.txt": "worker\n" }));
    sh(parent, "branch", "other");
    withGit("update-ref", '"$GIT" symbolic-ref HEAD refs/heads/other', () =>
      refuses(() => integrate(w, plan), /switched to another branch\.$/),
    );
    assert.equal(sh(parent, "symbolic-ref", "HEAD"), "refs/heads/other");
    assert.deepEqual([sh(parent, "rev-parse", "main"), sh(parent, "rev-parse", "other")], [plan.parent, plan.parent]);
    assert.equal(read("a.txt"), "a\n");
    assert.equal(existsSync(join(parent, ".git/HEAD.lock")), false);
    assert.equal(existsSync(lockFile()), false);
  });

  it("moves nothing when the parent commits or edits just before the update", () => {
    const plan = planIntegration(w, commit(w.path, { "a.txt": "worker\n", "keep.log": "worker\n" }));
    withGit("update-ref", "echo edited > b.txt", () =>
      assert.throws(() => integrate(w, plan), /has uncommitted changes\.$/),
    );
    sh(parent, "checkout", "-q", "b.txt");
    withGit("update-ref", "echo precious > keep.log", () =>
      refuses(() => integrate(w, plan), /keep\.log in the parent is not tracked/),
    );
    assert.equal(read("keep.log"), "precious\n");
    rmSync(join(parent, "keep.log"));
    withGit("update-ref", '"$GIT" commit -q --allow-empty -m mine', () =>
      assert.throws(() => integrate(w, plan), /could not prepare the branch update/),
    );
    assert.equal(sh(parent, "rev-parse", "HEAD^"), plan.parent);
    assert.equal(read("a.txt"), "a\n");
  });

  it("blocks switching and committing while the files are updated", () => {
    const plan = planIntegration(w, commit(w.path, { "a.txt": "worker\n" }));
    const log = join(root, "log");
    const attempt = (args: string) => `"$GIT" ${args} 2>/dev/null; echo $? >> '${log}'`;
    withGit("read-tree", [attempt("checkout -q -b evil"), attempt("commit -q --allow-empty -m evil")].join("\n"), () =>
      integrate(w, plan),
    );
    assert.doesNotMatch(readFileSync(log, "utf8"), /^0$/m);
    assert.equal(readFileSync(log, "utf8").trim().split("\n").length, 2);
    assert.equal(integrated(w, plan), true);
  });

  it("keeps the branch and the lock when the worker is killed", () => {
    const plan = planIntegration(w, commit(w.path, { "a.txt": "worker\n" }));
    withGit("read-tree", "kill -9 $PPID; exit 1", () => assert.throws(() => integrate(w, plan), /was killed \(SIGKILL\)/));
    assert.equal(head(parent), plan.parent);
    assert.equal(integrated(w, plan), false);
    assert.throws(() => integrate(w, plan), /Another integration is running/);
    rmSync(lockFile());
    integrate(w, plan);
  });

  it("warns that the files may have moved when updating them fails", () => {
    const plan = planIntegration(w, commit(w.path, { "a.txt": "worker\n" }));
    withGit("read-tree", "exit 1", () => refuses(() => integrate(w, plan), /may already be updated/));
    assert.equal(integrated(w, plan), false);
  });

  it("refuses a Git that is too old or cannot hold a ref transaction", () => {
    const reviewed = commit(w.path, { "a.txt": "worker\n" });
    const plan = planIntegration(w, reviewed);
    withGit("version", "echo git version 2.37.9; exit 0", () => {
      refuses(() => planIntegration(w, reviewed), /needs Git 2\.38 or later/);
      refuses(() => integrate(w, plan), /needs Git 2\.38 or later/);
    });
    withGit("update-ref", "echo 'fatal: unknown command: start' >&2; exit 128", () =>
      refuses(() => integrate(w, plan), /could not start the branch update: fatal: unknown command: start$/),
    );
    assert.equal(read("a.txt"), "a\n");
  });

  it("holds one lock from approval to result", () => {
    const plan = planIntegration(w, commit(w.path, { "a.txt": "worker\n" }));
    refuses(() => integrate(w, plan, () => assert.fail("board not saved")), /board not saved/);
    assert.equal(existsSync(lockFile()), false);
    // The worker must not touch anything once the lock is not the one it was given.
    refuses(() => integrate(w, plan, () => writeFileSync(lockFile(), "someone else")), /removed or taken over/);
    assert.equal(readFileSync(lockFile(), "utf8"), "someone else");
    rmSync(lockFile());

    const steps: unknown[] = [];
    const result = withIntegrationLock(w, () => {
      integrate(w, plan, () => steps.push(existsSync(lockFile()), head(parent) === plan.parent));
      steps.push(existsSync(lockFile()));
      return integrated(w, plan);
    });
    assert.deepEqual([result, ...steps], [true, true, true, true]);
    assert.equal(existsSync(lockFile()), false);
    assert.throws(() => withIntegrationLock(w, async () => {}), /must be synchronous/);
  });

  it("recovers only an exact, clean result, without the worker's checkout", () => {
    const plan = planIntegration(w, commit(w.path, { "a.txt": "worker\n" }));
    integrate(w, plan);
    sh(parent, "worktree", "unlock", w.path);
    sh(parent, "worktree", "remove", w.path);
    assert.equal(integrated(w, plan), true);
    assert.equal(integrated(w, { ...plan, tree: plan.parent }), false);
    assert.equal(integrated(w, { ...plan, head: plan.parent }), false);
    assert.equal(integrated({ ...w, parentInode: "1" }, plan), false);
    put(parent, "a.txt", "edited\n");
    assert.equal(integrated(w, plan), false);
    sh(parent, "checkout", "-q", "a.txt");
    commit(parent);
    assert.equal(integrated(w, plan), false);
  });

  it("works through jiti from an installed package", () => {
    const plan = planIntegration(w, commit(w.path, { "a.txt": "worker\n" }));
    const pkg = join(root, "node_modules/pi-rex-subagents");
    cpSync(new URL("../pi-extension", import.meta.url), join(pkg, "pi-extension"), { recursive: true });
    writeFileSync(join(pkg, "package.json"), '{"type":"module"}');
    const module = pathToFileURL(join(pkg, "pi-extension/subagents/director/integration.ts")).href;
    const script = `
      import { createJiti } from ${JSON.stringify(jitiUrl())};
      const m = await createJiti(import.meta.url, { moduleCache: false }).import(${JSON.stringify(module)});
      m.integrate(...JSON.parse(process.argv[1]));`;
    execFileSync(process.execPath, ["--input-type=module", "-e", script, JSON.stringify([w, plan])], { stdio: "pipe" });
    assert.equal(integrated(w, plan), true);
  });
});

/** The jiti that Pi itself uses. */
function jitiUrl(): string {
  const pi = import.meta.resolve("@earendil-works/pi-coding-agent");
  for (let dir = new URL(".", pi); ; dir = new URL("..", dir)) {
    const file = new URL("node_modules/jiti/lib/jiti.mjs", dir);
    if (existsSync(file)) return file.href;
    if (dir.pathname === "/") throw new Error("jiti not found");
  }
}
