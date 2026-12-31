/**
 * A real parent pi with this working tree's extension in a scratch Rex session,
 * talking to the scripted provider, plus the helpers the director tests use to
 * drive it. Every pi process uses a temporary PI_CODING_AGENT_DIR.
 */
import { it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildLaunchScript } from "../../../pi-extension/subagents/index.ts";
import { pasteAndSubmit } from "../../../pi-extension/subagents/rex.ts";
import { callId, ScriptedProvider, textOf, type ToolCall } from "./scripted-provider.ts";
import {
  cleanupTestEnv,
  createTestEnv,
  EXTENSION_SOURCE,
  openTab,
  readScreen,
  sleep,
  uniqueId,
  waitFor,
  type TestEnv,
} from "../harness.ts";

const PROBE = join(dirname(fileURLToPath(import.meta.url)), "director-probe.ts");
/** Longest wait for any single event. Most take a second or two. */
export const WAIT = 20_000;

export interface StepResult {
  text: string;
  isError: boolean;
}

export const directorTask = (args: Record<string, unknown>): ToolCall => ({ name: "director_task", args });

/** Shell that waits for `name` to exist, and fails after `seconds`. */
export const waitForShell = (name: string, seconds = 15) =>
  `n=0; until [ -f ${name} ]; do n=$((n+1)); [ $n -gt ${seconds} ] && exit 1; sleep 1; done`;

export function readJsonl(path: string): any[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return []; // blank or still being written
    }
  });
}

export class DirectorSession {
  readonly provider = new ScriptedProvider();
  readonly sessionId = `director${uniqueId()}`;
  env!: TestEnv;
  agentDir!: string;
  /** The temporary directory everything lives in. The project, unless `nested`. */
  root!: string;
  parent!: string;
  private failed = false;

  /**
   * `workerModel` adds fields, such as prices, to the scripted worker model.
   * With `prepare`, the project is `<root>/repo`, so that siblings of the
   * project are removed with it; `prepare` runs there before pi starts.
   */
  async start(workerModel: Record<string, unknown> = {}, prepare?: () => void): Promise<void> {
    this.env = createTestEnv("director");
    this.root = realpathSync(this.env.dir);
    this.env.dir = prepare ? join(this.root, "repo") : this.root;
    mkdirSync(join(this.env.dir, ".pi", "agents"), { recursive: true });
    this.agentDir = join(this.root, "agent-dir");
    mkdirSync(this.agentDir);
    const baseUrl = await this.provider.start();
    writeFileSync(
      join(this.agentDir, "models.json"),
      JSON.stringify({
        providers: {
          scripted: {
            baseUrl,
            api: "openai-completions",
            apiKey: "unused",
            models: [{ id: "parent" }, { id: "worker", ...workerModel }],
          },
        },
      }),
    );
    writeFileSync(
      this.file(join(".pi", "agents", "different-filename.md")),
      [
        "---",
        "name: director-worker",
        "description: Scripted worker of the director integration test",
        "model: scripted/worker",
        "tools: read, bash",
        "auto-exit: true",
        "---",
        "",
        "You are a test worker.",
      ].join("\n"),
    );

    prepare?.();
    await this.launchParent(["--session-id", this.sessionId]);
  }

  /**
   * End the parent process and resume its session in a new one: with /quit, or
   * with SIGKILL for `crash`. `whileDown` runs while there is no parent.
   */
  async restart({ crash = false, whileDown }: { crash?: boolean; whileDown?: () => Promise<void> } = {}): Promise<void> {
    const root = join(this.agentDir, "sessions");
    const file = readdirSync(root, { recursive: true, encoding: "utf8" }).find(f => f.endsWith(`_${this.sessionId}.jsonl`));
    assert.ok(file, "parent transcript is on disk");
    if (crash) process.kill(this.parentPid(), "SIGKILL");
    else await this.send("/quit");
    await waitFor(() => existsSync(this.file("parent.code")), WAIT, "parent pi to exit");
    assert.equal(this.content("parent.code"), crash ? "137" : "0");
    await whileDown?.();
    await this.launchParent(["--session", join(root, file)]);
  }

  /**
   * The parent pi's process, safe to signal: it reported this PID itself, and
   * it still descends from the launch script in this test's own directory.
   * Killing pi and not the script keeps the pane, which Rex would close.
   */
  private parentPid(): number {
    const ps = (field: string, pid: number) =>
      execFileSync("ps", ["-ww", "-o", `${field}=`, "-p", String(pid)], { encoding: "utf8" }).trim();
    const pid: unknown = this.probe("start").at(-1)?.pid;
    const launcher = Number(this.content("parent.pid"));
    for (const value of [pid, launcher]) {
      assert.ok(Number.isSafeInteger(value) && (value as number) > 1 && value !== process.pid, `not a parent PID: ${value}`);
    }
    assert.equal(ps("command", launcher), `/bin/bash ${this.file("parent.sh")}`, "the launch script is this test's");
    let ancestor = pid as number;
    for (let i = 0; i < 4 && ancestor > 1 && ancestor !== launcher; i++) ancestor = Number(ps("ppid", ancestor));
    assert.equal(ancestor, launcher, `process ${pid} was started by this test's launch script`);
    assert.notEqual(pid, launcher, "pi itself, not its launch script");
    return pid as number;
  }

