/**
 * The director's task board: what was asked, who is on it, and what was
 * actually verified. A finished worker only moves its task to "awaiting
 * review"; nothing but `verify` makes it count for dependents.
 *
 * No pi or Rex calls live here. Every change is written to disk before it
 * becomes visible in memory, so a failed write leaves the board as it was.
 */
import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { writeJsonAtomic } from "../state.ts";
import type { Report } from "./reports.ts";

export type { Report } from "./reports.ts";

/** "needs correction": it finished, but the task was edited or reopened since. */
const ATTEMPT_STATUSES = ["running", "awaiting review", "needs correction", "verified", "failed"] as const;

/** Outcomes that mean the worker itself is gone, so another one may take over. */
const LOST_OUTCOMES = ["launch failed", "lost"];

interface Attempt {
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
  files: string[];
  depends: string[];
  /** Oldest first. The last one decides the task's status. */
  attempts: Attempt[];
}

interface BoardState {
  version: 1;
  workspace?: string;
  brief: string;
  /** Never removed or reordered: task N is at index N - 1. */
  tasks: Task[];
}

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

function isAttempt(v: unknown, index: number, all: unknown[]): boolean {
  if (!isObject(v) || !isText(v.runId) || !isText(v.owner) || !isText(v.agent)) return false;
  if (!(ATTEMPT_STATUSES as readonly unknown[]).includes(v.status)) return false;
  // Only the newest attempt can be running or verified.
  if (index < all.length - 1 && (v.status === "running" || v.status === "verified")) return false;
  if (index > 0 !== isText(v.correction)) return false;
  if (v.status === "verified" && !isText(v.evidence)) return false;
  if (v.status === "needs correction" && !isText(v.invalidated)) return false;
  if (v.report !== undefined && !isReport(v.report)) return false;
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
    v.attempts.every(isAttempt)
  );
}

