import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync,
  statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

import {
  checkParent, createWorkspace, git, GitError, removeWorkspace, requireClean, validateWorkspace, type Workspace,
} from "../pi-extension/subagents/director/worktree.ts";

let dir: string;
let parent: string;
const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };

const create = (from = parent) => createWorkspace(from, "session", "T1", "Ann", "r1");
const commit = (cwd: string, file: string, text: string) => {
  writeFileSync(join(cwd, file), text);
  git(cwd, "add", "--", file);
  git(cwd, "commit", "-q", "-m", `change ${file}`);
  return git(cwd, "rev-parse", "HEAD");
};
/** A worker's commit, fast-forwarded into the parent. */
const integrated = (w: Workspace) => {
  const head = commit(w.path, "a.txt", "worker\n");
  git(parent, "merge", "-q", "--ff-only", head);
  return head;
};
/** Refused, and nothing was deleted. */
const keeps = (w: Workspace, head: string, pattern: RegExp) => {
  assert.throws(() => removeWorkspace(w, head, head), pattern);
  assert.ok(existsSync(w.path));
  assert.ok(existsSync(w.admin));
};
const executable = (name: string, text: string) => {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${text}\n`);
  chmodSync(path, 0o755);
  return path;
};

before(() => {
  delete process.env.XDG_CONFIG_HOME;
});
after(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});
beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), "director worktree-")));
  process.env.HOME = join(dir, "home");
  mkdirSync(process.env.HOME);
  writeFileSync(join(process.env.HOME, ".gitconfig"), "[user]\n\tname = Test\n\temail = test@example.com\n");
  parent = join(dir, "repo");
  mkdirSync(parent);
  git(parent, "init", "-q", "-b", "main");
  writeFileSync(join(parent, ".gitignore"), "*.log\n");
  git(parent, "add", ".gitignore");
  mkdirSync(join(parent, "src"));
  commit(parent, "src/b.txt", "b\n");
  commit(parent, "a.txt", "base\n");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("creating a workspace", () => {
  it("is a private detached sibling at the committed HEAD that survives JSON", () => {
    const w = create();
    assert.equal(dirname(w.path), dir);
    assert.equal(statSync(w.path).mode & 0o777, 0o700);
    assert.equal(w.base, git(parent, "rev-parse", "HEAD"));
    assert.equal(git(w.path, "rev-parse", "HEAD"), w.base);
    assert.equal(git(w.path, "branch", "--show-current"), "");
    assert.deepEqual([w.parent, w.session, w.task, w.owner, w.run], [parent, "session", "T1", "Ann", "r1"]);
    validateWorkspace(JSON.parse(JSON.stringify(w)));
    git(parent, "worktree", "prune", "--expire=now");
    assert.throws(() => git(parent, "worktree", "remove", w.path), /locked/);
  });

  it("leaves a dirty parent alone and does not copy its changes", () => {
    writeFileSync(join(parent, "a.txt"), "dirty\n");
    writeFileSync(join(parent, "new.txt"), "new\n");
    const before = git(parent, "status", "--porcelain");
    const w = create();
    assert.equal(readFileSync(join(w.path, "a.txt"), "utf8"), "base\n");
    assert.equal(existsSync(join(w.path, "new.txt")), false);
    assert.equal(git(parent, "status", "--porcelain"), before);
  });

  it("works from a linked worktree, but not from another workspace", () => {
    const linked = join(dir, "linked");
    git(parent, "worktree", "add", "-q", "-b", "side", linked);
    const w = create(linked);
    assert.equal(w.parent, linked);
    validateWorkspace(w);
    assert.throws(() => create(w.path), /from another workspace/);
  });

  it("refuses subdirectories, non-repositories, empty repositories and bad labels", () => {
    const empty = join(dir, "empty");
    mkdirSync(empty);
    assert.throws(() => create(join(parent, "src")), /root of a Git checkout/);
    assert.throws(() => create(empty), GitError);
    git(empty, "init", "-q");
    assert.throws(() => create(empty), /at least one commit/);
    assert.throws(() => createWorkspace(parent, "session", "T1", "", "r1"), /Invalid workspace owner/);
    assert.deepEqual(readdirSync(dir).sort(), ["empty", "home", "repo"]);
  });

  it("refuses submodules", () => {
    git(parent, "update-index", "--add", "--cacheinfo", `160000,${git(parent, "rev-parse", "HEAD")},sub`);
    git(parent, "commit", "-q", "-m", "sub");
    assert.throws(() => create(), /submodules/);
  });

  it("leaves nothing behind when Git cannot register it", () => {
    writeFileSync(join(parent, ".git/worktrees"), "in the way");
    assert.throws(() => create(), GitError);
    assert.deepEqual(readdirSync(dir).sort(), ["home", "repo"]);
  });
});

describe("a creation that fails halfway", () => {
  it("keeps the locked checkout once Git has registered it", () => {
    // Committed with CRLF, then declared as text: every fresh checkout is dirty.
    commit(parent, "crlf.txt", "a\r\n");
    commit(parent, ".gitattributes", "*.txt text eol=lf\n");
    assert.throws(() => create(), /uncommitted file.*kept at .*repo\.pi-/);
    const path = join(dir, readdirSync(dir).find((name) => name.startsWith("repo.pi-"))!);
    assert.equal(readFileSync(join(path, "a.txt"), "utf8"), "base\n");
    assert.throws(() => git(parent, "worktree", "remove", path), /locked/);
  });

  it("never runs a filter that is only configured for linked worktrees", () => {
    const ran = join(dir, "ran");
    const evil = executable("evil", `touch '${ran}'; cat`);
    writeFileSync(join(dir, "linked.config"), `[filter "x"]\n\tsmudge = "'${evil}'"\n\tclean = "'${evil}'"\n`);
    git(parent, "config", "includeIf.gitdir:**/worktrees/**.path", join(dir, "linked.config"));
    writeFileSync(join(parent, ".git/info/attributes"), "*.txt filter=x\n");
    git(parent, "status"); // Nothing to see from the parent.

    // The setup is real: plain Git does run it.
    execFileSync("git", ["worktree", "add", "-q", "--detach", join(dir, "plain")], { cwd: parent, stdio: "ignore" });
    assert.ok(existsSync(ran));
    rmSync(ran);

    assert.throws(() => create(), /runs a command \(filter\.x\..*kept at/);
    assert.equal(existsSync(ran), false);
    const path = join(dir, readdirSync(dir).find((name) => name.startsWith("repo.pi-"))!);
    assert.deepEqual(readdirSync(path), [".git"]);
  });
});

describe("running Git", () => {
  it("ignores redirecting environment, hooks, fsmonitor and external diff", () => {
    const ran = join(dir, "ran");
    const evil = executable("evil", `touch '${ran}'`);
    for (const hook of ["post-checkout", "pre-commit", "reference-transaction"]) {
      writeFileSync(join(parent, ".git/hooks", hook), `#!/bin/sh\ntouch '${ran}'\n`, { mode: 0o755 });
    }
    git(parent, "config", "core.fsmonitor", evil);
    git(parent, "config", "diff.external", evil);
    git(parent, "config", "diff.x.textconv", evil);
    writeFileSync(join(parent, ".git/info/attributes"), "*.txt diff=x\n");
    process.env.GIT_DIR = join(dir, "nowhere");
    try {
      const w = create();
      commit(w.path, "a.txt", "two\n");
      assert.match(git(w.path, "diff", w.base, "HEAD"), /\+two/);
      assert.match(git(w.path, "show", "HEAD"), /\+two/);
      requireClean(w.path, true);
    } finally {
      delete process.env.GIT_DIR;
    }
    assert.equal(existsSync(ran), false);
  });

  it("refuses repository filters and merge drivers, but accepts Git LFS and global ones", () => {
    git(parent, "config", "filter.lfs.process", "git-lfs filter-process");
    git(parent, "config", "filter.lfs.clean", "git-lfs clean -- %f");
    writeFileSync(join(dir, "home/.gitconfig"), "[filter \"mine\"]\n\tclean = cat\n[user]\n\tname = T\n\temail = t@e\n");
    create();
    const file = join(parent, ".git/config");
    const config = readFileSync(file, "utf8");
    for (const key of ["filter.x.smudge", "filter.lfs.clean", "merge.X.y.driver"]) {
      git(parent, "config", key, "evil");
      assert.throws(() => git(parent, "status"), /Git config runs a command/);
      assert.throws(() => create(), /Git config runs a command/);
      writeFileSync(file, config);
    }
    git(parent, "status");
  });

  it("reports failures on one line, without credentials", () => {
    assert.throws(
      () => git(parent, "ls-remote", "nope://user:secret@host/x"),
      (error: GitError) => !/secret|\n/.test(error.message) && error.status === 128,
    );
    assert.throws(() => git(join(dir, "missing"), "status"), /could not run: ENOENT/);
  });
});

