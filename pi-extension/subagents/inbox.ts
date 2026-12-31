/**
 * Acknowledged messages from a parent to one running worker process.
 *
 * Every run has a private directory. The parent writes a message there once;
 * the file's extension is its state, and an atomic rename changes it:
 *
 *   000001-<id>.new ──worker──▶ .accepted ──worker──▶ .read
 *                  │                     └──worker──▶ .refused-<reason>
 *                  ├──worker──▶ .refused-<reason>
 *                  └──parent──▶ .withdrawn
 *
 * - Only one side can win the rename away from `.new`, so a message is either
 *   taken by the worker or withdrawn, even if the worker is frozen or dead.
 * - `.accepted`: this very process checked the identity below and will put the
 *   message in its conversation. It says nothing about the work itself.
 * - Reading it is recorded by the message's own transcript entry, which carries
 *   the id: no crash can separate the instruction from its receipt. `.read` only
 *   saves the parent a look at the transcript.
 *
 * Nothing here is ever sent twice, and nothing falls back to the terminal.
 * This file holds the protocol and the parent's side; inbox-worker.ts connects
 * the worker's side to pi.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";

export const INBOX_VERSION = 1;
/** `customType` of the transcript entry a message becomes. */
export const INBOX_ENTRY = "pi-subagent.message";
export const MAX_MESSAGE_BYTES = 256 * 1024;
/** Messages a worker has not read yet. More than this means it is not reading. */
export const MAX_PENDING = 32;
/** Settled messages kept per run, to recognize a repeated call. */
const MAX_SETTLED = 50;

/** Who a message is for. The worker compares every field with its own. */
export interface InboxAddress {
  /** Run id: new for every launch and resume, so also one launch script. */
  run: string;
  /** Session id of the parent that launched the run. */
  parent: string;
  /** The conversation: transcript file the run was launched with. */
  session: string;
  task: string | null;
  /** Id of the isolated workspace, or null in a shared checkout. */
  workspace: string | null;
}

export interface InboxMessage extends InboxAddress {
  v: number;
  id: string;
  createdAt: number;
  /** Process the parent saw serving the inbox, if it was up yet. */
  instance?: string;
  /** Only valid as the answer to this question (id of an open `ask_question`). */
  answer?: string;
  text: string;
}

export type RefusalReason =
  | "closing" | "conversation" | "workspace" | "identity" | "answered" | "malformed" | "duplicate" | "ended" | "rejected";

export interface InboxFile {
  file: string;
  seq: number;
  id: string;
  state: "new" | "accepted" | "read" | "withdrawn" | "refused";
  reason?: string;
}

const NAME = /^(\d{6})-([0-9a-f-]{36})\.(?:(new|accepted|read|withdrawn)|refused-([a-z]+))$/;

const ROOT = "subagent-inbox";

export function inboxDir(artifactDir: string, runId: string): string {
  if (!/^[\w-]+$/.test(runId)) throw new Error(`Unusable run id: ${runId}`);
  return join(artifactDir, ROOT, runId);
}

/** Every run of this parent that still has an inbox. */
export function inboxRuns(artifactDir: string): string[] {
  const root = join(artifactDir, ROOT);
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return []; // also not through a symlink
  return readdirSync(root).filter((run) => /^[\w-]+$/.test(run));
}

/** What the parent needs to settle a run's messages later, even if it forgot the run. */
export interface InboxRun {
  name: string;
  sessionFile: string;
  exitCodeFile: string;
  pidFile: string;
  launchScriptFile: string;
  /** For a resumed run: the message it was started with, and the transcript lines before it. */
  resumedWith?: string;
  entriesBefore?: number;
}

export function createInbox(dir: string, run?: InboxRun): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  if (run) writeFileSync(join(dir, "run.json"), JSON.stringify(run), { mode: 0o600 });
}

export function readRun(dir: string): InboxRun | null {
  try {
    const run = JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));
    const fields = ["name", "sessionFile", "exitCodeFile", "pidFile", "launchScriptFile"];
    return fields.every((k) => typeof run?.[k] === "string" && run[k]) ? run : null;
  } catch {
    return null;
  }
}

