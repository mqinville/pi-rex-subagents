/**
 * The director's task board: what was asked, who is on it, and what was
 * actually verified. A finished worker only moves its task to "awaiting
 * review"; nothing but `verify` makes it count for dependents.
 *
 * No pi or Rex calls live here. Every change is written to disk before it
 * becomes visible in memory, so a failed write leaves the board as it was.
 * A board that another pi process changed since it was loaded refuses to save.
 */
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { writeJsonAtomic } from "../state.ts";
import type { Plan } from "./integration.ts";
import { checkParent, git, requireClean, validateWorkspace, type Workspace } from "./worktree.ts";
import { readReview, type Report } from "./reports.ts";
import {
  checklist, fingerprint, isReview, isRevision, isStrictRecord, isVerification, reviewerBrief, reviewProblems, strictProblems,
  type Case, type Evidence, type Review, type StrictRecord, type Subject, type Verification,
} from "./strict.ts";
import { ACTION_AFTER, WORK_AFTER, type Cause, type Wait } from "./stalls.ts";

export type { Report } from "./reports.ts";

/** "needs correction": it finished, but the task was edited or reopened since. */
const ATTEMPT_STATUSES = ["running", "awaiting review", "needs correction", "verified", "failed"] as const;

/** Outcomes that mean the worker itself is gone, so another one may take over. */
const LOST_OUTCOMES = ["launch failed", "lost"];

interface Attempt {
  isolated?: boolean;
  workspace?: Workspace;
  reviewed?: string;
  /** Explicit clean shared prerequisite checkpoint. */
  checkpoint?: string;
  /** Fingerprint of the shared checkout at the last strict review. Isolated work has `reviewed`. */
  snapshot?: string;
  /** Independent reviews of this run, oldest first, each for one revision. Only under a strict policy. */
  reviews?: Review[];
  /** What a strict verification rested on. Absent when it was verified without one. */
  strict?: StrictRecord;
  /** Durable intent before the integration worker starts. Never replayed. */
  approval?: Plan;
  integrated?: string;
  conflict?: string;
  cleaned?: boolean;
  runId: string;
  owner: string;
  agent: string;
  status: (typeof ATTEMPT_STATUSES)[number];
  /** Why there is another attempt after the previous one. Set on every attempt but the first. */
  correction?: string;
  /** Status the run ended with, as given to `finish`. */
  outcome?: string;
  summary?: string;
  report?: Report;
  /** Set when the report was missing or unusable. */
  reportIssue?: string;
  evidence?: string;
  /** Why a finished attempt no longer counts. Set when it needs correction. */
  invalidated?: string;
}

interface Task {
  id: string;
  title: string;
  checks: string[];
  /** Empty when none were declared: a shared checkout then treats the task as writing anywhere. */
  files: string[];
  depends: string[];
  /** Oldest first. The last one decides the task's status. */
  attempts: Attempt[];
}

/** An authorized launch waiting for its turn. Holds what `start` needs, except the run ID. */
export interface Ticket {
  isolated?: boolean;
  /** Task ID. A task is queued at most once. */
  id: string;
  owner: string;
  agent: string;
  /** The correction or takeover reason. Required once the task was attempted. */
  reason?: string;
  replaceMissing: boolean;
  /** Continue the worker's existing session instead of launching a new one. */
  resume: boolean;
  /** Fresh per authorization, even after cancelling and requeueing identical work. */
  authorization?: string;
  /** Fingerprint of the agent profile the launch was authorized with. */
  profile: string;
  /** Later tickets that started while this one only waited for files they also claim. See `reservedBy`. */
  bypassed?: number;
}

interface Policy {
  /** Most workers to run at once. */
  limit: number;
  /** USD. No budget when absent. */
  budget?: number;
  paused: boolean;
  /** What `verify` demands. Absent: the director's judgment and a line of evidence. Only the user sets it. */
  verification?: Verification;
}

interface BoardState {
  version: 1;
  workspace?: string;
  brief: string;
  /** Never removed or reordered: task N is at index N - 1. */
  tasks: Task[];
  /** Next one first. Boards saved before there was a queue have neither this nor a policy. */
  queue?: Ticket[];
  policy?: Policy;
}

const DEFAULT_POLICY: Policy = { limit: 2, paused: false };

// ── Validation ──────────────────────────────────────────────────────────────

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string");
const isOptionalString = (v: unknown) => v === undefined || typeof v === "string";

function isReport(v: unknown): v is Report {
  return (
    isObject(v) &&
    isText(v.taskId) &&
    typeof v.summary === "string" &&
    isStrings(v.paths) &&
    isStrings(v.checks) &&
    isStrings(v.blockers)
  );
}

const oid = (v: unknown) => typeof v === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v);

function isAttempt(v: unknown, index: number, all: unknown[]): boolean {
  if (!isObject(v) || !isText(v.runId) || !isText(v.owner) || !isText(v.agent)) return false;
  if (!(ATTEMPT_STATUSES as readonly unknown[]).includes(v.status)) return false;
  // Only the newest attempt can be running or verified.
  if (index < all.length - 1 && (v.status === "running" || v.status === "verified")) return false;
  if (index > 0 !== isText(v.correction)) return false;
  if (v.status === "verified" && !isText(v.evidence)) return false;
  if (v.status === "needs correction" && !isText(v.invalidated)) return false;
  if (v.report !== undefined && !isReport(v.report)) return false;
  if (v.isolated !== undefined && typeof v.isolated !== "boolean") return false;
  if (v.checkpoint !== undefined && (!oid(v.checkpoint) || v.isolated)) return false;
  if (v.workspace !== undefined) {
    const w = v.workspace;
    if (!v.isolated || !isObject(w) || !oid(w.base) || w.owner !== v.owner ||
        ![w.id, w.session, w.run, w.parent, w.path, w.common].every(isText)) return false;
  } else if (v.isolated && !["running", "failed"].includes(String(v.status))) return false;
  if (v.reviewed !== undefined && (!v.workspace || !oid(v.reviewed))) return false;
  if (v.isolated && v.status === "verified" && !v.reviewed) return false;
  if (v.approval !== undefined && (!isObject(v.approval) || !v.reviewed || v.approval.head !== v.reviewed ||
      !oid(v.approval.tree) || !oid(v.approval.target) || !oid(v.approval.parent) || !isText(v.approval.branch))) return false;
  if (v.integrated !== undefined && (!isObject(v.approval) || v.integrated !== v.approval.target)) return false;
  if (v.cleaned !== undefined && (!v.integrated || v.cleaned !== true)) return false;
  if (!isOptionalString(v.conflict)) return false;
  if (v.snapshot !== undefined && (v.isolated || !isRevision(v.snapshot))) return false;
  if (v.reviews !== undefined && !(Array.isArray(v.reviews) && v.reviews.every(isReview))) return false;
  if (v.strict !== undefined && !isStrictRecord(v.strict)) return false;
  return [v.outcome, v.summary, v.reportIssue, v.evidence, v.invalidated].every(isOptionalString);
}

