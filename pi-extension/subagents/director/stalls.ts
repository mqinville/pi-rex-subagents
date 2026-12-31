/**
 * Why queued work waits, and when waiting has gone on too long.
 *
 * A wait lists its causes: the things someone could act on. Each cause has its
 * own clock and is announced at most once; it is forgotten when it's gone, so
 * the same trouble later counts as new. No pi calls, timers or files here.
 */

/** Something people have to act on, such as a review nobody did. */
export const ACTION_AFTER = 10 * 60_000;
/** Work in progress holds it up. That's normal for a while, so it gets longer. */
export const WORK_AFTER = 30 * 60_000;

export interface Cause {
  /** Identifies this occurrence. Contains a run ID where there is one, so a new run is a new cause. */
  key: string;
  /** What to do about it. */
  next: string;
  /** How long it may last before it is announced, in ms. */
  after: number;
}

export interface Wait {
  text: string;
  causes: Cause[];
}

export const explain = ({ text, causes }: Wait) =>
  causes.length ? `${text}; next: ${[...new Set(causes.map((c) => c.next))].join(", or ")}` : text;

interface Entry {
  cause: Cause;
  since: number;
  announced: boolean;
  /** Task ID to why it waits. */
  tasks: Map<string, string>;
}

export class Stalls {
  private entries = new Map<string, Entry>();
  private held = false;

  /**
   * Take in what every queued task waits for now. Returns a line for each cause
   * that is due, once. While `held`, on purpose, nothing is due and clocks
   * start over; what was announced before the hold isn't announced again after it.
   */
  update(now: number, waits: ReadonlyMap<string, Wait>, held: boolean): string[] {
    const continuous = !held && !this.held;
    this.held = held;
    const current = new Map<string, Entry>();
    for (const [id, wait] of waits) {
      for (const cause of wait.causes) {
        const before = this.entries.get(cause.key);
        const entry = current.get(cause.key) ?? {
          cause,
          since: before && (before.announced || continuous) ? before.since : now,
          announced: before?.announced ?? false,
          tasks: new Map<string, string>(),
        };
        entry.tasks.set(id, wait.text);
        current.set(cause.key, entry);
      }
    }
    this.entries = current;
    if (held) return [];
    const due = [...current.values()].filter((e) => !e.announced && now - e.since >= e.cause.after);
    for (const entry of due) entry.announced = true;
    return due.map((entry) => line(entry, now));
  }

  /** When the next cause is due, if nothing changes. */
  get deadline(): number | undefined {
    const times = [...this.entries.values()].filter((e) => !e.announced).map((e) => e.since + e.cause.after);
    return times.length ? Math.min(...times) : undefined;
  }

  /** Announced causes that still hold. */
  lines(now: number): string[] {
    return [...this.entries.values()].filter((e) => e.announced).map((e) => line(e, now));
  }

  clear(): void {
    this.entries.clear();
  }
}

function line({ cause, since, tasks }: Entry, now: number): string {
  const [first] = tasks.values();
  return `${[...tasks.keys()].join(", ")} waiting for ${Math.floor((now - since) / 60_000)}m: ${first}. Next: ${cause.next}`;
}