/** Remove a run's inbox, and never anything that isn't one. */
export function removeInbox(dir: string): void {
  const root = dirname(dir);
  if (basename(root) !== ROOT || !lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return;
  rmSync(dir, { recursive: true, force: true });
}

/** Every message of a run, oldest first. Throws if the inbox can't be read. */
export function listInbox(dir: string): InboxFile[] {
  return readdirSync(dir).flatMap((file): InboxFile[] => {
    const m = NAME.exec(file);
    if (!m) return [];
    return [{ file, seq: Number(m[1]), id: m[2], state: (m[3] ?? "refused") as InboxFile["state"], ...(m[4] ? { reason: m[4] } : {}) }];
  }).sort((a, b) => a.seq - b.seq);
}

const fileName = (m: Pick<InboxFile, "seq" | "id">, state: string) => `${String(m.seq).padStart(6, "0")}-${m.id}.${state}`;

/** Change a message's state. False if the other side got there first. */
export function moveMessage(dir: string, m: InboxFile, state: string): boolean {
  try {
    renameSync(join(dir, m.file), join(dir, fileName(m, state)));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export function readMessage(dir: string, file: string): InboxMessage | null {
  try {
    const path = join(dir, file);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > MAX_MESSAGE_BYTES * 2 + 4096) return null;
    const m = JSON.parse(readFileSync(path, "utf8"));
    const text = (v: unknown) => typeof v === "string" && v.length > 0;
    if (!m || m.v !== INBOX_VERSION || ![m.id, m.run, m.parent, m.session, m.text].every(text) ||
        ![m.task, m.workspace].every((v) => v === null || text(v)) || !Number.isFinite(m.createdAt) ||
        (m.instance !== undefined && !text(m.instance)) || (m.answer !== undefined && !text(m.answer)) ||
        Buffer.byteLength(m.text) > MAX_MESSAGE_BYTES) return null;
    return m;
  } catch {
    return null;
  }
}

/** A message's content, wherever its file has moved to since it was listed. */
function contentOf(dir: string, m: InboxFile): InboxMessage | null {
  for (let file: string | undefined = m.file, i = 0; file && i < 5; i++) {
    const message = readMessage(dir, file);
    if (message) return message;
    file = listInbox(dir).find((f) => f.id === m.id)?.file;
  }
  return null;
}

// ── The worker's announcement ──

/** One process incarnation: stable across /reload, different after a restart even if the PID is reused. */
export const processInstance = () => `${process.pid}-${Math.round(performance.timeOrigin)}`;

export function readHello(dir: string): { instance: string } | null {
  try {
    const hello = JSON.parse(readFileSync(join(dir, "hello.json"), "utf8"));
    return hello?.v === INBOX_VERSION && typeof hello.instance === "string" ? hello : null;
  } catch {
    return null;
  }
}

/**
 * Whether the process serving this inbox still runs. It is pi itself: the
 * launch script around it can die first. Undefined if none ever served it, null
 * if the system can't tell. A reused PID has a different start time.
 */
export function servingProcessAlive(dir: string): boolean | null | undefined {
  const hello = readHello(dir);
  if (!hello) return undefined;
  const [pid, started] = hello.instance.split("-").map(Number);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
  }
  try {
    const out = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    });
    const at = Date.parse(`${out.trim()} UTC`); // in local time, a clock or zone change would shift it
    return Number.isFinite(at) ? Math.abs(at - started) < 5000 : null;
  } catch {
    return null;
  }
}

/** Let a stopped worker continue with the messages it already has. */
const wakeWorker = (dir: string) => writeFileSync(join(dir, "wake"), "", { mode: 0o600 });

/** When wakeWorker() was last called, once per call. */
export function takeWake(dir: string): number | undefined {
  try {
    const { mtimeMs } = lstatSync(join(dir, "wake"));
    unlinkSync(join(dir, "wake"));
    return mtimeMs;
  } catch {
    return undefined;
  }
}

