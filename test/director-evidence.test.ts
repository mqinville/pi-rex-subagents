import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { inspect, PAGE } from "../pi-extension/subagents/director/evidence.ts";
import { createWorkspace, type Workspace } from "../pi-extension/subagents/director/worktree.ts";

let dir: string;
let parent: string;
let w: Workspace;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();
const write = (root: string, path: string, content: string) => writeFileSync(join(root, path), content);
const commit = (cwd: string, message: string) => {
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", message);
  return git(cwd, "rev-parse", "HEAD");
};
const all = () => {
  let text = "";
  for (let offset: number | undefined = 0; offset !== undefined; ) {
    const page: string = inspect(w, offset).text;
    const footer = page.lastIndexOf("\n[characters ");
    text += page.slice(0, footer);
    const next = /next offset (\d+)/.exec(page.slice(footer));
    offset = next ? Number(next[1]) : undefined;
  }
  return text;
};

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "director-evidence-")));
  parent = join(dir, "repo");
  mkdirSync(parent);
  git(parent, "init", "-q", "-b", "main");
  write(parent, ".gitignore", "ignored.txt\n");
  write(parent, "a.txt", "one\n");
  write(parent, "old.txt", "a file that keeps enough content\nto be detected\nas renamed\n");
  commit(parent, "base");
  w = createWorkspace(parent, "session", "T1", "Ann", "run1");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("director evidence", () => {
  it("reports a clean, unchanged workspace", () => {
    const e = inspect(w);
    assert.equal(e.clean, true);
    assert.equal(e.head, w.base);
    assert.deepEqual(e.paths, []);
    assert.match(e.text, /## Commits \(0\)/);
    assert.match(e.text, /unchanged since base/);
  });

  it("shows commits, renames, stats and the patch", () => {
    write(w.path, "a.txt", "two\n");
    git(w.path, "mv", "old.txt", "new.txt");
    const head = commit(w.path, "change things");
    const e = inspect(w);
    assert.equal(e.clean, true);
    assert.equal(e.head, head);
    assert.deepEqual(e.paths, ["a.txt", "new.txt", "old.txt"]);
    assert.ok(e.text.includes(`${head} change things`));
    assert.match(e.text, /R100\t"old\.txt" -> "new\.txt"/);
    assert.match(e.text, /1\t1\ta\.txt/);
    assert.match(e.text, /^\+two$/m);
  });

  it("separates pending changes, never reads untracked files and writes nothing", () => {
    write(w.path, "a.txt", "staged\n");
    git(w.path, "add", "a.txt");
    write(w.path, "a.txt", "unstaged\n");
    write(w.path, "loose\n\u001b[2J.txt", "UNTRACKED-CONTENT\n");
    write(w.path, "ignored.txt", "x\n");
    utimesSync(join(w.path, "old.txt"), new Date(), new Date(Date.now() + 5000));
    const index = join(w.admin, "index");
    const before = [readFileSync(index), statSync(index).mtimeMs];
    const e = inspect(w);
    assert.deepEqual([readFileSync(index), statSync(index).mtimeMs], before);
    assert.equal(e.clean, false);
    assert.match(e.text, /NOT CLEAN/);
    assert.match(e.text, /## Staged diff[\s\S]*^\+staged$/m);
    assert.match(e.text, /## Unstaged diff[\s\S]*^\+unstaged$/m);
    assert.ok(e.text.includes('"loose\\n\\u001b[2J.txt"'));
    assert.ok(!e.text.includes("\u001b"));
    assert.ok(!e.text.includes("UNTRACKED-CONTENT"));
    assert.ok(!e.paths.includes("ignored.txt"));
  });

  it("is not clean when index flags hide an edit", () => {
    git(w.path, "update-index", "--assume-unchanged", "a.txt");
    write(w.path, "a.txt", "hidden\n");
    const e = inspect(w);
    assert.equal(e.clean, false);
    assert.deepEqual(e.paths, ["a.txt"]);
  });

  it("withholds credential files, including renamed ones, and redacts tokens", () => {
    write(parent, ".env", "value: hunter2hunter2\n");
    commit(parent, "env");
    w = createWorkspace(parent, "session", "T2", "Ann", "run2");
    write(w.path, "deploy.sh", "DB_PASSWORD=swordfish\n");
    write(w.path, "config.js", `const apiKey = "abcdefgh12345678";\nconst token = getToken();\n// ghp_${"a".repeat(30)}\n`);
    write(w.path, "notes.txt", "-----BEGIN PRIVATE KEY-----\nKEYBODY\n-----END PRIVATE KEY-----\nafter\n");
    commit(w.path, `add ghp_${"b".repeat(30)}`);
    git(w.path, "mv", ".env", "settings.txt");
    commit(w.path, "rename");
    write(w.path, "x.pem", "PEMBODY\n");
    git(w.path, "add", "x.pem");
    const text = all();
    for (const secret of ["hunter2", "swordfish", "abcdefgh12345678", "aaaaaaaaaa", "bbbbbbbbbb", "KEYBODY", "PEMBODY"]) {
      assert.ok(!text.includes(secret), secret);
    }
    assert.match(text, /Content withheld[^\n]*"x\.pem"/);
    assert.match(text, /getToken\(\)/);
    assert.match(text, /^\+after$/m);
  });

  it("reports parent drift and overlapping files", () => {
    write(w.path, "a.txt", "worker\n");
    write(w.path, "b.txt", "worker\n");
    commit(w.path, "worker");
    write(parent, "a.txt", "parent\n");
    const moved = commit(parent, "parent moved");
    write(parent, "b.txt", "uncommitted\n");
    const e = inspect(w);
    assert.equal(e.clean, true);
    assert.ok(e.text.includes(`HEAD ${moved} (moved since base)`));
    assert.match(e.text, /## Overlapping paths[^\n]*\(2\)\n"a\.txt"\n"b\.txt"/);
  });

  it("pages a large diff without losing any of it", () => {
    write(w.path, "big.txt", Array.from({ length: 3000 }, (_, i) => `line ${i}`).join("\n") + "\n");
    commit(w.path, "big");
    const first = inspect(w);
    assert.ok(first.text.length < PAGE + 200);
    assert.match(first.text, new RegExp(`next offset ${PAGE};`));
    const text = all();
    assert.match(text, /^\+line 0$/m);
    assert.match(text, /^\+line 2999$/m);
    assert.match(inspect(w, 10 ** 9).text, /; end; head/);
    assert.throws(() => inspect(w, -1), /offset/);
  });

  it("refuses a workspace that is no longer the detached one", () => {
    git(w.path, "switch", "-qc", "other");
    assert.throws(() => inspect(w), /detached/);
  });
});
