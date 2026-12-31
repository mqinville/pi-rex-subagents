/**
 * The worker's side of its inbox (see inbox.ts): accept messages meant for this
 * exact process, and hand them to pi where it can take them. Also answers the
 * parent's requests to stop the current turn (interrupt.ts).
 *
 * Accepted messages wait here, not in pi's steering queue: pi drops or moves
 * queued messages into the input box on Escape. They enter the conversation
 *  - at a turn boundary, as entries pi persists before its next request;
 *  - or, while pi is idle, as a message that starts a turn.
 * Neither touches what the user has typed, and neither runs `/` or `!` commands.
 *
 * All decisions are synchronous. In particular nothing can be accepted between
 * the last look at the inbox and the decision to exit.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync, rmSync, statSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { join } from "node:path";
import {
  claimInbox, closeInbox, INBOX_ENTRY, listInbox, moveMessage, processInstance, readMessage, samePath, takeWake,
  type InboxAddress, type InboxFile, type InboxMessage, type RefusalReason,
} from "./inbox.ts";
import { answerStops } from "./interrupt.ts";

/** Safety net behind fs.watch, which may miss or merge events. */
const SCAN_MS = 1000;
/**
 * Idle this long without the message in the conversation: pi rejected it. Long,
 * because pi looks idle while other extensions still handle `agent_settled`,
 * and starts the turn after them.
 */
const REJECTED_MS = 60_000;

interface Held {
  file: InboxFile;
  message: InboxMessage;
  /** Accepted after the latest run was stopped or had settled, so meant for after it. */
  late: boolean;
}

export interface InboxHooks {
  /** Id of the `ask_question` that is waiting for its answer. */
  question(): string | undefined;
  /** A message was accepted: like any input, it answers an open question. */
  accepted(): void;
  /** pi did not take the messages a turn was to start with. That turn will not come. */
  rejected(): void;
}

export class InboxWorker {
  readonly #pi: ExtensionAPI;
  readonly #dir: string;
  readonly #me: InboxAddress;
  readonly #hooks: InboxHooks;
  #ctx: ExtensionContext | undefined;
  #cwd: { path: string; ino: number } | undefined;
  #held: Held[] = [];
  #sent = new Map<string, { file: InboxFile; at: number }>();
  #serving = false;
  /** pi has begun its first task; before that, a message would replace it. */
  #started = false;
  /** Stopped by Escape: held messages wait for the next one, or for the user. Kept in a file for /reload. */
  #parked = false;
  /** Told to continue while the stop was still taking effect. */
  #woken = false;
  /** When the latest run was stopped. A wake from before that is obsolete. */
  #stoppedAt = 0;
  /** The latest run was stopped or has settled. Between a failed run and its retry it is neither. */
  #over = false;
  /** When the current run began. A retry or continuation belongs to the run before it. */
  #runningSince: number | undefined;
  #shown: string | undefined;
  #timer: NodeJS.Timeout | undefined;
  #watcher: FSWatcher | undefined;

  constructor(pi: ExtensionAPI, dir: string, me: InboxAddress, hooks: InboxHooks) {
    this.#pi = pi;
    this.#dir = dir;
    this.#me = me;
    this.#hooks = hooks;
  }

  static fromEnv(pi: ExtensionAPI, hooks: InboxHooks, env = process.env): InboxWorker | null {
    const { PI_SUBAGENT_INBOX: dir, PI_SUBAGENT_ID: run, PI_SUBAGENT_PARENT: parent, PI_SUBAGENT_SESSION: session } = env;
    if (!dir || !run || !parent || !session) return null;
    return new InboxWorker(pi, dir, { run, parent, session, task: env.PI_SUBAGENT_TASK || null, workspace: env.PI_SUBAGENT_WORKSPACE || null }, hooks);
  }

