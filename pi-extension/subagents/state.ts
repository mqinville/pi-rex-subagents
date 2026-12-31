/**
 * On-disk state shared across pi processes:
 *
 *  - the ownership registry: which Rex blocks this extension created, and for
 *    which group (main pi session). Nested subagents share it, so a scout
 *    spawned by a worker is evened out with the rest of the group;
 *  - a small cross-process lock, so parallel spawns never race;
 *  - per-session reattach state: every running subagent of a main pi session,
 *    persisted so /reload and pi restarts can pick them up again.
 *
 * No Rex calls live here (see rex.ts).
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

export function writeJsonAtomic(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  renameSync(tmp, path);
}

export function readJson<T>(path: string): T | null {
  try {
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

// ── Ownership registry ──────────────────────────────────────────────────────

export interface OwnedBlockRecord {
  blockId: string;
  /** Group key: the main pi session ID this block belongs to. */
  group: string;
  name: string;
  pid: number;
  createdAt: number;
}

function ownedDir(stateDir: string): string {
  return join(stateDir, "owned");
}

function ownedFile(stateDir: string, blockId: string): string {
  return join(ownedDir(stateDir), `${blockId.replace(/[^A-Za-z0-9_.-]/g, "_")}.json`);
}

export function registerOwnedBlock(stateDir: string, record: OwnedBlockRecord): void {
  try {
    writeJsonAtomic(ownedFile(stateDir, record.blockId), record);
  } catch {}
}

export function unregisterOwnedBlock(stateDir: string, blockId: string): void {
  try {
    unlinkSync(ownedFile(stateDir, blockId));
  } catch {}
}

export function listOwnedBlocks(stateDir: string): OwnedBlockRecord[] {
  const dir = ownedDir(stateDir);
  if (!existsSync(dir)) return [];
  const out: OwnedBlockRecord[] = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".json")) continue;
    const rec = readJson<OwnedBlockRecord>(join(dir, f));
    if (rec && typeof rec.blockId === "string" && typeof rec.group === "string") out.push(rec);
  }
  return out;
}

// ── Cross-process lock ──────────────────────────────────────────────────────

/** Longer than any one holder needs: a spawn is up to three Rex calls of 20s each. */
const LOCK_TIMEOUT_MS = 120_000;
/** A lock directory made by an older version names no owner. Only its age can tell that it was abandoned. */
const LEGACY_LOCK_STALE_MS = 10 * 60_000;

interface LockOwner {
  token: string;
  pid: number;
  /** Tells the process from a later one with the same PID. Null when unknown. */
  start: string | null;
}

/** When a process started, in a form that never changes while it runs. Null when unknown. */
function processStart(pid: number): string | null {
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
    }
    const out = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
      env: { LC_ALL: "C", TZ: "UTC" },
    });
    return out.trim() || null;
  } catch {
    return null;
  }
}

let ownStart: string | null | undefined;

/** False only when the owner is certainly gone. `thorough` also catches a reused PID, at the cost of running ps. */
function lockOwnerAlive(owner: LockOwner, thorough: boolean): boolean {
  try {
    process.kill(owner.pid, 0);
  } catch (e: any) {
    if (e?.code === "ESRCH") return false;
  }
  if (!thorough || !owner.start) return true;
  const start = processStart(owner.pid);
  return !start || start === owner.start;
}

/** The lock's owner, null if there is no lock file, or "unknown" for one we can't read an owner from. */
function readLockOwner(path: string): LockOwner | "unknown" | null {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (e: any) {
    if (e?.code === "ENOENT") return null;
    if (e?.code === "EISDIR") return "unknown";
    throw e;
  }
  try {
    const o = JSON.parse(raw);
    if (/^[0-9a-f-]{36}$/.test(o?.token) && Number.isSafeInteger(o.pid) && o.pid > 0) return o;
  } catch {}
  return "unknown";
}

