/** User-owned workspace actions. No path, ref or Git command comes from the model. */
import { realpathSync } from "node:fs";
import { inspect } from "./evidence.ts";
import { integrate, integrated, planIntegration, withIntegrationLock, type Plan } from "./integration.ts";
import { checkParent, cleanupStatus, createWorkspace, git, removeWorkspace, requireClean, validateWorkspace, type Workspace } from "./worktree.ts";
import type { Board } from "./tasks.ts";

type Attempt = NonNullable<ReturnType<Board["attempt"]>>;

function owned(board: Board, session: string, id: string, a?: Attempt): Workspace {
  const w = a?.workspace;
  if (!w || !board.workspace || w.session !== session || w.task !== id || w.owner !== a.owner ||
      w.parent !== realpathSync(board.workspace)) throw new Error(`No matching isolated workspace for ${id} in this session`);
  if (a.cleaned) throw new Error(`${id} workspace already cleaned`);
  return w;
}

/** Only called after the permission guard consumes the exact ticket. */
export function checkout(board: Board, session: string, id: string, run: string, resume: boolean) {
  const a = board.attempt(id);
  if (!a?.isolated || a.runId !== run || !board.workspace) throw new Error("No isolated assignment for this run");
  if (a.workspace) {
    const w = owned(board, session, id, a);
    validateWorkspace(w);
    return w;
  }
  if (resume) throw new Error("Missing original workspace; refusing resume");
  const w = createWorkspace(board.workspace, session, id, a.owner, run);
  try { board.bindWorkspace(id, run, w); }
  catch (error) { throw new Error(`Retained unregistered checkout at ${w.path}: ${error}`); }
  return w;
}

export function review(board: Board, session: string, id: string, offset = 0) {
  const a = board.attempt(id)!;
  const w = owned(board, session, id, a);
  const result = inspect(w, offset);
  if (a.status === "awaiting review" && !offset) board.review(id, a, result.clean ? result.head : undefined);
  const overlaps = board.overlaps(id, result.paths);
  const note = overlaps.length ? `Potential overlap with ${overlaps.join(", ")} (not necessarily a merge conflict).` : "";
  return [note, result.clean ? "" : "Uncommitted work: send a correction to commit before verification.", result.text].filter(Boolean).join("\n");
}

/** A failed/abandoned operation is never retried automatically. Reconcile only
 * the two known endpoints. Anything else needs manual inspection. */
function reconcile(board: Board, id: string, a: Attempt, w: Workspace) {
  const p = a.approval!;
  checkParent(w);
  if (integrated(w, p)) {
    board.integrationResult(id, a);
    return `Recovered integration of ${id} at ${p.target}`;
  }
  requireClean(w.parent, false);
  if (git(w.parent, "rev-parse", "HEAD") !== p.parent || git(w.parent, "symbolic-ref", "HEAD") !== p.branch) {
    throw new Error(`Uncertain integration: inspect ${p.branch}, expected ${p.parent} or ${p.target}. No replay.`);
  }
  board.integrationResult(id, a, "Previous approval expired; inspect and approve again");
  return `${id} still at original parent. Approval cleared; inspect and approve again.`;
}

export async function workspaceCommand(
  board: Board, session: string, input: string, ready: () => void,
  confirm: (title: string, message: string) => Promise<boolean>,
): Promise<string> {
  const [action, raw, head, ...extra] = input.split(/\s+/);
  const id = raw?.toUpperCase();
  if (action === "review") {
    ready();
    if (!id || extra.length || (head && !/^\d+$/.test(head))) throw new Error("Use review T1 [offset]");
    const a = board.attempt(id)!;
    const w = owned(board, session, id, a);
    const result = inspect(w, Number(head ?? 0));
    let status = "";
    if (a.integrated && a.reviewed && a.status === "verified") {
      try { cleanupStatus(w, a.reviewed, a.integrated); status = "Eligible for cleanup; safety checks will repeat."; }
      catch (error) { status = `Keep workspace: ${error}`; }
    }
    return [status, a.conflict, result.text].filter(Boolean).join("\n");
  }
  if (!id || extra.length || (action === "cleanup" ? head : !head)) throw new Error("Use integrate T1 <full reviewed SHA> or cleanup T1");
  ready();
  const a = board.attempt(id)!;
  const w = owned(board, session, id, a);
  if (a.status !== "verified" || !a.reviewed) throw new Error("Review and verify the isolated run first");
  if (action === "cleanup") {
    if (!a.integrated) throw new Error("Unintegrated work; keeping checkout");
    board.cleanup(id, a, () => removeWorkspace(w, a.reviewed!, a.integrated!));
    return `Cleaned ${id} at ${w.path}`;
  }
  if (action !== "integrate" || head !== a.reviewed || a.integrated) throw new Error("Expected an unintegrated verified task and its exact reviewed commit");
  if (a.approval) return withIntegrationLock(w, () => reconcile(board, id, a, w));
  if (board.uncertain) throw new Error(`Reconcile ${board.uncertain} first`);
  let plan: Plan;
  try { plan = planIntegration(w, head); }
  catch (error) {
    const reason = (error instanceof Error ? error.message : String(error)).replace(/[\x00-\x1f\x7f-\x9f]/g, " ").slice(0, 1500);
    board.integrationResult(id, a, `Integration blocked: ${reason}`);
    throw new Error(`${reason}. Workspace retained; inspect and reopen for correction if needed.`);
  }
  const delta = git(w.parent, "diff", "--no-color", "--shortstat", plan.parent, plan.target, "--") || "No net file changes";
  const ok = await confirm(`Integrate ${id} into ${plan.branch}?`,
    `Worker ${a.owner} · run ${a.runId}\nReviewed ${head}\n${w.parent}\n${plan.parent} → ${plan.target}\n${delta}\n${plan.parent === plan.target ? "Already contained; record inclusion only." : "Update the parent branch and checkout, including worker history. No automatic rollback."}`);
  if (!ok) return "Integration cancelled; no approval saved";
  ready();
  try {
    integrate(w, plan, () => board.approve(id, a, plan));
    board.integrationResult(id, board.attempt(id)!);
  } catch (error) {
    if (board.uncertain !== id) throw error;
    throw new Error(`${error}. Inspect Git state, then repeat the same integrate command to reconcile only.`);
  }
  return `Integrated ${id} at ${plan.target}. Checkout retained until /heswiredin cleanup ${id}.`;
}