/** Serve this inbox, unless another process already did: a run is one process. */
export function claimInbox(dir: string, instance = processInstance()): boolean {
  try {
    writeFileSync(join(dir, "hello.json"), JSON.stringify({ v: INBOX_VERSION, instance, pid: process.pid }), { flag: "wx", mode: 0o600 });
    return true;
  } catch {
    return readHello(dir)?.instance === instance;
  }
}

/** The worker will not look at its inbox again. */
export const closeInbox = (dir: string) => writeFileSync(join(dir, "closed"), "", { mode: 0o600 });

export function inboxClosed(dir: string): boolean {
  try {
    return lstatSync(join(dir, "closed")).isFile();
  } catch {
    return false;
  }
}

// ── The parent's side ──

/** What the parent can find out about the worker, without asking it. */
export interface WorkerProbe {
  /** False only if its process is proven gone. */
  alive(): boolean | null;
  sessionFile: string;
}

export interface Delivery {
  id: string;
  /**
   * queued: saved for this run, not accepted yet (it is still starting).
   * accepted: the intended process has it and reads it at its next turn.
   * read: it is in the worker's conversation.
   * failed: it was not and will not be read.
   * uncertain: none of these can be established.
   */
  state: "queued" | "accepted" | "read" | "failed" | "uncertain";
  reason?: string;
  /** This call repeated a message already sent; nothing new was sent. */
  repeated?: true;
}

const REASONS: Record<string, string> = {
  closing: "it has finished and is exiting; its result is on the way, and after that the same call resumes it",
  exited: "its process has ended; its result is on the way, and after that the same call resumes it",
  ended: "it ended before reading it",
  conversation: "its pane shows a different conversation now (/new, /resume or /fork)",
  workspace: "its isolated checkout was moved or replaced",
  identity: "the process there is not the run this was meant for",
  answered: "its question was already answered",
  malformed: "it could not read the message",
  duplicate: "it already had a message with this id",
  rejected: "it accepted the message, but pi has not taken it into the conversation",
  unresponsive: "it is running but did not accept it in time, so the message was withdrawn. It may be suspended or busy; look at its pane",
  withdrawn: "it was withdrawn before the worker accepted it",
  full: `it has ${MAX_PENDING} unread messages already and must read those first`,
  large: `it is longer than ${MAX_MESSAGE_BYTES / 1024} KB`,
};

export const failureText = (reason: string | undefined) => REASONS[reason ?? ""] ?? reason ?? "unknown reason";

/**
 * Ids of the messages in a transcript; null if it can't be read. `torn` if it
 * holds a partial message, left by a crash and maybe cut before the id: then an
 * id that is missing proves nothing.
 */
export function transcriptMessages(sessionFile: string): { ids: Set<string>; torn: boolean } | null {
  let content: string;
  try {
    content = readFileSync(sessionFile, "utf8");
  } catch {
    return null;
  }
  const ids = new Set<string>();
  let torn = false;
  for (const line of content.split("\n")) {
    if (!line.includes(`"customType":"${INBOX_ENTRY}"`)) continue; // quoted in text, it would be escaped
    try {
      ids.add(JSON.parse(line).details.id);
    } catch {
      torn = true;
    }
  }
  return { ids, torn };
}

type Transcript = ReturnType<typeof transcriptMessages>;

/** Whether a message is in the conversation, or null if that can't be told. */
const isRead = (transcript: Transcript, id: string): boolean | null =>
  transcript?.ids.has(id) ? true : !transcript || transcript.torn ? null : false;

/**
 * What became of a message, from files alone. Changes nothing: a message that
 * is still `.new` counts as queued until someone withdraws it, whatever became
 * of the worker. `transcript` looks there even if a live worker's file says enough.
 */
