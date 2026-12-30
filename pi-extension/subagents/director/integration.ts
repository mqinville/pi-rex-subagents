/**
 * Brings one reviewed worker commit into the parent checkout.
 *
 * `planIntegration` works out the exact result without touching the checkout:
 * at most it adds an unreferenced merge commit to the object database. What
 * the user approves is that plan. `integrate` hands it to a separate process
 * that can do nothing else: it recomputes the plan, refuses any difference and
 * then fast-forwards the parent branch. While it updates the files it holds
 * Git's own locks on HEAD and the branch, so neither can be switched or moved
 * under it. No shell and no model are involved.
 *
 * Nothing is ever rolled back. After a failure or a crash, `integrated` says
 * whether the parent is exactly at the planned result.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, lstatSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { checkParent, git, GitError, requireClean, validateWorkspace, type Workspace } from "./worktree.ts";

export interface Plan {
  /** The reviewed worker commit. */
  head: string;
  /** Parent HEAD the plan was made for. */
  parent: string;
  /** Full ref name of the parent's branch. */
  branch: string;
  /**
   * Commit the branch moves to: `head` itself, or a merge of `parent` and
   * `head`. Equal to `parent` when it already contains `head`: approving such a
   * plan changes nothing, it only confirms that the work is in.
   */
  target: string;
  /** Tree of `target`. */
  tree: string;
}

const LOCK = "pi-integration.lock";
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const GITLINK = "160000";
const PLAN_KEYS = ["head", "parent", "branch", "target", "tree"] as const;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const isAncestor = (cwd: string, a: string, b: string) => git(cwd, "rev-list", "--max-count=1", a, "--not", b) === "";
const printable = (path: string) => path.replace(/\p{C}/gu, "?");

/** `merge-tree --write-tree` is the newest thing used here. */
function requireGit(cwd: string): void {
  const version = git(cwd, "version");
  const [, major, minor] = /(\d+)\.(\d+)/.exec(version) ?? [];
  if (!major || Number(major) < 2 || (major === "2" && Number(minor) < 38)) {
    throw new Error(`Integration needs Git 2.38 or later, not "${version}".`);
  }
}

/** The target when no merge commit is needed. */
function directTarget(cwd: string, parent: string, head: string): string | undefined {
  if (isAncestor(cwd, head, parent)) return parent;
  return isAncestor(cwd, parent, head) ? head : undefined;
}

/** The merged tree. Throws with the conflicting paths when there is no clean one. */
function mergedTree(cwd: string, branch: string, parent: string, head: string): string {
  if (git(cwd, "merge-base", "--all", parent, head).split("\n").length !== 1) {
    throw new Error("The histories have more than one merge base. Integrate by hand.");
  }
  try {
    // Never move files into a renamed directory without asking, whatever the user's config says.
    const args = ["merge-tree", "--write-tree", "--no-messages", "--name-only", "-z", parent, head];
    return git(cwd, "-c", "merge.directoryRenames=conflict", ...args).replace(/\0$/, "");
  } catch (error) {
    if (!(error instanceof GitError) || error.status !== 1) throw error;
    const paths = [...new Set(error.stdout.split("\0").slice(1).filter(Boolean))].map(printable);
    const more = paths.length > 10 ? ` and ${paths.length - 10} more` : "";
    throw new Error(`The reviewed commit conflicts with ${branch} in: ${paths.slice(0, 10).join(", ")}${more}`);
  }
}

/** The attached branch and HEAD of a parent that has nothing pending. */
function parentState(cwd: string): { branch: string; parent: string } {
  let branch: string;
  try {
    branch = git(cwd, "symbolic-ref", "--quiet", "HEAD");
  } catch {
    throw new Error("The parent checkout is not on a branch.");
  }
  if (!branch.startsWith("refs/heads/")) throw new Error(`The parent checkout is on ${branch}, not on a branch.`);
  requireClean(cwd, false);
  const checkouts = git(cwd, "worktree", "list", "--porcelain").split("\n").filter((line) => line === `branch ${branch}`);
  if (checkouts.length !== 1) throw new Error(`${branch} is checked out in more than one worktree.`);
  return { branch, parent: git(cwd, "rev-parse", "--verify", "HEAD^{commit}") };
}

