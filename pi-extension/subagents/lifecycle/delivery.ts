/**
 * Handing a finished run's result to the parent. The order is the point: a
 * director's receipt is on disk before its run is retired, so a crash in
 * between leaves a run to recover, never a lost result.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Receipt } from "../director/delivery.ts";
import { resolveResultPresentation } from "./result.ts";
import type { RunningSubagent, SubagentResult } from "./worker.ts";

/** The part of the director that takes results. */
export interface ReceiptBook {
  /** Save and apply the receipt. Throws if either fails. */
  settle(receipt: Receipt): void;
  notify(receipt: Receipt, triggerTurn: boolean): void;
  /** A slot may have become free. */
  wake(): void;
}

export interface Handover {
  director?: ReceiptBook;
  /** Record the outcome and free the slot. Ordinary runs are retired before they get here. */
  retire(): void;
  /** The live state is final; the result is sent next. */
  retired(): void;
  parentSessionId(): string | undefined;
  triggerTurn: boolean;
}

/** Commit the result before retiring the running record, even when Pi is busy. */
export function deliver(
  pi: Pick<ExtensionAPI, "sendMessage">,
  running: RunningSubagent,
  result: SubagentResult,
  { director, retire, retired, parentSessionId, triggerTurn }: Handover,
): void {
  let receipt: Receipt | undefined;
  if (running.director && director) {
    receipt = { ...result, ...running.director, agent: running.agent, status: result.status ?? "failed" };
    director.settle(receipt);
    retire();
  }
  director?.wake();
  retired();
  if (receipt) director!.notify(receipt, triggerTurn);
  else sendResult(pi, running, result, parentSessionId(), triggerTurn);
}

function sendResult(
  pi: Pick<ExtensionAPI, "sendMessage">,
  running: Pick<RunningSubagent, "name" | "task" | "agent">,
  result: SubagentResult,
  parentSessionId: string | undefined,
  triggerTurn: boolean,
): void {
  const presentation = resolveResultPresentation(result, running.name);
  pi.sendMessage(
    {
      customType: "subagent_result",
      content: presentation,
      display: true,
      details: {
        name: running.name,
        task: running.task,
        agent: running.agent,
        parentSessionId,
        exitCode: result.exitCode,
        elapsed: result.elapsed,
        status: result.status,
        sessionFile: result.sessionFile,
        ...(result.sessionId ? { sessionId: result.sessionId } : {}),
        ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
        ...(result.claudeSessionId ? { claudeSessionId: result.claudeSessionId } : {}),
        ...(result.stats ? { stats: result.stats } : {}),
      },
    },
    { triggerTurn, deliverAs: "steer" },
  );
}
