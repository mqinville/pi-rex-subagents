/**
 * Isolated workspaces: one detached Git worktree per task, next to the parent
 * checkout, recorded so that only the one we created is ever used or removed.
 *
 * Every Git call goes through `git`, which ignores the caller's GIT_*
 * environment and never runs hooks or commands configured by the repository.
 * A workspace starts from the parent's committed HEAD: uncommitted changes in
 * the parent are neither copied nor touched. Nothing here uses --force, so a
 * workspace that does not look exactly right is kept, not cleaned up.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";

/** Plain JSON, so callers can persist it. Paths are canonical and absolute. */
export interface Workspace {
  id: string;
  /** Root of the checkout the work will be integrated into. */
  parent: string;
  /** Root of the worker's checkout. */
  path: string;
  /** Commit the worker started from. */
  base: string;
  /** Git directory shared by both checkouts. */
  common: string;
  session: string;
  task: string;
  owner: string;
  run: string;
  /** Private Git directories of the two checkouts. */
  parentAdmin: string;
  admin: string;
  /** Inodes, to notice a directory that was replaced by another at the same path. */
  parentInode: string;
  commonInode: string;
  pathInode: string;
  adminInode: string;
}

const FIELDS = [
  "id", "parent", "path", "base", "common", "session", "task", "owner", "run",
  "parentAdmin", "admin", "parentInode", "commonInode", "pathInode", "adminInode",
] as const satisfies readonly (keyof Workspace)[];

/** Ownership record, kept in the worktree's private Git directory. */
const MARKER = "pi-workspace.json";
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

// ── Running Git ─────────────────────────────────────────────────────────────

/** `status` is Git's exit code, or null if it did not run to completion. */
export class GitError extends Error {
  readonly status: number | null;
  readonly stdout: string;
  constructor(message: string, status: number | null, stdout = "") {
    super(message);
    this.name = "GitError";
    this.status = status;
    this.stdout = stdout;
  }
}

/** Overrides for configuration that runs commands, hides changes or starts background work. */
const CONFIG = [
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "core.untrackedCache=false",
  "core.ignoreStat=false",
  "core.fileMode=true",
  "core.trustctime=true",
  "core.checkStat=default",
  "status.showUntrackedFiles=all",
  "submodule.recurse=false",
  "commit.gpgSign=false",
  "tag.gpgSign=false",
  "log.showSignature=false",
  // Cleanup needs the workspace's HEAD log. Once it exists, the worker's Git keeps adding to it.
  "core.logAllRefUpdates=true",
  "advice.graftFileDeprecated=false",
  "gc.auto=0",
  "maintenance.auto=false",
  "worktree.useRelativePaths=false",
].flatMap((entry) => ["-c", entry]);

const DIFF_COMMANDS = ["diff", "diff-tree", "diff-index", "diff-files", "show", "log"];

/** Configuration naming a command Git would run while checking out, comparing or merging. */
const DRIVERS = "^((filter\\..*\\.(clean|smudge|process))|(merge\\..*\\.driver)|(hook\\..*\\.command))$";
/** What `git lfs install --local` writes. */
const LFS = /^git-lfs (clean -- %f|smudge (--skip )?-- %f|filter-process( --skip)?)$/;

function environment(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return {
    ...env,
    LC_ALL: "C",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_GRAFT_FILE: "/dev/null",
    GIT_EDITOR: ":",
    GIT_SEQUENCE_EDITOR: ":",
    GIT_PAGER: "cat",
  };
}

/** One short line without control characters or URL credentials. */
function sanitize(text: string): string {
  return text
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
    .replace(/(\w:\/\/)[^\s/@]*@/g, "$1")
    .trim()
    .slice(0, 400);
}

function run(cwd: string, args: string[]): string {
  const result = spawnSync("git", [...CONFIG, ...args], {
    cwd,
    env: environment(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 256 * 1024 * 1024,
    timeout: 10 * 60_000,
  });
  const command = sanitize(args[0] ?? "");
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code ?? "unknown error";
    throw new GitError(`git ${command} could not run: ${code}`, null);
  }
  if (result.status !== 0) {
    const detail = sanitize(result.stderr) || (result.signal ?? `exit code ${result.status}`);
    throw new GitError(`git ${command} failed: ${detail}`, result.status, result.stdout);
  }
  return result.stdout;
}