export function messageState(dir: string, id: string, probe: WorkerProbe, transcript?: Transcript): Delivery {
  // Liveness first: a process that ends in between has written its transcript by then.
  const alive = probe.alive();
  let found: InboxFile | undefined;
  try {
    found = listInbox(dir).find((m) => m.id === id);
  } catch {}
  const at = (state: Delivery["state"], reason?: string): Delivery => ({ id, state, ...(reason ? { reason } : {}) });
  if (found?.state === "read") return at("read");
  if (found?.state === "new") return at("queued");
  if (found?.state === "withdrawn") return at("failed", "withdrawn");
  // These two follow an acceptance, so pi may have had the message.
  const handedOver = found?.reason === "ended" || found?.reason === "rejected";
  if (found?.state === "refused" && !handedOver) return at("failed", found.reason);
  if (found?.state === "accepted" && alive !== false && transcript === undefined) return at("accepted");
  const read = isRead(transcript === undefined ? transcriptMessages(probe.sessionFile) : transcript, id);
  if (read) return at("read");
  if (found?.state === "accepted" && alive !== false) return at("accepted");
  if (found?.reason === "rejected" && alive !== false) return at("uncertain", "rejected");
  if (found?.reason === "ended" || (found && read === false)) return at("failed", found.reason ?? "ended");
  return at("uncertain", found ? "its transcript cannot be read" : "its inbox record is gone");
}

/** Take back a message. If the worker was faster, says what it did with it instead. */
export function withdrawMessage(dir: string, id: string, reason: string, probe: WorkerProbe): Delivery {
  const m = listInbox(dir).find((f) => f.id === id);
  if (m?.state === "new" && moveMessage(dir, m, "withdrawn")) return { id, state: "failed", reason };
  return messageState(dir, id, probe);
}

export interface PostOptions {
  answer?: string;
  /** Whether a call that sent this id ever got its outcome. Default: yes. */
  reported?: (id: string) => boolean;
  /** Whether that outcome is saved, so that the record here can go. Default: yes. */
  recorded?: (id: string) => boolean;
  /** How long a worker that is up may take to accept. */
  acceptMs?: number;
  /** How long to wait for one that is not up yet. Its message stays queued. */
  startMs?: number;
}

/**
 * Send one message to one run and wait for the worker to accept or refuse it.
 * Calls for the same run must not overlap: their order is the message order.
 */
export async function postMessage(
  dir: string, to: InboxAddress, text: string, probe: WorkerProbe, opts: PostOptions = {},
): Promise<Delivery> {
  const none = (reason: string): Delivery => ({ id: "", state: "failed", reason });
  if (Buffer.byteLength(text) > MAX_MESSAGE_BYTES) return none("large");
  const files = listInbox(dir);

  // The same text again, while the first is unread or was never reported back
  // (the call was aborted, or this parent restarted), is that same message.
  const reported = opts.reported ?? (() => true);
  for (const m of files.toReversed()) {
    // Settled for good. Only a "rejected" one may still be read.
    if (m.state === "withdrawn" || (m.state === "refused" && m.reason !== "rejected") || (m.state === "read" && reported(m.id))) continue;
    const earlier = contentOf(dir, m);
    if (earlier?.text !== text || earlier.answer !== opts.answer) continue;
    const now = messageState(dir, m.id, probe, transcriptMessages(probe.sessionFile) ?? undefined);
    if (now.state === "failed" || (now.state === "read" && reported(m.id))) continue;
    if (now.state === "accepted") wakeWorker(dir); // it may have been stopped with this message unread
    return { ...now, repeated: true };
  }

  if (inboxClosed(dir)) return none("closing");
  if (probe.alive() === false) return none("exited");
  const settled = files.filter((m) => m.state !== "new" && m.state !== "accepted");
  if (files.length - settled.length >= MAX_PENDING) {
    wakeWorker(dir);
    return none("full");
  }
  for (const m of settled.slice(0, -MAX_SETTLED)) {
    // The end of the run still has to report a refusal, and a lost outcome must stay recognizable.
    if (m.state === "refused" || (m.state === "read" && !(opts.recorded ?? reported)(m.id))) continue;
    rmSync(join(dir, m.file), { force: true });
  }

  const id = randomUUID();
  const seen = readHello(dir)?.instance;
  const message: InboxMessage = {
    v: INBOX_VERSION, id, createdAt: Date.now(), ...to, ...(seen ? { instance: seen } : {}), ...(opts.answer ? { answer: opts.answer } : {}), text,
  };
  const tmp = join(dir, `${id}.tmp`);
  writeFileSync(tmp, JSON.stringify(message), { mode: 0o600 });
  renameSync(tmp, join(dir, fileName({ seq: (files.at(-1)?.seq ?? 0) + 1, id }, "new")));

  // The caller learns of a refusal now, so the end of the run must not report it again.
  const told = (outcome: Delivery): Delivery => {
    const refused = outcome.state === "failed" && listInbox(dir).find((m) => m.id === id && m.state === "refused");
    if (refused) moveMessage(dir, refused, "withdrawn");
    return outcome;
  };
  const started = Date.now();
  let up = seen !== undefined;
  let deadline = started + (up ? opts.acceptMs ?? 5000 : opts.startMs ?? 1500);
  for (let wait = 2; ; wait = Math.min(100, wait * 1.5)) {
    await new Promise((r) => setTimeout(r, wait));
    // Read before looking at the file: whatever is still new after these is never taken.
    const closed = inboxClosed(dir);
    const gone = wait >= 100 && probe.alive() === false;
    const now = messageState(dir, id, { ...probe, alive: () => true });
    if (now.state !== "queued") return told(now);
    if (closed || gone) return told(withdrawMessage(dir, id, closed ? "closing" : "exited", probe));
    if (!up && readHello(dir)) {
      up = true;
      deadline = Date.now() + (opts.acceptMs ?? 5000);
    }
    if (Date.now() >= deadline) return up ? told(withdrawMessage(dir, id, "unresponsive", probe)) : now;
  }
}

