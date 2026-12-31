/**
 * Real worker pi processes in real Rex panes, driven by a parent that is this
 * Node process: the extension is loaded here with a minimal stand-in for pi's
 * ExtensionAPI, so tests and benchmarks call its real tools directly, with
 * precise timing and failure injection. The parent model is not involved.
 *
 * Workers talk to a local scripted provider and use a temporary config dir, so
 * nothing costs money or touches the user's sessions. `LAB_EXTENSION` points
 * the lab at another checkout, to compare versions with the same script.
 */
import { execFileSync, spawn as spawnProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { cleanupTestEnv, createTestEnv, rex, sleep, type TestEnv } from "../harness.ts";
import { textOf } from "./scripted-provider.ts";

export interface LabRequest {
  /** When the request arrived, ms since the epoch. */
  at: number;
  messages: any[];
  /** Text of every user message, joined. */
  text: string;
}

export interface LabReply {
  text?: string;
  bash?: string;
  call?: { name: string; args: Record<string, unknown> };
}

type Script = (request: LabRequest, turn: number) => LabReply | Promise<LabReply>;

/** A worker's model: `script("JOB-x", …)` answers every session whose user text contains JOB-x. */
export class LabProvider {
  readonly requests: LabRequest[] = [];
  private readonly scripts: Array<{ marker: string; run: Script; turns: number }> = [];
  private server!: Server;

  script(marker: string, run: Script): void {
    this.scripts.unshift({ marker, run, turns: 0 });
  }

  /** Requests whose conversation contains `text`. */
  seen(text: string): LabRequest[] {
    return this.requests.filter((r) => r.text.includes(text));
  }

  async start(): Promise<string> {
    this.server = createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => (body += chunk));
      req.on("end", async () => {
        const { messages } = JSON.parse(body);
        const request: LabRequest = {
          at: Date.now(),
          messages,
          text: messages.filter((m: any) => m.role === "user").map(textOf).join("\n"),
        };
        this.requests.push(request);
        const script = this.scripts.find((s) => request.text.includes(s.marker));
        const reply = script ? await script.run(request, script.turns++) : { text: "Done." };
        const call = reply.bash ? { name: "bash", args: { command: reply.bash } } : reply.call;
        const chunk = (fields: object) =>
          `data: ${JSON.stringify({ id: "lab", object: "chat.completion.chunk", created: 0, model: "worker", ...fields })}\n\n`;
        const choice = (delta: object, finish_reason: string | null = null) =>
          chunk({ choices: [{ index: 0, delta, finish_reason }] });
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end([
          choice({ role: "assistant", content: reply.text ?? null }),
          ...(call
            ? [choice({ tool_calls: [{ index: 0, id: `call_${this.requests.length}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } }] })]
            : []),
          choice({}, call ? "tool_calls" : "stop"),
          chunk({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } }),
          "data: [DONE]\n\n",
        ].join(""));
      });
    });
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/v1`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

const AGENTS = {
  /** Exits once settled, like every bundled agent. */
  "lab-auto": ["tools: read, bash", "auto-exit: true"],
  /** Stays open after each turn: a live, idle worker. */
  "lab-stay": ["tools: read, bash"],
  /** The loadout of the bundled `worker`: spawning tools and pi-web-access, if installed. */
  "lab-full": ["tools: read, write, edit, bash, web_search, fetch_content", "subagent_agents: lab-stay", "auto-exit: true"],
  /** May spawn workers of its own. */
  "lab-lead": ["tools: read, bash", "subagent_agents: lab-stay", "auto-exit: true"],
};

export class CommsLab {
  readonly provider = new LabProvider();
  readonly sessionId: string;
  /** Messages the extension sent to the parent conversation. */
  readonly sent: Array<{ at: number; message: any; options: any }> = [];
  /** The parent's transcript: tool results and extension messages. Survives a restart. */
  readonly entries: any[] = [];
  readonly notices: string[] = [];
  readonly tools = new Map<string, any>();
  private handlers = new Map<string, Function[]>();
  private readonly savedEnv = { ...process.env };
  private readonly savedCwd = process.cwd();
  env!: TestEnv;
  agentDir!: string;
  mod: any;
  ctx: any;

  constructor(sessionId = `lab${Date.now().toString(36)}`) {
    this.sessionId = sessionId;
  }

  async start(): Promise<void> {
    this.env = createTestEnv("comms-lab");
    this.env.dir = realpathSync(this.env.dir);
    this.agentDir = join(this.env.dir, "agent-dir");
    mkdirSync(join(this.agentDir, "sessions"), { recursive: true });
    const npm = join(homedir(), ".pi", "agent", "npm");
    if (existsSync(npm)) symlinkSync(npm, join(this.agentDir, "npm")); // for lab-full; only read
    const baseUrl = await this.provider.start();
    writeFileSync(join(this.agentDir, "models.json"), JSON.stringify({
      providers: { scripted: { baseUrl, api: "openai-completions", apiKey: "unused", models: [{ id: "worker" }] } },
    }));
    for (const [name, lines] of Object.entries(AGENTS)) {
      writeFileSync(join(this.env.dir, ".pi", "agents", `${name}.md`),
        ["---", `name: ${name}`, "description: lab worker", "model: scripted/worker", ...lines, "---", "", "Lab worker."].join("\n"));
    }
    for (const key of Object.keys(process.env)) if (/^PI_(SUBAGENT|REX_SUBAGENTS)/.test(key)) delete process.env[key];
    Object.assign(process.env, {
      PI_CODING_AGENT_DIR: this.agentDir,
      PI_OFFLINE: "1",
      REX_BLOCK: this.env.homeBlock,
      PI_REX_SUBAGENTS_STATE_DIR: join(this.env.dir, "state"),
    });
    process.chdir(this.env.dir);
    writeFileSync(this.parentFile, JSON.stringify({ type: "session", id: this.sessionId, cwd: this.env.dir }) + "\n");
    this.ctx = this.context();
    await this.load();
  }

  private get parentFile(): string {
    return join(this.agentDir, "sessions", `${this.sessionId}.jsonl`);
  }

  private context(): any {
    const { parentFile } = this;
    return {
      cwd: this.env.dir, mode: "print", hasUI: false, isIdle: () => true,
      ui: new Proxy({}, { get: (_t, key) => key === "notify" ? (m: string) => this.notices.push(m) : () => undefined }),
      sessionManager: {
        getSessionFile: () => parentFile,
        getSessionId: () => this.sessionId,
        getSessionDir: () => join(this.agentDir, "sessions"),
        getBranch: () => this.entries, getEntries: () => this.entries,
      },
    };
  }

  /** In another process: be the parent of a lab that has unloaded its own. */
  async takeOver(dir: string, entries: any[]): Promise<void> {
    this.env = { dir } as TestEnv;
    this.agentDir = join(dir, "agent-dir");
    this.entries.push(...entries);
    this.ctx = this.context();
    await this.load();
  }

  /**
   * A parent in a process of its own makes this call and is killed (SIGKILL) as
   * soon as `when` holds. What it leaves is what a crash leaves: no shutdown, and
   * no outcome in its transcript. `load()` afterwards is the restarted parent.
   */
  async crashDuring(name: string, params: object, when: () => unknown): Promise<void> {
    await this.unload();
    const input = join(this.env.dir, "crash-parent.json");
    writeFileSync(input, JSON.stringify({ sessionId: this.sessionId, dir: this.env.dir, entries: this.entries, name, params }));
    const parent = spawnProcess(process.execPath, ["--no-warnings", join(import.meta.dirname, "crash-parent.ts"), input], { stdio: ["ignore", "ignore", "pipe"] });
    let errors = "";
    parent.stderr.on("data", (chunk) => (errors += chunk));
    const gone = new Promise<string | null>((resolve) => parent.once("exit", (_code, signal) => resolve(signal)));
    try {
      await this.until(when, `the moment to crash the parent\n${errors}`);
    } finally {
      parent.kill("SIGKILL");
    }
    if ((await gone) !== "SIGKILL") throw new Error(`The parent was not killed, it ended by itself:\n${errors}`);
  }

  /** Load the extension as a parent pi would. Again after `unload()`: a restarted parent. */
  async load(reason = "startup", root = process.env.LAB_EXTENSION ?? join(import.meta.dirname, "../../..")): Promise<void> {
    this.mod = await import(`${join(root, "pi-extension/subagents/index.ts")}?lab=${Math.random()}`);
    this.handlers = new Map();
    const api: any = {
      on: (event: string, fn: Function) => this.handlers.set(event, [...(this.handlers.get(event) ?? []), fn]),
      registerTool: (tool: any) => this.tools.set(tool.name, tool),
      sendMessage: (message: any, options: any) => {
        this.sent.push({ at: Date.now(), message, options });
        this.entries.push({ type: "custom_message", ...message });
      },
      getAllTools: () => [], getActiveTools: () => [], getFlag: () => undefined,
    };
    this.mod.default(new Proxy(api, { get: (t, key) => t[key] ?? (() => undefined) }));
    await this.emit("session_start", { reason });
    await sleep(300); // reattaching is deferred
  }

  /** What /reload and quitting do: stop watching, leave the workers running. */
  unload = (reason = "quit") => this.emit("session_shutdown", { reason });

  async emit(name: string, event: object): Promise<void> {
    for (const fn of this.handlers.get(name) ?? []) await fn({ type: name, ...event }, this.ctx);
  }

  async stop(): Promise<void> {
    await this.unload().catch(() => {});
    process.chdir(this.savedCwd);
    cleanupTestEnv(this.env);
    for (const key of Object.keys(process.env)) if (!(key in this.savedEnv)) delete process.env[key];
    Object.assign(process.env, this.savedEnv);
    await this.provider.stop();
  }

  private execute = (name: string, params: object) =>
    this.tools.get(name).execute(`call${Math.random()}`, params, undefined, undefined, this.ctx);

  /** Make a call whose outcome the parent never records, because it dies during it. */
  async cutOff(name: string, params: object): Promise<void> {
    void this.execute(name, params).catch(() => {});
    await this.unload();
  }

  async tool(name: string, params: object): Promise<{ text: string; details: any }> {
    const result = await this.execute(name, params);
    this.entries.push({ type: "message", message: { role: "toolResult", toolName: name, ...result } });
    return { text: textOf(result), details: result.details };
  }

  spawn = (name: string, agent: keyof typeof AGENTS, task: string) => this.tool("subagent", { name, agent, task });
  message = (name: string, message: string) => this.tool("subagent_message", { name, message });

  get artifacts(): string {
    return join(this.agentDir, "sessions", "artifacts", this.sessionId);
  }

  /** The persisted record of a running worker. */
  running(name: string): any {
    try {
      return JSON.parse(readFileSync(join(this.artifacts, "rex-subagents.json"), "utf8")).running.find((r: any) => r.name === name);
    } catch {
      return undefined;
    }
  }

  activity(name: string): any {
    try {
      return JSON.parse(readFileSync(this.running(name).activityFile, "utf8"));
    } catch {
      return undefined;
    }
  }

  waitPhase = (name: string, phase: string, timeout = 20_000) =>
    this.until(() => this.activity(name)?.phase === phase, `${name} to be ${phase}`, timeout);

  results = (name: string) => this.sent.filter((s) => s.message.customType === "subagent_result" && s.message.details?.name === name);

  waitResult = (name: string, count = 1) => this.until(() => this.results(name)[count - 1], `result ${count} of ${name}`);

  /** Unlike the harness's waitFor, polls every few ms: benchmarks time things with it. */
  async until<T>(fn: () => T | null | undefined | false, what: string, timeout = 20_000): Promise<T> {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const value = fn();
      if (value) return value;
      await sleep(5);
    }
    throw new Error(`Timeout waiting for ${what}\n${this.notices.join("\n")}`);
  }

  /** PID of the worker's pi, the child of its launch script. */
  pi(name: string): number {
    const script = readFileSync(this.running(name).pidFile, "utf8").trim();
    return Number(execFileSync("/usr/bin/pgrep", ["-P", script], { encoding: "utf8" }).trim().split("\n")[0]);
  }

  screen(name: string): string {
    const block = this.running(name)?.blockId;
    try {
      return block ? rex(["capture", "-s", block, "-b", block, "--trim"]) : "";
    } catch {
      return "";
    }
  }

  transcript(name: string): string {
    const file = this.running(name)?.sessionFile ??
      JSON.parse(readFileSync(join(this.artifacts, "subagent-registry.json"), "utf8"))[name]?.sessionFile;
    return file && existsSync(file) ? readFileSync(file, "utf8") : "";
  }
}
