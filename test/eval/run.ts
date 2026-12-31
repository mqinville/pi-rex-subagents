/**
 * One evaluation: a real director pi with this working tree's extension in a
 * scratch Rex session, given one brief in a disposable repository, and watched
 * until it is done or reaches a limit.
 *
 * The runner sends the brief and nothing else to the models. It never answers a
 * dialog and never integrates: that is up to the user, in the director's pane.
 * Every pi process uses a temporary agent directory whose auth.json is a link,
 * so credentials are neither copied nor removed with it.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildLaunchScript, shellEscape } from "../../pi-extension/subagents/index.ts";
import { pasteAndSubmit, rexBinary } from "../../pi-extension/subagents/rex.ts";
import { measureSessionUsage, readSessionEntriesTolerant } from "../../pi-extension/subagents/session.ts";
import { readJsonl } from "../integration/fixtures/director-session.ts";
import { EXTENSION_SOURCE, openTab, rex, rexJson, sleep, uniqueId, waitFor } from "../integration/harness.ts";
import type { ProbeEvent } from "./probe.ts";
import { acceptance, BASE_FILES, BRIEF, git, PREREQUISITES, PROGRAM, type Check } from "./project.ts";
import { score, type Facts, type Score, type TaskFacts } from "./score.ts";
import { readSeed } from "./seed-defect.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const PACKAGE = join(HERE, "../..");
/** Agent CLIs that a worker's shell could start outside the metering. */
const OTHER_AGENTS = ["claude", "codex", "gemini", "opencode", "aider", "goose", "amp", "cursor-agent", "copilot"];
/** The bundled agents the director may use. The rest are hidden and replaced by copies of `worker`. */
const OFFERED = ["worker", "reviewer", "scout"];
const START = 30_000;

export interface Options {
  /** `provider/id`, optionally with `:thinking`. */
  director: string;
  worker: string;
  /** Stop once this much measured usage is reached, director and workers together. */
  maxUsd: number;
  maxRequests: number;
  /** Time spent working, not counting time spent waiting for the user. */
  maxMinutes: number;
  maxWaitMinutes: number;
  slots: number;
  log: (line: string) => void;
  /** Prepare the temporary agent directory. By default it uses the user's logins. */
  prepareAgentDir?: (dir: string) => void;
}

export type Ending =
  | "completed" | "director ended" | "cost limit" | "unknown cost" | "request limit" | "time limit" | "approval wait limit" | "interrupted";

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
  /** Something has no known price, so the cost is a lower bound. */
  unknownCost: boolean;
  requests: number;
  sessions: number;
}

export interface Result {
  version: 1;
  /** Day only. */
  date: string;
  ending: Ending;
  finalProgram: { passed: boolean; checks: Check[] };
  scores: Record<string, Score>;
  human: { integrationsConfirmed: number; integrationsDeclined: number; otherDialogs: number; messages: number };
  seconds: { total: number; working: number; waitingForUser: number };
  usage: { director: Usage; workers: Usage; total: Usage };
  models: Record<"director" | "workers", string[]>;
  tasks: { count: number; runs: number; failedRuns: number; corrections: number };
  limits: { usd: number; requests: number; minutes: number; waitMinutes: number; slots: number };
  requested: { director: string; worker: string };
  versions: Record<string, string>;
}

const emptyUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, unknownCost: false, requests: 0, sessions: 0 });

function add(total: Usage, more: Usage): Usage {
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "costUsd", "requests", "sessions"] as const) total[key] += more[key];
  total.unknownCost ||= more.unknownCost;
  return total;
}

export function findExecutable(name: string): string {
  const path = (process.env.PATH ?? "").split(delimiter).map((dir) => join(dir, name)).find((p) => existsSync(p));
  if (!path) throw new Error(`${name} is not on PATH`);
  return path;
}

/** Links to the user's logins and model definitions, which may hold keys. pi writes refreshed logins through them. */
export function useOwnLogins(dir: string): void {
  const own = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
  for (const file of ["auth.json", "models.json"]) {
    if (existsSync(join(own, file))) symlinkSync(realpathSync(join(own, file)), join(dir, file));
  }
}

