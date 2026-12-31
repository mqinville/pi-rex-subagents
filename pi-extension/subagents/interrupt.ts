/**
 * `subagent_interrupt`: cancel a running subagent's current turn (including a
 * hung tool call) while keeping its session and pane, then optionally hand it
 * new instructions.
 *
 * Mechanism: press Escape once in the subagent's pane, exactly as a user would.
 * pi aborts the run on Escape: the running tool call is cancelled and its
 * process tree killed. Messages the subagent accepted but had not read stay in
 * its inbox queue (inbox-worker.ts). The
 * child's `agent_settled` handler parks an aborted run as `waiting` without
 * auto-exiting, so no result is sent to the parent.
 *
 * The stop is confirmed from the child's activity file (phase leaves `active`),
 * never assumed. Only then is the optional message sent, through the normal
 * steer path. Unread earlier messages go ahead of it, in the same turn.
 *
 * Escape is sent only while the child reports `active`, and only once per
 * call: two Escapes within 500 ms on an idle, empty pi editor open pi's
 * `/tree` (or `/fork`) selector.
 *
 * Pure logic with injected I/O so it can be unit-tested without Rex.
 */
import type { ActivityReadResult, SubagentActivityState } from "./activity.ts";

/** How long to wait for the child to report that its turn stopped. */
export const INTERRUPT_CONFIRM_TIMEOUT_MS = 8_000;
/** How often to re-read the activity file while waiting. */
export const INTERRUPT_POLL_MS = 200;

export interface InterruptTarget {
  name: string;
  /** "claude" for Claude Code subagents (no pi activity file). */
  cli?: string;
  /** The subagent's agent definition lets it spawn subagents of its own. */
  canSpawn?: boolean;
  /** It has an inbox. Without one its pane may show another conversation, so no key is sent. */
  inbox?: boolean;
}

export interface InterruptDeps {
  readActivity(): ActivityReadResult;
  /** True while the subagent is parked on an unanswered `ask_question`. */
  isAsking(): boolean;
  sendEscape(): Promise<void>;
  /** Deliver `message` through the normal steer path. */
  deliver(message: string): Promise<{ ok: true; delivery?: { state: string } } | { error: string; delivery?: { state: string } }>;
  sleep(ms: number): Promise<void>;
  now(): number;
  timeoutMs?: number;
  pollMs?: number;
}

export type InterruptStatus =
  | "interrupted" // turn stopped (confirmed); message delivered if one was given
  | "idle" // nothing was running; a given message was delivered as a normal steer
  | "finished" // the subagent finished (or is exiting) on its own
  | "asking" // parked on ask_question; nothing sent
  | "not-confirmed" // Escape sent, but no stop seen within the time limit
  | "unsupported" // Claude Code subagent, or one from an older version
  | "unknown-state" // activity file unreadable; nothing sent
  | "error"; // Rex failure

export interface InterruptOutcome {
  status: InterruptStatus;
  text: string;
  escapeSent: boolean;
  messageDelivered: boolean;
}

function describeActivity(a: SubagentActivityState): string {
  if (a.activeScope === "tool") return a.toolName ? `running the \`${a.toolName}\` tool` : "running a tool";
  if (a.activeScope === "provider") return "waiting on the model";
  if (a.activeScope === "streaming") return "streaming a reply";
  return "working";
}

/** What happened to the message, given how far its delivery is known. */
const sentAs = (sent: { delivery?: { state: string } }) =>
  sent.delivery?.state === "queued" ? "saved, but it has not accepted them yet" : "accepted";

const QUEUED_NOTE = "Any `subagent_message` texts it had accepted but not read yet are kept";

function childrenNote(target: InterruptTarget): string {
  return target.canSpawn
    ? " If it had spawned subagents of its own, they were not stopped: they keep running in their panes and their results still reach it."
    : "";
}