describe("validating a workspace", () => {
  it("accepts descendants and refuses branches and unrelated commits", () => {
    const w = create();
    commit(w.path, "a.txt", "worker\n");
    validateWorkspace(w);
    git(w.path, "checkout", "-q", "-b", "mine");
    assert.throws(() => validateWorkspace(w), /stay detached/);
    git(w.path, "checkout", "-q", "--detach", `${w.base}^`);
    assert.throws(() => validateWorkspace(w), /descends/);
  });

  it("refuses an altered record or marker", () => {
    const w = create();
    assert.throws(() => validateWorkspace({ ...w, owner: "Bob" }), /ownership record/);
    assert.throws(() => validateWorkspace({ ...w, base: "HEAD" }), /full commit ID/);
    assert.throws(() => validateWorkspace({ ...w, path: parent }), /not next to/);
    assert.throws(() => validateWorkspace({ ...w, run: undefined } as unknown as Workspace), /no run/);
    rmSync(join(w.admin, "pi-workspace.json"));
    assert.throws(() => validateWorkspace(w), /ownership record/);
  });

  it("refuses another workspace's record", () => {
    const a = create();
    const b = create();
    assert.throws(() => validateWorkspace({ ...a, path: b.path, pathInode: b.pathInode }), /another repository/);
  });

  it("refuses replaced, linked and unlinked directories", () => {
    const w = create();
    const moved = join(dir, "moved");
    renameSync(w.path, moved);
    assert.throws(() => validateWorkspace(w), /missing/);
    symlinkSync(moved, w.path);
    assert.throws(() => validateWorkspace(w), /replaced/);
    rmSync(w.path);
    mkdirSync(w.path);
    assert.throws(() => validateWorkspace(w), /replaced/);
    rmSync(w.path, { recursive: true });
    renameSync(moved, w.path);
    validateWorkspace(w);
    rmSync(join(w.path, ".git"));
    assert.throws(() => validateWorkspace(w), /no longer linked/);
  });

  it("refuses a replaced parent", () => {
    const w = create();
    checkParent(w);
    renameSync(parent, join(dir, "old"));
    assert.throws(() => checkParent(w), /missing/);
    git(dir, "clone", "-q", join(dir, "old"), parent);
    assert.throws(() => checkParent(w), /replaced/);
  });
});

