/**
 * Pages for `director_task show`. Small output is returned as it always was.
 *
 * Larger output is the task text in full, cut into pages, with worker usage
 * once at the end. A cursor names the view, the position and a hash of the task
 * text, so pages of different versions can't be combined. Usage isn't part of
 * the hash: a worker spending tokens must not send the reader back to the start.
 *
 * Task text contains worker output. Only the last line of a page is its marker.
 */
import { createHash } from "node:crypto";
import type { Board } from "./tasks.ts";

/** Most characters returned at once, markers included. */
export const MAX = 12_000;
/** Task or usage text per page. The rest is for the heading and the marker. */
export const PAGE = 10_000;

export interface View {
  /** A task ID, or undefined for the board. */
  id?: string;
  /** The complete task text. */
  body: string;
  /** What to know first. The first line is repeated on every page of `body`. */
  heading: () => string[];
  /** Live figures, for the first page and for the end. */
  summary: string;
  usage: string;
}

const USAGE = "usage";
const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
const splitsPair = (text: string, at: number) => /^[\uD800-\uDBFF][\uDC00-\uDFFF]$/.test(text.slice(at - 1, at + 1));

/** On one line and at most `max` long. The full text is always on some page. */
function brief(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= max) return line;
  return `${line.slice(0, splitsPair(line, max - 1) ? max - 2 : max - 1)}…`;
}

/** Where the page that starts at `from` ends: after a line if possible, never inside a surrogate pair. */
function pageEnd(text: string, from: number): number {
  const end = from + PAGE;
  if (end >= text.length) return text.length;
  const line = text.lastIndexOf("\n", end - 1) + 1;
  if (line > from + PAGE / 2) return line;
  return splitsPair(text, end) ? end - 1 : end;
}

function isPageStart(text: string, offset: number): boolean {
  if (offset >= text.length) return false; // also keeps the loop finite
  let start = 0;
  while (start < offset) start = pageEnd(text, start);
  return start === offset;
}

export class Pages {
  /** Usage text that is being paged, so figures that change meanwhile can't shift its pages. */
  #usage = "";

  /** Throws when `cursor` is invalid or the text changed since it was issued. */
  show(view: View, cursor?: string): string {
    if (!cursor) {
      const whole = `${view.usage}\n${view.body}`;
      if (whole.length <= MAX) return whole;
      return this.#tasks(view, 0);
    }
    const again = `Call show${view.id ? ` for ${view.id}` : ""} without a cursor to start again`;
    const [, scope, position, version] = /^(board|usage|T\d+):(\d+):([0-9a-f]{16})$/.exec(cursor) ?? [];
    if (!scope) throw new Error(`Invalid cursor. Copy it exactly from the last line of the previous page. ${again}.`);
    if (scope !== USAGE && scope !== (view.id ?? "board")) {
      throw new Error(`This cursor continues ${scope === "board" ? "the board; omit id" : `${scope}; pass id ${scope}`}.`);
    }
    // The usage being paged, or after a reload the current one if it's still the same.
    const usage = digest(this.#usage) === version ? this.#usage : view.usage;
    const text = scope === USAGE ? usage : view.body;
    if (digest(text) !== version) {
      throw new Error(`${scope === USAGE ? "Worker usage" : scope === "board" ? "The board" : scope} changed since that page. Discard the pages read so far. ${again}.`);
    }
    const offset = Number(position);
    if (!isPageStart(text, offset)) throw new Error(`Invalid cursor: no page starts at ${position}. ${again}.`);
    if (scope !== USAGE) return this.#tasks(view, offset);
    this.#usage = usage; // only now: a refused cursor must not end a read in progress
    return this.#usagePage(offset);
  }

  #tasks({ id, body, heading, summary, usage }: View, offset: number): string {
    const end = pageEnd(body, offset);
    const lines = offset ? heading().slice(0, 1) : [...heading(), brief(summary, 500)];
    const page = `${lines.join("\n")}\n\n${body.slice(offset, end)}`;
    const range = `characters ${offset}-${end} of ${body.length}`;
    if (end < body.length) return `${page}\n${marker(range, `${id ?? "board"}:${end}:${digest(body)}`, id)}`;
    const last = `${page}\n\n${usage}\n[${range}; end]`;
    if (last.length <= MAX) return last;
    this.#usage = usage;
    return `${page}\n${marker(`${range}; tasks complete, worker usage follows`, `${USAGE}:0:${digest(usage)}`, id)}`;
  }

  #usagePage(offset: number): string {
    const text = this.#usage;
    const end = pageEnd(text, offset);
    const page = `Worker usage\n\n${text.slice(offset, end)}`;
    const range = `usage characters ${offset}-${end} of ${text.length}`;
    return `${page}\n${end < text.length ? marker(range, `${USAGE}:${end}:${digest(text)}`) : `[${range}; end]`}`;
  }
}

function marker(range: string, cursor: string, id?: string): string {
  return `[${range}; next: director_task ${JSON.stringify({ action: "show", id, cursor })}]`;
}

/** Status, current run and blocking reasons, which can otherwise be pages away. */
export function heading(board: Pick<Board, "attempt" | "blocked" | "queue" | "describeQueue">, body: string, id?: string): string[] {
  const { queue } = board;
  if (id === undefined) {
    return [
      "Task board · each task's line starts with its ID; show with an id gives its details",
      ...(queue.length ? [brief(`Queued, next first: ${queue.map((t) => t.id).join(", ")}`, 500)] : []),
    ];
  }
  const attempt = board.attempt(id);
  // The text starts with "T1 [status] ".
  const status = body.slice(id.length + 2, body.indexOf("]"));
  const queued = queue.some((t) => t.id === id);
  const startable = queued || !["running", "awaiting review", "verified"].includes(status);
  const reason = startable ? (queued && board.describeQueue?.().get(id)) || board.blocked(id) : undefined;
  const reported = attempt?.report?.blockers ?? [];
  return [
    brief(`${id} [${status}] · ${attempt ? `current run ${attempt.runId} · ${attempt.owner} · attempt history oldest first` : "not attempted"}`, 300),
    ...(reason ? [brief(`${queued ? "Queued" : "Blocked"}: ${reason}`, 400)] : []),
    ...(reported.length ? [brief(`Reported blockers: ${reported.join("; ")}`, 400)] : []),
  ];
}
