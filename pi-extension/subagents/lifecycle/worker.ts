/**
 * What the parts of the worker lifecycle say to each other. The live state
 * itself belongs to index.ts; see docs/worker-lifecycle.md.
 */
import type { SubagentActivityState } from "../activity.ts";
import type { Assignment } from "../director/delivery.ts";
import type { SessionStats } from "../session.ts";
import type { SubagentStatusState } from "../status.ts";

/**
 * Result from running a single subagent.
 */
export interface SubagentResult {
  name: string;
  task: string;
  summary: string;
  sessionFile?: string;
  /** Canonical session header id, used for follow-ups via subagent_message. */
  sessionId?: string;
  claudeSessionId?: string;
  exitCode: number;
  elapsed: number;
  error?: string;
  /** Provider/agent error message when auto-retry exhausted (overload, rate limit, etc.). */
  errorMessage?: string;
  /** Aggregate usage/model/tool stats parsed from the completed session file. */
  stats?: SessionStats;
  /** How the run ended. */
  status?: "completed" | "failed" | "cancelled" | "lost";
}

/**
 * State for a launched (but not yet completed) subagent.
 */
export interface RunningSubagent {
  id: string;
  director?: Assignment;
  name: string;
  task: string;
  agent?: string;
  /** Full Rex block ID of the subagent's pane. */
  blockId: string;
  /** Floating layer (or tiled layer) the block was created in. Informational. */
  layerId?: string | null;
  startTime: number;
  sessionFile: string;
  launchScriptFile?: string;
  /** Sidecar the launch script writes the exit code to. */
  exitCodeFile?: string;
  /** Sidecar holding the launch script's PID. */
  pidFile?: string;
  /** Resumed runs: session entries that existed before the resume. */
  entryCountBefore?: number;
  resumedSessionId?: string;
  /** Called by the view watcher when the pane disappears from every window. */
  onClosedByHand?: () => void;
  missingSince?: number;
  activityFile?: string;
  activity?: SubagentActivityState;
  activityRead?: {
    ok: boolean;
    reason?: "missing" | "invalid" | "wrong-id";
    error?: string;
  };
  abortController?: AbortController;
  cli?: string;
  sentinelFile?: string;
  statusState: SubagentStatusState;
  /**
   * When true, status transitions (stalled/recovered) do not wake the parent
   * session via a steer message. The widget still updates locally. Used for
   * long-running agents where the user drives the conversation in the
   * subagent's pane (e.g. planner).
   */
  interactive: boolean;
  /** When this module last delivered an ask_question from it (not persisted). */
  askedAt?: number;
  /** Id of that question. */
  askId?: string;
  /** Calls in flight that the parent was already alerted about (`toolCallKey`). */
  reportedToolCalls?: Set<string>;
  /** Artifact dir of the session that spawned it, which holds its name registry. */
  registryDir?: string;
  /** Where it accepts messages (inbox.ts). Absent: launched before that existed, or Claude Code. */
  inbox?: string;
  /** The last message being sent to it: messages to one run go out in call order. */
  sending?: Promise<unknown>;
}

export interface FailedSubagent {
  name: string;
  agent?: string;
  blockId: string;
  reason: string;
  finishedAt: number;
}

/** How a watched subagent ended (before its result is assembled). */
export type WatchOutcome =
  | { kind: "exited"; exitCode: number }
  | { kind: "sentinel" }
  | { kind: "closed" }
  | { kind: "lost" }
  | { kind: "cancelled" }
  | { kind: "detached" };
