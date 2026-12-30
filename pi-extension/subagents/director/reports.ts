/**
 * Structured worker reports: the instructions a task opts into, and the parser
 * for the fenced JSON block that ends the worker's final response. Pure.
 */

export interface Report {
  taskId: string;
  summary: string;
  paths: string[];
  checks: string[];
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

/**
 * The report that ends `text`, or undefined when it is missing, malformed, out
 * of bounds or for another task. Unknown fields are dropped. Never throws.
 */
export function parseReport(taskId: string, text: string): Report | undefined {
  const block = finalJsonBlock(text);
  if (block === undefined) return undefined;

  let value: unknown;
  try {
    value = JSON.parse(block);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;

  const { taskId: id, summary, paths, checks, blockers } = value as Record<string, unknown>;
  if (id !== taskId) return undefined;
  if (typeof summary !== "string" || !summary.trim() || summary.length > MAX_SUMMARY_CHARS) return undefined;
  if (!isStringList(paths) || !isStringList(checks) || !isStringList(blockers)) return undefined;

  return { taskId, summary, paths, checks, blockers };
}
