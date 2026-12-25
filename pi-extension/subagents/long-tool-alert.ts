/** The message a parent gets when a subagent's tool call runs too long. */
import { formatElapsedDuration, MAX_STATUS_LINE_LENGTH, normalizeStatusName } from "./status.ts";
import { shorten, type InFlightToolCall } from "./tool-calls.ts";

export interface LongToolAlert {
  /** Subagent name. */
  name: string;
  /** Rex block of its pane. */
  blockId: string;
  call: InFlightToolCall;
}

/** Only the preview is cut to fit: name, tool and duration always survive. */
export function formatLongToolLine(name: string, call: InFlightToolCall, now: number): string {
  const head = `${normalizeStatusName(name)}: ${call.toolName} running for ${formatElapsedDuration(now - call.startedAt)}`;
  const separator = " — ";
  const room = MAX_STATUS_LINE_LENGTH - head.length - separator.length;
  return call.argsPreview && room >= 10 ? `${head}${separator}${shorten(call.argsPreview, room)}` : head;
}

/**
 * What the parent should do about it. `tools` are the names it can use right
 * now: a tool that isn't in there is never mentioned.
 */
export function formatLongToolAdvice(alerts: readonly LongToolAlert[], tools: ReadonlySet<string>): string {
  const blocks = [...new Set(alerts.map((a) => a.blockId))];
  const look = tools.has("subagent_status")
    ? "with subagent_status"
    : tools.has("bash")
      ? `in its pane, with ${blocks.map((id) => `\`rex capture -b ${id} --trim | tail -n 40\``).join(", ")}`
      : "in its pane (ask the user if you can't read it)";
  const message = tools.has("subagent_message") ? "subagent_message" : "A message to the subagent";
  const free = tools.has("subagent_interrupt")
    ? "If you have confirmed it is stuck, subagent_interrupt cancels the call and keeps the subagent's session."
    : "If you have confirmed it is stuck, tell the user: pressing Escape in its pane cancels the call.";
  return [
    "This is only a notice; nothing was stopped.",
    `- Look first: check what the call is running and its recent output ${look} before deciding anything.`,
    "- It may be intentional, for example a dev server or a watch command that never returns. The elapsed time alone does not prove it is stuck.",
    `- ${message} does not cancel a running tool call: it is picked up only after the call finishes.`,
    `- ${free}`,
    "- If it looks fine, leave it. You will not be alerted about this call again, and the subagent's result still arrives on its own.",
  ].join("\n");
}
