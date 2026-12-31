/** The result of an ended run: read from what it left behind, recorded, and worded for the parent. */
import { copyFileSync, existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { askingMarkerPath, UNANSWERED } from "../ask-user.ts";
import { readScreen } from "../rex.ts";
import {
  findLastAssistantMessage,
  getNewEntries,
  getSessionId,
  recordNameOutcome,
  summarizeSessionStats,
  type MessageEntry,
  type SubagentOutcome,
} from "../session.ts";
import type { RunningSubagent, SubagentResult, WatchOutcome } from "./worker.ts";

const CLAUDE_SESSIONS_DIR = join(
  process.env.HOME ?? "/tmp",
  ".pi", "agent", "sessions", "claude-code",
);

function copyClaudeSession(sentinelFile: string): string | null {
  try {
    const transcriptFile = sentinelFile + ".transcript";
    if (!existsSync(transcriptFile)) return null;
    const transcriptPath = readFileSync(transcriptFile, "utf-8").trim();
    if (!transcriptPath || !existsSync(transcriptPath)) return null;
    mkdirSync(CLAUDE_SESSIONS_DIR, { recursive: true });
    const filename = transcriptPath.split("/").pop() ?? `claude-${Date.now()}.jsonl`;
    const dest = join(CLAUDE_SESSIONS_DIR, filename);
    copyFileSync(transcriptPath, dest);
    return filename;
  } catch {
    return null;
  }
}

/** Keep the error sidecar recoverable until the run is retired. */
function readErrorSidecar(sessionFile: string): string | null {
  const exitFile = `${sessionFile}.exit`;
  try {
    if (!existsSync(exitFile)) return null;
    const data = JSON.parse(readFileSync(exitFile, "utf-8"));
    return interpretExitSidecar(data).errorMessage ?? null;
  } catch {
    return "Could not read worker error record";
  }
}

/**
 * Interpret an `.exit` sidecar payload (written by the error path in
 * subagent-done.ts). Clean completions write no sidecar.
 *
 * Note: ask_question itself does NOT write a `.exit` sidecar — it keeps the session
 * open and signals the parent via a separate `.ask` file (see deliverPendingQuestion).
 * Only quitting before the answer does (UNANSWERED).
 */
export function interpretExitSidecar(data: any): { reason: "done" | "error"; exitCode: number; errorMessage?: string } {
  if (data?.type === "error") {
    const errorMessage =
      typeof data.errorMessage === "string" && data.errorMessage.trim() !== ""
        ? data.errorMessage
        : "Subagent exited with stopReason=error (no errorMessage in sidecar).";
    return { reason: "error", exitCode: 1, errorMessage };
  }
  return { reason: "done", exitCode: 0 };
}

function piSummary(sessionFile: string, entryCountBefore?: number): { text?: string; error?: string } {
  if (!existsSync(sessionFile)) return {};
  try {
    const entries = getNewEntries(sessionFile, entryCountBefore ?? 0);
    const last = entries.findLast((e): e is MessageEntry =>
      e.type === "message" && (e as MessageEntry).message?.role === "assistant")?.message;
    const error = last?.stopReason === "error" || last?.stopReason === "aborted"
      ? last.errorMessage || `Worker turn ended with ${last.stopReason}` : undefined;
    return { text: findLastAssistantMessage(entries) ?? undefined, error };
  } catch {
    return {};
  }
}

/**
 * Write how a run ended into its spawner's name registry, so subagent_status
 * can report it after a reload or restart. Only the run that owns the entry
 * writes (see recordNameOutcome).
 */
export function recordOutcome(running: RunningSubagent, outcome: SubagentOutcome, detail?: string): void {
  if (!running.registryDir) return;
  recordNameOutcome(
    running.registryDir,
    running.name,
    { runId: running.id, sessionFile: running.sessionFile },
    outcome,
    detail,
    Date.now(),
  );
}

export function outcomeDetail(result: SubagentResult): string | undefined {
  if (result.status === "completed") return undefined;
  if (result.status === "cancelled") return "its pane was closed before it finished";
  if (result.status === "lost") return "its pane disappeared and no exit was recorded";
  if (result.errorMessage?.startsWith(UNANSWERED)) return result.errorMessage;
  if (result.errorMessage) return `provider/agent error: ${result.errorMessage}`;
  if (result.error) return result.error;
  return `exit code ${result.exitCode}`;
}

/** What becomes of the pane of a run that ended. */
export interface RunPane {
  close(): Promise<void>;
  /** It is gone already, or held by Rex for undo. */
  forget(): void;
  /** Leave it open so the user can read why the run failed. */
  keep(reason: string): void;
}

/** Turn what an ended run left behind into its result. Doesn't retire it. */
export async function collectResult(running: RunningSubagent, outcome: WatchOutcome, pane: RunPane): Promise<SubagentResult> {
  const { name, task, startTime, sessionFile } = running;
  const elapsed = Math.floor((Date.now() - startTime) / 1000);

  if (outcome.kind === "cancelled" || outcome.kind === "closed" || outcome.kind === "lost") {
    if (outcome.kind === "cancelled") await pane.close();
    else pane.forget();
    const partial = running.cli === "claude" ? null : piSummary(sessionFile, running.entryCountBefore).text;
    const status = outcome.kind === "lost" ? "lost" : "cancelled";
    return {
      name,
      task,
      summary: partial ? `Last message before it stopped:\n\n${partial}` : "No result was produced.",
      exitCode: 1,
      elapsed,
      error: status,
      status,
      sessionFile,
      ...(running.resumedSessionId ? { sessionId: running.resumedSessionId } : {}),
    };
  }

  if (running.cli === "claude") {
    let summary = "";
    if (running.sentinelFile) {
      try {
        summary = readFileSync(running.sentinelFile, "utf-8").trim();
      } catch {}
    }
    if (!summary) {
      try {
        summary = (await readScreen(running.blockId, 200)).trimEnd();
      } catch {}
    }
    const exitCode = outcome.kind === "exited" ? outcome.exitCode : 0;
    if (!summary) {
      summary = exitCode !== 0 ? `Claude Code exited with code ${exitCode}` : "Claude Code exited without output";
    }
    let claudeSessionId: string | null = null;
    if (running.sentinelFile) {
      claudeSessionId = copyClaudeSession(running.sentinelFile);
    }
    const failed = exitCode !== 0;
    if (failed) pane.keep(`exit code ${exitCode}`);
    else await pane.close();
    return {
      name, task, summary, exitCode, elapsed,
      status: failed ? "failed" : "completed",
      ...(claudeSessionId ? { claudeSessionId } : {}),
    };
  }

  const exitCode = outcome.kind === "exited" ? outcome.exitCode : 0;
  const output = piSummary(sessionFile, running.entryCountBefore);
  const errorMessage = readErrorSidecar(sessionFile) ?? output.error ??
    (running.director && existsSync(askingMarkerPath(sessionFile)) ? UNANSWERED : undefined);
  const unanswered = !!errorMessage?.startsWith(UNANSWERED);
  const fallback = errorMessage
    ? `Subagent error: ${errorMessage}`
    : exitCode !== 0
      ? running.entryCountBefore !== undefined
        ? `Resumed session exited with code ${exitCode}`
        : `Sub-agent exited with code ${exitCode}`
      : running.entryCountBefore !== undefined
        ? "Resumed session exited without new output"
        : "Sub-agent exited without output";
  const summary = unanswered
    ? `${errorMessage}${output.text ? `\n\nLast message before it stopped:\n\n${output.text}` : ""}`
    : output.text ?? fallback;
  const stats = existsSync(sessionFile) ? summarizeSessionStats(sessionFile) : null;
  const subagentSessionId = running.resumedSessionId ?? (existsSync(sessionFile) ? getSessionId(sessionFile) : null);

  const failed = exitCode !== 0 || !!errorMessage;
  if (failed) pane.keep(unanswered ? "unanswered question" : errorMessage ? "provider/agent error" : `exit code ${exitCode}`);
  else await pane.close();

  return {
    name,
    task,
    summary,
    sessionFile,
    ...(subagentSessionId ? { sessionId: subagentSessionId } : {}),
    exitCode: errorMessage && exitCode === 0 ? 1 : exitCode,
    elapsed,
    status: failed ? "failed" : "completed",
    ...(errorMessage ? { errorMessage } : {}),
    ...(stats ? { stats } : {}),
  };
}

/** Remove what is only needed until the run is retired. */
export function discardSidecars(running: RunningSubagent, result: SubagentResult): void {
  if (running.sentinelFile && result.claudeSessionId) {
    try { unlinkSync(running.sentinelFile); } catch {}
    try { unlinkSync(running.sentinelFile + ".transcript"); } catch {}
  }
  if (result.errorMessage) {
    try { unlinkSync(`${running.sessionFile}.exit`); } catch {}
  }
}

export function formatElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}m ${s}s`;
}

/** What the parent is told about a finished run. */
export function resolveResultPresentation(
  result: Pick<
    SubagentResult,
    "exitCode" | "elapsed" | "summary" | "sessionFile" | "sessionId" | "errorMessage"
  > & { status?: SubagentResult["status"] },
  name: string,
): string {
  // Name is the persistent handle: the same name steers a running subagent or
  // resumes a finished one, so follow-ups always reference it.
  const sessionRef = `\n\nFollow up with subagent_message({ name: "${name}", message: "…" })`;

  if (result.status === "cancelled") {
    return (
      `Sub-agent "${name}" was cancelled after ${formatElapsed(result.elapsed)}: its pane was closed before it finished.\n\n` +
      `${result.summary}${sessionRef}`
    );
  }
  if (result.status === "lost") {
    return (
      `Sub-agent "${name}" was lost: its pane no longer exists and no exit was recorded ` +
      `(for example after a Rex restart). Its session is kept and can be resumed by name.\n\n` +
      `${result.summary}${sessionRef}`
    );
  }

  if (result.errorMessage?.startsWith(UNANSWERED)) {
    return `Sub-agent "${name}" failed after ${formatElapsed(result.elapsed)}: its session was closed before its question was answered.\n\n${result.summary}${sessionRef}`;
  }
  if (result.errorMessage) {
    // Auto-retry exhausted or other agent-loop error. The subagent did not
    // produce a usable result — surface the underlying provider/network
    // failure so the orchestrator can decide whether to retry, resume, or
    // change approach instead of silently treating the run as completed.
    return (
      `Sub-agent "${name}" failed after ${formatElapsed(result.elapsed)} ` +
      `(provider/agent error — auto-retry exhausted).\n\n` +
      `Error: ${result.errorMessage}\n\n` +
      `The subagent did not produce a result. You can retry by spawning a new ` +
      `subagent or resume the session with subagent_message.${sessionRef}`
    );
  }

  return result.exitCode !== 0
    ? `Sub-agent "${name}" failed (exit code ${result.exitCode}).\n\n${result.summary}${sessionRef}`
    : `Sub-agent "${name}" completed (${formatElapsed(result.elapsed)}).\n\n${result.summary}${sessionRef}`;
}
