/**
 * Director task queue end to end (#6): a concurrency cap, queue order,
 * cancellation, blocked dependencies, a failed worker, /reload mid-run, usage
 * totals and budget pauses, with real parent and worker pi processes in a
 * scratch Rex session.
 *
 * Both models are scripted and priced locally, so the test makes no LLM calls
 * and costs nothing; the dollar amounts it checks are made up.
 *
 *   node --test test/integration/director-queue.test.ts   (from a Rex terminal)
 *
 * The stages build on each other: once one fails, the rest are skipped.
 */
import { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { textOf } from "./fixtures/scripted-provider.ts";
import { DirectorSession, WAIT, waitForShell } from "./fixtures/director-session.ts";
import { floatingLayers, rexAvailable, sleep, waitFor } from "./harness.ts";

/** Every token costs the same, per million, so totals are easy to predict. */
const PRICE = 100;
/** Reported per successful worker request. `prompt_tokens` includes both cache counts. */
const USAGE = {
  prompt_tokens: 24,
  completion_tokens: 5,
  total_tokens: 29,
  prompt_tokens_details: { cached_tokens: 4, cache_write_tokens: 6 },
};
const PER_REQUEST = { input: 14, output: 5, cacheRead: 4, cacheWrite: 6 };

/** Dollars for this many successful worker requests. A completed run makes two. */
const cost = (requests: number) => {
  const { input, output, cacheRead, cacheWrite } = PER_REQUEST;
  return (requests * (input + output + cacheRead + cacheWrite) * PRICE) / 1_000_000;
};
const dollars = (requests: number) => `$${cost(requests).toFixed(6)}`;

/** The two summary lines of `/heswiredin tasks` and `director_task show`. */
const slotsLine = (running: number, queued: number) => `${running}/2 slots · ${queued} queued`;
const usageLine = (requests: number) =>
  `Worker usage: input ${requests * PER_REQUEST.input} · output ${requests * PER_REQUEST.output}` +
  ` · cache read ${requests * PER_REQUEST.cacheRead} · cache write ${requests * PER_REQUEST.cacheWrite}` +
  ` · known ${dollars(requests)}`;

if (!rexAvailable()) {
  console.log("⚠️  Not inside Rex — skipping director queue integration test.");
}

describe("director queue", { skip: !rexAvailable(), timeout: 300_000 }, () => {
  const session = new DirectorSession();
  const { provider, stage, file, content, probe, send, step, director } = session;
  const { assertRefused, createTasks, managedResults, waitForRun } = session;

  /** Task IDs by short name. `zeta` depends on `alpha`. */
  const id: Record<string, string> = {};

  before(async () => {
    provider.workerUsage = USAGE;
    await session.start({ cost: { input: PRICE, output: PRICE, cacheRead: PRICE, cacheWrite: PRICE } });
  });

  after(() => session.stop());

  // ── Helpers ──

  const marker = (name: string) => `job-${name}`;
  const owner = (name: string) => `worker-${name}`;
  const work = (name: string) => ({ id: id[name], owner: owner(name), agent: "director-worker" });

  function board(): any {
    const root = join(session.agentDir, "sessions");
    const files = readdirSync(root, { recursive: true, encoding: "utf8" });
    const path = files.find((f) => f.endsWith("director-tasks.json"));
    assert.ok(path, "the task board is saved");
    return JSON.parse(readFileSync(join(root, path), "utf8"));
  }

  const attempts = (name: string): any[] => board().tasks.find((t: any) => t.id === id[name]).attempts;

  /** The saved queue, in order, is exactly these tasks. */
  function assertQueue(...names: string[]): void {
    assert.deepEqual(
      board().queue.map((q: any) => ({ id: q.id, owner: q.owner })),
      names.map((name) => ({ id: id[name], owner: owner(name) })),
    );
    for (const name of names) assert.equal(attempts(name).length, 0, `${name} has no attempt while queued`);
  }

  /** Launches of a task's worker: requests that carry only its first prompt. */
  const launches = (name: string) =>
    provider.requests.filter(
      (r) =>
        r.model === "worker" &&
        r.messages.filter((m) => m.role === "user").length === 1 &&
        !r.messages.some((m) => m.role === "tool") &&
        r.messages.some((m) => textOf(m).includes(marker(name))),
    ).length;

  const started = (name: string) => existsSync(file(`started-${name}`));
  const waitStarted = (name: string) => waitFor(() => started(name), WAIT, `${name}'s worker to start`);
  const release = (name: string) => writeFileSync(file(`release-${name}`), "");

  /** Exactly these workers are running: in the board and in Rex. */
  async function assertRunning(...names: string[]): Promise<void> {
    for (const name of names) await waitStarted(name);
    await sleep(2000); // time for a launch beyond the cap to show up
    const running = board().tasks.filter((t: any) => t.attempts.at(-1)?.status === "running");
    assert.deepEqual(running.map((t: any) => t.id).sort(), names.map((n) => id[n]).sort());
    const labels = floatingLayers(session.env).flatMap((l) => l.blocks.map((b: any) => b.label));
    for (const name of names) {
      assert.equal(labels.filter((label) => label === owner(name)).length, 1, `one pane for ${name}`);
      assert.equal(launches(name), 1, `${name} was launched once`);
    }
  }

  async function assertNeverStarted(...names: string[]): Promise<void> {
    for (const name of names) {
      assert.equal(started(name), false, `${name} has not started`);
      assert.equal(launches(name), 0, `${name} was not launched`);
    }
  }

  /** What `/heswiredin tasks` shows now. */
  async function tasksText(): Promise<string> {
    const before = probe("notify").length;
    await send("/heswiredin tasks");
    return waitFor(
      () => probe("notify").slice(before).find((e) => /slots/.test(e.message))?.message as string | undefined,
      WAIT,
      "/heswiredin tasks",
    );
  }

  /** Both places the user and the director see the summary agree on these lines. */
  async function assertShown(...expected: Array<string | RegExp>): Promise<void> {
    const texts = [await tasksText(), (await director({ action: "show" }))[0]];
    for (const text of texts) {
      for (const part of expected) {
        if (typeof part === "string") assert.ok(text.includes(part), `"${part}" in:\n${text}`);
        else assert.match(text, part);
      }
    }
  }

  async function policy(command: string, holds: (policy: any) => boolean): Promise<void> {
    await send(`/heswiredin ${command}`);
    await waitFor(() => holds(board().policy ?? {}), WAIT, `/heswiredin ${command}`);
  }

  const verify = (name: string, runId: string) =>
    director({ action: "verify", id: id[name], runId, text: `${name}.txt says done` });

  // ── Stages ──

  stage("two slots: two of five workers start, the rest queue in order", async () => {
    await send("/heswiredin");
    const names = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta", "theta"];
    for (const name of names) {
      const [taskId] = await createTasks({
        title: marker(name),
        checks: [`${name}.txt says done`],
        files: [`${name}.txt`],
        ...(name === "zeta" ? { depends: [id.alpha] } : {}),
      });
      id[name] = taskId;
      provider.workers.push({
        marker: marker(name),
        taskId,
        command: `touch started-${name}; ${waitForShell(`release-${name}`, 150)}; echo done > ${name}.txt`,
        paths: [`${name}.txt`],
        ...(name === "beta" ? { correction: { marker: "FIX-BETA", command: "echo fixed > beta.txt" } } : {}),
        ...(name === "gamma" ? { fail: "invalid request: scripted worker failure" } : {}),
      });
    }
    await policy("limit 2", (p) => p.limit === 2);

    // One call per turn, so the queue order is the call order.
    for (const name of ["alpha", "beta", "gamma"]) await director({ action: "assign", ...work(name) });
    // assign still refuses a blocked task; only queue accepts it.
    await assertRefused({ action: "assign", ...work("zeta") }, /blocked/);
    await director({ action: "queue", ...work("zeta") });
    await director({ action: "assign", ...work("delta") });
    await director({ action: "assign", ...work("epsilon") });

    await assertRunning("alpha", "beta");
    assertQueue("gamma", "zeta", "delta", "epsilon");
    await assertNeverStarted("gamma", "zeta", "delta", "epsilon");
    await assertShown(slotsLine(2, 4));
  });

  stage("cancelling removes a task from the queue", async () => {
    await director({ action: "cancel", id: id.delta });
    assertQueue("gamma", "zeta", "epsilon");
    await assertShown(slotsLine(2, 3));
  });

  stage("a finished worker releases its slot to the next in line", async () => {
    release("alpha");
    await waitForRun(id.alpha);
    await assertRunning("beta", "gamma");
    assertQueue("zeta", "epsilon");
    assert.equal(attempts("alpha").at(-1).status, "awaiting review");
  });

  stage("a failed worker releases its slot, and the unverified dependency is skipped", async () => {
    release("gamma");
    await waitForRun(id.gamma, 1, "failed");
    assert.equal(attempts("gamma").at(-1).status, "failed");
    await assertRunning("beta", "epsilon");
    assertQueue("zeta");
    await assertNeverStarted("zeta", "delta");
  });

  stage("/reload mid-run keeps the cap, queue and workers without launching twice", async () => {
    const saved = board();
    const starts = probe("start").length;
    await send("/reload");
    const start = await waitFor(() => probe("start")[starts], WAIT, "the parent to reload");
    assert.equal(start.reason, "reload");
    await sleep(1000); // reattaching is deferred until after session_start

    await assertRunning("beta", "epsilon");
    assert.deepEqual(board().queue, saved.queue);
    assert.deepEqual(board().policy, saved.policy);
    assert.deepEqual(board().tasks, saved.tasks);
    await assertShown(slotsLine(2, 1));
  });

  stage("messaging a running worker at the cap takes no slot, launch or authorization", async () => {
    const saved = board();
    const { results } = await session.step({ name: "subagent_message", args: { name: owner("beta"), message: "STEER-BETA" } });
    assert.match(results[0].text, /Message accepted by running subagent/);
    await assertRunning("beta", "epsilon");
    assert.deepEqual(board().queue, saved.queue);
    assert.deepEqual(board().tasks, saved.tasks);
    await assertShown(slotsLine(2, 1));

    // A queued owner has no process: a message does not start one ahead of its turn.
    const early = await session.step({ name: "subagent_message", args: { name: owner("zeta"), message: "STEER-ZETA" } });
    assert.match(early.results[0].text, /queued|reserved|No subagent|full|slots|capacity/i);
    await assertNeverStarted("zeta");
    assert.deepEqual(board().queue, saved.queue);
  });

  stage("a queued dependent starts only once verified and a slot is free", async () => {
    await verify("alpha", managedResults(id.alpha)[0].details.runId);
    await assertRunning("beta", "epsilon"); // verified, but both slots are taken
    assertQueue("zeta");

    release("beta");
    await waitForRun(id.beta);
    await assertRunning("epsilon", "zeta");
    assertQueue();

    release("epsilon");
    await waitForRun(id.epsilon);
    release("zeta");
    await waitForRun(id.zeta);
    assert.equal(content("zeta.txt"), "done");
  });

  stage("totals cover every worker request exactly once", async () => {
    // alpha, beta, epsilon and zeta made two requests each; gamma's second one failed.
    // The message made beta run its command once more: one more request, counted once.
    assert.equal(provider.requests.filter((r) => r.model === "worker" && r.messages.some((m) => textOf(m).includes("STEER-BETA"))).length, 2);
    await assertShown(slotsLine(0, 0), dollars(10), usageLine(10));

    // A resumed session adds only its new turns.
    await director({ action: "correct", id: id.beta, text: "FIX-BETA: beta.txt must say fixed" });
    const run = await waitForRun(id.beta, 2);
    assert.equal(content("beta.txt"), "fixed");
    await verify("beta", run.runId);
    await assertShown(usageLine(12));
  });

  stage("a budget pauses new dispatch until it is turned off", async () => {
    // policy.paused is for manual pauses only; the budget gate is derived from spending.
    await policy("budget 0.001", (p) => p.budget === 0.001);
    await assertShown(/paused: budget/i);
    assert.ok(!board().policy.paused, "a budget does not set the manual pause");
    await policy("budget off", (p) => p.budget == null);
    assert.doesNotMatch(await tasksText(), /paused:/i);

    // Crossing the budget: a running worker finishes, the next one waits.
    const budget = Number((cost(12) + 0.001).toFixed(6));
    await policy(`budget ${budget}`, (p) => p.budget === budget);
    assert.doesNotMatch(await tasksText(), /paused:/i);
    await director({ action: "assign", ...work("eta") });
    await assertRunning("eta");
    release("eta");
    await waitForRun(id.eta);

    await director({ action: "assign", ...work("theta") });
    await sleep(2000);
    assertQueue("theta");
    await assertNeverStarted("theta");
    await assertShown(slotsLine(0, 1), usageLine(14), /paused: budget/i);
    assert.ok(!board().policy.paused, "a budget does not set the manual pause");

  });

  stage("fresh parent process restores spend and queue, then reconnects permission checks", async () => {
    await session.restart();
    const restored = await tasksText();
    assert.ok(restored.includes(usageLine(14)), restored);
    assert.match(restored, /paused: budget/i);
    assertQueue("theta");
    await policy("budget off", (p) => p.budget == null);
    assert.match(await tasksText(), /reconnect/i);
    await assertNeverStarted("theta");
    await director({ action: "show" });
    await assertRunning("theta");
    assertQueue();
    release("theta");
    await waitForRun(id.theta);
    await assertShown(slotsLine(0, 0), usageLine(16));

    await assertNeverStarted("delta");
    assert.equal(attempts("delta").length, 0);
    for (const [name, count] of Object.entries({ alpha: 1, beta: 2, gamma: 1, epsilon: 1, zeta: 1, eta: 1, theta: 1 })) {
      assert.equal(managedResults(id[name]).length, count, `${name} has no duplicate results`);
      assert.equal(launches(name), 1, `${name} was launched once`);
    }
  });
});
