/**
 * Picking up the runs an earlier module or process left behind. Nothing here
 * launches a worker. See docs/worker-lifecycle.md for the order and why.
 */
import { existsSync } from "node:fs";
import { inboxDir } from "../inbox.ts";
import { blockExists } from "../rex.ts";
import {
  classifyReattach,
  readExitCodeFile,
  readSessionState,
  sessionStatePath,
  type PersistedSessionState,
  type PersistedSubagent,
} from "../state.ts";
import { createStatusState } from "../status.ts";
import type { RunningSubagent, WatchOutcome } from "./worker.ts";

/** What is saved of a live run. */
export function toPersisted(r: RunningSubagent): PersistedSubagent {
  return {
    id: r.id,
    director: r.director,
    name: r.name,
    task: r.task,
    agent: r.agent,
    blockId: r.blockId,
    layerId: r.layerId ?? null,
    sessionFile: r.sessionFile,
    startTime: r.startTime,
    activityFile: r.activityFile,
    launchScriptFile: r.launchScriptFile,
    exitCodeFile: r.exitCodeFile ?? "",
    pidFile: r.pidFile ?? "",
    cli: r.cli,
    sentinelFile: r.sentinelFile,
    interactive: r.interactive,
    entryCountBefore: r.entryCountBefore,
    resumedSessionId: r.resumedSessionId,
    ...(r.registryDir ? { registryDir: r.registryDir } : {}),
    ...(r.inbox ? { inbox: r.inbox } : {}),
    ...(r.askId ? { askId: r.askId } : {}),
    ...(r.reportedToolCalls?.size ? { reportedToolCalls: [...r.reportedToolCalls] } : {}),
  };
}

/**
 * A saved run, live again. Older files lack some fields. `artifactDir` is that of
 * the main session, which saved it.
 */
export function fromPersisted(p: PersistedSubagent, artifactDir: string | null): RunningSubagent {
  return {
    id: p.id,
    director: p.director,
    name: p.name,
    task: p.task,
    agent: p.agent,
    blockId: p.blockId,
    layerId: p.layerId,
    startTime: p.startTime,
    sessionFile: p.sessionFile,
    launchScriptFile: p.launchScriptFile,
    exitCodeFile: p.exitCodeFile || undefined,
    pidFile: p.pidFile || undefined,
    activityFile: p.activityFile,
    cli: p.cli,
    sentinelFile: p.sentinelFile,
    interactive: p.interactive,
    entryCountBefore: p.entryCountBefore,
    resumedSessionId: p.resumedSessionId,
    reportedToolCalls: new Set(p.reportedToolCalls ?? []),
    // Older state files don't have it: they are the main session's own.
    registryDir: p.registryDir ?? artifactDir ?? undefined,
    askId: p.askId,
    // Only a flag: the path always follows from this session and the run.
    inbox: p.inbox ? inboxDir(artifactDir ?? p.registryDir!, p.id) : undefined,
    statusState: createStatusState({ source: p.cli === "claude" ? "claude" : "pi", startTimeMs: p.startTime }),
  };
}

/** The saved state, or null if there is none. Throws, leaving it untouched, if it can't be used. */
export function loadSavedState(artifactDir: string): PersistedSessionState | null {
  const state = readSessionState(artifactDir);
  if (!state && existsSync(sessionStatePath(artifactDir))) {
    throw new Error(`Cannot read ${sessionStatePath(artifactDir)}. Existing state preserved; repair it and reload.`);
  }
  return state;
}

/**
 * Give every saved run its slot, except those that are live already. Never make
 * this async: a concurrent completion may persist the whole map while another
 * block is still being inspected.
 */
export function reserveSaved(
  saved: PersistedSubagent[], live: Map<string, RunningSubagent>, artifactDir: string,
): RunningSubagent[] {
  const restored: RunningSubagent[] = [];
  for (const p of saved) {
    if (live.has(p.id)) continue;
    const running = fromPersisted(p, artifactDir);
    live.set(p.id, running);
    restored.push(running);
  }
  return restored;
}

/** What can happen to a restored run, done by the owner of the live state. */
export interface Recovery {
  /** Whether this module still owns the run. Asked after every wait. */
  current(running: RunningSubagent): boolean;
  /** Null if unknown. */
  alive(running: RunningSubagent): boolean | null;
  /** Free the slot: the director already has this run's result. */
  drop(running: RunningSubagent): void;
  /** `away`: it has already exited, so its result is from before. */
  watch(running: RunningSubagent, away: boolean): void;
  /** Deliver the result. False if the session closed meanwhile. */
  finish(running: RunningSubagent, outcome: WatchOutcome): Promise<boolean>;
}

/**
 * Inspect reserved runs one by one and watch, finish or drop each. Returns false
 * if it stopped early, because the session closed: the saved runs stay as they are.
 */
export async function recoverRuns(
  restored: RunningSubagent[], delivered: Set<string> | undefined, to: Recovery,
): Promise<boolean> {
  for (const running of restored) {
    if (running.director && delivered?.has(running.id)) {
      to.drop(running);
      continue;
    }
    const exists = await blockExists(running.blockId).catch(() => null);
    if (!to.current(running)) return false;
    // Liveness first: a process that ends in between has written its exit code by then.
    const alive = to.alive(running);
    const exitCode = readExitCodeFile(running.exitCodeFile);
    const decision = classifyReattach({
      blockExists: exists,
      exitCode,
      processAlive: alive,
      holdUnproven: !!running.director,
    });
    if (decision === "watch") {
      to.watch(running, exitCode !== null);
      continue;
    }
    const outcome: WatchOutcome = decision === "finished" ? { kind: "exited", exitCode: exitCode! } : { kind: "lost" };
    if (!(await to.finish(running, outcome))) return false;
  }
  return true;
}
