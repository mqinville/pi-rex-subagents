/** Where a worker may start: its own checkout, or anywhere outside those of others. */
import { realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import type { Assignment } from "../director/delivery.ts";
import { validateWorkspace, type Workspace } from "../director/worktree.ts";
import { readNameRegistry, type NameRegistryEntry, type SubagentLoadout } from "../session.ts";
import type { RunningSubagent } from "./worker.ts";

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Throw unless this session and worker own `w` and its checkout is still sound. */
export function checkWorkspace(
  w: Workspace,
  run: { session: string; owner: string; taskId?: string },
  validate: (w: Workspace) => void = validateWorkspace,
): void {
  const refuse = (why: string) => {
    throw new Error(`Refused isolated workspace ${w.id}: ${why}`);
  };
  if (w.session !== run.session) refuse("it belongs to another session");
  if (w.owner !== run.owner) refuse(`it belongs to worker ${w.owner}`);
  if (run.taskId !== undefined && w.task !== run.taskId) refuse(`it belongs to task ${w.task}`);
  validate(w);
}

/**
 * Refuse a working directory inside a checkout this session isolated for another
 * worker. It only covers where a process starts, not what its tools can reach.
 */
export function assertOutsideWorkspaces(
  artifactDir: string, cwd: string, live: Iterable<RunningSubagent>, own?: string,
): void {
  const owned = Object.values(readNameRegistry(artifactDir))
    .flatMap((entry) => [entry, ...(entry.previous ?? [])])
    .map((entry) => entry.workspace);
  for (const running of live) owned.push(running.director?.workspace);
  const target = canonicalPath(cwd);
  for (const w of owned) {
    if (!w || w.id === own) continue;
    const root = canonicalPath(w.path);
    if (target === root || target.startsWith(root + sep)) {
      throw new Error(`${cwd} is inside isolated workspace ${w.id}; only its own worker may run there`);
    }
  }
}

/** `requireRoot` task work must happen at the director's root, whatever a role or snapshot says. */
export function assertAtRoot(assignment: Assignment | undefined, cwd: string, root: string): void {
  if (assignment?.requireRoot && !assignment.workspace && canonicalPath(cwd) !== canonicalPath(root)) {
    throw new Error(`This task must run in ${root}, not ${cwd}`);
  }
}

/**
 * Throw unless a finished session may be resumed here. A session isolated at
 * launch resumes only through the director, in that same workspace; a shared one
 * never moves into a workspace.
 */
export function checkResumeWorkspace(
  entry: NameRegistryEntry,
  loadout: SubagentLoadout,
  assignment: Assignment | undefined,
  run: { session: string; owner: string; artifactDir: string; cwd: string; live: Iterable<RunningSubagent> },
): void {
  const w = assignment?.workspace;
  if (w || entry.workspace || loadout.workspace) {
    if (!w) {
      throw new Error(`"${run.owner}" ran in an isolated workspace; only its director task can resume it`);
    }
    if (entry.workspace?.id !== w.id || loadout.workspace !== w.id ||
        entry.workspace.path !== w.path || loadout.cwd !== w.path) {
      throw new Error(`Refused isolated workspace ${w.id}: "${run.owner}" did not run there`);
    }
    checkWorkspace(w, { ...run, taskId: assignment.taskId });
  }
  assertAtRoot(assignment, loadout.cwd ?? run.cwd, run.cwd);
  assertOutsideWorkspaces(run.artifactDir, loadout.cwd ?? run.cwd, run.live, w?.id);
}