/** Undefined when Git answers "no" (exit code 1). Other failures still throw. */
function maybe(call: () => string): string | undefined {
  try {
    return call();
  } catch (error) {
    if (error instanceof GitError && error.status === 1) return undefined;
    throw error;
  }
}

/** The user's own global drivers are trusted. A repository's are not, except plain Git LFS. */
function refuseDrivers(cwd: string): void {
  const found = maybe(() => run(cwd, ["config", "--null", "--show-scope", "--get-regexp", DRIVERS]));
  const parts = (found ?? "").split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const scope = parts[i];
    if (scope !== "local" && scope !== "worktree") continue;
    const [key, ...value] = parts[i + 1].split("\n");
    if (key.startsWith("filter.lfs.") && LFS.test(value.join("\n"))) continue;
    throw new Error(`This repository's Git config runs a command (${sanitize(key)}); isolated work does not support that`);
  }
}

/**
 * Runs Git without a shell and returns its output without trailing whitespace.
 * Throws a GitError when it fails.
 */
export function git(cwd: string, ...args: string[]): string {
  refuseDrivers(cwd);
  const [command, ...rest] = args;
  const safe = DIFF_COMMANDS.includes(command) ? [command, "--no-ext-diff", "--no-textconv", ...rest] : args;
  return run(cwd, safe).trimEnd();
}

// ── Checks ──────────────────────────────────────────────────────────────────

const inode = (path: string) => String(lstatSync(path, { bigint: true }).ino);
/** Canonical root, private Git directory and shared Git directory of the checkout at `cwd`. */
const locate = (cwd: string) =>
  git(cwd, "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir")
    .split("\n")
    .map((path) => realpathSync.native(path));
const isAncestor = (cwd: string, older: string, newer: string) =>
  maybe(() => git(cwd, "merge-base", "--is-ancestor", older, newer)) !== undefined;

function requireOid(value: string, what: string): void {
  if (!OID.test(value)) throw new Error(`${what} is not a full commit ID`);
}

/** `path` must still be the same real directory, not a link or a replacement. */
function requireDirectory(path: string, expected: string, what: string): void {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) throw new Error(`${what} is missing: ${sanitize(path)}`);
  if (!stat.isDirectory() || String(stat.ino) !== expected || realpathSync.native(path) !== path) {
    throw new Error(`${what} was moved or replaced: ${sanitize(path)}`);
  }
}

/** Checks only the parent checkout, so it also works once the workspace is gone. */
export function checkParent(w: Workspace): void {
  for (const field of FIELDS) {
    if (typeof w[field] !== "string" || !w[field]) throw new Error(`Workspace record has no ${field}`);
  }
  requireOid(w.base, "Workspace base");
  requireDirectory(w.parent, w.parentInode, "Parent checkout");
  requireDirectory(w.common, w.commonInode, "Parent Git directory");
  if (!isDeepStrictEqual(locate(w.parent), [w.parent, w.parentAdmin, w.common])) {
    throw new Error("Parent checkout now belongs to another repository");
  }
  git(w.parent, "cat-file", "-e", `${w.base}^{commit}`);
}

/** Reads a small Git pointer file, which must be a regular file. */
function pointer(path: string, prefix = ""): string {
  const text = lstatSync(path, { throwIfNoEntry: false })?.isFile() ? readFileSync(path, "utf8") : "";
  if (!text.startsWith(prefix) || !text.trim()) throw new Error("Workspace is no longer linked to its repository");
  return resolve(dirname(path), text.slice(prefix.length).replace(/\r?\n$/, ""));
}

function readMarker(admin: string): Partial<Workspace> {
  try {
    const path = join(admin, MARKER);
    if (lstatSync(path).isFile()) return JSON.parse(readFileSync(path, "utf8")) ?? {};
  } catch {
    // Missing or unreadable: not ours.
  }
  return {};
}

