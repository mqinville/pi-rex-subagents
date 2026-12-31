/**
 * Structured worker reports: the instructions a task opts into, and the parser
 * for the fenced JSON block that ends the worker's final response. The same for
 * an independent reviewer's verdict (see strict.ts). Pure.
 */

export interface Report {
  taskId: string;
  summary: string;
  paths: string[];
  checks: string[];
  blockers: string[];
}

/** One acceptance check as somebody saw it. */
export interface Observation {
  /** The exact text of the acceptance check. */
  check: string;
  result: "pass" | "fail";
  observed: string;
}

export interface ReviewReport {
  taskId: string;
  /** The reviewed run, not the reviewer's own. */
  runId: string;
  revision: string;
  checks: Observation[];
  blockers: string[];
}

/** Upper bounds. A report that exceeds one is rejected, never truncated. */
const MAX_SUMMARY_CHARS = 4000;
const MAX_ITEMS = 50;
const MAX_ITEM_CHARS = 1000;

export function reportInstructions(taskId: string): string {
  const example: Report = {
    taskId,
    summary: "What you did and the outcome",
    paths: ["path/of/a/file/you/changed"],
    checks: ["command or check you ran: its result"],
    blockers: [],
  };
  return [
    "End your final response with a fenced json block in exactly this shape, with nothing after it:",
    "",
    "```json",
    JSON.stringify(example, null, 2),
    "```",
    "",
    `- taskId: exactly ${JSON.stringify(taskId)}.`,
    `- summary: a nonempty string of at most ${MAX_SUMMARY_CHARS} characters.`,
    "- paths: files you changed or that matter to the result.",
    "- checks: each check you ran, together with its result.",
    "- blockers: anything that stopped you from finishing.",
    `- paths, checks and blockers are arrays of at most ${MAX_ITEMS} strings of at most ${MAX_ITEM_CHARS} characters each. Use [] when there are none.`,
  ].join("\n");
}

/** The body of the ```json block that closes `text`, if there is one. */
function finalJsonBlock(text: string): string | undefined {
  const lines = text.trimEnd().split(/\r?\n/);
  if (lines.pop()?.trim() !== "```") return undefined;
  // A line inside valid JSON can't start with ```, so the nearest fence opens the block.
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.startsWith("```")) return line === "```json" ? lines.slice(i + 1).join("\n") : undefined;
  }
  return undefined;
}

function isStringList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_ITEMS &&
    value.every((item) => typeof item === "string" && item.length <= MAX_ITEM_CHARS)
  );
}

/** The object in the final json block, or what is wrong with it. */
function finalObject(text: string): Record<string, unknown> | string {
  const block = finalJsonBlock(text);
  if (block === undefined) return "missing: the response does not end with a json block";
  let value: unknown;
  try {
    value = JSON.parse(block);
  } catch {
    return "malformed: not valid JSON";
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "malformed: not an object";
  return value as Record<string, unknown>;
}

/**
 * The report that ends `text`, or why there is none that counts: missing,
 * malformed, out of bounds or for another task. The reason never quotes the
 * worker. Unknown fields are dropped. Never throws.
 */
export function readReport(taskId: string, text: string): Report | string {
  const value = finalObject(text);
  if (typeof value === "string") return value;

  const { taskId: id, summary, paths, checks, blockers } = value;
  if (id !== taskId) return "malformed: taskId names another task or none";
  if (typeof summary !== "string" || !summary.trim() || summary.length > MAX_SUMMARY_CHARS) {
    return `malformed: summary must be a nonempty string of at most ${MAX_SUMMARY_CHARS} characters`;
  }
  if (!isStringList(paths) || !isStringList(checks) || !isStringList(blockers)) {
    return `malformed: paths, checks and blockers must be lists of at most ${MAX_ITEMS} strings of at most ${MAX_ITEM_CHARS} characters`;
  }
  return { taskId, summary, paths, checks, blockers };
}

/** `readReport` without the reason. */
export function parseReport(taskId: string, text: string): Report | undefined {
  const report = readReport(taskId, text);
  return typeof report === "string" ? undefined : report;
}

export function reviewInstructions(taskId: string, runId: string, revision: string, checks: string[]): string {
  const example: ReviewReport = {
    taskId, runId, revision,
    checks: checks.map((check) => ({ check, result: "fail", observed: "What you ran or read, and what it showed" })),
    blockers: [],
  };
  return [
    "End your final response with a fenced json block in exactly this shape, with nothing after it:",
    "",
    "```json",
    JSON.stringify(example, null, 2),
    "```",
    "",
    "- Keep taskId, runId, revision and every check text as they are, with one entry per check.",
    '- result: "pass" only if you saw it pass at this revision. Otherwise "fail", also when you could not check it.',
    `- observed: a nonempty string of at most ${MAX_ITEM_CHARS} characters.`,
    `- blockers: other problems that must be fixed first, at most ${MAX_ITEMS} strings of at most ${MAX_ITEM_CHARS} characters. Use [] when there are none.`,
  ].join("\n");
}

/**
 * The review that ends `text`. Undefined when `text` isn't one at all, and a
 * reason when it is meant as one but can't be used. Never throws.
 */
export function readReview(text: string): ReviewReport | string | undefined {
  const value = finalObject(text);
  if (typeof value === "string" || value.revision === undefined || value.runId === undefined) return undefined;
  const { taskId, runId, revision, checks, blockers } = value;
  if (typeof taskId !== "string" || typeof runId !== "string" || typeof revision !== "string") {
    return "taskId, runId and revision must be strings";
  }
  const valid = (c: any) =>
    typeof c === "object" && c !== null && typeof c.check === "string" && !!c.check.trim() &&
    (c.result === "pass" || c.result === "fail") &&
    typeof c.observed === "string" && !!c.observed.trim() && c.observed.length <= MAX_ITEM_CHARS;
  if (!Array.isArray(checks) || !checks.every(valid)) {
    return `every check needs its text, result "pass" or "fail", and what was observed in at most ${MAX_ITEM_CHARS} characters`;
  }
  if (!isStringList(blockers)) return "blockers must be a list of strings";
  return {
    taskId, runId, revision, blockers,
    checks: checks.map(({ check, result, observed }: Observation) => ({ check, result, observed })),
  };
}