function isTask(v: unknown, index: number): boolean {
  return (
    isObject(v) &&
    v.id === `T${index + 1}` &&
    isText(v.title) &&
    isStrings(v.checks) &&
    v.checks.length > 0 &&
    isStrings(v.files) &&
    isStrings(v.depends) &&
    Array.isArray(v.attempts) &&
    v.attempts.every(isAttempt) && v.attempts.every((a: Attempt) => !a.workspace || a.workspace.task === v.id) &&
    v.attempts.every((a: Attempt, i, all: Attempt[]) => {
      if (!a.strict && !a.snapshot && !a.reviews) return true;
      const done = all.slice(0, i + 1);
      if (a.report && a.report.taskId !== v.id) return false;
      if (a.reviews?.some((r) => done.some((b) => b.owner === r.by || b.runId === r.run))) return false;
      // What counts as strictly verified must still be backed by its own evidence.
      return a.status !== "verified" || !a.strict ||
        strictProblems(a.strict.policy, subject(v.id as string, done, a), v.checks as string[], a.strict).length === 0;
    })
  );
}

const hasOnly = (v: object, keys: string[]) => Object.keys(v).every((k) => keys.includes(k));

function isTicket(v: unknown): v is Ticket {
  return (
    isObject(v) &&
    hasOnly(v, ["id", "owner", "agent", "reason", "replaceMissing", "resume", "profile", "authorization", "isolated", "bypassed"]) &&
    (v.isolated === undefined || typeof v.isolated === "boolean") &&
    (v.bypassed === undefined || (Number.isSafeInteger(v.bypassed) && (v.bypassed as number) > 0)) &&
    (v.authorization === undefined || isText(v.authorization)) &&
    [v.id, v.owner, v.agent, v.profile].every(isText) &&
    (v.reason === undefined || isText(v.reason)) &&
    typeof v.replaceMissing === "boolean" &&
    typeof v.resume === "boolean"
  );
}

function isPolicy(v: unknown): v is Policy {
  return (
    isObject(v) &&
    hasOnly(v, ["limit", "budget", "paused", "verification"]) &&
    (v.verification === undefined || isVerification(v.verification)) &&
    Number.isSafeInteger(v.limit) &&
    (v.limit as number) > 0 &&
    (v.budget === undefined || (Number.isFinite(v.budget) && (v.budget as number) > 0)) &&
    typeof v.paused === "boolean"
  );
}

/** Throws when a ticket could never start, whatever happens to other tasks. */
function assertQueue(state: BoardState): void {
  const queue = state.queue ?? [];
  if (new Set(queue.map((t) => t.id)).size !== queue.length) throw new Error("A task is queued twice");
  if (new Set(queue.map(t => t.owner)).size !== queue.length) throw new Error("A worker is queued twice");
  for (const ticket of queue) {
    prepare(state, ticket);
    if (latest(find(state, ticket.id))?.status === "awaiting review") {
      throw new Error(`${ticket.id} is queued while awaiting review`);
    }
  }
}

function isBoardState(v: unknown): v is BoardState {
  if (!isObject(v) || v.version !== 1 || !isOptionalString(v.workspace) || typeof v.brief !== "string") return false;
  if (!Array.isArray(v.tasks) || !v.tasks.every(isTask)) return false;
  if (v.queue !== undefined && !(Array.isArray(v.queue) && v.queue.every(isTicket))) return false;
  if (v.policy !== undefined && !isPolicy(v.policy)) return false;
  const tasks = v.tasks as Task[];
  const runIds = tasks.flatMap((t) => t.attempts.map((a) => a.runId));
  if (new Set(runIds).size !== runIds.length) return false;
  assertDependencies(tasks);
  assertQueue(v as unknown as BoardState);
  // Work only starts on verified dependencies, and stops counting when one is reopened.
  const verified = new Set(tasks.filter(available).map((t) => t.id));
  return tasks.every((t) => {
    const status = latest(t)?.status;
    const relies = status === "running" || status === "awaiting review" || status === "verified";
    return !relies || t.depends.every((id) => verified.has(id));
  });
}

/** Throws on unknown dependencies and cycles. */
function assertDependencies(tasks: Task[]): void {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const done = new Set<string>();
  const visit = (id: string, path: string[]) => {
    if (path.includes(id)) throw new Error(`Dependency cycle: ${[...path.slice(path.indexOf(id)), id].join(" → ")}`);
    if (done.has(id)) return;
    const task = byId.get(id);
    if (!task) throw new Error(`Unknown dependency ${id}`);
    for (const dep of task.depends) visit(dep, [...path, id]);
    done.add(id);
  };
  for (const task of tasks) visit(task.id, []);
}

function text(value: string, what: string): string {
  if (!isText(value)) throw new Error(`${what} must not be empty`);
  return value.trim();
}

function list(values: string[], what: string): string[] {
  return [...new Set(values.map((v) => text(v, what)))];
}

function checkList(values: string[]): string[] {
  if (values.length === 0) throw new Error("A task needs at least one acceptance check");
  return list(values, "Check");
}

/** Project-relative and normalized, so overlaps can be compared as text. */
function fileList(values: string[]): string[] {
  const paths = list(values, "File").map((file) => {
    const path = posix.normalize(file).replace(/\/$/, "");
    if (posix.isAbsolute(file) || path === ".." || path.startsWith("../")) {
      throw new Error(`File must be a path inside the project, relative to its root: ${file}`);
    }
    return path;
  });
  return [...new Set(paths)];
}

/**
 * Whether two declared paths can touch the same file: equal, or one contains
 * the other. A glob counts as the directory it starts in. Brackets are taken
 * literally because of route files like `app/[id]/page.tsx`. Case is ignored,
 * as on the default macOS file system.
 */