export async function interruptSubagent(
  target: InterruptTarget,
  rawMessage: string | undefined,
  deps: InterruptDeps,
): Promise<InterruptOutcome> {
  const name = target.name;
  const message = rawMessage?.trim() || undefined;
  const timeoutMs = deps.timeoutMs ?? INTERRUPT_CONFIRM_TIMEOUT_MS;
  const pollMs = deps.pollMs ?? INTERRUPT_POLL_MS;
  const out = (status: InterruptStatus, text: string, escapeSent = false, messageDelivered = false): InterruptOutcome => ({
    status,
    text,
    escapeSent,
    messageDelivered,
  });

  if (target.cli === "claude") {
    return out(
      "unsupported",
      `"${name}" is a Claude Code subagent. subagent_interrupt only supports pi subagents, because it confirms the stop from pi's activity file. ` +
        `Nothing was sent. Ask the user to press Escape in its pane.`,
    );
  }
  if (!target.inbox) {
    return out(
      "unsupported",
      `"${name}" was started by an older version of this extension, so it can't be verified which conversation its pane shows now, and Escape could stop the wrong one. ` +
        `Nothing was sent. Ask the user to look at its pane and press Escape there, or wait for its result.`,
    );
  }

  if (deps.isAsking()) {
    return out(
      "asking",
      `"${name}" is not working: it is parked on an ask_question, waiting for an answer. Nothing was sent. ` +
        `Answer it with subagent_message({ name: "${name}", message }), or pass the question to the user with ask_user_question and \`subagent: "${name}"\`.`,
    );
  }

  const first = deps.readActivity();
  if (!first.ok) {
    return out(
      "unknown-state",
      `Cannot tell whether "${name}" is working: its activity file is ${first.reason}${first.error ? ` (${first.error})` : ""}. ` +
        `Nothing was sent. Try again in a few seconds, or use subagent_message.`,
    );
  }

  const phase = first.activity.phase;
  if (phase === "done") {
    return out(
      "finished",
      `"${name}" has finished its work and is exiting; there is nothing to interrupt. Nothing was sent. ` +
        `Its result arrives as usual; after that, subagent_message({ name: "${name}", message }) resumes it.`,
    );
  }

  if (phase !== "active") {
    // starting / waiting: nothing to cancel.
    if (!message) {
      return out(
        "idle",
        `"${name}" is not working (it is ${phase}); there was nothing to interrupt and nothing was sent. ` +
          `Continue it with subagent_message({ name: "${name}", message }).`,
      );
    }
    const sent = await deps.deliver(message);
    if ("error" in sent) {
      return out("error", `"${name}" is not working (it is ${phase}), so nothing was interrupted. ${sent.error}`);
    }
    return out(
      "idle",
      `"${name}" was not working (it was ${phase}), so nothing was interrupted. Your instructions were still sent, the same as with subagent_message: ${sentAs(sent)}. ` +
        `Wait for its next result.`,
      false,
      true,
    );
  }

  const wasDoing = describeActivity(first.activity);
  try {
    await deps.sendEscape();
  } catch (error: any) {
    return out(
      "error",
      `Could not send Escape to "${name}" via Rex: ${error?.message ?? String(error)}. Nothing was interrupted and your message was not sent.`,
    );
  }

  const deadline = deps.now() + timeoutMs;
  let last = first;
  for (;;) {
    await deps.sleep(pollMs);
    const read = deps.readActivity();
    if (read.ok) {
      last = read;
      if (read.activity.phase !== "active") break;
    }
    if (deps.now() >= deadline) {
      const seen = last.ok ? describeActivity(last.activity) : "in an unknown state";
      return out(
        "not-confirmed",
        `Sent Escape to "${name}", but after ${Math.round(timeoutMs / 1000)}s it still reports ${seen}, so the stop is NOT confirmed. ` +
          `Your message was not sent. The tool may be ignoring the cancel; it may still stop later. ` +
          `Do not send another interrupt right away; check again later, or ask the user to look at its pane.`,
        true,
      );
    }
  }

  const stopped = last.ok ? last.activity : first.activity;
  if (stopped.phase === "done") {
    return out(
      "finished",
      `"${name}" finished its work on its own at the moment of the interrupt, so its normal result is on the way. ` +
        `Your message was not sent; after the result arrives, subagent_message({ name: "${name}", message }) resumes it.`,
      true,
    );
  }

  if (deps.isAsking()) {
    return out(
      "asking",
      `"${name}" stopped, but it had just asked a question with ask_question, so your message was not sent (it would have been taken as the answer). ` +
        `Answer it with subagent_message, or pass it to the user with ask_user_question and \`subagent: "${name}"\`.`,
      true,
    );
  }

  const stoppedNote = `Interrupted "${name}" (it was ${wasDoing}); confirmed stopped. Its session and pane are kept.${childrenNote(target)}`;
  if (!message) {
    return out(
      "interrupted",
      `${stoppedNote} It is parked, waiting. ${QUEUED_NOTE}; they will be sent together with your next message. ` +
        `Continue it with subagent_message({ name: "${name}", message }).`,
      true,
    );
  }

  const sent = await deps.deliver(message);
  if ("error" in sent) {
    return out(
      "interrupted",
      `${stoppedNote} It is parked, waiting. ${sent.error}` +
        (sent.delivery?.state === "uncertain" ? "" : ` You can send it with subagent_message({ name: "${name}", message }).`),
      true,
    );
  }
  return out(
    "interrupted",
    `${stoppedNote} Your new instructions were ${sentAs(sent)}, after the stop. ${QUEUED_NOTE} and go ahead of your message, in the same turn. ` +
      `Wait for its next result.`,
    true,
    true,
  );
}