  start(ctx: ExtensionContext, reason: string): void {
    this.#ctx = ctx;
    if (reason !== "startup") {
      this.#started = true;
      this.#over = ctx.isIdle();
    }
    try {
      this.#cwd = { path: process.cwd(), ino: statSync(process.cwd()).ino };
      if (!claimInbox(this.#dir)) return; // another process serves this run
      this.#serving = true;
      // Accepted before a /reload of this process: still ours to deliver.
      for (const file of listInbox(this.#dir)) {
        const message = file.state === "accepted" ? readMessage(this.#dir, file.file) : null;
        if (message) this.#held.push({ file, message, late: false });
      }
      this.#parked = existsSync(join(this.#dir, "parked"));
      this.#watcher = watch(this.#dir, () => this.#wake());
      this.#watcher.on("error", () => {});
      this.#watcher.unref();
    } catch {}
    this.#timer = setInterval(() => this.#wake(), SCAN_MS);
    this.#timer.unref();
    this.#wake();
  }

  runStarted(): void {
    this.#started = true;
    this.#park(false);
    this.#woken = false;
    if (this.#over) this.#runningSince = undefined;
    this.#runningSince ??= Date.now();
    this.#over = false;
    this.#stoppedAt = 0;
    for (const held of this.#held) held.late = false;
    this.#ctx?.signal?.addEventListener("abort", () => this.#stop(), { once: true });
  }

  /** A low-level run ended. pi may still retry it, unless it was stopped. */
  runEnded(aborted: boolean): void {
    if (aborted) this.#stop();
  }

  #stop(): void {
    this.#over = true;
    this.#stoppedAt ||= Date.now();
  }

  /** Entries to add at a completed turn boundary, or undefined. */
  boundary<T extends { outcome?: string; entries?: readonly any[] }>(event: T) {
    this.#scan();
    // A turn whose tool was stopped still counts as completed, but pi makes no
    // further request: messages would be read and never acted on.
    if (event.outcome !== "completed" || this.#over || this.#ctx?.signal?.aborted || !this.#here()) return undefined;
    const batch = this.#take();
    if (batch.length === 0) return undefined;
    return { entries: [...(event.entries ?? []), ...batch.map((m) => ({ type: "custom_message" as const, ...m }))], continue: true };
  }

  /**
   * pi settled. Take a last look, and start another turn if messages are waiting.
   * True if one starts, now or because a scan just before this asked for it: the
   * session must not exit.
   */
  settled(aborted: boolean): boolean {
    if (aborted) this.#stop();
    this.#scan();
    this.#over = true;
    this.#reconcile();
    if (aborted) this.#park(!this.#woken && !this.#held.some((h) => h.late));
    this.#show();
    return this.#pump() || this.#sent.size > 0;
  }

  /** Accept nothing more, and give back what was not read. */
  close(): void {
    if (!this.#serving) return;
    this.#reconcile();
    this.#serving = false;
    for (const { file } of [...this.#held, ...this.#sent.values()]) this.#move(file, "refused-ended");
    this.#held = [];
    this.#sent.clear();
    try {
      closeInbox(this.#dir);
    } catch {}
  }

  /** This extension instance ends. After /reload and /new the next one takes over. */
  shutdown(reason: string): void {
    if (reason === "quit") this.close();
    this.#serving = false;
    clearInterval(this.#timer);
    this.#watcher?.close();
  }

  /** Mark what has reached the conversation. */
  reconcile(): void {
    this.#reconcile();
  }

  #wake(): void {
    try {
      this.#scan();
      this.#reconcile();
      this.#pump();
    } catch {} // a stale ctx, or the inbox is gone
  }

  #park(parked: boolean): void {
    if (parked === this.#parked) return;
    this.#parked = parked;
    try {
      if (parked) writeFileSync(join(this.#dir, "parked"), "", { mode: 0o600 });
      else rmSync(join(this.#dir, "parked"), { force: true });
    } catch {}
  }

  /** What arrives now comes after the stop of the latest run, if it was stopped. */
  #afterRun = () => this.#started && (this.#over || !!this.#ctx?.signal?.aborted);

  /** The conversation on screen is the one this run was launched for. */
  #here = () => samePath(this.#ctx?.sessionManager.getSessionFile(), this.#me.session);

  #move(file: InboxFile, state: string): boolean {
    try {
      return moveMessage(this.#dir, file, state);
    } catch {
      return false;
    }
  }

  #refusal(m: InboxMessage | null, id: string): RefusalReason | null {
    if (!m || m.id !== id) return "malformed";
    const same = (["run", "parent", "session", "task", "workspace"] as const).every((k) => m[k] === this.#me[k]);
    if (!same || (m.instance && m.instance !== processInstance())) return "identity";
    if (!this.#here()) return "conversation";
    if (m.workspace) {
      try {
        if (statSync(this.#cwd!.path).ino !== this.#cwd!.ino) return "workspace";
      } catch {
        return "workspace";
      }
    }
    if (m.answer && m.answer !== this.#hooks.question()) return "answered";
    return null;
  }

  #scan(): void {
    if (!this.#serving) return;
    this.#accept(); // first: a message sent before a stop must not undo it
    try {
      answerStops(this.#dir, (r) => {
        if ((["run", "parent", "session"] as const).some((k) => r[k] !== this.#me[k])) return "identity";
        if (!this.#here()) return "conversation";
        if (this.#ctx!.isIdle()) return "idle";
        // Over, but not idle: that run is still stopping, or the next one is about to start.
        const starting = this.#over && !this.#ctx!.signal?.aborted;
        return starting || this.#runningSince === undefined || this.#runningSince >= r.seenAt ? "later" : "stopping";
      }, () => this.#ctx!.abort());
    } catch {} // a stale ctx: the next instance answers. Or the inbox is gone.
  }

  #accept(): void {
    let files: InboxFile[];
    try {
      files = listInbox(this.#dir);
    } catch {
      return;
    }
    const wake = takeWake(this.#dir);
    if (wake !== undefined && this.#afterRun() && wake >= this.#stoppedAt) {
      this.#woken = true;
      this.#park(false);
    }
    if (!files.some((f) => f.state === "new")) return this.#show();
    const read = this.#inConversation();
    const known = new Set(files.filter((f) => f.state !== "new").map((f) => f.id));
    for (const file of files) {
      if (file.state !== "new") continue;
      const message = readMessage(this.#dir, file.file);
      const refusal = known.has(file.id) || read.has(file.id) ? "duplicate" : this.#refusal(message, file.id);
      known.add(file.id);
      if (refusal) {
        this.#move(file, `refused-${refusal}`);
        continue;
      }
      if (!this.#move(file, "accepted")) continue; // withdrawn just now
      const late = this.#afterRun();
      this.#held.push({ file: { ...file, file: file.file.replace(/new$/, "accepted"), state: "accepted" }, message: message!, late });
      this.#hooks.accepted();
      if (late) this.#park(false);
    }
    this.#show();
  }

  #inConversation(): Set<string> {
    return new Set(this.#ctx!.sessionManager.getEntries().flatMap((e: any) =>
      e.type === "custom_message" && e.customType === INBOX_ENTRY ? [e.details?.id] : []));
  }

  #reconcile(): void {
    if (this.#sent.size === 0) return;
    const read = this.#inConversation();
    let rejected = false;
    for (const [id, { file, at }] of this.#sent) {
      if (read.has(id)) this.#move(file, "read");
      else if (this.#ctx!.isIdle() && Date.now() - at > REJECTED_MS) {
        this.#move(file, "refused-rejected");
        rejected = true;
      } else continue;
      this.#sent.delete(id);
    }
    if (rejected && this.#sent.size === 0) this.#hooks.rejected();
  }

  /** Every held message, as pi messages, now on their way into the conversation. */
  #take() {
    const already = this.#held.length ? this.#inConversation() : new Set();
    const batch = this.#held.splice(0);
    for (const { file } of batch) this.#sent.set(file.id, { file, at: Date.now() });
    this.#show();
    return batch.filter(({ file }) => !already.has(file.id)).map(({ message }) => ({
      customType: INBOX_ENTRY, content: message.text, display: true, details: { id: message.id, run: message.run },
    }));
  }

  #pump(): boolean {
    if (!this.#serving || !this.#started || this.#parked || this.#held.length === 0 || !this.#ctx?.isIdle() || !this.#here()) return false;
    const batch = this.#take();
    for (const [i, message] of batch.entries()) {
      this.#pi.sendMessage(message, { triggerTurn: i === batch.length - 1, deliverAs: "steer" });
    }
    return batch.length > 0;
  }

  #show(): void {
    const n = this.#held.length;
    const status = n ? `✉ ${n} from parent, ${this.#parked ? "waiting" : "read at the next turn"}` : undefined;
    if (status === this.#shown) return;
    this.#shown = status;
    this.#ctx?.ui.setStatus("pi-subagent-inbox", status);
  }
}
