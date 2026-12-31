/**
 * Opt-in strict verification: what has to be on record before a finished run
 * may count, and what "this revision" means in a shared checkout. The board
 * enforces it; only the user switches it on or off (`/heswiredin strict`).
 *
 * Three kinds of evidence are kept apart: the worker's report (claims), the
 * director's observation of each acceptance check, and, if required, the
 * verdict in an independent reviewer's own result. The last two name the
 * revision they are about. None of them is an approval to integrate.
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { reviewInstructions, type Observation, type Report } from "./reports.ts";
import { git, GitError } from "./worktree.ts";

/** "strict": report and observations. "review": an independent review as well. */
export type Verification = "strict" | "review";
export const isVerification = (v: unknown): v is Verification => v === "strict" || v === "review";

const MAX_OBSERVED_CHARS = 2000;

/** What the director hands in with `verify`. */
export interface Evidence {
  /** The revision `review` returned, which everything below was observed at. */
  revision: string;
  observations: Observation[];
}

/** Kept with the attempt once it passed. */
export interface StrictRecord extends Evidence {
  policy: Verification;
}

/** Read from a reviewer's own result, never from the director. */
export interface Review {
  /** The reviewer's run, not the reviewed one. */
  run: string;
  by: string;
  revision: string;
  checks: Observation[];
  blockers: string[];
}

/** The parts of an attempt that count. `revision` is the one `review` recorded last. */
export interface Subject {
  taskId: string;
  /** Everybody who worked on the task, in this attempt or an earlier one. */
  workers: string[];
  report?: Report;
  reportIssue?: string;
  revision?: string;
  reviews?: Review[];
}

// ── Validation ──────────────────────────────────────────────────────────────

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

const isObservations = (v: unknown): v is Observation[] =>
  Array.isArray(v) &&
  v.every((o) => isObject(o) && isText(o.check) && isText(o.observed) && (o.result === "pass" || o.result === "fail"));

/** A full commit ID, or the fingerprint of a shared checkout. */
export const isRevision = (v: unknown): v is string => typeof v === "string" && /^(?:[0-9a-f]{40}|(?:shared-)?[0-9a-f]{64})$/.test(v);

export const isReview = (v: unknown): v is Review =>
  isObject(v) && isText(v.run) && isText(v.by) && isRevision(v.revision) && isObservations(v.checks) &&
  Array.isArray(v.blockers) && v.blockers.every((b) => typeof b === "string");

export const isStrictRecord = (v: unknown): v is StrictRecord =>
  isObject(v) && isVerification(v.policy) && isRevision(v.revision) && isObservations(v.observations);

// ── Revision of a shared checkout ───────────────────────────────────────────

/**
 * Fingerprint of HEAD and the content of every file Git doesn't ignore, for the
 * whole checkout: a shared worker can write anywhere, and checks can depend on
 * any file. Read-only. Throws where a change could go unnoticed.
 */