/** Remove an abandoned lock directory of an older version. rmdir can't touch a lock file that replaced it. */
function clearLegacyLock(path: string): boolean {
  try {
    const st = lstatSync(path);
    if (!st.isDirectory() || Date.now() - st.mtimeMs < LEGACY_LOCK_STALE_MS) return false;
    rmdirSync(path);
    return true;
  } catch (e: any) {
    if (e?.code === "ENOENT" || e?.code === "ENOTDIR") return true; // changed meanwhile: look again
    throw e;
  }
}

/**
 * Run `fn` while holding a lock shared by every pi process.
 *
 * The lock is a file that names its owner, put in place in one step with
 * link(). Only the owner ever removes it, so nobody can remove a lock that
 * someone else has just taken. A lock left by a dead process therefore stays:
 * its successor locks `<lock>.<dead owner's token>` instead, which link() again
 * grants to one process only. A live owner is waited for, whatever the lock's
 * age. If it takes too long, or the lock can't be created, this throws and
 * `fn` does not run.
 */
export async function withFileLock<T>(
  lockDir: string,
  name: string,
  fn: () => Promise<T>,
  timeoutMs = LOCK_TIMEOUT_MS,
): Promise<T> {
  mkdirSync(lockDir, { recursive: true });
  const root = join(lockDir, `${name.replace(/[^A-Za-z0-9_.-]/g, "_")}.lock`);
  if (ownStart === undefined) ownStart = processStart(process.pid);
  const me: LockOwner = { token: randomUUID(), pid: process.pid, start: ownStart };
  const draft = join(lockDir, `.${me.token}.tmp`);
  const deadline = performance.now() + timeoutMs;
  let path = root;
  try {
    writeFileSync(draft, JSON.stringify(me), { encoding: "utf8", flag: "wx" });
    for (let poll = 0; ; poll++) {
      // Follow the chain of dead owners to the lock that counts.
      let owner: LockOwner | "unknown" | null;
      path = root;
      while ((owner = readLockOwner(path)) && owner !== "unknown" && !lockOwnerAlive(owner, poll % 20 === 0)) {
        path = `${root}.${owner.token}`;
      }
      if (!owner) {
        try {
          linkSync(draft, path);
          break;
        } catch (e: any) {
          if (e?.code !== "EEXIST") throw e;
        }
      } else if (owner === "unknown" && clearLegacyLock(path)) continue;
      if (performance.now() >= deadline) {
        const holder = owner && owner !== "unknown" ? `pi process ${owner.pid}` : "an unknown process";
        throw new Error(`Timed out waiting for ${path}, held by ${holder}. Remove it only if no pi process is using it.`);
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  } finally {
    rmSync(draft, { force: true });
  }
  try {
    return await fn();
  } finally {
    try {
      const owner = readLockOwner(path);
      if (owner && owner !== "unknown" && owner.token === me.token) unlinkSync(path);
    } catch {}
  }
}

// ── Reattach state (main session only) ──────────────────────────────────────

export interface PersistedSubagent {
  id: string;
  director?: import("./director/delivery.ts").Assignment;
  name: string;
  task: string;
  agent?: string;
  blockId: string;
  layerId: string | null;
  sessionFile: string;
  startTime: number;
  activityFile?: string;
  launchScriptFile?: string;
  exitCodeFile: string;
  pidFile: string;
  cli?: string;
  sentinelFile?: string;
  interactive: boolean;
  /** Set for resumed runs: entries that existed before the resume. */
  entryCountBefore?: number;
  resumedSessionId?: string;
  /** Long tool calls the parent was already alerted about (`toolCallKey`). */
  reportedToolCalls?: string[];
  /** Artifact dir of the session that spawned it (its name registry). Absent in older files. */
  registryDir?: string;
  /** Its message inbox (inbox.ts). Absent for workers that can't acknowledge messages. */
  inbox?: string;
  /** Id of the last question the parent was told about. */
  askId?: string;
}

export interface PersistedFailed {
  name: string;
  agent?: string;
  blockId: string;
  reason: string;
  finishedAt: number;
}

export interface PersistedSessionState {
  version: 1;
  group: { layerId: string | null; mode: "floating" | "docked"; restoreBounds: number[] | null };
  running: PersistedSubagent[];
  failed: PersistedFailed[];
}

export function sessionStatePath(artifactDir: string): string {
  return join(artifactDir, "rex-subagents.json");
}

export function readSessionState(artifactDir: string): PersistedSessionState | null {
  const s = readJson<PersistedSessionState>(sessionStatePath(artifactDir));
  if (!s || s.version !== 1 || !Array.isArray(s.running)) return null;
  // Never silently collapse two records into one live slot, or reattach a
  // director receipt under a different run identity. Old records without
  // director metadata and optional sidecars remain valid.
  const ids = new Set<string>();
  const blocks = new Set<string>();
  for (const run of s.running) {
    if (!run || ![run.id, run.name, run.blockId, run.sessionFile].every(v => typeof v === "string" && v.length > 0) ||
        ids.has(run.id) || blocks.has(run.blockId) ||
        (run.director !== undefined && (run.director?.runId !== run.id ||
          (run.director.taskId !== undefined && typeof run.director.taskId !== "string")))) return null;
    ids.add(run.id);
    blocks.add(run.blockId);
  }
  return {
    version: 1,
    group: s.group ?? { layerId: null, mode: "floating", restoreBounds: null },
    running: s.running,
    failed: Array.isArray(s.failed) ? s.failed : [],
  };
}

export function writeSessionState(artifactDir: string, state: PersistedSessionState): boolean {
  try {
    writeJsonAtomic(sessionStatePath(artifactDir), state);
    return true;
  } catch {
    return false;
  }
}

/** Exit code the launch script recorded, or null if it hasn't exited. */
export function readExitCodeFile(path: string | undefined): number | null {
  if (!path) return null;
  try {
    const raw = readFileSync(path, "utf8").trim();
    if (!/^-?\d+$/.test(raw)) return null;
    return Number.parseInt(raw, 10);
  } catch {
    return null;
  }
}

/**
 * Whether the launch script's process (recorded in its pid file) is still
 * alive; null when no PID was recorded. With `scriptFile`, a live PID whose
 * command line is not that script was reused by another program and counts as
 * dead. If `ps` can't tell, the process counts as alive.
 */
export function launchProcessAlive(pidFile: string | undefined, scriptFile?: string): boolean | null {
  if (!pidFile) return null;
  let pid: number;
  try {
    pid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
  } catch {
    return null;
  }
  if (!Number.isFinite(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
  } catch (e: any) {
    if (e?.code !== "EPERM") return false;
  }
  if (!scriptFile) return true;
  try {
    const command = execFileSync("/bin/ps", ["-ww", "-o", "command=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return !command.trim() || command.includes(scriptFile);
  } catch {
    return true;
  }
}

/**
 * Decide what to do with a persisted subagent on reattach.
 *  - "watch":   its block still exists (running, or exited and kept open)
 *  - "finished": block gone but the script recorded an exit code
 *  - "lost":    block gone and no recorded exit
 *
 * With `holdUnproven` (director runs), "lost" needs proof that the process is
 * gone: Rex keeps a pane closed by hand running for undo, and an unreachable
 * Rex says nothing about it.
 */
export function classifyReattach(params: {
  blockExists: boolean | null;
  exitCode: number | null;
  processAlive: boolean | null;
  holdUnproven?: boolean;
}): "watch" | "finished" | "lost" {
  if (params.blockExists) return params.exitCode !== null || params.processAlive !== false ? "watch" : "lost";
  if (params.blockExists === null && params.processAlive) return "watch";
  if (params.exitCode !== null) return "finished";
  if (params.holdUnproven && (params.processAlive || (params.blockExists === null && params.processAlive === null))) {
    return "watch";
  }
  return "lost";
}
