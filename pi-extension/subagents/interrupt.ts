/**
 * `subagent_interrupt`: cancel a running subagent's current turn (including a
 * hung tool call) while keeping its session and pane, then optionally hand it
 * new instructions.
 *
 * Mechanism: a stop request in the run's inbox directory. The worker checks in
 * one synchronous step that the request is for this run, for the conversation
 * its pane shows, and for the turn that was in progress when the interrupt was
 * called, and then aborts with `ctx.abort()`: in pi the same as Escape while it
 * works. The running tool call is cancelled and its process tree killed. A key
 * press can't be used: it reaches whatever the pane shows when it arrives.
 *
 *   stop-<id>.new ──worker──▶ stop-<id>.<answer>
 *                 └─parent──▶ removed (no answer in time, or the call was aborted)
 *
 * Only one side can win the file, so a request that was given up can't stop
 * anything later. If the parent dies before taking it back, it expires.
 *
 * Messages the subagent accepted but had not read stay in its inbox queue
 * (inbox-worker.ts). The child's `agent_settled` handler parks an aborted run
 * as `waiting` without auto-exiting, so no result is sent to the parent.
 *
 * The stop is confirmed from the child's activity file (phase leaves `active`),
 * never assumed. Only then is the optional message sent, through the normal
 * steer path. Unread earlier messages go ahead of it, in the same turn.
 *
 * interruptSubagent() is pure logic with injected I/O, to be unit-tested
 * without a worker.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { inboxClosed, type InboxAddress } from "./inbox.ts";
import type { ActivityReadResult, SubagentActivityState } from "./activity.ts";

/** How long to wait for the child to report that its turn stopped. */
export const INTERRUPT_CONFIRM_TIMEOUT_MS = 8_000;
/** How often to re-read the activity file while waiting. */
export const INTERRUPT_POLL_MS = 200;
/** How long the worker may take to answer a stop request. */
export const STOP_ANSWER_MS = 5_000;

// ── The stop request ──

const STOP_ANSWERS = [
  "stopping", // it was this turn, and it has been aborted
  "idle", // nothing is running
  "later", // the turn it was meant for is over; another one is running or starting
  "conversation", // the pane shows another conversation
  "identity", // not this run, or unreadable
  "expired", // found too late
] as const;
type WorkerAnswer = (typeof STOP_ANSWERS)[number];
/** What became of a stop request. `unanswered` and `closed`: withdrawn, so it can't take effect any more. */
export type StopAnswer = WorkerAnswer | "unanswered" | "closed";

type StopAddress = Pick<InboxAddress, "run" | "parent" | "session">;

export interface StopRequest extends StopAddress {
  /** When the interrupt was called. Only a turn that started before is meant. */
  seenAt: number;
  expiresAt: number;
}

/** The parent's side: ask the worker to stop, and wait until it answered or the request is taken back. */
export async function requestStop(
  dir: string, to: StopAddress, seenAt: number, opts: { signal?: AbortSignal; answerMs?: number } = {},
): Promise<StopAnswer> {
  if (inboxClosed(dir)) return "closed";
  const answerMs = opts.answerMs ?? STOP_ANSWER_MS;
  const base = join(dir, `stop-${randomUUID()}`);
  const request: StopRequest = { run: to.run, parent: to.parent, session: to.session, seenAt, expiresAt: Date.now() + answerMs };
  const answered = () => {
    const answer = STOP_ANSWERS.find((a) => existsSync(`${base}.${a}`));
    if (answer) rmSync(`${base}.${answer}`, { force: true });
    return answer;
  };
  writeFileSync(`${base}.tmp`, JSON.stringify(request), { mode: 0o600 });
  renameSync(`${base}.tmp`, `${base}.new`);
  const deadline = performance.now() + answerMs; // a clock change must not prolong it
  for (let wait = 2; ; wait = Math.min(100, wait * 1.5)) {
    await new Promise((r) => setTimeout(r, wait));
    const answer = answered();
    if (answer) return answer;
    const closed = inboxClosed(dir);
    if (!closed && !opts.signal?.aborted && performance.now() < deadline) continue;
    try {
      unlinkSync(`${base}.new`);
    } catch {
      const late = answered(); // the worker was faster
      if (late) return late;
      throw new Error("the stop request is gone, and it is unknown whether it took effect");
    }
    return closed ? "closed" : "unanswered";
  }
}

/**
 * The worker's side: answer every waiting request. `decide` and `abort` must
 * not wait for anything, so that nothing can change between them.
 */
export function answerStops(dir: string, decide: (request: StopRequest) => WorkerAnswer, abort: () => void): void {
  for (const file of readdirSync(dir)) {
    if (!file.startsWith("stop-") || !file.endsWith(".new")) continue;
    const path = join(dir, file);
    let request: StopRequest | null = null;
    try {
      request = JSON.parse(readFileSync(path, "utf8"));
    } catch {}
    const valid = request && Number.isFinite(request.seenAt) && Number.isFinite(request.expiresAt);
    const answer = !valid ? "identity" : Date.now() >= request!.expiresAt ? "expired" : decide(request!);
    try {
      renameSync(path, path.replace(/new$/, answer));
    } catch {
      continue; // taken back just now
    }
    if (answer === "stopping") abort();
  }
}

// ── The interrupt ──

export interface InterruptTarget {
  name: string;
  /** "claude" for Claude Code subagents (no pi activity file). */
  cli?: string;
  /** The subagent's agent definition lets it spawn subagents of its own. */
  canSpawn?: boolean;
  /** It has an inbox. Without one it can't check which conversation a stop is meant for. */
  inbox?: boolean;
}