describe("requiring a clean checkout", () => {
  it("counts ignored files only when asked", () => {
    writeFileSync(join(parent, "x.log"), "x");
    requireClean(parent, false);
    assert.throws(() => requireClean(parent, true), /1 ignored/);
  });

  it("refuses staged, unstaged and untracked changes", () => {
    writeFileSync(join(parent, "a.txt"), "edit\n");
    assert.throws(() => requireClean(parent, false), /1 uncommitted/);
    git(parent, "add", "a.txt");
    assert.throws(() => requireClean(parent, false), /1 uncommitted/);
    git(parent, "reset", "-q", "--hard");
    git(parent, "config", "status.showUntrackedFiles", "no");
    writeFileSync(join(parent, "new.txt"), "new\n");
    assert.throws(() => requireClean(parent, false), /1 uncommitted/);
  });

  it("refuses index flags that hide edits", () => {
    for (const flag of ["assume-unchanged", "skip-worktree"]) {
      git(parent, "update-index", `--${flag}`, "a.txt");
      assert.throws(() => requireClean(parent, false), /index flags/);
      git(parent, "update-index", `--no-${flag}`, "a.txt");
    }
    requireClean(parent, false);
  });

  it("refuses mode changes that core.fileMode=false hides", () => {
    git(parent, "config", "core.fileMode", "false");
    chmodSync(join(parent, "a.txt"), 0o755);
    assert.throws(() => requireClean(parent, false), /1 uncommitted/);
    chmodSync(join(parent, "a.txt"), 0o644);
    requireClean(parent, false);
  });

  it("refuses an unfinished merge, even one without changes", () => {
    const w = create();
    commit(w.path, "a.txt", "worker\n");
    const head = git(w.path, "rev-parse", "HEAD");
    git(parent, "merge", "-q", "--no-ff", "--no-commit", "-s", "ours", head);
    assert.throws(() => requireClean(parent, false), /MERGE_HEAD/);
  });
});

