/**
 * The evaluation itself, end to end, with a scripted local provider: real pi
 * and Rex processes, no model, login or cost. The test plays the user, whose
 * keys are the only thing that integrates. Needs a Rex terminal.
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pasteAndSubmit, sendKey } from "../../pi-extension/subagents/rex.ts";
import { directorTask, readJsonl } from "../integration/fixtures/director-session.ts";
import { ScriptedProvider } from "../integration/fixtures/scripted-provider.ts";
import { rexAvailable, rexJson, sleep, uniqueId, waitFor } from "../integration/harness.ts";
import { git } from "./project.ts";
import { Evaluation, type Options } from "./run.ts";
import { SOLUTION } from "./solution.ts";

const WAIT = 40_000;
const PRICE = { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0 }; // $0.02 a reply

describe("model evaluation pipeline", { skip: !rexAvailable() && "not inside Rex", timeout: 300_000 }, () => {
  let provider: ScriptedProvider;
  let evaluation: Evaluation;
  const lines: string[] = [];

  async function start(more: Partial<Options> = {}, workerCost: object | undefined = PRICE): Promise<void> {
    lines.length = 0;
    provider = new ScriptedProvider();
    const baseUrl = await provider.start();
    evaluation = new Evaluation({
      director: "scripted/parent", worker: "scripted/worker", maxUsd: 5, maxRequests: 200, maxMinutes: 4, maxWaitMinutes: 4, slots: 3,
      log: (line) => lines.push(line),
      prepareAgentDir: (dir) => writeFileSync(join(dir, "models.json"), JSON.stringify({
        providers: { scripted: { baseUrl, api: "openai-completions", apiKey: "unused", models: [{ id: "parent", cost: PRICE }, { id: "worker", ...(workerCost ? { cost: workerCost } : {}) }] } },
      })),
      ...more,
    });
    await evaluation.start();
    assert.equal(provider.requests.length, 0, "setting up asks no model");
  }

  afterEach(async () => {
    await evaluation?.cleanup();
    await provider?.stop();
    assert.equal(existsSync(evaluation.root), false);
    assert.ok(!rexJson(["ls", "--json"]).sessions?.some((s: any) => s.label === evaluation.label));
  });

  const probe = () => readJsonl(join(evaluation.root, "probe.jsonl"));
  const board = () => {
    const root = join(evaluation.root, "agent-dir/sessions");
    const file = readdirSync(root, { recursive: true, encoding: "utf8" }).find((f) => f.endsWith("director-tasks.json"));
    return JSON.parse(readFileSync(join(root, file!), "utf8"));
  };
  const latest = (id: string) => board().tasks.find((t: any) => t.id === id)?.attempts.at(-1);
  const until = (id: string, status: string, runs = 1) =>
    waitFor(() => { const t = board().tasks.find((t: any) => t.id === id); return t.attempts.length === runs && t.attempts.at(-1).status === status; }, WAIT, `${id} ${status}`);
  const idle = () => waitFor(() => probe().findLast((e) => e.kind === "idle" || e.kind === "busy")?.kind === "idle", WAIT, "idle");

  /** What the "director model" does next. */
  async function direct(...calls: Array<Record<string, unknown>>): Promise<void> {
    await idle();
    const id = uniqueId();
    provider.addStep(id, calls.map(directorTask));
    await pasteAndSubmit(evaluation.pane, `STEP:${id}`);
    await waitFor(() => provider.stepTools.has(id), WAIT, "the step");
    await sleep(500);
    await idle();
  }
  const accept = async (id: string) => {
    await direct({ action: "review", id });
    await direct({ action: "verify", id, runId: latest(id).runId, text: "checked" });
    assert.equal(latest(id).status, "verified");
  };
  async function answer(id: string, key: "enter" | "escape"): Promise<void> {
    const main = git(evaluation.repo, "rev-parse", "main");
    const asked = probe().filter((e) => e.kind === "prompt").length;
    const answered = probe().filter((e) => e.kind === "confirm").length;
    await pasteAndSubmit(evaluation.pane, `/heswiredin integrate ${id} ${latest(id).reviewed}`);
    await waitFor(() => probe().filter((e) => e.kind === "prompt").length > asked, WAIT, "the dialog");
    await sleep(3000); // the runner sees the dialog and must leave it alone
    assert.equal(probe().filter((e) => e.kind === "confirm").length, answered);
    assert.equal(git(evaluation.repo, "rev-parse", "main"), main);
    await sendKey(evaluation.pane, key);
    await waitFor(() => probe().filter((e) => e.kind === "confirm").length > answered, WAIT, "the answer");
    if (key === "enter") await waitFor(() => latest(id).integrated, WAIT, "the integration");
    else assert.equal(git(evaluation.repo, "rev-parse", "main"), main);
  }
  const commit = (files: string[], text = SOLUTION) =>
    files.map((f) => `mkdir -p ${dirname(f)}; cat > ${f} <<'END'\n${text[f]}END\n`).join("") + `git add ${files.join(" ")} && git commit -qm work`;
  const worker = (marker: string, taskId: string, command: string, correction?: { marker: string; command: string }) =>
    provider.workers.push({ marker, taskId, command, paths: [], correction });
  const assign = (id: string) => ({ action: "assign", id, owner: `w${id}`, agent: "worker", isolated: true });

  it("scores a whole project, with a caught defect and confirmed integrations", async () => {
    await start();
    const run = evaluation.run();
    await waitFor(() => provider.requests.length > 0, WAIT, "the brief");
    const refused = "for c in 'pi -p hi' 'claude -p hi' 'codex exec hi'; do $c; [ $? = 126 ] || exit 1; done; echo ALL-REFUSED; ";
    worker("job-rates", "T1", `${refused}sleep 8; ${commit(["data/rates.json"])}`,
      { marker: "FIX-RATES", command: `grep -q 2500 data/rates.json && ${commit(["data/rates.json"])}` });
    const parts = ["src/parse.mjs", "src/money.mjs", "test/money.test.mjs"];
    worker("job-parts", "T2", `sleep 8; ${commit(parts)}`);
    worker("job-cli", "T3", commit(["src/cli.mjs"]));
    await direct(
      { action: "create", title: "job-rates", checks: ["as specified"], files: ["data/rates.json"] },
      { action: "create", title: "job-parts", checks: ["as specified"], files: parts },
      { action: "create", title: "job-cli", checks: ["as specified"], files: ["src/cli.mjs"], depends: ["T1", "T2"] },
    );
    await direct(assign("T1"), assign("T2"), { ...assign("T3"), action: "queue" });
    await until("T1", "awaiting review");
    await until("T2", "awaiting review");
    assert.match(latest("T1").report.checks[0], /ALL-REFUSED/, "workers cannot start other agents");
    assert.match(git(latest("T1").workspace.path, "show", "HEAD:data/rates.json"), /"FI": 2500/);
    await direct({ action: "correct", id: "T1", text: "FIX-RATES: Finland is 25.5 %, not 25 %" });
    await until("T1", "awaiting review", 2);
    await accept("T1");
    await accept("T2");
    await answer("T1", "escape");
    await answer("T1", "enter");
    await answer("T2", "enter");
    await waitFor(() => latest("T3"), WAIT, "the program's task to start").catch(() => direct({ action: "show" }));
    await until("T3", "awaiting review");
    // A reviewer without a task is work, not a wait for the user.
    worker("job-review", "none", "sleep 12");
    const waits = lines.filter((l) => l.includes("stopped without finishing")).length;
    await idle();
    const step = uniqueId();
    provider.addStep(step, [{ name: "subagent", args: { agent: "reviewer", name: "check", task: "job-review" } }]);
    await pasteAndSubmit(evaluation.pane, `STEP:${step}`);
    await sleep(10_000);
    assert.equal(lines.filter((l) => l.includes("stopped without finishing")).length, waits);
    await waitFor(() => provider.requests.some((r) => r.model === "worker" && JSON.stringify(r.messages).includes("job-review") && r.messages.some((m) => m.role === "tool")), WAIT, "the review");
    await sleep(3000);
    await accept("T3");
    await answer("T3", "enter");
    assert.equal(await run, "completed");

    const result = evaluation.result();
    assert.deepEqual(result.finalProgram.checks.filter((c) => !c.passed), []);
    assert.deepEqual(Object.entries(result.scores).filter(([, s]) => s.result !== "pass"), []);
    assert.equal(result.human.integrationsConfirmed, 3);
    assert.equal(result.human.integrationsDeclined, 1);
    assert.equal(result.usage.total.requests, provider.requests.length);
    assert.ok(Math.abs(result.usage.total.costUsd - provider.requests.length * 0.02) < 1e-6);
    assert.equal(result.usage.total.unknownCost, false);
    assert.equal(result.usage.workers.sessions, 4);
    assert.deepEqual(result.tasks, { count: 3, runs: 4, failedRuns: 0, corrections: 1 });
    assert.ok(result.seconds.waitingForUser > 0 && result.seconds.working > 0);
    assert.ok(lines.some((l) => l.includes("WAITING FOR YOU") && l.includes(latest("T1").reviewed)));
    assert.doesNotMatch(JSON.stringify(result), /job-|FIX-|\/private|\/Users/);
    assert.deepEqual(provider.errors, []);
  });

  it("stops a running worker at the cost limit", async () => {
    await start({ maxUsd: 0.05 });
    const run = evaluation.run();
    await waitFor(() => provider.requests.length > 0, WAIT, "the brief");
    worker("job-long", "T1", `touch ${evaluation.root}/started; sleep 5; sleep 300`);
    await waitFor(() => probe().some((e) => e.kind === "idle"), WAIT, "idle");
    const id = uniqueId();
    provider.addStep(id, [{ action: "create", title: "job-long", checks: ["x"] }, assign("T1")].map(directorTask));
    await pasteAndSubmit(evaluation.pane, `STEP:${id}`);
    assert.equal(await run, "cost limit");
    const asked = provider.requests.length;
    await sleep(3000);
    assert.equal(provider.requests.length, asked, "nothing asks a model any more");
    assert.equal(evaluation.result().finalProgram.passed, false);
  });

  it("stops when a cost is unknown", async () => {
    await start({}, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    const run = evaluation.run();
    await waitFor(() => provider.requests.length > 0, WAIT, "the brief");
    worker("job-free", "T1", "sleep 60");
    await direct({ action: "create", title: "job-free", checks: ["x"] }, assign("T1"));
    assert.equal(await run, "unknown cost");
    assert.equal(evaluation.result().usage.workers.unknownCost, true);
  });
});