export function fingerprint(cwd: string): string {
  let root: string;
  try {
    root = git(cwd, "rev-parse", "--show-toplevel");
  } catch (error) {
    throw new Error("Strict verification of shared work needs a Git checkout", { cause: error });
  }
  let head = "none";
  try {
    head = git(root, "rev-parse", "--verify", "-q", "HEAD^{commit}");
  } catch (error) {
    if (!(error instanceof GitError) || error.status !== 1) throw error; // 1: no commit yet
  }
  if (git(root, "ls-files", "-s", "-z").split("\0").some((entry) => entry.startsWith("160000 "))) {
    throw new Error("Strict verification of shared work does not support submodules");
  }
  const hash = createHash("sha256").update(head);
  const files = git(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard").split("\0").filter(Boolean);
  for (const file of [...new Set(files)].sort()) {
    if (file.endsWith("/")) throw new Error(`Strict verification of shared work does not support nested repositories (${JSON.stringify(file)})`);
    if (file.includes("\ufffd")) throw new Error("Strict verification of shared work needs file names in UTF-8");
    const path = join(root, file);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    let content = "missing";
    if (stat?.isSymbolicLink()) content = `link ${readlinkSync(path)}`;
    else if (stat?.isFile()) {
      content = `${stat.mode & 0o111 ? "executable" : "file"} ${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
    } else if (stat && !stat.isDirectory()) throw new Error(`Checkout contains a special file (${JSON.stringify(file)})`);
    // A directory where a file was: the files in it are listed themselves.
    hash.update(`\n${JSON.stringify([file, content])}`);
  }
  return `shared-${hash.digest("hex")}`;
}

/** Whether two directories are in the same checkout, whatever their paths look like. False if either isn't in one. */
export function sameCheckout(a: string, b: string): boolean {
  const checkout = (cwd: string) =>
    git(realpathSync.native(cwd), "rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir")
      .split("\n").map((path) => realpathSync.native(path)).join("\n");
  try {
    return checkout(a) === checkout(b);
  } catch {
    return false;
  }
}

// ── Requirements ────────────────────────────────────────────────────────────

const normal = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();

/** Why these observations don't show that every check passes. */
function unmet(checks: string[], observations: Observation[]): string[] {
  const problems: string[] = [];
  const named = observations.map((o) => o.check.trim());
  for (const check of checks) {
    const found = observations.filter((o) => o.check.trim() === check);
    if (found.length === 0) problems.push(`nothing observed for check ${JSON.stringify(check)}`);
    if (found.length > 1) problems.push(`check ${JSON.stringify(check)} is given ${found.length} times`);
    for (const o of found) if (o.result === "fail") problems.push(`check ${JSON.stringify(check)} failed: ${o.observed}`);
  }
  for (const name of new Set(named)) {
    if (!checks.includes(name)) problems.push(`${JSON.stringify(name)} is not an acceptance check of this task; use the exact text`);
  }
  return problems;
}

/** What is wrong with the worker's report. */
export function reportProblems({ taskId, report, reportIssue }: Subject): string[] {
  if (!report) return [`the worker's report is ${reportIssue ?? "missing"}`];
  if (report.taskId !== taskId) return [`the worker's report is for another task (${report.taskId})`];
  const problems = report.blockers.map((b) => `the worker reported a blocker: ${b}`);
  if (!report.checks.some((c) => c.trim())) problems.push("the worker reported no checks");
  return problems;
}

/** Why a review doesn't count in favor of the work. */
export const reviewProblems = (review: Review, checks: string[]): string[] => [
  ...review.blockers.map((b) => `blocker: ${b}`),
  ...unmet(checks, review.checks),
];

/** Each reviewer's last word on a revision. */
function verdicts(subject: Subject, revision: string): Review[] {
  const last = new Map<string, Review>();
  for (const review of subject.reviews ?? []) if (review.revision === revision) last.set(review.by, review);
  return [...last.values()];
}

/** Everything that keeps the evidence from being enough, or an empty list. Also applied to saved boards. */
export function strictProblems(policy: Verification, subject: Subject, checks: string[], evidence: Evidence): string[] {
  const problems = reportProblems(subject);
  const { revision } = subject;
  if (!revision) problems.push("no revision was reviewed: use review first");
  else if (evidence.revision !== revision) {
    problems.push(`the evidence is about ${evidence.revision || "no revision"}, but ${revision} was reviewed last: check again at that revision`);
  }

  problems.push(...unmet(checks, evidence.observations));
  const claims = new Set([...(subject.report ? [subject.report.summary, ...subject.report.checks] : []), ...checks].map(normal));
  for (const o of evidence.observations) {
    if (o.observed.length > MAX_OBSERVED_CHARS) problems.push(`the observation for ${JSON.stringify(o.check)} is over ${MAX_OBSERVED_CHARS} characters`);
    if (claims.has(normal(o.observed))) problems.push(`the observation for ${JSON.stringify(o.check)} only repeats the worker's claim or the check: say what you saw yourself`);
  }

  // A review that objects counts whether or not one is required.
  const reviews = revision ? verdicts(subject, revision) : [];
  for (const review of reviews) {
    if (subject.workers.includes(review.by)) problems.push(`the review by ${review.by} is not independent: ${review.by} worked on the task`);
    for (const problem of reviewProblems(review, checks)) problems.push(`the review by ${review.by} does not pass: ${problem}`);
  }
  if (policy === "review" && reviews.length === 0) problems.push("no independent review of this run and revision: use reviewer");
  return problems;
}

// ── Text for the director and reviewers ─────────────────────────────────────

export function instructions(policy: Verification): string {
  return [
    "The user requires strict verification, and only the user can change that. A worker's report is a claim, not evidence.",
    "For each finished task call review(id): it records the exact revision and lists what is needed. Then observe every acceptance check yourself at that revision, by reading files or from the result of a separate worker that ran the tests, and call verify with runId, revision, text and one observations entry per check: the exact check text, result pass or fail, and what you saw. Never copy the worker's claim or report a pass you did not see.",
    policy === "review" && "An independent review is also required: call reviewer(id) after review(id) and give its text, unchanged, to a new subagent that did not work on the task. Its result is recorded automatically.",
    "Any change after review makes the evidence stale: review and observe again. If a check fails, a report is missing or malformed, or a blocker is open, use correct; do not argue around it. Shared tasks can only be reviewed and verified while no other shared task is running, so prefer isolated:true for parallel work. Isolated work still needs the user's own /heswiredin integrate after verification.",
  ].filter(Boolean).join(" ");
}

export interface Case {
  id: string;
  title: string;
  checks: string[];
  runId: string;
  revision: string;
  /** Where the work is. */
  path: string;
}

/** What `verify` will need, after `review` recorded the revision. */
export function checklist(policy: Verification, c: Case, subject: Subject): string {
  const problems = reportProblems(subject);
  const reviews = verdicts(subject, c.revision).map((r) => {
    const found = reviewProblems(r, c.checks);
    return `- ${r.by} (run ${r.run}): ${found.length ? `does not pass: ${found.join("; ")}` : "passes"}`;
  });
  return [
    `# Strict verification of ${c.id}`,
    `runId: ${c.runId}\nrevision: ${c.revision}\ncheckout: ${c.path}`,
    problems.length ? `Can't be verified, use correct: ${problems.join("; ")}` : "Worker report: complete, no blockers. Its checks are claims.",
    `Observe each check at this revision, then verify with runId, revision and one observation per check, using this exact text:\n${c.checks.map((k) => `- ${k}`).join("\n")}`,
    reviews.length ? `Independent reviews of this revision:\n${reviews.join("\n")}` : policy === "review" && "Independent review: still needed, see reviewer.",
  ].filter(Boolean).join("\n\n");
}

export function reviewerBrief(c: Case): string {
  return [
    `# Independent review of ${c.id}: ${c.title}`,
    `Another worker did this task. Check the result yourself at ${c.path}, and don't rely on what that worker says about it.\nRevision: ${c.revision}`,
    "Do not change, create or commit files there: any change makes this review stale. Write test output somewhere else.",
    `## Acceptance checks\n${c.checks.map((k) => `- ${k}`).join("\n")}`,
    reviewInstructions(c.id, c.runId, c.revision, c.checks),
  ].join("\n\n");
}