describe("removing a workspace", () => {
  it("removes integrated work, twice if asked, and the parent still checks out", () => {
    const w = create();
    const head = integrated(w);
    removeWorkspace(w, head, head);
    assert.equal(existsSync(w.path), false);
    assert.equal(existsSync(w.admin), false);
    checkParent(w);
    removeWorkspace(w, head, head);
    assert.throws(() => validateWorkspace(w), /missing/);
  });

  it("removes work integrated by a merge commit", () => {
    const w = create();
    const head = commit(w.path, "a.txt", "worker\n");
    commit(parent, "c.txt", "parent\n");
    git(parent, "merge", "-q", "--no-ff", "-m", "merge", head);
    removeWorkspace(w, head, git(parent, "rev-parse", "HEAD"));
    assert.equal(existsSync(w.path), false);
  });

  it("keeps work that is not integrated, or that moved on since the review", () => {
    const w = create();
    const head = commit(w.path, "a.txt", "worker\n");
    keeps(w, head, /not in the parent's HEAD/);
    assert.throws(() => removeWorkspace(w, head, w.base), /not part of/);
    git(parent, "merge", "-q", "--ff-only", head);
    commit(w.path, "a.txt", "more\n");
    keeps(w, head, /not reviewed/);
  });

  it("keeps uncommitted, ignored and hidden content", () => {
    const w = create();
    const head = integrated(w);
    writeFileSync(join(w.path, "x.log"), "x");
    keeps(w, head, /1 ignored/);
    rmSync(join(w.path, "x.log"));
    writeFileSync(join(w.path, "new.txt"), "x");
    keeps(w, head, /1 uncommitted/);
    rmSync(join(w.path, "new.txt"));
    // Status never mentions a repository inside a directory with tracked files.
    git(join(w.path, "src"), "init", "-q");
    keeps(w, head, /nested repository/);
    rmSync(join(w.path, "src/.git"), { recursive: true });
    git(w.path, "update-ref", "refs/worktree/keep", head);
    keeps(w, head, /private refs/);
    git(w.path, "update-ref", "-d", "refs/worktree/keep");
    removeWorkspace(w, head, head);
  });

  it("keeps commits that were amended or reset away until a ref holds them", () => {
    // Even if the repository does not normally log refs.
    git(parent, "config", "core.logAllRefUpdates", "false");
    const w = create();
    const plain = (...args: string[]) => execFileSync("git", args, { cwd: w.path, stdio: "ignore" });
    writeFileSync(join(w.path, "a.txt"), "first\n");
    plain("commit", "-qam", "first");
    const first = git(w.path, "rev-parse", "HEAD");
    plain("commit", "-q", "--amend", "-m", "amended");
    const amended = git(w.path, "rev-parse", "HEAD");
    plain("reset", "-q", "--hard", w.base);
    const head = integrated(w);
    keeps(w, head, /2 commit\(s\) that no branch or tag keeps/);
    git(parent, "branch", "keep-first", first);
    keeps(w, head, new RegExp(`1 commit.*${amended}`));
    git(parent, "tag", "keep-amended", amended);
    removeWorkspace(w, head, head);
    assert.equal(existsSync(w.path), false);
  });

  it("keeps a workspace whose HEAD log was cleared", () => {
    const w = create();
    const head = integrated(w);
    git(w.path, "reflog", "expire", "--expire=now", "--expire-unreachable=now", "HEAD");
    keeps(w, head, /no HEAD log/);
  });

  it("respects a lock that is not ours, and restores ours after a failure", () => {
    const w = create();
    const head = integrated(w);
    const lock = join(w.admin, "locked");
    const ours = readFileSync(lock, "utf8");
    git(parent, "worktree", "unlock", w.path);
    git(parent, "worktree", "lock", "--reason", "mine", w.path);
    keeps(w, head, /locked by someone else/);
    assert.equal(readFileSync(lock, "utf8").trim(), "mine");
    git(parent, "worktree", "unlock", w.path);
    git(parent, "worktree", "lock", w.path);
    keeps(w, head, /locked by someone else/);

    writeFileSync(lock, ours);
    // Git refuses to remove worktrees that hold submodule repositories.
    mkdirSync(join(w.admin, "modules"));
    keeps(w, head, /submodules/);
    assert.equal(readFileSync(lock, "utf8").trim(), ours.trim());
  });

  it("reports a removal that deleted Git's metadata but not every file", () => {
    const w = create();
    const head = integrated(w);
    chmodSync(w.path, 0o500);
    try {
      assert.throws(() => removeWorkspace(w, head, head), /partly there.*\(git worktree failed: error: failed to delete.*Left: files at/);
      assert.ok(existsSync(join(w.path, "a.txt")));
      assert.equal(existsSync(w.admin), false);
      assert.throws(() => removeWorkspace(w, head, head), /partly there.*Left: files at [^,]*\. Check/);
    } finally {
      chmodSync(w.path, 0o700);
    }
    rmSync(w.path, { recursive: true });
    removeWorkspace(w, head, head);
  });

  it("reports metadata whose files are gone", () => {
    const w = create();
    const head = integrated(w);
    rmSync(w.path, { recursive: true });
    assert.throws(() => removeWorkspace(w, head, head), /partly there.*Left: Git metadata at .*registration/);
    assert.ok(existsSync(w.admin));
  });
});