export interface Unread {
  id: string;
  text: string;
  state: "failed" | "uncertain";
}

/**
 * A run is over: take back what it never accepted, and list what it never read.
 * Gives the same list when repeated, so a report that got lost can be made again.
 */
export function settleInbox(dir: string, probe: WorkerProbe): Unread[] {
  const dead = probe.alive() === false;
  const transcript = transcriptMessages(probe.sessionFile);
  let files: InboxFile[];
  try {
    for (const m of listInbox(dir)) if (m.state === "new") moveMessage(dir, m, "refused-ended");
    files = listInbox(dir);
  } catch {
    return [];
  }
  return files.flatMap((m): Unread[] => {
    if ((m.state !== "accepted" && m.state !== "refused") || m.reason === "malformed") return [];
    const { state } = messageState(dir, m.id, { ...probe, alive: () => !dead }, transcript);
    if (state === "read") {
      if (dead) moveMessage(dir, m, "read");
      return [];
    }
    return [{ id: m.id, text: contentOf(dir, m)?.text ?? "", state: state === "failed" ? "failed" : "uncertain" }];
  });
}

/** A message whose sender never learned what became of it. */
export interface Lost {
  id: string;
  /** read: that run has it in its conversation. uncertain: that can't be told. */
  state: "read" | "uncertain";
}

/** The latest message with this text that a run read, or may have read, although its sender never learned so. */
export function lostMessage(dir: string, text: string, probe: WorkerProbe, reported: (id: string) => boolean): Lost | undefined {
  try {
    for (const m of listInbox(dir).toReversed()) {
      if (reported(m.id) || contentOf(dir, m)?.text !== text) continue;
      const { state } = messageState(dir, m.id, probe);
      if (state === "failed" || (state === "queued" && probe.alive() === false)) continue;
      return { id: m.id, state: state === "read" ? "read" : "uncertain" };
    }
  } catch {}
  return undefined;
}

/** Messages waiting to be accepted or read. */
export function pendingCount(dir: string): { queued: number; accepted: number } {
  try {
    const files = listInbox(dir);
    return { queued: files.filter((m) => m.state === "new").length, accepted: files.filter((m) => m.state === "accepted").length };
  } catch {
    return { queued: 0, accepted: 0 };
  }
}

export const samePath = (a: string | null | undefined, b: string) => !!a && resolve(a) === resolve(b);