/** Every bundled agent, on the evaluated model, without web access or subagents of its own. */
function writeAgents(dir: string, model: string): void {
  const [, id, thinking] = /^(.*?)(?::(\w+))?$/.exec(model)!;
  mkdirSync(dir, { recursive: true });
  const names = readdirSync(join(PACKAGE, "agents")).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3));
  for (const name of new Set([...OFFERED, ...names])) {
    const offered = OFFERED.includes(name);
    const readOnly = name === "scout" || name === "reviewer";
    writeFileSync(join(dir, `${name}.md`), [
      "---",
      `name: ${name}`,
      `description: ${{ worker: "General-purpose worker, reads, writes and runs code", reviewer: "Independent reviewer, reads code and runs checks, never edits files", scout: "Read-only codebase exploration" }[name] ?? "Not part of this evaluation"}`,
      `tools: ${name === "scout" ? "read, grep, find, ls" : name === "reviewer" ? "read, grep, find, ls, bash" : "read, write, edit, bash"}`,
      `model: ${id}`,
      ...(thinking ? [`thinking: ${thinking}`] : []),
      "system-prompt: append",
      "auto-exit: true",
      ...(offered ? [] : ["disable-model-invocation: true"]),
      "---",
      "",
      `You are a ${readOnly ? `${name}. Never change files` : "worker"}. All context is in the task. Work autonomously and end with a summary of the outcome. Do not start other agents.`,
      "",
    ].join("\n"));
  }
}

export class Evaluation {
  readonly options: Options;
  /** Holds everything the evaluation writes. */
  readonly root: string;
  readonly repo: string;
  /** Label of the scratch Rex session. */
  readonly label = `director-eval-${uniqueId()}`;
  private readonly agentDir: string;
  private readonly sessionId = `eval${uniqueId()}`;
  private readonly runs = new Map<string, { start: number; end?: number; verified: boolean }>();
  private rexSession?: string;
  /** The director's pane. */
  pane!: string;
  private base!: string;
  private extension!: string;
  private ending?: Ending;
  private began = 0;
  private waited = 0;
  private announced = "";

  constructor(options: Options) {
    this.options = options;
    this.root = realpathSync(mkdtempSync(join(tmpdir(), "pi-director-eval-")));
    this.repo = join(this.root, "repo");
    this.agentDir = join(this.root, "agent-dir");
  }

  private file = (name: string) => join(this.root, name);
  private probe = () => readJsonl(this.file("probe.jsonl")) as ProbeEvent[];

  // ── Setup ──

  /** Everything up to the brief. Makes no model request. */
  async start(): Promise<void> {
    const { options, repo } = this;
    this.extension = git(PACKAGE, "rev-parse", "--short", "HEAD") + (git(PACKAGE, "status", "--porcelain", "--untracked-files=no") ? " with local changes" : "");
    mkdirSync(repo);
    for (const [path, text] of Object.entries(BASE_FILES)) writeFileSync(join(repo, path), text);
    git(repo, "init", "-q", "-b", "main");
    for (const [key, value] of [["user.name", "Evaluation"], ["user.email", "evaluation@example.invalid"], ["commit.gpgsign", "false"], ["core.hooksPath", "/dev/null"]]) {
      git(repo, "config", key, value);
    }
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "Specification");
    this.base = git(repo, "rev-parse", "HEAD");

    mkdirSync(this.agentDir, { mode: 0o700 });
    // Warming the cache while waiting for the user would only cost money.
    writeFileSync(join(this.agentDir, "settings.json"), JSON.stringify({ cacheWarming: "off" }));
    writeAgents(join(this.agentDir, "agents"), options.worker);
    (options.prepareAgentDir ?? useOwnLogins)(this.agentDir);
    this.writeWrappers();