function overlaps(a: string, b: string): boolean {
  const base = (path: string) => {
    const parts = path.toLowerCase().split("/");
    const glob = parts.findIndex((p) => /[*?{]/.test(p));
    const fixed = (glob < 0 ? parts : parts.slice(0, glob)).join("/");
    return fixed === "" || fixed === "." ? "" : `${fixed}/`;
  };
  const [x, y] = [base(a), base(b)];
  return x.startsWith(y) || y.startsWith(x);
}

// ── Board ───────────────────────────────────────────────────────────────────

const latest = (task: Task): Attempt | undefined => task.attempts.at(-1);
function available(task: Task) {
  const a = latest(task);
  return a?.status === "verified" && (!a.isolated || !!a.integrated);
}
/** The parts of an attempt a strict verification looks at. `attempts` are the task's, up to and including `a`. */
const subject = (taskId: string, attempts: Attempt[], a: Attempt): Subject =>
  ({ taskId, workers: attempts.map((b) => b.owner), report: a.report, reportIssue: a.reportIssue, reviews: a.reviews, revision: a.isolated ? a.reviewed : a.snapshot });
const bullets = (items: string[]) => items.map((i) => `- ${i}`).join("\n");

/**
 * The checkout strict evidence about a shared task is about. Throws while
 * another shared task runs: it could change files between two looks.
 */
function quietCheckout(state: BoardState, task: Task): string {
  const other = state.tasks.find((t) => t !== task && latest(t)?.status === "running" && !latest(t)!.isolated);
  if (other) throw new Error(`Strict verification of shared work waits until ${other.id} (${latest(other)!.owner}) stops running in the same checkout`);
  if (!state.workspace) throw new Error("The board has no checkout to verify");
  return state.workspace;
}

function find(state: BoardState, id: string): Task {
  const task = state.tasks.find((t) => t.id === id);
  if (!task) throw new Error(`Unknown task ${id}`);
  return task;
}

const openDependencies = (state: BoardState, task: Task) => task.depends.filter((id) => !available(find(state, id)));

/** Every task that depends on `id`, directly or not. */
function dependents(state: BoardState, id: string): Task[] {
  const found = new Set([id]);
  // A set also visits what is added while iterating.
  for (const current of found) {
    for (const t of state.tasks) if (t.depends.includes(current)) found.add(t.id);
  }
  found.delete(id);
  return state.tasks.filter((t) => found.has(t.id));
}

const pendingIntegration = (a?: Attempt) => !!a?.approval && !a.integrated;

function workspaceNote(a: Attempt): string {
  if (!a.isolated) return "";
  const label = a.cleaned ? "cleaned" : a.integrated ? `integrated ${a.integrated}; cleanup requires safety checks`
    : pendingIntegration(a) ? "integration uncertain; reconcile with integrate" : a.conflict ||
      (a.status === "verified" ? "awaiting user integration" : a.reviewed ? "reviewed" : "");
  return ["isolated", a.workspace?.path, label, a.reviewed].filter(Boolean).join(" · ");
}

function invalidate(attempt: Attempt, reason: string): void {
  attempt.status = "needs correction";
  attempt.invalidated = reason;
}

function statusOf(state: BoardState, task: Task): string {
  return latest(task)?.status ?? (openDependencies(state, task).length > 0 ? "blocked" : "ready");
}

const ticketFor = (state: BoardState, id: string) => state.queue?.find((t) => t.id === id);

function assertNotQueued(state: BoardState, id: string): void {
  if (ticketFor(state, id)) throw new Error(`${id} is queued: cancel it first`);
}

/** Remove and return a task's ticket. */
function dequeue(state: BoardState, id: string): Ticket {
  const ticket = ticketFor(state, id);
  if (!ticket) throw new Error(`${id} is not queued`);
  state.queue = state.queue!.filter((t) => t !== ticket);
  return ticket;
}

/** The first steps that would make an unavailable dependency available. Other open dependencies may be behind it. */
function dependencyCauses(state: BoardState, id: string, found = new Map<string, Cause>(), visited = new Set<string>()): Map<string, Cause> {
  // Tasks can share dependencies, so there can be exponentially many paths to one.
  if (visited.has(id)) return found;
  visited.add(id);
  const task = find(state, id);
  const a = latest(task);
  const add = (key: string, next: string, after = ACTION_AFTER) => { found.set(key, { key, next, after }); };
  // A queued task has a wait of its own, with its own causes.
  if (available(task) || ticketFor(state, id)) return found;
  if (!a) {
    const open = openDependencies(state, task);
    if (open.length) for (const dep of open) dependencyCauses(state, dep, found, visited);
    else add(`assign:${id}`, `assign ${id}`);
  } else if (a.status === "running") {
    add(`run:${a.runId}`, `wait for ${a.owner} to finish ${id}, or check its pane`, WORK_AFTER);
  } else if (a.status === "awaiting review") {
    add(`review:${a.runId}`, `review ${id}, then verify or correct it`);
  } else if (a.status === "verified") {
    if (a.conflict) add(`conflict:${a.runId}`, `inspect ${id}'s integration problem, then integrate again or reopen and correct it`);
    else add(`integrate:${a.runId}`, `user approval with /heswiredin integrate ${id} ${a.reviewed}`);
  } else {
    add(`correct:${a.runId}`, LOST_OUTCOMES.includes(a.outcome ?? "") ? `inspect ${id}, then assign it again` : `correct ${id}`);
  }
  return found;
}

/** Whether two tasks can't share the checkout, and the text for it. `other` is the one already running. */
function fileConflict(task: Task, isolated: boolean | undefined, other: Task, otherIsolated: boolean | undefined): string | undefined {
  if (isolated || otherIsolated) return;
  // Without declared files a task may write anywhere, so it has the checkout
  // to itself. Derived here, so boards saved before this rule follow it too.
  const unscoped = [task, other].find((t) => t.files.length === 0);
  if (unscoped) return `${task.id} can't share the checkout with running ${other.id}: ${unscoped.id} declares no files, so it may write anywhere`;
  const shared = task.files.filter((f) => other.files.some((o) => overlaps(f, o)));
  if (shared.length > 0) return `${task.id} overlaps files of running ${other.id}: ${shared.join(", ")}`;
}

/** Why running tasks keep this one from starting. `files` when it's only for the files. */
function runningBlocker(state: BoardState, task: Task, launch?: Partial<Ticket>): (Wait & { files: boolean }) | undefined {
  for (const other of state.tasks) {
    const active = latest(other);
    if (other === task || active?.status !== "running") continue;
    const same = active.owner === launch?.owner;
    const text = same ? `${active.owner} is still running ${other.id}` : fileConflict(task, launch?.isolated, other, active.isolated);
    if (!text) continue;
    // One clock while others keep going first, whoever is running at the moment.
    const passed = !same && launch?.bypassed;
    const key = passed ? `bypassed:${launch.authorization ?? task.id}` : `run:${active.runId}`;
    return { text, files: !same, causes: [{ key, next: `wait for ${active.owner} to finish ${other.id}, or check its pane`, after: WORK_AFTER }] };
  }
}

/** What currently keeps a task from starting. Other tasks can clear it, so it doesn't stop queueing. */
function blockerOf(state: BoardState, task: Task, launch?: Partial<Ticket>): Wait | undefined {
  const open = openDependencies(state, task);
  if (open.length > 0) {
    const waiting = open.filter(id => latest(find(state, id))?.status === "verified");
    const causes = new Map<string, Cause>();
    for (const id of open) dependencyCauses(state, id, causes);
    return {
      text: waiting.length ? `${task.id} awaits integration of ${waiting.join(", ")}` : `${task.id} is blocked by unverified ${open.join(", ")}`,
      causes: [...causes.values()],
    };
  }
  const running = runningBlocker(state, task, launch);
  if (running) return running;
  // Verification is logical; availability is physical. Recheck at take(), not
  // only at enqueue, including ancestors hidden behind shared intermediates.
  const reused = launch?.isolated && !launch.replaceMissing && latest(task)?.workspace;
  const text = prerequisiteBlocker(state, task, !!launch?.isolated, reused || undefined);
  if (text) return { text, causes: [{ key: `checkout:${launch?.authorization ?? task.id}`, next: `resolve this, or cancel ${task.id}`, after: ACTION_AFTER }] };
}

/**
 * Whether the checkout has what a shared ticket needs. This runs Git, and is
 * asked for every task behind the ticket, so the answer is kept until the
 * current synchronous pass ends. `begin` always checks for itself.
 */
let readiness: WeakMap<Ticket, boolean> | undefined;
function checkoutReady(state: BoardState, ticket: Ticket): boolean {
  if (!readiness) {
    readiness = new WeakMap();
    queueMicrotask(() => { readiness = undefined; });
  }
  let ready = readiness.get(ticket);
  if (ready === undefined) readiness.set(ticket, ready = !prerequisiteBlocker(state, find(state, ticket.id), !!ticket.isolated));
  return ready;
}

/**
 * Whether starting `later` makes `earlier` wait longer: files are all that
 * `earlier` waits for, and they conflict. A checkout that isn't ready for
 * `earlier` would keep it waiting anyway. Checked last, because it runs Git.
 */
function delays(state: BoardState, later: Ticket, earlier: Ticket): boolean {
  const task = find(state, earlier.id);
  return !!fileConflict(task, earlier.isolated, find(state, later.id), later.isolated) &&
    openDependencies(state, task).length === 0 && !!runningBlocker(state, task, earlier)?.files &&
    checkoutReady(state, earlier);
}

/**
 * Bounded fairness. Later tickets may start ahead of one that waits for files,
 * but once a full set of slots (the limit) did so with conflicting files, the
 * rest that conflict wait behind it. Everything else still starts, so disjoint
 * work keeps its parallelism. Returns the earlier ticket.
 */
function reservedBy(state: BoardState, ticket: Ticket): Ticket | undefined {
  const { limit } = state.policy ?? DEFAULT_POLICY;
  for (const earlier of state.queue ?? []) {
    if (earlier.id === ticket.id) return;
    if ((earlier.bypassed ?? 0) >= limit && delays(state, ticket, earlier)) return earlier;
  }
}

function prerequisites(state: BoardState, task: Task) {
  const deps = new Set(task.depends);
  for (const id of deps) for (const ancestor of find(state, id).depends) deps.add(ancestor);
  return Array.from(deps, id => find(state, id));
}

function prerequisiteBlocker(state: BoardState, task: Task, isolated: boolean, reused?: Workspace) {
  for (const dep of prerequisites(state, task)) {
    const id = dep.id;
    const a = latest(dep);
    if (!a || !available(dep)) return `${id} is not available`;
    if (!a.isolated && !isolated) continue;
    const revision = a.integrated ?? a.checkpoint;
    if (!revision) return `${id} needs verification with checkpoint:true at a clean shared HEAD before isolated use`;
    try {
      if (a.workspace) checkParent(a.workspace);
      if (reused) validateWorkspace(reused);
      const cwd = reused ? reused.path : state.workspace!;
      // Corrections must be able to fix their own uncommitted work. A new
      // checkout gets a clean tree from HEAD, not the parent's pending edits.
      if (!isolated) requireClean(cwd, false);
      git(cwd, "merge-base", "--is-ancestor", revision, "HEAD");
    } catch {
      return `${task.id} requires a ${isolated ? "" : "clean "}checkout containing ${id} at ${revision}; inspect the checkout or assign a fresh isolated worker`;
    }
  }
}

type Launch = Pick<Ticket, "isolated" | "id" | "owner" | "agent" | "reason" | "replaceMissing"> & { resume?: boolean };

/** Check everything about a launch that doesn't depend on other tasks, and write the worker's brief. */
function prepare(state: BoardState, launch: Launch): string {
  const task = find(state, launch.id);
  const owner = text(launch.owner, "Owner");
  const agent = text(launch.agent, "Agent");
  const previous = latest(task);
  const reason = launch.reason?.trim();
  let reassigned = false;
  if (previous?.status === "running" || previous?.status === "verified") {
    throw new Error(`${task.id} is already ${previous.status}`);
  }
  if (previous) {
    if (launch.resume && !!previous.isolated !== !!launch.isolated) throw new Error("Cannot change workspace on resume");
    if (previous.isolated && !launch.isolated) throw new Error("An isolated task cannot fall back to shared execution");
    if (previous.cleaned && !launch.replaceMissing) throw new Error("Workspace cleaned; assign a new isolated worker with a reason");
    if (!reason) throw new Error(`${task.id} was already attempted: give a correction saying what to fix`);
    reassigned = launch.replaceMissing || previous.owner !== owner || previous.agent !== agent;
    const gone = previous.status === "failed" && LOST_OUTCOMES.includes(previous.outcome ?? "");
    if (reassigned && !gone && !launch.replaceMissing) {
      throw new Error(`Corrections to ${task.id} must go to the same worker: ${previous.owner} (${previous.agent})`);
    }
  } else if (reason) {
    throw new Error(`${task.id} has no earlier attempt to correct`);
  }
  if (launch.resume && (!previous || reassigned)) {
    throw new Error(`${task.id} can only resume the worker of its last attempt`);
  }
  return [
    `# Task ${task.id}: ${task.title}`,
    launch.isolated && "Isolated detached Git worktree. Only committed HEAD was copied at creation. Stay here; do not switch branches, edit other checkouts or integrate. Commit intended changes locally before reporting; include test evidence.",
    reason &&
      (reassigned
        ? `## Taking over\nAn earlier worker's run ended as "${previous?.outcome}" and may have left partial changes:\n${reason}`
        : `## Correction\nYour previous attempt needs more work:\n${reason}`),
    state.brief && `## Shared brief\n${state.brief}`,
    `## Acceptance checks\n${bullets(task.checks)}`,
    task.files.length > 0 && `## Files\nOnly change these:\n${bullets(task.files)}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Add a running attempt and return the worker's brief. */
function begin(state: BoardState, launch: Launch, runId: string): string {
  const prompt = prepare(state, launch);
  const task = find(state, launch.id);
  const attempt: Attempt = {
    runId: text(runId, "Run ID"),
    owner: text(launch.owner, "Owner"),
    agent: text(launch.agent, "Agent"),
    status: "running",
  };
  if (latest(task)) attempt.correction = text(launch.reason ?? "", "Correction");
  const used = state.tasks.find((t) => t.attempts.some((a) => a.runId === attempt.runId));
  if (used) throw new Error(`Run ${attempt.runId} was already used for ${used.id}`);
  const blocker = blockerOf(state, task, launch);
  if (launch.isolated) {
    attempt.isolated = true;
    const previous = latest(task);
    if (!launch.replaceMissing && previous?.workspace && previous.owner === attempt.owner) attempt.workspace = previous.workspace;
  }
  if (blocker) throw new Error(blocker.text);
  task.attempts.push(attempt);
  return prompt;
}

export class Board {
  private readonly path: string;
  private state: BoardState;
  /** The file's exact text for `state`. Undefined while there is no file. */
  private saved: string | undefined;
  /** Set by the scheduler, which also knows about slots and holds. Task ID to why it's still queued. */
  describeQueue?: () => ReadonlyMap<string, string>;

  /** Throws when the saved board can't be read or trusted, and leaves the file alone. */
  constructor(dir: string, workspace?: string) {
    this.path = join(dir, "director-tasks.json");
    const raw = this.read();
    this.saved = raw;
    if (raw === undefined) {
      this.state = { version: 1, workspace, brief: "", tasks: [] };
      return;
    }
    let problem = "unsupported version or invalid data";
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isBoardState(parsed)) {
        this.state = parsed;
        return;
      }
    } catch (e: any) {
      problem = e?.message ?? String(e);
    }
    throw new Error(`Task board ${this.path} is corrupt (${problem}). Fix or remove it to continue.`);
  }

  get workspace(): string | undefined { return this.state.workspace; }

  create(input: { title: string; checks: string[]; files?: string[]; depends?: string[] }): string {
    return this.change((state) => {
      const id = `T${state.tasks.length + 1}`;
      state.tasks.push({
        id,
        title: text(input.title, "Title"),
        checks: checkList(input.checks),
        files: fileList(input.files ?? []),
        depends: list(input.depends ?? [], "Dependency"),
        attempts: [],
      });
      assertDependencies(state.tasks);
      return id;
    });
  }

  /** Tickets waiting to start, next one first. A copy. */
  get queue(): readonly Ticket[] { return structuredClone(this.state.queue ?? []); }

  /** Limits for whoever takes tickets; the board only stores them. A copy. */
  get policy(): Policy { return { ...(this.state.policy ?? DEFAULT_POLICY) }; }

  setPolicy(policy: Policy): void {
    if (!isPolicy(policy)) {
      throw new Error("Policy needs a positive whole limit, paused true or false, a positive USD budget if any, and a known verification policy if any");
    }
    this.change((state) => {
      state.policy = { ...policy };
    });
  }

  /**
   * Authorize a launch for later, blocked or not. Until the ticket is taken or
   * cancelled, nothing that goes into its prompt can change. Queueing a
   * correction rejects the result under review, also if it's cancelled later.
   */
  enqueue(ticket: Ticket): void {
    this.change((state) => {
      const task = find(state, ticket.id);
      assertNotQueued(state, ticket.id);
      const { reason, ...rest } = ticket;
      const entry: Ticket = {
        ...rest,
        owner: text(ticket.owner, "Owner"),
        agent: text(ticket.agent, "Agent"),
        profile: text(ticket.profile, "Profile"),
        ...(reason?.trim() ? { reason: reason.trim() } : {}),
      };
      if (!isTicket(entry)) throw new Error(`Invalid ticket for ${ticket.id}`);
      if (state.queue?.some(t => t.owner === entry.owner)) throw new Error(`${entry.owner} is reserved for queued work`);
      prepare(state, entry);
      const attempt = latest(task);
      if (attempt?.status === "awaiting review") invalidate(attempt, `a correction was queued: ${entry.reason}`);
      state.queue = [...(state.queue ?? []), entry];
    });
  }

  cancel(id: string): void {
    this.change((state) => {
      dequeue(state, id);
    });
  }

  /** Move a ticket to the front of the queue. */
  prioritize(id: string): void {
    this.change((state) => {
      const ticket = dequeue(state, id);
      state.queue!.unshift(ticket);
    });
  }

  /**
   * Why a task can't start right now: open dependencies, overlapping or
   * undeclared files or, when queued, a busy owner or an earlier task whose turn
   * it is. Pass a ticket to ask about a launch that isn't queued yet.
   */
  wait(id: string, ticket?: Ticket): Wait | undefined {
    const queued = ticketFor(this.state, id);
    const blocker = blockerOf(this.state, find(this.state, id), ticket ?? queued);
    if (blocker || ticket || !queued) return blocker;
    const first = reservedBy(this.state, queued);
    // Its own wait has the causes.
    return first && { text: `${id} waits behind ${first.id}, which needs the same files and was already passed ${first.bypassed} times`, causes: [] };
  }

  /** The text of `wait`. */
  blocked(id: string, ticket?: Ticket): string | undefined {
    return this.wait(id, ticket)?.text;
  }

  /** The exact prompt the ticket would start with, even while it's blocked. Changes nothing. */
  preview(ticket: Ticket): string {
    return prepare(this.state, ticket);
  }

  /** Start a queued task: its ticket is used up and the attempt recorded in one write. Returns the worker's brief. */
  take(id: string, runId: string, expected?: Ticket): string {
    return this.change(state => {
      const position = state.queue?.findIndex(t => t.id === id) ?? -1;
      for (const earlier of state.queue?.slice(0, Math.max(position, 0)) ?? []) {
        if (delays(state, state.queue![position], earlier)) earlier.bypassed = (earlier.bypassed ?? 0) + 1;
      }
      const ticket = dequeue(state, id);
      if (expected && !isDeepStrictEqual(expected, ticket)) throw new Error(`${id} authorization changed`);
      return begin(state, ticket, runId);
    });
  }

  /** Shared context for every worker started from now on. Empty clears it. Frozen while anything is queued. */
  setBrief(brief: string): void {
    this.change((state) => {
      if (state.queue?.length) throw new Error("The brief can't change while tasks are queued");
      state.brief = brief.trim();
    });
  }

  /** Edit a task. A result awaiting review was made for the old version, so an actual change invalidates it. */
  update(id: string, input: { depends?: string[]; files?: string[]; checks?: string[]; title?: string }): void {
    this.change((state) => {
      const task = find(state, id);
      assertNotQueued(state, id);
      const status = statusOf(state, task);
      if (status === "running" || status === "verified") throw new Error(`${id} is ${status} and can't be changed`);
      const definition = () => JSON.stringify([task.title, task.checks, task.files, task.depends]);
      const before = definition();
      if (input.title !== undefined) task.title = text(input.title, "Title");
      if (input.checks !== undefined) task.checks = checkList(input.checks);
      if (input.files !== undefined) task.files = fileList(input.files);
      if (input.depends !== undefined) task.depends = list(input.depends, "Dependency");
      assertDependencies(state.tasks);
      const attempt = latest(task);
      if (attempt?.status === "awaiting review" && definition() !== before) {
        invalidate(attempt, "the task was edited after this attempt");
      }
    });
  }

  /**
   * Take back a verification. Finished work that depends on the task stops
   * counting too; each of those tasks needs a correction of its own.
   */
  reopen(id: string, reason: string): void {
    this.change((state) => {
      const task = find(state, id);
      const attempt = latest(task);
      if (attempt?.status !== "verified") throw new Error(`${id} is ${statusOf(state, task)}, not verified`);
      const why = text(reason, "Reason");
      const downstream = dependents(state, id);
      if ([task, ...downstream].some(t => pendingIntegration(latest(t)))) throw new Error("Reconcile the pending integration before reopening");
      const running = downstream.filter((t) => latest(t)?.status === "running").map((t) => t.id);
      if (running.length > 0) throw new Error(`${id} can't be reopened while ${running.join(", ")} is running on it`);
      invalidate(attempt, why);
      for (const other of downstream) {
        const result = latest(other);
        if (result?.status === "verified" || result?.status === "awaiting review") {
          invalidate(result, `${id} was reopened: ${why}`);
        }
      }
    });
  }

  /**
   * Record a new attempt and return the worker's brief. A retry needs a
   * correction and the same worker. Another worker can only take over after a
   * failed launch or a lost run, or with `replaceMissing`, which also covers a
   * new worker under the old name. The caller checks that the old one can't
   * be resumed.
   */
  start(
    id: string,
    owner: string,
    agent: string,
    runId: string,
    correction?: string,
    replaceMissing = false,
  ): string {
    return this.change((state) => {
      assertNotQueued(state, id);
      return begin(state, { id, owner, agent, reason: correction, replaceMissing }, runId);
    });
  }

  /**
   * Record how a run ended. False for unknown, stale and already finished runs,
   * which change nothing. `issue` says why there is no report.
   */
  finish(runId: string, status: string, summary: string, report?: Report, issue = "missing or malformed"): boolean {
    if (!this.running().includes(runId)) return false;
    return this.change((state) => {
      const task = state.tasks.find((t) => latest(t)?.runId === runId)!;
      const attempt = latest(task)!;
      attempt.status = status === "completed" ? "awaiting review" : "failed";
      attempt.outcome = status;
      attempt.summary = summary;
      if (report == null) attempt.reportIssue = issue;
      else if (!isReport(report)) attempt.reportIssue = "malformed";
      else if (report.taskId !== task.id) attempt.reportIssue = `for another task (${report.taskId})`;
      else attempt.report = report;
      return true;
    });
  }

  /**
   * Accept the reviewed run. `runId` must be the newest attempt, so a stale review can't pass a newer one.
   * Under a strict policy `strict` has to meet it too; otherwise it's ignored. Never integrates anything.
   */
  verify(id: string, runId: string, evidence: string, checkpoint = false, strict?: Evidence): void {
    this.change((state) => {
      const task = find(state, id);
      assertNotQueued(state, id);
      const attempt = latest(task);
      if (attempt?.status !== "awaiting review") {
        throw new Error(`${id} is ${statusOf(state, task)}, not awaiting review`);
      }
      if (attempt.runId !== runId) throw new Error(`Run ${runId} is not the latest attempt of ${id} (${attempt.runId})`);
      if (attempt.isolated) {
        if (!attempt.workspace || !attempt.reviewed) throw new Error("Use review on the clean, committed workspace before verifying");
        validateWorkspace(attempt.workspace);
        requireClean(attempt.workspace.path, false);
        if (git(attempt.workspace.path, "rev-parse", "HEAD") !== attempt.reviewed) throw new Error("Workspace changed; review again");
      } else if (checkpoint) {
        requireClean(state.workspace!, false);
        attempt.checkpoint = git(state.workspace!, "rev-parse", "--verify", "HEAD");
      }
      const policy = state.policy?.verification;
      if (policy) {
        const given: Evidence = { revision: strict?.revision?.trim() ?? "", observations: strict?.observations ?? [] };
        const problems = strictProblems(policy, subject(id, task.attempts, attempt), task.checks, given);
        if (!attempt.isolated && attempt.snapshot && fingerprint(quietCheckout(state, task)) !== attempt.snapshot) {
          problems.push("the shared checkout changed since it was reviewed: use review and check again");
        }
        const record = { policy, ...given };
        if (!problems.length && !isStrictRecord(record)) problems.push('each observation needs a check, a result "pass" or "fail", and what was observed');
        if (problems.length) {
          throw new Error(`${id} run ${runId} does not meet the user's strict verification policy:\n${bullets(problems)}\nNothing was changed. Complete the evidence, or use correct if the work or its report falls short.`);
        }
        attempt.strict = structuredClone(record);
      }
      attempt.evidence = text(evidence, "Evidence");
      attempt.status = "verified";
    });
  }

  /** Verified tasks whose current run was accepted without a strict policy. Switching it on leaves them alone. */
  verifiedWithoutStrict(): string[] {
    return this.state.tasks.filter((t) => latest(t)?.status === "verified" && !latest(t)!.strict).map((t) => t.id);
  }

  /** Strict review of shared work: record the checkout's exact content as the revision that evidence has to be about. */
  snapshot(id: string): void {
    const revision = fingerprint(quietCheckout(this.state, find(this.state, id)));
    this.change((state) => {
      const attempt = latest(find(state, id));
      if (attempt?.status !== "awaiting review") throw new Error(`${id} is ${statusOf(state, find(state, id))}, not awaiting review`);
      if (attempt.isolated) throw new Error(`${id} has its own checkout; its commit is the revision`);
      attempt.snapshot = revision;
    });
  }

  /** Shared runs that a strict policy would still have to judge. */
  unverifiedShared(): { id: string; owner: string; runId: string }[] {
    return this.state.tasks.flatMap((t) => {
      const a = latest(t);
      return a && !a.isolated && (a.status === "running" || a.status === "awaiting review") ? [{ id: t.id, owner: a.owner, runId: a.runId }] : [];
    });
  }

  /** The finished run and revision that strict evidence is about. */
  private strictCase(id: string): { policy: Verification; about: Subject; found: Case } {
    const task = find(this.state, id);
    const attempt = latest(task);
    const policy = this.state.policy?.verification;
    if (!policy) throw new Error("Strict verification is off; only the user can switch it on");
    if (attempt?.status !== "awaiting review") throw new Error(`${id} is ${statusOf(this.state, task)}, not awaiting review`);
    const { revision } = subject(id, task.attempts, attempt);
    if (!revision) throw new Error(`${id} has no reviewed revision: use review on ${attempt.isolated ? "its clean, committed workspace" : "it"} first`);
    const path = attempt.workspace?.path ?? this.state.workspace ?? "the project";
    return { policy, about: subject(id, task.attempts, attempt), found: { id, title: task.title, checks: task.checks, runId: attempt.runId, revision, path } };
  }

  /** What `verify` still needs under the strict policy. */
  checklist(id: string): string {
    const { policy, about, found } = this.strictCase(id);
    return checklist(policy, found, about);
  }

  /** The prompt for an independent reviewer of the reviewed revision. */
  reviewerBrief(id: string): string {
    return reviewerBrief(this.strictCase(id).found);
  }

  /**
   * Take the verdict from the result of a run that isn't an assignment. Only
   * counts for the exact run and revision under review, and from somebody who
   * never worked on the task. Returns what to tell the director, or undefined
   * if the result isn't a review. Safe to repeat for the same run.
   */
  recordReview(run: string, by: string, status: string, result: string): string | undefined {
    if (!this.state.policy?.verification) return;
    const review = readReview(result);
    if (!review) return;
    const refuse = (reason: string) => `Review not recorded: ${reason}.`;
    if (typeof review === "string") return refuse(review);
    const task = this.state.tasks.find((t) => t.id === review.taskId);
    const attempt = task && latest(task);
    if (!attempt) return refuse("it names no task that was worked on");
    const verdict = (r: Review) => {
      const problems = reviewProblems(r, task.checks);
      return `Review of ${task.id} recorded for run ${review.runId}: ${problems.length ? `does not pass: ${problems.join("; ")}` : "passes"}.`;
    };
    const known = attempt.reviews?.find((r) => r.run === run);
    if (known) return verdict(known);
    if (status !== "completed") return refuse(`the reviewer's run ended as ${status}`);
    if (attempt.runId !== review.runId) return refuse(`it is about run ${review.runId}, but the latest run of ${task.id} is ${attempt.runId}`);
    if (attempt.status !== "awaiting review") return refuse(`${task.id} is ${attempt.status}, not awaiting review. If it found a problem, act on it`);
    if (review.revision !== subject(task.id, task.attempts, attempt).revision) return refuse(`it is about another revision of ${task.id} than the one reviewed last`);
    if (task.attempts.some((a) => a.owner === by)) return refuse(`${by} worked on ${task.id}, so the review is not independent`);
    const entry: Review = { run, by, revision: review.revision, checks: review.checks, blockers: review.blockers };
    this.change((state) => {
      const target = latest(find(state, task.id))!;
      target.reviews = [...(target.reviews ?? []), entry];
    });
    return verdict(entry);
  }

  attempt(id: string) { return structuredClone(latest(find(this.state, id))); }

  overlaps(id: string, paths: string[]) {
    const current = latest(find(this.state, id))?.workspace;
    const notes: string[] = [];
    for (const t of this.state.tasks) {
      const a = latest(t);
      if (!a || t.id === id) continue;
      if (t.files.some(f => paths.some(path => overlaps(f, path)))) notes.push(`${t.id} (declared)`);
      if (!current || !a.workspace || !a.reviewed || a.integrated || a.workspace.common !== current.common) continue;
      // Compare immutable reviewed snapshots, not another worker's live index.
      try {
        const modified = git(current.parent, "diff", "--name-only", "--no-renames", "-z", a.workspace.base, a.reviewed, "--");
        if (modified.split("\0").some(p => p && paths.some(path => overlaps(p, path)))) notes.push(`${t.id} (reviewed changes)`);
      } catch { notes.push(`${t.id} (could not compare)`); }
    }
    return notes;
  }

  needsParentRoot(id: string) {
    return prerequisites(this.state, find(this.state, id)).some(dep => latest(dep)?.isolated);
  }

  /** Recheck the actual checkout after Rex allocation, not merely the proposed base. */
  permit(id: string, run: string, workspace?: Workspace) {
    const task = find(this.state, id);
    const a = latest(task);
    if (this.read() !== this.saved || a?.status !== "running" || a.runId !== run ||
        !!a.isolated !== !!workspace || !isDeepStrictEqual(a.workspace, workspace)) throw new Error("Assignment changed before launch");
    if (workspace) validateWorkspace(workspace);
    const reason = prerequisiteBlocker(this.state, task, !!a.isolated, workspace);
    if (reason) throw new Error(reason);
  }

  get uncertain() {
    return this.state.tasks.find(t => pendingIntegration(latest(t)))?.id;
  }

  /** Compare the complete attempt, including the reviewed revision, after a dialog or Git operation. */
  private transition(id: string, expected: Attempt, fn: (a: Attempt) => void) {
    this.change(state => {
      const a = latest(find(state, id));
      if (!a || !isDeepStrictEqual(a, expected)) throw new Error(`${id} changed; inspect the current attempt`);
      fn(a);
    });
  }

  bindWorkspace(id: string, run: string, workspace: Workspace) {
    const a = this.attempt(id);
    if (!a?.isolated || a.status !== "running" || a.runId !== run || a.workspace ||
        workspace.task !== id || workspace.owner !== a.owner || workspace.run !== run) throw new Error("Wrong workspace assignment");
    this.transition(id, a, current => { current.workspace = workspace; });
  }

  review(id: string, expected: Attempt, head?: string) {
    if (expected.status !== "awaiting review" || !expected.workspace) throw new Error("Not awaiting workspace review");
    this.transition(id, expected, a => {
      if (head) a.reviewed = head;
      else delete a.reviewed;
    });
  }

  approve(id: string, expected: Attempt, plan: Plan) {
    if (this.uncertain || expected.status !== "verified" || expected.approval || !expected.workspace ||
        expected.reviewed !== plan.head) throw new Error("Not eligible for integration");
    this.transition(id, expected, a => { a.approval = plan; delete a.conflict; });
  }

  integrationResult(id: string, expected: Attempt, failure?: string) {
    this.transition(id, expected, a => {
      if (a.status !== "verified" || !a.workspace || a.integrated) throw new Error("Not awaiting integration");
      if (failure) { a.conflict = failure; delete a.approval; }
      else if (a.approval) a.integrated = a.approval.target;
      else throw new Error("No approval");
    });
  }

  cleanup(id: string, expected: Attempt, remove: () => void) {
    this.transition(id, expected, a => {
      if (a.status !== "verified" || !a.integrated || a.cleaned) throw new Error("Not eligible for cleanup");
      remove(); // Under the board lock. An interrupted write never authorizes removal of a replacement.
      a.cleaned = true;
    });
  }

  /** The whole board, or one task with its attempt history. */
  show(id?: string): string {
    const waits = this.state.queue?.length ? this.describeQueue?.() : undefined;
    if (id !== undefined) return this.detail(find(this.state, id), waits);
    const lines = this.state.tasks.map((task) => {
      const attempt = latest(task);
      const open = openDependencies(this.state, task);
      const notes = [
        attempt && `${attempt.owner}, run ${attempt.runId}`,
        attempt && workspaceNote(attempt),
        attempt?.status === "verified" && (attempt.strict ? "strict evidence" : this.state.policy?.verification && "verified without strict evidence"),
        attempt?.reportIssue && `report ${attempt.reportIssue}`,
        this.queueNote(task.id, waits),
        open.length > 0 && !ticketFor(this.state, task.id) && `waiting for ${open.join(", ")}`,
      ].filter(Boolean);
      return `${task.id} [${statusOf(this.state, task)}] ${task.title}${notes.length ? ` (${notes.join("; ")})` : ""}`;
    });
    return [this.summary(), ...lines].join("\n");
  }

  /** One line with the number of tasks per status. */
  summary(): string {
    const { tasks } = this.state;
    if (tasks.length === 0) return "No tasks";
    const statuses = tasks.map((t) => statusOf(this.state, t));
    const counts = ["ready", "blocked", ...ATTEMPT_STATUSES]
      .map((status) => ({ status, count: statuses.filter((s) => s === status).length }))
      .filter(({ count }) => count > 0)
      .map(({ status, count }) => `${count} ${status}`);
    return `${tasks.length} task${tasks.length === 1 ? "" : "s"}: ${counts.join(", ")}`;
  }

  /** Worker and run of the newest attempt, also after it finished: that's who gets a correction. */
  current(id: string): { owner: string; agent: string; runId: string } | undefined {
    const attempt = latest(find(this.state, id));
    return attempt && { owner: attempt.owner, agent: attempt.agent, runId: attempt.runId };
  }

  /** Whether `name` is the worker of any task's newest attempt, verified ones included. */
  owns(name: string): boolean {
    return this.state.tasks.some((t) => latest(t)?.owner === name);
  }

  /**
   * The newest run in which the task's current worker really started, to match
   * against the session registry. Undefined when there is no session to resume;
   * an earlier worker's run is never returned.
   */
  workerRun(id: string): string | undefined {
    const { attempts } = find(this.state, id);
    const worker = attempts.at(-1);
    return attempts.findLast(
      (a) => a.owner === worker?.owner && a.agent === worker.agent && a.outcome !== "launch failed",
    )?.runId;
  }

  /** Missing registrations must not turn past spending into a known zero. */
  recordedOwners(): Set<string> {
    return new Set(this.state.tasks.flatMap(t => t.attempts
      .filter(a => a.status !== "running" && a.outcome !== "launch failed")
      .map(a => a.owner)));
  }

  /** Run IDs that haven't finished. */
  running(): string[] {
    return this.state.tasks.flatMap((t) => {
      const attempt = latest(t);
      return attempt?.status === "running" ? [attempt.runId] : [];
    });
  }

  private queueNote(id: string, waits?: ReadonlyMap<string, string>): string | undefined {
    const index = this.state.queue?.findIndex((t) => t.id === id) ?? -1;
    if (index < 0) return;
    const { owner, agent } = this.state.queue![index]!;
    return `queued #${index + 1} for ${owner} (${agent}${this.state.queue![index].isolated ? ", isolated" : ""}), ${waits?.get(id) ?? this.blocked(id) ?? "can start"}`;
  }

  private detail(task: Task, waits?: ReadonlyMap<string, string>): string {
    const queued = this.queueNote(task.id, waits);
    const attempts = task.attempts.map((a, i) => {
      const lines = [`Attempt ${i + 1} [${a.status}] ${a.owner} (${a.agent}), run ${a.runId}`];
      if (a.isolated) lines.push(workspaceNote(a));
      if (a.workspace) lines.push(`Base: ${a.workspace.base}`);
      if (a.checkpoint) lines.push(`Shared checkpoint: ${a.checkpoint}`);
      if (a.correction) lines.push(`Correction: ${a.correction}`);
      if (a.outcome !== undefined) lines.push(`Outcome: ${a.outcome}`);
      if (a.summary) lines.push(`Result: ${a.summary}`);
      if (a.reportIssue) lines.push(`Report: ${a.reportIssue}`);
      if (a.report) {
        lines.push(`Report: ${a.report.summary}`);
        for (const key of ["paths", "checks", "blockers"] as const) {
          lines.push(`Reported ${key}:${a.report[key].length ? `\n${bullets(a.report[key])}` : " none"}`);
        }
      }
      if (a.snapshot) lines.push(`Reviewed shared checkout: ${a.snapshot}`);
      for (const r of a.reviews ?? []) {
        lines.push(`Independent review by ${r.by}, run ${r.run}, of ${r.revision}:\n${bullets([
          ...r.checks.map((o) => `[${o.result}] ${o.check}: ${o.observed}`), ...r.blockers.map((b) => `[blocker] ${b}`)])}`);
      }
      if (a.evidence) lines.push(`Evidence: ${a.evidence}`);
      if (a.strict) {
        lines.push(`Observed by the director at ${a.strict.revision}:\n${bullets(a.strict.observations.map((o) => `[${o.result}] ${o.check}: ${o.observed}`))}`);
      }
      if (a.invalidated) lines.push(`No longer counts: ${a.invalidated}`);
      return lines.join("\n");
    });
    return [
      [
        `${task.id} [${statusOf(this.state, task)}] ${task.title}`,
        queued && `Queue: ${queued}`,
        task.depends.length > 0 && `Depends on: ${task.depends.join(", ")}`,
        `Files: ${task.files.join(", ") || "none declared (whole project when shared)"}`,
        `Checks:\n${bullets(task.checks)}`,
      ]
        .filter(Boolean)
        .join("\n"),
      ...attempts,
    ].join("\n\n");
  }

  /** The file's text, or undefined when there is none. */
  private read(): string | undefined {
    try {
      return readFileSync(this.path, "utf8");
    } catch (e: any) {
      if (e?.code === "ENOENT") return undefined;
      throw new Error(`Cannot read task board ${this.path}: ${e?.message ?? e}`);
    }
  }

  /** Apply `fn` to a copy and only adopt it once it's saved. Refuses when the file isn't the one this board knows. */
  private change<T>(fn: (state: BoardState) => T): T {
    return this.locked(() => {
      if (this.read() !== this.saved) {
        throw new Error(`Task board ${this.path} was changed by another pi session. Reload before changing it here.`);
      }
      const next = structuredClone(this.state);
      const result = fn(next);
      writeJsonAtomic(this.path, next);
      this.saved = JSON.stringify(next, null, 2); // as writeJsonAtomic writes it
      // Cloned so a caller changing its report later can't change the board.
      this.state = structuredClone(next);
      return result;
    });
  }

  /** Never breaks an existing lock: a crash leaves it behind for the user to judge. */
  private locked<T>(fn: () => T): T {
    const lock = `${this.path}.lock`;
    mkdirSync(dirname(lock), { recursive: true });
    try {
      closeSync(openSync(lock, "wx"));
    } catch (e: any) {
      if (e?.code !== "EEXIST") throw e;
      throw new Error(`Task board is locked by another pi session. If none is running, remove ${lock}`);
    }
    try {
      return fn();
    } finally {
      // The change is already decided. A lock that stays behind stops the next one.
      try {
        unlinkSync(lock);
      } catch {}
    }
  }
}