/**
 * Throws unless `w.path` is still the checkout we created, with our ownership
 * record. Unlike validateWorkspace it accepts any HEAD, so a worker that
 * switched branches can still be told to undo that.
 */
export function validateOwnership(w: Workspace): void {
  checkParent(w);
  if (dirname(w.path) !== dirname(w.parent) || w.path === w.parent) {
    throw new Error("Workspace is not next to its parent checkout");
  }
  if (dirname(w.admin) !== join(w.common, "worktrees")) throw new Error("Workspace has an unexpected Git directory");
  requireDirectory(w.path, w.pathInode, "Workspace");
  requireDirectory(w.admin, w.adminInode, "Workspace Git directory");
  if (
    pointer(join(w.path, ".git"), "gitdir: ") !== w.admin ||
    pointer(join(w.admin, "gitdir")) !== join(w.path, ".git") ||
    pointer(join(w.admin, "commondir")) !== w.common
  ) {
    throw new Error("Workspace is linked to another repository");
  }
  const marker = readMarker(w.admin);
  if (FIELDS.some((field) => marker[field] !== w[field])) {
    throw new Error("Workspace ownership record is missing or does not match");
  }
  if (!isDeepStrictEqual(locate(w.path), [w.path, w.admin, w.common])) {
    throw new Error("Git resolves the workspace to another checkout");
  }
}

/** Throws unless `w` is the workspace we created, detached at its base or a descendant. */
export function validateWorkspace(w: Workspace): void {
  validateOwnership(w);
  if (maybe(() => git(w.path, "symbolic-ref", "-q", "HEAD")) !== undefined) {
    throw new Error("Workspace has a branch checked out; it must stay detached");
  }
  if (!isAncestor(w.path, w.base, "HEAD")) throw new Error("Workspace HEAD no longer descends from its base");
}

/** Present while an operation is unfinished, or while another Git process is writing. */
const UNFINISHED = [
  "MERGE_HEAD", "MERGE_AUTOSTASH", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_START", "BISECT_LOG",
  "rebase-merge", "rebase-apply", "sequencer", "index.lock", "HEAD.lock",
];

/** Things `git status` never mentions, but deleting the directory would lose. */
function refuseHidden(directory: string, root = true): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name.toLowerCase() === ".git") {
      if (root) continue;
      throw new Error("Checkout contains a nested repository");
    }
    if (entry.isDirectory()) refuseHidden(join(directory, entry.name), false);
    else if (!entry.isFile() && !entry.isSymbolicLink()) throw new Error("Checkout contains a special file");
  }
}

/**
 * Throws unless everything in the checkout is committed. With `ignored`, ignored
 * files and nested repositories count too: use it before deleting the checkout.
 */
export function requireClean(cwd: string, ignored: boolean): void {
  const [, admin] = locate(cwd);
  const unfinished = UNFINISHED.find((name) => existsSync(join(admin, name)));
  if (unfinished) throw new Error(`Checkout has an unfinished Git operation (${unfinished})`);

  // "H" is an ordinary entry. Assume-unchanged and skip-worktree ones hide edits from status.
  for (const entry of git(cwd, "ls-files", "-v", "-s", "-z").split("\0")) {
    if (!entry) continue;
    if (entry.startsWith("H 160000 ")) throw new Error("Checkout contains a submodule");
    if (!entry.startsWith("H ")) throw new Error("Checkout has unmerged files or index flags that can hide changes");
  }
  const status = git(
    cwd, "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignore-submodules=none",
    ...(ignored ? ["--ignored=traditional"] : []),
  );
  const changes = status.split("\0").filter(Boolean);
  if (changes.length) {
    const onlyIgnored = changes.every((change) => change.startsWith("!!"));
    throw new Error(`Checkout has ${changes.length} ${onlyIgnored ? "ignored" : "uncommitted"} file(s)`);
  }
  if (ignored) refuseHidden(cwd);
}