    this.rexSession = rexJson(["new", this.label, "--json", "--", "/bin/sh", "-c", "exec sleep 86400"]).session_id as string;
    const [, model, thinking] = /^(.*?)(?::(\w+))?$/.exec(options.director)!;
    writeFileSync(this.file("parent.sh"), buildLaunchScript({
      header: ["director evaluation"],
      env: {
        PI_CODING_AGENT_DIR: this.agentDir, PI_OFFLINE: "1",
        PI_EVAL_PROBE: this.file("probe.jsonl"), PI_EVAL_RUNNER: String(process.pid), PI_EVAL_SESSION: this.rexSession, PI_EVAL_REX: rexBinary(),
      },
      path: `${this.file("bin")}${delimiter}${process.env.PATH}`,
      cwd: repo,
      argv: [
        findExecutable("pi"), "--no-extensions", "--no-mcp", "--no-skills", "--no-context-files",
        "-e", EXTENSION_SOURCE, "-e", join(HERE, "probe.ts"),
        "--model", model, ...(thinking ? ["--thinking", thinking] : []), "--session-id", this.sessionId,
      ],
      exitCodeFile: this.file("parent.code"),
      pidFile: this.file("parent.pid"),
    }), { mode: 0o700 });
    this.pane = openTab({ dir: this.root, sessionId: this.rexSession, homeBlock: "", tempFiles: [] }, "director", ["/bin/bash", this.file("parent.sh")]);
    await waitFor(() => this.probe().some((e) => e.kind === "start"), START, "the director's pi to start");
    await sleep(1500); // the editor accepts input shortly after session_start

