/**
 * Brings one reviewed worker commit into the parent checkout.
 *
 * `planIntegration` works out the exact result without touching the checkout:
 * at most it adds an unreferenced merge commit to the object database. What
 * the user approves is that plan. `integrate` hands it to a separate process
 * that can do nothing else: it recomputes the plan, refuses any difference and
 * then fast-forwards the parent branch. No shell and no model are involved.
 *
 * Nothing is ever rolled back. After a failure or a crash, `integrated` says
 * whether the parent is exactly at the planned result.
 */
import { spawnSync } from "node:child_process";
import { closeSync, lstatSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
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

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const GITLINK = "160000";
const PLAN_KEYS = ["head", "parent", "branch", "target", "tree"] as const;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const isAncestor = (cwd: string, a: string, b: string) => git(cwd, "rev-list", "--max-count=1", a, "--not", b) === "";
const printable = (path: string) => path.replace(/\p{C}/gu, "?");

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

function fastForward(w: Workspace, plan: Plan): void {
  const name = plan.branch.slice("refs/heads/".length);
  // The user's options for this branch (--no-ff, --squash, a strategy) would change the approved
  // result. Clearing them with -c is impossible for a name with "=", where -c would end the key.
  if (name.includes("=")) throw new Error(`Cannot integrate into a branch with "=" in its name (${name}).`);
  const args = ["merge", "--ff-only", "--no-overwrite-ignore", "--no-autostash", "--no-stat", plan.target];
  try {
    git(w.parent, "-c", `branch.${name}.mergeOptions=`, ...args);
  } catch (error) {
    throw new Error(`Git did not complete the fast-forward. Inspect the parent before retrying. ${message(error)}`);
  }
}

/** Runs in the dedicated process only. Reads one approved plan from stdin and applies it. */
export function runIntegrationWorker(): void {
  const { workspace: w, plan } = JSON.parse(readFileSync(0, "utf8")) as { workspace: Workspace; plan: unknown };
  requirePlan(plan);
  // Also vouches for the directory that gets the lock.
  validateWorkspace(w);

  const lock = join(w.common, "pi-integration.lock");
  let fd: number;
  try {
    fd = openSync(lock, "wx");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw new Error(`Another integration is running in this repository. If none is, delete ${lock}.`);
  }
  try {
    writeSync(fd, `${process.pid}\n`);
    revalidate(w, plan);
    if (plan.target !== plan.parent) fastForward(w, plan);
    if (!integrated(w, plan)) throw new Error("Git finished, but the parent is not cleanly at the approved commit. Inspect it by hand.");
  } finally {
    closeSync(fd);
    unlinkSync(lock);
  }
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
  (await import(process.argv[1])).runIntegrationWorker();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
`;

/** Applies a plan the user approved. Throws unless the parent ended up exactly at the planned commit. */
export function integrate(w: Workspace, plan: Plan): void {
  requirePlan(plan);
  const env = { ...process.env };
  // Would load other code into the worker.
  delete env.NODE_OPTIONS;
  const result = spawnSync(process.execPath, ["--no-warnings", "--input-type=module", "--eval", BOOT, import.meta.url], {
    cwd: w.parent,
    env,
    input: JSON.stringify({ workspace: w, plan }),
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.error) throw new Error(`The integration worker failed: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(result.stderr.trim() || `The integration worker stopped early (${result.signal ?? `exit ${result.status}`}).`);
  }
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