// ── Lifecycle ───────────────────────────────────────────────────────────────

function requireLabel(value: string, what: string): void {
  if (typeof value !== "string" || !value.trim() || value.length > 4096 || /\p{Cc}/u.test(value)) {
    throw new Error(`Invalid workspace ${what}`);
  }
}

const lockReason = (id: string) => `pi workspace ${id}`;

/** Whether our lock is in place. Throws if someone else's is. */
function isLocked(w: Workspace): boolean {
  const path = join(w.admin, "locked");
  if (!lstatSync(path, { throwIfNoEntry: false })) return false;
  if (readFileSync(path, "utf8").trim() !== lockReason(w.id)) {
    throw new Error("Workspace was locked by someone else; unlock it first if it may be removed");
  }
  return true;
}

/** Commits dropped by an amend, reset or rebase exist only in the log that removal deletes. */
function refuseOrphans(w: Workspace): void {
  const seen = new Set(git(w.path, "rev-list", "--walk-reflogs", "HEAD", "--").split("\n").filter(Boolean));
  if (!seen.size) throw new Error("Workspace has no HEAD log, so dropped commits cannot be ruled out");
  const lost = git(
    w.parent, "rev-list", "--no-walk=unsorted", ...seen, "--not", "HEAD", "--branches", "--tags", "--remotes", "--",
  ).split("\n").filter(Boolean);
  if (lost.length) {
    throw new Error(
      `Workspace history has ${lost.length} commit(s) that no branch or tag keeps, such as ${lost[0]}. ` +
        "Put a branch or tag on them before removing it",
    );
  }
}

/** Whether Git has any record of a worktree at `path`. */
const isRegistered = (parent: string, path: string) =>
  git(parent, "worktree", "list", "--porcelain", "-z").split("\0").includes(`worktree ${path}`);

/**
 * Creates a workspace at the parent's committed HEAD. `parent` must be the root
 * of its checkout. Persist the result: it is the only proof of ownership that
 * `validateWorkspace` and `removeWorkspace` accept.
 */
export function createWorkspace(
  parent: string,
  session: string,
  task: string,
  owner: string,
  run: string,
): Workspace {
  requireLabel(session, "session");
  requireLabel(task, "task");
  requireLabel(owner, "owner");
  requireLabel(run, "run");

  const root = realpathSync.native(parent);
  const [top, parentAdmin, common] = locate(root);
  if (top !== root) throw new Error("Isolated work must start from the root of a Git checkout");
  if (existsSync(join(parentAdmin, MARKER))) throw new Error("Cannot create a workspace from another workspace");
  const base = maybe(() => git(root, "rev-parse", "--verify", "-q", "HEAD^{commit}"));
  if (!base) throw new Error("Isolated work needs at least one commit");
  if (
    git(root, "rev-parse", "--show-superproject-working-tree") ||
    git(root, "ls-tree", "-r", "-z", base).split("\0").some((entry) => entry.startsWith("160000 "))
  ) {
    throw new Error("Isolated work does not support submodules");
  }

  // mkdtemp makes it private (0700); Git accepts an existing empty directory.
  const path = realpathSync.native(mkdtempSync(join(dirname(root), `${basename(root)}.pi-`)));
  let admin: string | undefined;
  let kept = true;
  try {
    if (path.startsWith(root.endsWith(sep) ? root : root + sep)) {
      throw new Error("Workspace would be inside its parent checkout");
    }
    const id = randomUUID();
    // Locked, so "git worktree prune" or a stray "remove" leaves it alone.
    // No checkout yet: conditional includes can give the new worktree filters the parent does not have.
    git(root, "worktree", "add", "--quiet", "--detach", "--no-checkout", "--lock", "--reason", lockReason(id), path, base);
    [, admin] = locate(path);
    const w: Workspace = {
      id, parent: root, path, base, common, session, task, owner, run, parentAdmin, admin,
      parentInode: inode(root),
      commonInode: inode(common),
      pathInode: inode(path),
      adminInode: inode(admin),
    };
    writeFileSync(join(admin, MARKER), JSON.stringify(w, null, 2), { flag: "wx", mode: 0o600 });
    validateWorkspace(w);
    // Runs in the workspace, so its own effective config is checked before any file is written.
    git(path, "read-tree", "-m", "-u", base);
    // Line-ending rules or names that differ only by case can make a fresh checkout dirty.
    requireClean(path, true);
    return w;
  } catch (error) {
    // Only an empty directory Git knows nothing about is certainly ours to delete.
    try {
      if (!admin && !isRegistered(root, path)) {
        if (existsSync(path)) rmdirSync(path);
        kept = false;
      }
    } catch {
      // Unclear what is there, so it stays.
    }
    if (kept) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`${reason}. The incomplete checkout was kept at ${sanitize(path)}`, { cause: error });
    }
    throw error;
  }
}