  private async launchParent(sessionArgs: string[]): Promise<void> {
    const starts = this.probe("start").length;
    const script = this.file("parent.sh");
    writeFileSync(
      script,
      buildLaunchScript({
        header: ["director integration test parent"],
        env: { PI_CODING_AGENT_DIR: this.agentDir, PI_OFFLINE: "1" },
        path: process.env.PATH,
        cwd: this.env.dir,
        argv: [
          "pi",
          "--no-extensions",
          "--no-skills",
          "--no-context-files",
          "-e",
          EXTENSION_SOURCE,
          "-e",
          PROBE,
          "--model",
          "scripted/parent",
          ...sessionArgs,
        ],
        exitCodeFile: this.file("parent.code"),
        pidFile: this.file("parent.pid"),
      }),
      { mode: 0o755 },
    );
    this.parent = openTab(this.env, "director", ["/bin/bash", script]);
    try {
      await waitFor(() => this.probe("start").length > starts, WAIT, "the parent pi to start");
    } catch (error) {
      throw this.withScreen(error);
    }
    await sleep(1500); // the editor accepts input shortly after session_start
  }

  async stop(): Promise<void> {
    if (this.env) cleanupTestEnv({ ...this.env, dir: this.root });
    await this.provider.stop();
  }

  private withScreen(error: unknown): Error {
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
    const errors = this.provider.errors;
    const problems = errors.length ? `\nProvider errors:\n${errors.join("\n")}` : "";
    return new Error(`${message}${problems}\nParent screen:\n${readScreen(this.parent).slice(-3000)}`);
  }

  /** A test that builds on the previous ones: once one fails, the rest are skipped. */
  stage = (name: string, run: () => Promise<void>): void => {
    it(name, async (t: TestContext) => {
      if (this.failed) return t.skip("an earlier stage failed");
      try {
        await run();
        assert.deepEqual(this.provider.errors, []);
      } catch (error) {
        this.failed = true;
        throw this.withScreen(error);
      }
    });
  };

  file = (name: string) => join(this.env.dir, name);

  content = (name: string) => readFileSync(this.file(name), "utf8").trim();

  probe = (kind: string) => readJsonl(this.file("probe.jsonl")).filter((entry) => entry.kind === kind);

  parentEntries = (): any[] => {
    const root = join(this.agentDir, "sessions");
    if (!existsSync(root)) return [];
    const files = readdirSync(root, { recursive: true, encoding: "utf8" });
    const file = files.find((f) => f.endsWith(`_${this.sessionId}.jsonl`));
    return file ? readJsonl(join(root, file)) : [];
  };

  send = (text: string) => pasteAndSubmit(this.parent, text);

  waitIdle = () =>
    waitFor(
      () => {
        const last = readJsonl(this.file("probe.jsonl")).findLast((e) => e.kind === "idle" || e.kind === "busy");
        return last?.kind !== "busy";
      },
      WAIT,
      "the parent to be idle",
    );

  /** Record the parent's active tools, after applying `changes` (`+tool`, `-tool`). */
  activeTools = async (...changes: string[]): Promise<string[]> => {
    const label = uniqueId();
    await this.send(["/probe-tools", label, ...changes].join(" "));
    return waitFor(
      () => this.probe("tools").find((e) => e.label === label)?.tools as string[] | undefined,
      WAIT,
      "the tool probe",
    );
  };

  /** Have the parent model make `calls` in one turn. Also returns the tools it was offered. */
  step = async (...calls: ToolCall[]): Promise<{ results: StepResult[]; offered: string[] }> => {
    const id = uniqueId();
    this.provider.addStep(id, calls);
    await this.send(`STEP:${id}`);
    const results = await waitFor(
      () => {
        const messages = this.parentEntries().map((e) => e.message);
        const found = calls.map((_, i) => messages.find((m) => m?.role === "toolResult" && m.toolCallId === callId(id, i)));
        return found.every(Boolean) ? found : null;
      },
      WAIT,
      `results of ${calls.map((c) => c.name).join(", ")}`,
    );
    await this.waitIdle();
    return {
      results: results.map((m) => ({ text: textOf(m), isError: m.isError === true })),
      offered: this.provider.stepTools.get(id)!,
    };
  };

  /** Make director_task calls in one turn; all must succeed. Returns their texts. */
  director = async (...calls: Array<Record<string, unknown>>): Promise<string[]> => {
    const { results } = await this.step(...calls.map(directorTask));
    for (const { text, isError } of results) assert.equal(isError, false, text);
    return results.map(({ text }) => text);
  };

  assertRefused = async (call: Record<string, unknown>, reason: RegExp): Promise<void> => {
    const { results } = await this.step(directorTask(call));
    assert.equal(results[0].isError, true, `refused: ${results[0].text}`);
    assert.match(results[0].text, reason);
  };

  createTasks = async (...tasks: Array<Record<string, unknown>>): Promise<string[]> => {
    const texts = await this.director(...tasks.map((task) => ({ action: "create", ...task })));
    return texts.map((text) => {
      const id = text.match(/\bT\d+\b/)?.[0];
      assert.ok(id, `create returns a task ID: ${text}`);
      return id;
    });
  };

  /** Managed results delivered to the parent for a task, oldest first. */
  managedResults = (taskId: string) =>
    this.parentEntries().filter((e) => e.type === "custom_message" && e.details?.taskId === taskId && e.details?.runId);

  waitForRun = async (taskId: string, count = 1, status = "completed"): Promise<any> => {
    const results = await waitFor(
      () => {
        const found = this.managedResults(taskId);
        return found.length >= count ? found : null;
      },
      WAIT,
      `result ${count} of ${taskId}`,
    );
    await this.waitIdle();
    assert.equal(results.length, count, "each run is delivered once");
    assert.equal(results[count - 1].details.status, status);
    return results[count - 1].details;
  };
}