function isBoardState(v: unknown): v is BoardState {
  if (!isObject(v) || v.version !== 1 || !isOptionalString(v.workspace) || typeof v.brief !== "string") return false;
  if (!Array.isArray(v.tasks) || !v.tasks.every(isTask)) return false;
  const tasks = v.tasks as Task[];
  const runIds = tasks.flatMap((t) => t.attempts.map((a) => a.runId));
  if (new Set(runIds).size !== runIds.length) return false;
  assertDependencies(tasks);
  // Work only starts on verified dependencies, and stops counting when one is reopened.
  const verified = new Set(tasks.filter(isVerified).map((t) => t.id));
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
const isVerified = (task: Task) => latest(task)?.status === "verified";
const bullets = (items: string[]) => items.map((i) => `- ${i}`).join("\n");

function find(state: BoardState, id: string): Task {
  const task = state.tasks.find((t) => t.id === id);
  if (!task) throw new Error(`Unknown task ${id}`);
  return task;
}

const openDependencies = (state: BoardState, task: Task) => task.depends.filter((id) => !isVerified(find(state, id)));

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

function invalidate(attempt: Attempt, reason: string): void {
  attempt.status = "needs correction";
  attempt.invalidated = reason;
}

function statusOf(state: BoardState, task: Task): string {
  return latest(task)?.status ?? (openDependencies(state, task).length > 0 ? "blocked" : "ready");
}

export class Board {
  private readonly path: string;
  private state: BoardState;

  /** Throws when the saved board can't be read or trusted, and leaves the file alone. */
  constructor(dir: string, workspace?: string) {
    this.path = join(dir, "director-tasks.json");
    let raw: string;
    try {
      raw = readFileSync(this.path, "utf8");
    } catch (e: any) {
      if (e?.code !== "ENOENT") throw new Error(`Cannot read task board ${this.path}: ${e?.message ?? e}`);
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

  /** Shared context for every worker started from now on. Empty clears it. */
  setBrief(brief: string): void {
    this.change((state) => {
      state.brief = brief.trim();
    });
  }

  /** Edit a task. A result awaiting review was made for the old version, so an actual change invalidates it. */
  update(id: string, input: { depends?: string[]; files?: string[]; checks?: string[]; title?: string }): void {
    this.change((state) => {
      const task = find(state, id);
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
      const task = find(state, id);
      const attempt: Attempt = {
        runId: text(runId, "Run ID"),
        owner: text(owner, "Owner"),
        agent: text(agent, "Agent"),
        status: "running",
      };
      const previous = latest(task);
      const reason = correction?.trim();
      let reassigned = false;
      if (previous?.status === "running" || previous?.status === "verified") {
        throw new Error(`${id} is already ${previous.status}`);
      }
      if (previous) {
        if (!reason) throw new Error(`${id} was already attempted: give a correction saying what to fix`);
        reassigned = replaceMissing || previous.owner !== attempt.owner || previous.agent !== attempt.agent;
        const gone = previous.status === "failed" && LOST_OUTCOMES.includes(previous.outcome ?? "");
        if (reassigned && !gone && !replaceMissing) {
          throw new Error(`Corrections to ${id} must go to the same worker: ${previous.owner} (${previous.agent})`);
        }
        attempt.correction = reason;
      } else if (reason) {
        throw new Error(`${id} has no earlier attempt to correct`);
      }

      const open = openDependencies(state, task);
      if (open.length > 0) throw new Error(`${id} is blocked by unverified ${open.join(", ")}`);

      for (const other of state.tasks) {
        if (other.attempts.some((a) => a.runId === attempt.runId)) {
          throw new Error(`Run ${attempt.runId} was already used for ${other.id}`);
        }
        const active = latest(other);
        if (active?.status !== "running") continue;
        if (active.owner === attempt.owner) throw new Error(`${attempt.owner} is still running ${other.id}`);
        const shared = task.files.filter((f) => other.files.some((o) => overlaps(f, o)));
        if (shared.length > 0) throw new Error(`${id} overlaps files of running ${other.id}: ${shared.join(", ")}`);
      }

      task.attempts.push(attempt);
      return [
        `# Task ${id}: ${task.title}`,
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
    });
  }

  /** Record how a run ended. False for unknown, stale and already finished runs, which change nothing. */
  finish(runId: string, status: string, summary: string, report?: Report): boolean {
    if (!this.running().includes(runId)) return false;
    return this.change((state) => {
      const task = state.tasks.find((t) => latest(t)?.runId === runId)!;
      const attempt = latest(task)!;
      attempt.status = status === "completed" ? "awaiting review" : "failed";
      attempt.outcome = status;
      attempt.summary = summary;
      if (report == null) attempt.reportIssue = "missing or malformed"; // parseReport doesn't tell which
      else if (!isReport(report)) attempt.reportIssue = "malformed";
      else if (report.taskId !== task.id) attempt.reportIssue = `for another task (${report.taskId})`;
      else attempt.report = report;
      return true;
    });
  }

  /** Accept the reviewed run. `runId` must be the newest attempt, so a stale review can't pass a newer one. */
  verify(id: string, runId: string, evidence: string): void {
    this.change((state) => {
      const task = find(state, id);
      const attempt = latest(task);
      if (attempt?.status !== "awaiting review") {
        throw new Error(`${id} is ${statusOf(state, task)}, not awaiting review`);
      }
      if (attempt.runId !== runId) throw new Error(`Run ${runId} is not the latest attempt of ${id} (${attempt.runId})`);
      attempt.evidence = text(evidence, "Evidence");
      attempt.status = "verified";
    });
  }

  /** The whole board, or one task with its attempt history. */
  show(id?: string): string {
    if (id !== undefined) return this.detail(find(this.state, id));
    const lines = this.state.tasks.map((task) => {
      const attempt = latest(task);
      const open = openDependencies(this.state, task);
      const notes = [
        attempt && `${attempt.owner}, run ${attempt.runId}`,
        attempt?.reportIssue && `report ${attempt.reportIssue}`,
        open.length > 0 && `waiting for ${open.join(", ")}`,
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

  /** Run IDs that haven't finished. */
  running(): string[] {
    return this.state.tasks.flatMap((t) => {
      const attempt = latest(t);
      return attempt?.status === "running" ? [attempt.runId] : [];
    });
  }

  private detail(task: Task): string {
    const attempts = task.attempts.map((a, i) => {
      const lines = [`Attempt ${i + 1} [${a.status}] ${a.owner} (${a.agent}), run ${a.runId}`];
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
      if (a.evidence) lines.push(`Evidence: ${a.evidence}`);
      if (a.invalidated) lines.push(`No longer counts: ${a.invalidated}`);
      return lines.join("\n");
    });
    return [
      [
        `${task.id} [${statusOf(this.state, task)}] ${task.title}`,
        task.depends.length > 0 && `Depends on: ${task.depends.join(", ")}`,
        task.files.length > 0 && `Files: ${task.files.join(", ")}`,
        `Checks:\n${bullets(task.checks)}`,
      ]
        .filter(Boolean)
        .join("\n"),
      ...attempts,
    ].join("\n\n");
  }

  /** Apply `fn` to a copy and only adopt it once it's saved. */
  private change<T>(fn: (state: BoardState) => T): T {
    const next = structuredClone(this.state);
    const result = fn(next);
    writeJsonAtomic(this.path, next);
    // Cloned so a caller changing its report later can't change the board.
    this.state = structuredClone(next);
    return result;
  }
}