/** Which of a workspace's three parts still exist. All or none, unless a removal failed halfway. */
function remains(w: Workspace): string[] {
  const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  return [
    ...(exists(w.path) ? [`files at ${sanitize(w.path)}`] : []),
    ...(exists(w.admin) ? [`Git metadata at ${sanitize(w.admin)}`] : []),
    ...(isRegistered(w.parent, w.path) ? ["its worktree registration"] : []),
  ];
}

function partlyRemoved(w: Workspace, left: string[], cause?: unknown): Error {
  const reason = cause instanceof Error ? ` (${cause.message})` : "";
  return new Error(
    `Workspace ${w.id} is only partly there, probably after an incomplete removal${reason}. ` +
      `Left: ${left.join(", ")}. Check and clean it up by hand`,
    { cause },
  );
}

/**
 * Deletes a workspace whose reviewed `head` was integrated. `integrated` is the
 * commit that brought it into the parent, and must be in the parent's HEAD.
 * Does nothing if a previous call already removed it.
 */
export function removeWorkspace(w: Workspace, head: string, integrated: string): void {
  const status = cleanupStatus(w, head, integrated);
  if (status === "gone") return;
  const locked = status === "locked";
  if (locked) git(w.parent, "worktree", "unlock", w.path);
  try {
    // Git itself refuses if files changed since, or if someone locked it again.
    git(w.parent, "worktree", "remove", w.path);
  } catch (error) {
    // Git deletes its metadata even when it could not delete every file.
    const left = remains(w);
    if (!left.length) return;
    const interrupted = error instanceof GitError && error.status === null;
    if (left.length < 3 || interrupted) throw partlyRemoved(w, left, error);
    try {
      if (locked) git(w.parent, "worktree", "lock", "--reason", lockReason(w.id), w.path);
    } catch {
      // The removal error is the one that matters.
    }
    throw error;
  }
  const left = remains(w);
  if (left.length) throw partlyRemoved(w, left);
}

/** Read-only preview. Removal always repeats all checks. */
export function cleanupStatus(w: Workspace, head: string, integrated: string) {
  requireOid(head, "Reviewed head");
  requireOid(integrated, "Integrated commit");
  checkParent(w);
  if (!isAncestor(w.parent, w.base, head) || !isAncestor(w.parent, head, integrated)) {
    throw new Error("The reviewed work is not part of the integrated commit");
  }
  if (!isAncestor(w.parent, integrated, "HEAD")) throw new Error("The integrated commit is not in the parent's HEAD");

  const before = remains(w);
  if (!before.length) return "gone";
  if (before.length < 3) throw partlyRemoved(w, before);

  validateWorkspace(w);
  if (git(w.path, "rev-parse", "--verify", "HEAD^{commit}") !== head) {
    throw new Error("Workspace has commits that were not reviewed");
  }
  if (git(w.path, "for-each-ref", "--count=1", "refs/worktree", "refs/bisect", "refs/rewritten")) {
    throw new Error("Workspace has private refs that would be lost");
  }
  refuseOrphans(w);
  const locked = isLocked(w);
  requireClean(w.path, true);
  return locked ? "locked" : "unlocked";
}