/** Refuses when moving `from` to `to` would replace a file Git does not track. */
function requireNoCollisions(cwd: string, from: string, to: string): void {
  // Raw records: ":oldmode newmode oldoid newoid status", then the path.
  const fields = git(cwd, "diff-tree", "-r", "-z", "--raw", "--no-renames", from, to).split("\0");
  const added: string[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [oldMode, newMode, , , status] = fields[i].slice(1).split(" ");
    if (oldMode === GITLINK || newMode === GITLINK) {
      throw new Error(`${printable(fields[i + 1])} is a submodule change. Integrate it by hand.`);
    }
    if (status === "A") added.push(fields[i + 1]);
  }
  if (!added.length) return;

  // Where case is ignored, "Readme" on disk may be the tracked "README" being renamed.
  const ignoreCase = git(cwd, "config", "--type=bool", "--default=false", "core.ignoreCase") === "true";
  const key = (path: string) => (ignoreCase ? path.toLowerCase() : path);
  const magic = ignoreCase ? ":(top,literal,icase)" : ":(top,literal)";
  const tracked = new Set(git(cwd, "ls-files", "-z").split("\0").map(key));
  const checked = new Set<string>();
  const refuse = (path: string): never => {
    throw new Error(`${printable(path)} in the parent is not tracked by Git and would be overwritten. Move it away first.`);
  };
  for (const path of added) {
    const parts = path.split("/");
    for (let n = 1; n <= parts.length; n++) {
      const prefix = parts.slice(0, n).join("/");
      if (checked.has(prefix)) continue;
      const stat = lstatSync(join(cwd, prefix), { throwIfNoEntry: false });
      if (!stat) break;
      if (!stat.isDirectory()) {
        // A tracked file here is one that the target deletes. Clean, so nothing is lost.
        if (!tracked.has(key(prefix))) refuse(prefix);
        break;
      }
      if (n < parts.length) checked.add(prefix);
      else {
        // Without exclude options this lists ignored files too.
        const inside = git(cwd, "ls-files", "--others", "-z", "--", magic + prefix).split("\0")[0];
        if (inside) refuse(inside);
      }
    }
  }
}

/** Everything about the plan except how `target` is made. */
function inspect(w: Workspace, head: string): Omit<Plan, "target"> {
  if (!OID.test(head)) throw new Error("The reviewed commit must be a full commit ID.");
  requireGit(w.parent);
  validateWorkspace(w);
  requireClean(w.path, false);
  if (git(w.path, "rev-parse", "--verify", "HEAD^{commit}") !== head) {
    throw new Error("The worker's checkout is not at the reviewed commit.");
  }
  const { branch, parent } = parentState(w.parent);
  if (!isAncestor(w.parent, w.base, head)) throw new Error("The reviewed commit does not descend from the worker's base.");
  if (!isAncestor(w.parent, w.base, parent)) throw new Error(`${branch} no longer contains the commit the worker started from.`);
  const direct = directTarget(w.parent, parent, head);
  const tree = direct
    ? git(w.parent, "rev-parse", "--verify", `${direct}^{tree}`)
    : mergedTree(w.parent, branch, parent, head);
  if (!OID.test(tree)) throw new Error("Git did not return a tree for the result.");
  requireNoCollisions(w.parent, parent, tree);
  return { head, parent, branch, tree };
}

export function planIntegration(w: Workspace, head: string): Plan {
  const state = inspect(w, head);
  const target =
    directTarget(w.parent, state.parent, head) ??
    git(w.parent, "commit-tree", state.tree, "-p", state.parent, "-p", head, "-m", `Merge ${w.task} by ${w.owner}`);
  return { ...state, target };
}

function requirePlan(value: unknown): asserts value is Plan {
  const plan = value as Record<string, unknown> | null;
  const valid =
    !!plan &&
    typeof plan === "object" &&
    Object.keys(plan).length === PLAN_KEYS.length &&
    PLAN_KEYS.every((key) => typeof plan[key] === "string" && (key === "branch" || OID.test(plan[key]))) &&
    (plan.branch as string).startsWith("refs/heads/");
  if (!valid) throw new Error("The integration plan is not valid.");
}