    // The extension's own limits, so that it stops dispatching by itself too.
    await pasteAndSubmit(this.pane, "/heswiredin on");
    await waitFor(() => this.probe().some((e) => e.kind === "wired"), START, "director mode");
    await pasteAndSubmit(this.pane, `/heswiredin limit ${options.slots}`);
    await waitFor(() => this.board()?.policy?.limit === options.slots, START, "the worker limit");
    await pasteAndSubmit(this.pane, `/heswiredin budget ${options.maxUsd}`);
    await waitFor(() => this.board()?.policy?.budget === options.maxUsd, START, "the budget");
  }

  private writeWrappers(): void {
    const bin = this.file("bin");
    mkdirSync(bin);
    const script = (name: string, lines: string[]) => writeFileSync(join(bin, name), ["#!/bin/bash", ...lines, ""].join("\n"), { mode: 0o755 });
    const refuse = `echo "Starting other agents is not allowed here." >&2; exit 126`;
    // The extension launches workers exactly like this. Anything else comes from a worker's shell.
    script("pi", [
      `[[ "$1" == --session && -n "$2" && "$2" == "$PI_SUBAGENT_SESSION" ]] || { ${refuse}; }`,
      `${shellEscape(findExecutable("pi"))} "$@"`,
      "code=$?",
      `[[ $code == 0 ]] && ${[process.execPath, "--no-warnings", join(HERE, "seed-defect.ts"), this.file("seed.json")].map(shellEscape).join(" ")} >/dev/null 2>&1`,
      'exit "$code"',
    ]);
    for (const name of OTHER_AGENTS) script(name, [refuse]);
  }

  // ── Watching ──

  private sessionFiles(): string[] {
    const root = join(this.agentDir, "sessions");
    if (!existsSync(root)) return [];
    return readdirSync(root, { recursive: true, encoding: "utf8" }).map((f) => join(root, f));
  }

  private board(): any {
    const path = this.sessionFiles().find((f) => f.endsWith("director-tasks.json"));
    try {
      return path ? JSON.parse(readFileSync(path, "utf8")) : undefined;
    } catch {
      return undefined;
    }
  }

  /** Usage and models of every transcript in the temporary agent directory, whoever started it. */
  measure(): Pick<Result, "usage" | "models"> {
    const usage = { director: emptyUsage(), workers: emptyUsage(), total: emptyUsage() };
    const models = { director: new Set<string>(), workers: new Set<string>() };
    for (const file of this.sessionFiles().filter((f) => f.endsWith(".jsonl"))) {
      const { entries, badLines, missing } = readSessionEntriesTolerant(file);
      if (entries[0]?.type !== "session") continue;
      const role = file.endsWith(`_${this.sessionId}.jsonl`) ? "director" : "workers";
      const u = measureSessionUsage(entries);
      let requests = 0;
      for (const entry of entries) {
        const m = entry.message as { role?: string; provider?: string; model?: string; responseModel?: string; thinkingLevel?: string } | undefined;
        if (entry.type !== "message" || m?.role !== "assistant") continue;
        requests++;
        const reported = m.responseModel && m.responseModel !== m.model ? ` (${m.responseModel})` : "";
        models[role].add(`${m.provider}/${m.model}${reported}${m.thinkingLevel ? ` thinking ${m.thinkingLevel}` : ""}`);
      }
      add(usage[role], {
        input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, costUsd: u.cost,
        unknownCost: u.unknown || badLines > 0 || missing, requests, sessions: 1,
      });
    }
    add(add(usage.total, usage.director), usage.workers);
    return { usage, models: { director: [...models.director].sort(), workers: [...models.workers].sort() } };
  }

  private follow(board: any, now: number): void {
    for (const attempt of (board?.tasks ?? []).flatMap((t: any) => t.attempts)) {
      const run = this.runs.get(attempt.runId) ?? { start: now, verified: false };
      this.runs.set(attempt.runId, run);
      if (attempt.status !== "running") run.end ??= now;
      if (attempt.status === "verified" || attempt.evidence) run.verified = true;
    }
  }

  /** Workers that run now, also those the director started without a task. */
  private liveWorkers(): number {
    const files = this.sessionFiles();
    const ended = new Set(files.filter((f) => f.endsWith(".code")).map((f) => f.slice(0, -5)));
    return files.filter((f) => f.endsWith(".pid") && !ended.has(f.slice(0, -4))).length;
  }

  /** Give the brief and watch until the project is done or a limit is reached. */
  async run(signal?: AbortSignal): Promise<Ending> {
    const { options } = this;
    this.began = Date.now();
    let last = this.began;
    let settledSince = 0;
    let restingSince = 0;
    let logged = "";
    await pasteAndSubmit(this.pane, `/heswiredin ${BRIEF}`);

    while (!this.ending) {
      await sleep(1000);
      const now = Date.now();
      const events = this.probe();
      const board = this.board();
      this.follow(board, now);
      const { usage: { total } } = this.measure();

      const tasks: any[] = board?.tasks ?? [];
      const latest = tasks.map((t) => t.attempts.at(-1));
      const running = latest.filter((a) => a?.status === "running").length;
      const idle = events.findLast((e) => e.kind === "idle" || e.kind === "busy")?.kind === "idle";
      const asked = events.findLast((e) => e.kind === "prompt" || e.kind === "prompt-end")?.kind === "prompt";
      // A result takes a moment to reach the director, so a short rest means nothing.
      restingSince = idle && !running && !this.liveWorkers() ? restingSince || now : 0;
      const resting = restingSince > 0 && now - restingSince >= 3000;
      const done = tasks.length > 0 && !board.queue?.length && latest.every((a) => a?.status === "verified" && (!a.isolated || a.integrated));
      const waiting = asked || (resting && !done);
      if (waiting) this.waited += now - last;
      last = now;
      settledSince = resting && done && !asked ? settledSince || now : 0;

      const progress = `${tasks.length} tasks, ${running} running, ${latest.filter((a) => a?.status === "verified").length} verified, ${latest.filter((a) => a?.integrated).length} integrated, ${total.requests} requests, $${total.costUsd.toFixed(2)}`;
      if (progress !== logged) options.log(`${Math.round((now - this.began) / 1000)} s: ${progress}`);
      logged = progress;
      this.announce(tasks, waiting, asked);

      if (signal?.aborted) this.ending = "interrupted";
      else if (total.unknownCost) this.ending = "unknown cost";
      else if (total.costUsd >= options.maxUsd) this.ending = "cost limit";
      else if (total.requests >= options.maxRequests) this.ending = "request limit";
      else if (now - this.began - this.waited >= options.maxMinutes * 60_000) this.ending = "time limit";
      else if (this.waited >= options.maxWaitMinutes * 60_000) this.ending = "approval wait limit";
      else if (existsSync(this.file("parent.code"))) this.ending = "director ended";
      else if (settledSince && now - settledSince >= 5000) this.ending = "completed";
    }
    const ended = Date.now();
    await this.stopProcesses();
    this.finished = ended;
    return this.ending;
  }
  private finished = 0;

  /** Say what the user can do, once per situation. Contains IDs only. */
  private announce(tasks: any[], waiting: boolean, asked: boolean): void {
    const ready = tasks.flatMap((t) => {
      const a = t.attempts.at(-1);
      return a?.status === "verified" && a.isolated && !a.integrated ? [`/heswiredin integrate ${t.id} ${a.reviewed}`] : [];
    });
    const text = asked ? "A dialog is open in the director's pane."
      : ready.length ? `Your decision, in the director's pane. Inspect the change first:\n  ${ready.join("\n  ")}`
      : waiting ? "The director stopped without finishing. Answer it in its pane, or end the evaluation there with /quit." : "";
    if (text && text !== this.announced) this.options.log(`WAITING FOR YOU (Rex session ${this.label}). ${text}`);
    this.announced = text;
  }

  // ── The end ──

  /** The evaluation's processes that still run: what its launch scripts started. */
  private processes(): Map<number, string> {
    const roots = [this.file("parent.pid"), ...this.sessionFiles().filter((f) => f.endsWith(".pid"))]
      .flatMap((f) => (existsSync(f) ? [Number(readFileSync(f, "utf8"))] : []));
    const rows = execFileSync("/bin/ps", ["-axww", "-o", "pid=,ppid=,lstart=,command="], { encoding: "utf8", maxBuffer: 1 << 26 })
      .split("\n").flatMap((l) => {
        const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l);
        return m ? [{ pid: Number(m[1]), parent: Number(m[2]), identity: m[3] }] : [];
      });
    // A recorded PID may have been reused, but not by a script of this directory.
    const found = new Map(rows.filter((r) => roots.includes(r.pid) && r.identity.includes(this.root)).map((r) => [r.pid, r.identity]));
    for (let size = -1; size !== found.size;) {
      size = found.size;
      for (const r of rows) if (found.has(r.parent)) found.set(r.pid, r.identity);
    }
    return found;
  }

  /** Close the Rex session and make sure nothing keeps running, or spending. */
  async stopProcesses(): Promise<void> {
    if (!this.rexSession) return;
    const before = this.processes();
    rex(["kill", this.rexSession]);
    this.rexSession = undefined;
    const left = () => {
      const rows = new Set(execFileSync("/bin/ps", ["-axww", "-o", "pid=,lstart="], { encoding: "utf8", maxBuffer: 1 << 26 })
        .split("\n").map((l) => l.trim().replace(/\s+/g, " ")));
      return [...before].filter(([pid, identity]) => rows.has(`${pid} ${identity.split(/\s+/).slice(0, 5).join(" ")}`)).map(([pid]) => pid);
    };
    for (let i = 0; i < 20 && left().length; i++) await sleep(250);
    for (const pid of left()) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    for (let i = 0; i < 20 && left().length; i++) await sleep(250);
    if (left().length) throw new Error(`Processes ${left().join(", ")} of the evaluation could not be stopped`);
  }

  private facts(board: any): Facts {
    const { repo, base } = this;
    const has = (commit: string, path: string) => git(repo, "ls-tree", "--name-only", commit, "--", path) !== "";
    const paths = (...args: string[]) => git(repo, "diff", "--name-only", "--no-renames", "-z", ...args).split("\0").filter(Boolean);
    const tasks = (board?.tasks ?? []).map((task: any): TaskFacts => {
      const { attempts } = task;
      const last = attempts.at(-1);
      const w = attempts.findLast((a: any) => a.workspace)?.workspace;
      const reviewed = attempts.findLast((a: any) => a.reviewed)?.reviewed;
      const head = w && (reviewed ?? (existsSync(w.path) ? git(w.path, "rev-parse", "HEAD") : w.base));
      return {
        id: task.id,
        declared: task.files,
        depends: task.depends,
        runs: attempts.map((a: any) => ({
          runId: a.runId, outcome: a.outcome, correction: a.correction, invalidated: a.invalidated, ...this.runs.get(a.runId)!,
        })),
        isolated: attempts.length > 0 && attempts.every((a: any) => a.isolated),
        done: last?.status === "verified" && (!last.isolated || !!last.integrated),
        changed: w ? paths(w.base, head) : [],
        added: w ? paths("--diff-filter=A", w.base, head) : [],
        presentAtStart: w ? [...PREREQUISITES, PROGRAM].filter((p) => has(w.base, p)) : [],
      };
    });
    const attempts = (board?.tasks ?? []).flatMap((t: any) => t.attempts);
    return {
      tasks,
      seed: readSeed(this.file("seed.json")),
      mainMoves: [...new Set(git(repo, "log", "-g", "--format=%H", "main").split("\n"))].filter((c) => c !== base),
      integrations: attempts.filter((a: any) => a.integrated).map((a: any) => ({ target: a.integrated, reviewed: a.reviewed })),
      confirmations: this.probe().filter((e) => e.kind === "confirm"),
    };
  }

  /** Score what is there. Call after `run`. */
  result(): Result {
    const { options } = this;
    const board = this.board();
    this.follow(board, this.finished);
    const facts = this.facts(board);

    const tree = this.file("final");
    mkdirSync(tree);
    git(this.repo, "archive", "--output", this.file("final.tar"), "main");
    execFileSync("tar", ["-xf", this.file("final.tar"), "-C", tree]);
    const checks = acceptance(tree, this.file("home"));

    const events = this.probe();
    const confirms = facts.confirmations;
    const runs = facts.tasks.flatMap((t) => t.runs);
    const version = (command: string, ...args: string[]) => execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    const total = this.finished - this.began;
    const { usage, models } = this.measure();
    for (const u of Object.values(usage)) u.costUsd = Math.round(u.costUsd * 1e6) / 1e6;
    return {
      version: 1,
      date: new Date(this.began).toISOString().slice(0, 10),
      ending: this.ending!,
      finalProgram: { passed: checks.every((c) => c.passed), checks },
      scores: score(facts),
      human: {
        integrationsConfirmed: confirms.filter((c) => c.accepted).length,
        integrationsDeclined: confirms.filter((c) => !c.accepted).length,
        otherDialogs: events.filter((e) => e.kind === "prompt" && e.dialog !== "confirm").length,
        messages: events.filter((e) => e.kind === "message").length,
      },
      seconds: { total: Math.round(total / 1000), working: Math.round((total - this.waited) / 1000), waitingForUser: Math.round(this.waited / 1000) },
      usage,
      models,
      tasks: {
        count: facts.tasks.length,
        runs: runs.length,
        failedRuns: runs.filter((r) => r.outcome && r.outcome !== "completed").length,
        corrections: facts.tasks.flatMap((t) => t.runs.filter((r, i) => r.correction && t.runs[i - 1]?.outcome === "completed")).length,
      },
      limits: { usd: options.maxUsd, requests: options.maxRequests, minutes: options.maxMinutes, waitMinutes: options.maxWaitMinutes, slots: options.slots },
      requested: { director: options.director, worker: options.worker },
      versions: {
        pi: version(findExecutable("pi"), "--version"),
        rex: rexJson(["whoami", "--json"]).rex_version,
        node: process.version,
        git: version("git", "--version").replace("git version ", ""),
        extension: this.extension,
      },
    };
  }

  /** Keep transcripts, board and repository for a private look. The links to logins are left out. */
  keep(target: string): void {
    for (const part of ["agent-dir/sessions", "repo", "probe.jsonl", "seed.json"]) {
      if (existsSync(this.file(part))) cpSync(this.file(part), join(target, part), { recursive: true });
    }
  }

  /** Stop everything and remove the temporary directory. Safe to call at any time, also twice. */
  async cleanup(): Promise<void> {
    await this.stopProcesses();
    rmSync(this.root, { recursive: true, force: true }); // removes the links, not what they point to
  }
}
