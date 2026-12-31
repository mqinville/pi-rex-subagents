import { readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { writeJsonAtomic } from "../state.ts";
import type { Workspace } from "./worktree.ts";

/** A run belongs to a director even if the director is subsequently disabled. */
export interface Assignment {
  runId: string;
  taskId?: string;
  /** Set when the worker must run in its own checkout, never the shared one. */
  workspace?: Workspace;
  /** Shared dependent must start at the parent root checked by the scheduler. */
  requireRoot?: boolean;
}
export interface Receipt extends Assignment {
  name: string;
  agent?: string;
  summary: string;
  status: string;
  sessionFile?: string;
  exitCode: number;
  elapsed: number;
  /**
   * When a reviewer's verdict came in (ms), while it isn't on the board yet. The
   * record is kept until it is, even after the message was delivered.
   */
  unapplied?: number;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

/** What is wrong with a journaled record, if anything. Extra fields are allowed. */
function invalidField(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "record";
  const r = value as Record<string, unknown>;
  for (const key of ["runId", "name", "summary", "status"]) {
    if (typeof r[key] !== "string") return key;
  }
  for (const key of ["taskId", "agent", "sessionFile"]) {
    if (r[key] !== undefined && typeof r[key] !== "string") return key;
  }
  for (const key of ["exitCode", "elapsed"]) {
    if (!Number.isFinite(r[key])) return key;
  }
  if (r.unapplied !== undefined && !Number.isFinite(r.unapplied)) return "unapplied";
}

// Journal before removing the running record. sendMessage can queue a steer;
// returning from it is NOT an acknowledgement that Pi wrote the transcript.
export class Inbox {
  private readonly path: string;
  constructor(dir: string) { this.path = join(dir, "director-results"); }

  private file(id: string) {
    if (!/^[a-zA-Z0-9-]+$/.test(id)) throw new Error("Invalid director execution id");
    return join(this.path, `${id}.json`);
  }

  save(receipt: Receipt) { writeJsonAtomic(this.file(receipt.runId), receipt); }

  /** The verdict is on the board, or was judged not to count. */
  applied(receipt: Receipt) {
    const { unapplied: _, ...rest } = receipt;
    this.save(rest);
  }

  /** Verdicts still to be put on the board, delivered or not, oldest first, and the records that could hide one. */
  unapplied(): { receipts: Receipt[]; problems: string[] } {
    const problems: string[] = [];
    const receipts = this.records((message) => problems.push(message)).filter((r) => r.unapplied !== undefined);
    return { receipts: receipts.sort((a, b) => a.unapplied! - b.unapplied!), problems };
  }

  /**
   * Undelivered receipts; delivered ones are removed unless `unapplied`. A
   * record that can't be read, validated or removed is left in place and passed
   * to `warn`, without holding back the others. Never throws.
   */
  pending(delivered: Set<string>, warn?: (message: string) => void): Receipt[] {
    return this.records(warn).filter((result) => {
      if (!delivered.has(result.runId)) return true;
      if (result.unapplied !== undefined) return false;
      const path = this.file(result.runId);
      try { unlinkSync(path); }
      catch (error) {
        if (!isMissing(error)) {
          try { warn?.(`Cannot remove delivered director result: ${path}: ${(error as Error).message}`); } catch {}
        }
      }
      return false;
    });
  }

  private records(warn?: (message: string) => void): Receipt[] {
    const report = (problem: string, path: string, error?: unknown) => {
      const cause = error instanceof Error ? `: ${error.message}` : "";
      try { warn?.(`${problem}: ${path}${cause}`); } catch {}
    };

    let files: string[];
    try { files = readdirSync(this.path); }
    catch (error) {
      if (!isMissing(error)) report("Cannot read director inbox", this.path, error);
      return [];
    }

    const results: Receipt[] = [];
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      const path = join(this.path, file);
      let text: string;
      try {
        // Reading a FIFO would block, so only regular files are opened.
        if (!statSync(path).isFile()) {
          report("Director result is not a file", path);
          continue;
        }
        text = readFileSync(path, "utf8");
      } catch (error) {
        if (!isMissing(error)) report("Cannot read director result", path, error);
        continue;
      }

      let value: unknown;
      // The parser's message quotes the content, which is worker output.
      try { value = JSON.parse(text); }
      catch {
        report("Malformed JSON in director result", path);
        continue;
      }
      const field = invalidField(value);
      // The id must name this file; that also rejects ids that aren't valid.
      if (field || `${(value as Receipt).runId}.json` !== file || !/^[a-zA-Z0-9-]+\.json$/.test(file)) {
        report(`Invalid director result (${field ?? "runId"})`, path);
        continue;
      }
      results.push(value as Receipt);
    }
    return results;
  }
}
