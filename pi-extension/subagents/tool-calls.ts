/**
 * Tool calls a subagent has in flight.
 *
 * The child records them (`InFlightToolCalls`, used by activity.ts) and writes
 * them to its activity file as `toolCalls`; the parent reads them back to find
 * calls that have been running too long.
 *
 * What pi 1.11 guarantees, checked against a real session: every call gets one
 * `tool_execution_start` and one `tool_execution_end` with the same
 * `toolCallId`, including calls that are blocked, fail validation, throw, name
 * an unknown tool or are aborted. Parallel calls end in completion order. The
 * exceptions are calls made by another tool (`ctx.executeTool()`, marked with
 * `parentToolCallId`): if their caller doesn't wait for them they can start,
 * update and end after it, even after `agent_end`. They are dropped with their
 * caller.
 */
import { createHash } from "node:crypto";
import { sanitizeText } from "./ask-user.ts";

export interface InFlightToolCall {
  toolCallId: string;
  toolName: string;
  startedAt: number;
  /** One line, see `previewToolArgs`. */
  argsPreview?: string;
}

/**
 * Tools that wait on purpose, so a long run means nothing. `ask_user_question`
 * waits for a person. This extension's other tools return promptly.
 */
export const WAITING_TOOLS: ReadonlySet<string> = new Set(["ask_user_question"]);

export const MAX_ARGS_PREVIEW_LENGTH = 120;
/** Longest id or name kept in the activity file. */
export const MAX_TOOL_FIELD_LENGTH = 200;
/** Cut huge arguments (a whole file, say) before cleaning them. */
const MAX_RAW_ARGUMENT_LENGTH = 2_000;

/** Shorten to `max` characters, ending in "…", without splitting a surrogate pair. */
export function shorten(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 0) return "";
  return `${text.slice(0, max - 1).replace(/[\ud800-\udbff]$/, "")}…`;
}

/**
 * Short one-line summary of a call's arguments: the command for bash-like
 * tools, `key=value` pairs for others. Control sequences are removed and
 * whitespace collapsed.
 */
export function previewToolArgs(args: unknown): string | undefined {
  if (args == null || typeof args !== "object") return undefined;
  const text = (value: unknown): string => {
    const raw = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
    return raw.slice(0, MAX_RAW_ARGUMENT_LENGTH);
  };
  try {
    const command = (args as Record<string, unknown>).command;
    const raw =
      typeof command === "string"
        ? text(command)
        : Object.entries(args).map(([key, value]) => `${key}=${text(value)}`).join(" ");
    return shorten(sanitizeText(raw), MAX_ARGS_PREVIEW_LENGTH) || undefined;
  } catch {
    return undefined; // not serializable; the call is still tracked
  }
}

/** Some providers' ids are longer than the activity file allows: this is the id the activity file stores. */
export function boundedId(id: string): string {
  return id.length <= MAX_TOOL_FIELD_LENGTH && !/[\r\n]/.test(id)
    ? id
    : `sha256:${createHash("sha256").update(id).digest("hex")}`;
}

/** Child side: the calls currently running, oldest first. */
export class InFlightToolCalls {
  private calls: Array<{ id: string; parentId?: string; call: InFlightToolCall }> = [];

  start(params: { toolCallId: string; toolName?: string; args?: unknown; parentToolCallId?: string; now: number }): void {
    const parentId = params.parentToolCallId;
    if (parentId && !this.calls.some((c) => c.id === parentId)) return; // its caller already ended
    const argsPreview = previewToolArgs(params.args);
    this.calls.push({
      id: params.toolCallId,
      ...(parentId ? { parentId } : {}),
      call: {
        toolCallId: boundedId(params.toolCallId),
        toolName: shorten(sanitizeText(params.toolName), MAX_TOOL_FIELD_LENGTH) || "tool",
        startedAt: params.now,
        ...(argsPreview ? { argsPreview } : {}),
      },
    });
  }

  /** Remove a call, and any calls it made that are still running. */
  end(toolCallId: string): void {
    const index = this.calls.findIndex((c) => c.id === toolCallId);
    if (index < 0) return;
    this.calls.splice(index, 1);
    for (const child of this.calls.filter((c) => c.parentId === toolCallId)) this.end(child.id);
  }

  clear(): void {
    this.calls = [];
  }

  list(): InFlightToolCall[] {
    return this.calls.map((c) => c.call);
  }
}

/** Parent side: calls past the limit, oldest first. A limit of 0 turns this off. */
export function findLongToolCalls(
  calls: readonly InFlightToolCall[] | undefined,
  limitSeconds: number,
  now: number,
): InFlightToolCall[] {
  if (!calls || limitSeconds <= 0) return [];
  return calls.filter((c) => !WAITING_TOOLS.has(c.toolName) && now - c.startedAt > limitSeconds * 1000);
}

/** Identifies one call. Includes the start time because some providers reuse ids. */
export function toolCallKey(call: InFlightToolCall): string {
  return `${call.toolCallId}@${call.startedAt}`;
}
