import { randomUUID } from "node:crypto";
import type { Board, Ticket } from "./tasks.ts";
import { reportInstructions } from "./reports.ts";
import { UsageMeter } from "./usage.ts";
import type { Assignment } from "./delivery.ts";

export interface Workers {
  available(): boolean;
  lookup(dir: string, name: string): { agent?: string | null; runId?: string; resumable: boolean } | undefined;
  busy(name: string): boolean;
  live(): { name: string; sessionFile: string; cli?: string }[];
  occupied(): number;
  profile(ticket: Ticket, message: string): string;
  launch(ticket: Ticket, message: string, assignment: Assignment): Promise<void>;
}

export function prompt(board: Board, ticket: Ticket) {
  return `${board.preview(ticket)}\n\n${reportInstructions(ticket.id)}`;
}

export function toolFor(ticket: Ticket) {
  return ticket.resume ? "subagent_message" : "subagent";
}

/** One event-driven drain per parent. No independent slot counter: launch()
 * reserves synchronously and hands the reservation to the live worker map. */
export class Scheduler {
  private meter = new UsageMeter();
  private draining?: Promise<void>;
  private dirty = false;
  private stopped = false;
  private fault = "";
  private lastPause = "";

  private board: Board;
  private dir: string;
  private workers: Workers;
  private hooks: {
    disabled(): string | undefined;
    allows(tool: string): boolean;
    refresh(): void;
    warn(message: string): void;
    failed(message: string): void;
  };

  constructor(board: Board, dir: string, workers: Workers, hooks: Scheduler["hooks"]) {
    this.board = board;
    this.dir = dir;
    this.workers = workers;
    this.hooks = hooks;
  }

  private usage() { return this.meter.read(this.dir, this.workers.live()); }

  private pause(usage: ReturnType<UsageMeter["read"]>) {
    const { paused, budget } = this.board.policy;
    if (this.fault) return this.fault;
    if (paused) return "user hold; /heswiredin resume after inspection";
    if (budget !== undefined && (usage.unknown || usage.cost >= budget)) {
      return `budget $${budget} ${usage.unknown ? "cannot be checked (unknown cost)" : "reached"}; /heswiredin budget <USD|off>`;
    }
  }

  /** Shared admission check for scheduled and ad hoc worker launches. */
  gate(): string | undefined {
    if (this.stopped) return "session closing";
    const disabled = this.hooks.disabled();
    if (disabled) return disabled;
    const pause = this.pause(this.usage());
    if (pause) return `paused: ${pause}`;
    if (this.workers.occupied() >= this.board.policy.limit) return "no free slots; use director_task queue for project work";
  }

  status(detail = false) {
    const u = this.usage();
    const { limit, budget } = this.board.policy;
    const pause = this.hooks.disabled() || this.pause(u);
    const price = `$${u.cost.toFixed(6)}${u.unknown ? " + unknown" : ""}`;
    const summary = `${this.workers.occupied()}/${limit} slots · ${this.board.queue.length} queued · ${price}${budget ? ` / $${budget}` : ""}${pause ? ` · paused: ${pause}` : ""}`;
    if (!detail) return summary;
    return [summary, `Worker usage: input ${u.input} · output ${u.output} · cache read ${u.cacheRead} · cache write ${u.cacheWrite} · known ${price}`, ...u.lines].join("\n");
  }

  control(input: string) {
    const [action, value] = input.split(/\s+/);
    const policy = { ...this.board.policy };
    switch (action) {
      case "cancel": case "prioritize":
        this.board[action](value?.toUpperCase() ?? "");
        break;
      case "pause": case "resume":
        policy.paused = action === "pause";
        this.board.setPolicy(policy);
        break;
      case "limit":
        if (!/^\d+$/.test(value) || Number(value) < 1) throw new Error("Use /heswiredin limit <positive integer>");
        this.board.setPolicy({ ...policy, limit: Number(value) });
        break;
      case "budget":
        if (value === "off") delete policy.budget;
        else if (/^(?:\d+\.?\d*|\.\d+)$/.test(value) && Number(value) > 0) policy.budget = Number(value);
        else throw new Error("Use /heswiredin budget <positive USD|off>");
        this.board.setPolicy(policy);
        break;
      default: throw new Error("Unknown scheduler command");
    }
    void this.wake();
    return this.status();
  }

  wake(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.dirty = true;
    // Defer until the current transaction (e.g. receipt -> retire) finishes.
    return this.draining ??= Promise.resolve().then(async () => {
      try {
        do {
          this.dirty = false;
          while (!this.stopped && this.board.queue.length && !this.gate()) {
            const ticket = this.board.queue.find(t => !this.board.blocked(t.id) && !this.workers.busy(t.owner));
            if (!ticket) break;
            if (!this.hooks.allows(toolFor(ticket))) throw new Error(`${toolFor(ticket)} is no longer enabled`);
            const message = prompt(this.board, ticket);
            if (this.workers.profile(ticket, message) !== ticket.profile) {
              throw new Error(`${ticket.id}: worker profile, session or prompt changed; cancel and reauthorize`);
            }
            const runId = randomUUID();
            this.board.take(ticket.id, runId);
            try {
              await this.workers.launch(ticket, message, { taskId: ticket.id, runId });
            } catch (error) {
              if (this.workers.busy(ticket.owner)) throw error;
              this.board.finish(runId, "launch failed", String(error));
              this.hooks.failed(`${ticket.id} · ${ticket.owner} · launch failed: ${error}`);
            }
          }
          if (this.stopped || this.hooks.disabled()) break;
          const reason = this.pause(this.usage()) ?? "";
          if (reason && reason !== this.lastPause) this.hooks.warn(`Dispatch paused: ${reason}`);
          this.lastPause = reason;
          this.hooks.refresh();
        } while (this.dirty);
      } catch (error) {
        this.fault = `${error}; inspect and /reload`;
        this.hooks.warn(`Dispatch paused: ${this.fault}`);
        this.hooks.refresh();
      } finally { this.draining = undefined; }
    });
  }

  async stop() {
    this.stopped = true;
    await this.draining;
  }
}
