/**
 * Tokens and cost of the workers a session spawned directly.
 *
 * Sources are the session's name registry (including sessions replaced by a
 * fresh spawn under the same name) and the workers running now. Each
 * transcript is counted once, whole, so resumed runs are included and never
 * counted twice. Workers spawned by workers are not included.
 *
 * Totals are a known lower bound. `unknown` says that something is missing
 * from them: an unpriced model, a Claude Code worker, a lost or damaged file.
 */
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { sanitizeText } from "../ask-user.ts";
import {
  corruptRegistryPath,
  measureSessionUsage,
  readNameRegistryChecked,
  readSessionEntriesTolerant,
  type SessionUsage,
} from "../session.ts";
import { formatCost, tokens } from "../status-tool.ts";
import { shorten } from "../tool-calls.ts";

const MAX_NAME = 72;

export interface LiveWorker {
  name: string;
  sessionFile: string;
  cli?: string;
}

export interface UsageTotals extends SessionUsage {
  /** One line per worker session, then one per problem with the registry. */
  lines: string[];
}

interface Source {
  name: string;
  claude: boolean;
  replaced: boolean;
}

interface Measured {
  /** Identity of the file version that was read. */
  stamp: string;
  usage: SessionUsage;
  hasHeader: boolean;
  partialLastLine: boolean;
  badLines: number;
}

interface Reading {
  usage: SessionUsage | null;
  /** Why the usage may be incomplete, beyond missing prices. */
  problem?: string;
}

export class UsageMeter {
  /** Last measurement of each transcript, kept if the file later disappears. */
  readonly #measured = new Map<string, Measured>();
  /** Per artifact dir, every source seen so far, so a lost registry loses no known worker. */
  readonly #sources = new Map<string, Map<string, Source>>();

  /** `dir` is the artifact dir holding the parent session's registry. Never throws on bad data. */
  read(dir: string, live: readonly LiveWorker[], expectedOwners: ReadonlySet<string> = new Set(), expectedFiles: ReadonlySet<string> = new Set()): UsageTotals {
    const { sources, problems } = this.#collect(dir, live);
    const known = new Set([...sources.values()].map(source => source.name));
    if ([...expectedOwners].some(name => !known.has(name)) || [...expectedFiles].some(file => !sources.has(resolve(file)))) {
      problems.push("Worker registry is missing prior sessions. Usage is incomplete.");
    }
    const running = new Set(live.map((worker) => resolve(worker.sessionFile)));
    const totals: UsageTotals = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0,
      unknown: problems.length > 0,
      lines: [],
    };

    for (const [file, source] of sources) {
      const label = `${shorten(sanitizeText(source.name), MAX_NAME) || "(unnamed)"}${source.replaced ? " (replaced)" : ""}`;
      const { usage, problem } = source.claude
        ? { usage: null, problem: "Claude Code worker, usage unavailable" }
        : this.#measure(file, running.has(file));
      if (problem) totals.unknown = true;
      if (!usage) {
        totals.lines.push(`${label}: ${problem ?? "starting"}`);
        continue;
      }
      totals.input += usage.input;
      totals.output += usage.output;
      totals.cacheRead += usage.cacheRead;
      totals.cacheWrite += usage.cacheWrite;
      totals.cost += usage.cost;
      if (usage.unknown) totals.unknown = true;
      totals.lines.push(
        `${label}: in ${tokens(usage.input)}, out ${tokens(usage.output)}, ` +
          `cache read ${tokens(usage.cacheRead)}, cache write ${tokens(usage.cacheWrite)}, ` +
          `cost ${formatCost(usage.cost, usage.unknown || problem !== undefined)}${problem ? `: ${problem}` : ""}`,
      );
    }
    totals.lines.push(...problems);
    return totals;
  }

  #collect(dir: string, live: readonly LiveWorker[]): { sources: Map<string, Source>; problems: string[] } {
    const key = resolve(dir);
    let sources = this.#sources.get(key);
    if (!sources) this.#sources.set(key, (sources = new Map()));
    const problems: string[] = [];

    const { registry, corrupt } = readNameRegistryChecked(dir);
    if (corrupt) {
      problems.push("Worker registry unreadable: workers recorded only there are not counted.");
    } else if (existsSync(corruptRegistryPath(dir))) {
      problems.push("An earlier worker registry was unreadable: workers recorded only there are not counted.");
    }

    let invalid = 0;
    for (const [name, entry] of Object.entries(registry)) {
      const previous: unknown = entry?.previous;
      if (previous !== undefined && !Array.isArray(previous)) invalid++;
      for (const old of Array.isArray(previous) ? previous : []) {
        if (typeof old?.sessionFile !== "string" || !old.sessionFile) invalid++;
        else sources.set(resolve(old.sessionFile), { name, claude: old.cli === "claude", replaced: true });
      }
      if (typeof entry?.sessionFile !== "string" || !entry.sessionFile) invalid++;
      else sources.set(resolve(entry.sessionFile), { name, claude: entry.cli === "claude", replaced: false });
    }
    if (invalid > 0) problems.push(`Worker registry: ${invalid} invalid ${invalid === 1 ? "entry" : "entries"} not counted.`);

    for (const worker of live) {
      sources.set(resolve(worker.sessionFile), { name: worker.name, claude: worker.cli === "claude", replaced: false });
    }
    return { sources, problems };
  }

  #measure(file: string, live: boolean): Reading {
    const last = this.#measured.get(file);
    let stamp: string;
    try {
      const stat = statSync(file);
      stamp = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    } catch (err) {
      // A worker that just launched has not written its transcript yet.
      if (live && !last && (err as NodeJS.ErrnoException)?.code === "ENOENT") return { usage: null };
      return { usage: last?.usage ?? null, problem: "transcript missing or unreadable" };
    }

    let current = last;
    if (current?.stamp !== stamp) {
      const read = readSessionEntriesTolerant(file);
      if (read.missing) return { usage: last?.usage ?? null, problem: "transcript missing or unreadable" };
      current = {
        stamp,
        usage: measureSessionUsage(read.entries),
        hasHeader: read.entries[0]?.type === "session",
        partialLastLine: read.partialLastLine,
        badLines: read.badLines,
      };
      this.#measured.set(file, current);
    }

    const { usage } = current;
    if (current.badLines > 0) return { usage, problem: "transcript has unreadable lines" };
    // While it runs, a missing header or half-written line is just a write in progress.
    if (!live && (current.partialLastLine || !current.hasHeader)) return { usage, problem: "transcript is incomplete" };
    return { usage };
  }
}