/** Whether `target` has exactly the planned tree and the planned ancestry. */
function isPlannedTarget(w: Workspace, plan: Plan): boolean {
  const [target, tree, parents] = git(w.parent, "show", "-s", "--format=%H%n%T%n%P", plan.target).split("\n");
  const direct = directTarget(w.parent, plan.parent, plan.head);
  return (
    target === plan.target &&
    tree === plan.tree &&
    (direct ? target === direct : parents === `${plan.parent} ${plan.head}`) &&
    isAncestor(w.parent, w.base, plan.head)
  );
}

/** Refuses a plan that is not what planning would propose right now. */
function revalidate(w: Workspace, plan: Plan): void {
  const now = inspect(w, plan.head);
  for (const key of ["parent", "branch", "tree"] as const) {
    if (now[key] !== plan[key]) throw new Error(`The approved plan is out of date: ${key} was ${plan[key]}, now ${now[key]}.`);
  }
  if (!isPlannedTarget(w, plan)) throw new Error("The approved commit is not the planned result.");
}

interface Lock {
  path: string;
  /** What the file says while it is ours. */
  content: string;
  /** Leave the file: something may still be running. */
  keep: boolean;
}

/** Locks this process holds, by path. */
const locks = new Map<string, Lock>();

function requireLock(lock: Pick<Lock, "path" | "content">): void {
  let content: string | undefined;
  try {
    content = readFileSync(lock.path, "utf8");
  } catch {}
  if (content !== lock.content) throw new Error("The integration lock was removed or taken over.");
}

/**
 * Runs `fn` while no other integration can run in this repository. `fn` must be
 * synchronous and may call `integrate`. If Pi dies meanwhile, the lock stays
 * until someone has looked at the parent and deletes it.
 */
export function withIntegrationLock<T>(w: Workspace, fn: () => T): T {
  // Vouches for the directory that gets the lock.
  checkParent(w);
  const path = join(w.common, LOCK);
  if (locks.has(path)) return fn();
  let fd: number;
  try {
    fd = openSync(path, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw new Error(`Another integration is running in this repository. If none is, inspect the parent and delete ${path}.`);
  }
  const lock: Lock = { path, content: `${randomUUID()} process ${process.pid}\n`, keep: false };
  try {
    writeSync(fd, lock.content);
  } catch (error) {
    unlinkSync(path);
    throw error;
  } finally {
    closeSync(fd);
  }
  locks.set(path, lock);
  try {
    const result = fn();
    if (result instanceof Promise) throw new Error("Work under the integration lock must be synchronous.");
    return result;
  } finally {
    locks.delete(path);
    // The outcome is already decided. A lock that stays behind stops the next integration.
    try {
      if (!lock.keep) {
        requireLock(lock);
        unlinkSync(path);
      }
    } catch {}
  }
}

/**
 * Moves the branch and the files together. The ref transaction is prepared
 * first, which locks HEAD and the branch and checks the old commit. Only then
 * are the files updated and the transaction committed. Git drops a prepared
 * transaction when its input ends, so if this process dies the branch stays.
 */
async function fastForward(w: Workspace, plan: Plan, lock: Pick<Lock, "path" | "content">): Promise<void> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const child = spawn(
    "git",
    ["-c", "core.hooksPath=/dev/null", "update-ref", "-m", `pi: integrate ${w.task}`, "--stdin"],
    { cwd: w.parent, env: { ...env, LC_ALL: "C" }, stdio: "pipe" },
  );
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (text: string) => (stderr += text));
  // A dead child also shows up as a missing answer, which is what gets reported.
  child.stdin.on("error", () => {});
  child.on("error", (error) => (stderr += error.message));
  const closed = new Promise<void>((done) => child.once("close", () => done()));
  const answers = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = async (command: string, before = "") => {
    child.stdin.write(`${before}${command}\n`);
    const { value } = await answers.next();
    if (value === `${command}: ok`) return;
    child.stdin.end();
    await closed;
    throw new Error(`Git could not ${command} the branch update: ${printable(stderr.trim()) || "no answer"}`);
  };

  let updating = false;
  try {
    await send("start");
    // Through HEAD, because Git then locks HEAD as well as the branch it points to.
    await send("prepare", `update HEAD ${plan.target} ${plan.parent}\n`);

    // Nobody can switch or commit from here on. Check what could have changed just before.
    if (git(w.parent, "symbolic-ref", "--quiet", "HEAD") !== plan.branch) {
      throw new Error("The parent switched to another branch.");
    }
    if (git(w.parent, "rev-parse", "--verify", "HEAD^{commit}") !== plan.parent) throw new Error("The parent branch moved.");
    if (git(w.parent, "status", "--porcelain", "-z", "--no-renames", "--untracked-files=all")) {
      throw new Error("The parent has uncommitted changes.");
    }
    // read-tree protects changed and untracked files, but overwrites ignored ones. So this comes last.
    requireNoCollisions(w.parent, plan.parent, plan.tree);
    requireLock(lock);
    updating = true;
    git(w.parent, "read-tree", "-m", "-u", plan.parent, plan.target);
    await send("commit");
  } catch (error) {
    const note = updating ? " The parent's files may already be updated although the branch is not. Inspect it by hand." : "";
    throw new Error(message(error) + note);
  } finally {
    child.stdin.end();
    await closed;
  }
}