export interface InterruptDeps {
  readActivity(): ActivityReadResult;
  /** True while an `ask_question` is unanswered. It is not necessarily parked: its own subagent's result starts a turn. */
  isAsking(): boolean;
  /** Have the worker stop the turn that was in progress when the interrupt was called. See the function requestStop(). */
  requestStop(): Promise<StopAnswer>;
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
  | "asking" // parked on ask_question; nothing stopped or sent
  | "not-confirmed" // the worker aborted its turn, but no stop seen within the time limit
  | "other-conversation" // the pane shows another conversation; nothing stopped
  | "not-taken" // the worker did not take the request, or its turn was over; nothing stopped
  | "unsupported" // Claude Code subagent, or one from an older version
  | "unknown-state" // activity file unreadable; nothing sent
  | "error"; // the request failed, or its outcome is unknown

export interface InterruptOutcome {
  status: InterruptStatus;
  text: string;
  /** The worker checked the request and aborted its turn. */
  stopTaken: boolean;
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
  const out = (status: InterruptStatus, text: string, stopTaken = false, messageDelivered = false): InterruptOutcome => ({
    status,
    text,
    stopTaken,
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
      `"${name}" was started by an older version of this extension, so it can't be verified which conversation its pane shows now, and the wrong one could be stopped. ` +
        `Nothing was sent. Ask the user to look at its pane and press Escape there, or wait for its result.`,
    );
  }

  const first = deps.readActivity();
  const working = first.ok && first.activity.phase === "active";
  if (!working && deps.isAsking()) {
    return out(
      "asking",
      `"${name}" is not working: it is parked on an ask_question, waiting for an answer. Nothing was sent. ` +
        `Answer it with subagent_message({ name: "${name}", message }), or pass the question to the user with ask_user_question and \`subagent: "${name}"\`.`,
    );
  }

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

  /** Nothing to cancel. A given message is still sent, as a normal one. */
  const notWorking = async (state: string): Promise<InterruptOutcome> => {
    if (!message) {
      return out(
        "idle",
        `"${name}" is not working (it is ${state}); there was nothing to interrupt and nothing was sent. ` +
          `Continue it with subagent_message({ name: "${name}", message }).`,
      );
    }
    const sent = await deps.deliver(message);
    if ("error" in sent) {
      return out("error", `"${name}" is not working (it is ${state}), so nothing was interrupted. ${sent.error}`);
    }
    return out(
      "idle",
      `"${name}" was not working (it was ${state}), so nothing was interrupted. Your instructions were still sent, the same as with subagent_message: ${sentAs(sent)}. ` +
        `Wait for its next result.`,
      false,
      true,
    );
  };
  if (phase !== "active") return notWorking(phase);

  const wasDoing = describeActivity(first.activity);
  let answer: StopAnswer;
  try {
    answer = await deps.requestStop();
  } catch (error: any) {
    return out(
      "error",
      `Could not interrupt "${name}": ${error?.message ?? String(error)}. Your message was not sent. Look at its state with subagent_status before trying again.`,
    );
  }
  const unsent = message ? " Your message was not sent." : "";
  if (answer === "conversation") {
    return out(
      "other-conversation",
      `The pane of "${name}" shows a different conversation now (/new, /resume or /fork), and that one is working. Nothing was stopped.${unsent} ` +
        `The subagent's own turn ended when the pane was switched. Tell the user; its conversation continues once the pane is switched back with /resume, or once it is closed and you use subagent_message.`,
    );
  }
  if (answer === "closed") {
    return out(
      "finished",
      `"${name}" has just finished its work and is exiting. Nothing was stopped.${unsent} Its result arrives as usual; ` +
        `after that, subagent_message({ name: "${name}", message }) resumes it.`,
    );
  }
  if (answer === "later") {
    return out(
      "not-taken",
      `The turn "${name}" was working on ended before it could be stopped, and the next one has begun. Nothing was stopped.${unsent} ` +
        `Check what it does now (subagent_status) before interrupting again.`,
    );
  }
  if (answer !== "stopping" && answer !== "idle") {
    return out(
      "not-taken",
      `"${name}" did not take the stop request${answer === "identity" ? ": the process there is not the run it was meant for" : ` in time, so it was withdrawn and can't take effect later`}. ` +
        `Nothing was stopped.${unsent} The process may be suspended or blocked, or run an older version of this extension. ` +
        `Ask the user to look at its pane and, if it still shows this subagent's work, press Escape there.`,
    );
  }
  if (answer === "idle") {
    // It stopped by itself since we looked. It may have asked a question: a message would answer it.
    if (deps.isAsking()) {
      return out("asking", `"${name}" has just asked a question with ask_question and waits for the answer. Nothing was stopped.${unsent} Answer it with subagent_message.`);
    }
    return notWorking("waiting");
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
        `"${name}" cancelled its turn, but after ${Math.round(timeoutMs / 1000)}s it still reports ${seen}, so the stop is NOT confirmed. ` +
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

  const stoppedNote = `Interrupted "${name}" (it was ${wasDoing}); confirmed stopped. Its session and pane are kept.${childrenNote(target)}`;
  if (deps.isAsking()) {
    // Asked before this turn or in it. Any message would be taken as the answer.
    return out(
      "interrupted",
      `${stoppedNote} Its ask_question was not answered by this: the question is still open.` +
        (message ? " Your message was not sent, because it would have been taken as the answer." : "") +
        ` Answer it with subagent_message, or pass it to the user with ask_user_question and \`subagent: "${name}"\`.`,
      true,
    );
  }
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