/** Runs in the dedicated process only. Reads one approved plan from stdin and applies it. */
export async function runIntegrationWorker(): Promise<void> {
  const { workspace: w, plan, lock } = JSON.parse(readFileSync(0, "utf8")) as {
    workspace: Workspace;
    plan: unknown;
    lock: Pick<Lock, "path" | "content">;
  };
  requirePlan(plan);
  requireLock(lock);
  revalidate(w, plan);
  if (plan.target !== plan.parent) await fastForward(w, plan, lock);
  if (!integrated(w, plan)) throw new Error("Git finished, but the parent is not cleanly at the approved commit. Inspect it by hand.");
}

/**
 * Pi loads this file through jiti, but the worker is plain Node, which refuses
 * TypeScript below node_modules, where installed packages live. The hook strips
 * the types itself.
 */
const BOOT = `
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";
registerHooks({
  load(url, context, next) {
    if (!url.startsWith("file:") || !url.endsWith(".ts")) return next(url, context);
    return { format: "module", shortCircuit: true, source: stripTypeScriptTypes(readFileSync(fileURLToPath(url), "utf8")) };
  },
});
try {
  await (await import(process.argv[1])).runIntegrationWorker();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
`;

/**
 * Applies a plan the user approved. Throws unless the parent ended up exactly at
 * the planned commit. `beforeStart` runs under the integration lock before
 * anything changes, to record the approval; if it throws, nothing is started.
 */
export function integrate(w: Workspace, plan: Plan, beforeStart?: () => void): void {
  requirePlan(plan);
  withIntegrationLock(w, () => {
    beforeStart?.();
    const lock = locks.get(join(w.common, LOCK))!;
    const env = { ...process.env };
    // Would load other code into the worker.
    delete env.NODE_OPTIONS;
    const result = spawnSync(process.execPath, ["--no-warnings", "--input-type=module", "--eval", BOOT, import.meta.url], {
      cwd: w.parent,
      env,
      input: JSON.stringify({ workspace: w, plan, lock: { path: lock.path, content: lock.content } }),
      encoding: "utf8",
      windowsHide: true,
    });
    if (result.signal) {
      // Its Git may have outlived it.
      lock.keep = true;
      throw new Error(`The integration worker was killed (${result.signal}). Inspect the parent, then delete ${lock.path}.`);
    }
    if (result.error) throw new Error(`The integration worker failed: ${result.error.message}`);
    if (result.status !== 0) {
      throw new Error(result.stderr.trim() || `The integration worker stopped early (exit ${result.status}).`);
    }
  });
}

/**
 * Whether the parent is on the planned branch, exactly at the planned commit
 * and clean. False when anything is off or cannot be read. Works without the
 * worker's checkout, so it can settle an integration that Pi did not see end.
 * A plan that changes nothing (`target` equals `parent`) is true even before it
 * was approved, so callers must record the approval themselves.
 */
export function integrated(w: Workspace, plan: Plan): boolean {
  try {
    requirePlan(plan);
    checkParent(w);
    const now = parentState(w.parent);
    return now.branch === plan.branch && now.parent === plan.target && isPlannedTarget(w, plan);
  } catch {
    return false;
  }
}
