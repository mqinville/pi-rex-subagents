/**
 * Reconnecting a restored director queue (#11) with real parent and worker pi
 * processes in a scratch Rex session: /reload and a killed parent, each with
 * one worker running and one task queued behind it.
 *
 * /tree and an interrupted permission prompt are covered with real pi sessions
 * in test/director-reconnect.test.ts.
 *
 * Scripted models and a temporary PI_CODING_AGENT_DIR: no LLM calls.
 *
 *   node --test test/integration/director-reconnect.test.ts   (from a Rex terminal)
 */
import { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sendKey } from "../../pi-extension/subagents/rex.ts";
import { DirectorSession, directorTask, WAIT, waitForShell } from "./fixtures/director-session.ts";
import { textOf } from "./fixtures/scripted-provider.ts";
import { rexAvailable, sleep, waitFor } from "./harness.ts";

if (!rexAvailable()) {
  console.log("⚠️  Not inside Rex — skipping director reconnect test.");
}

describe("director reconnect", { skip: !rexAvailable(), timeout: 240_000 }, () => {
  const session = new DirectorSession();
  const { provider, stage, file, probe, send, director, createTasks, waitForRun } = session;
  const id: Record<string, string> = {};

  before(() => session.start());
  after(() => session.stop());

  function board(): any {
    const root = join(session.agentDir, "sessions");
    const path = readdirSync(root, { recursive: true, encoding: "utf8" }).find((f) => f.endsWith("director-tasks.json"));
    assert.ok(path, "the task board is saved");
    return JSON.parse(readFileSync(join(root, path), "utf8"));
  }
  const queue = () => board().queue.map((t: any) => t.id);
  const attempts = (name: string): any[] => board().tasks.find((t: any) => t.id === id[name]).attempts;
  /** Requests that carry only a worker's first prompt. */
  const launches = (name: string) =>
    provider.requests.filter(
      (r) =>
        r.model === "worker" &&
        !r.messages.some((m) => m.role === "tool") &&
        r.messages.some((m) => textOf(m).includes(`job-${name}`)),
    ).length;
  const parentRequests = () => provider.requests.filter((r) => r.model === "parent").length;
  const started = (name: string) => waitFor(() => existsSync(file(`started-${name}`)), WAIT, `${name} to start`);
  const release = (name: string) => writeFileSync(file(`release-${name}`), "");

  async function command(text: string, expected: RegExp): Promise<void> {
    const seen = probe("notify").length;
    await send(text);
    await waitFor(() => probe("notify").slice(seen).some((e) => expected.test(e.message)), WAIT, `${text} to report ${expected}`);
  }

  /** `/heswiredin reconnect`, answered with a real key. */
  async function reconnect(answer: "enter" | "escape", reason: RegExp): Promise<void> {
    const seen = probe("confirm").length;
    const requests = parentRequests();
    await send("/heswiredin reconnect");
    const dialog = await waitFor(() => probe("confirm")[seen], WAIT, "the reconnect confirmation");
    assert.match(dialog.message, reason);
    assert.match(dialog.message, /starts a director turn on scripted\/parent/);
    await sleep(1000); // let the dialog render and take input
    assert.equal(parentRequests(), requests, "nothing is sent before the answer");
    if (answer === "enter") {
      const step = `reconnect${seen}`;
      provider.addReaction(step, "asked to reconnect the task queue", [directorTask({ action: "show" })]);
      await sendKey(session.parent, "enter");
      await waitFor(() => provider.stepTools.has(step), WAIT, "the reconnect turn");
      await waitFor(() => parentRequests() === requests + 2, WAIT, "the reconnect turn to end");
      await session.waitIdle();
    } else {
      await sendKey(session.parent, "escape");
      await sleep(1000);
      assert.equal(parentRequests(), requests, "declining costs nothing");
    }
  }

  stage("one worker runs and two tasks queue behind it", async () => {
    await send("/heswiredin");
    await command("/heswiredin limit 1", /0\/1 slots/);
    for (const name of ["alpha", "beta", "gamma"]) {
      [id[name]] = await createTasks({ title: `job-${name}`, checks: [`${name}.txt exists`], files: [`${name}.txt`] });
      provider.workers.push({
        marker: `job-${name}`, taskId: id[name], paths: [`${name}.txt`],
        command: `touch started-${name}; ${waitForShell(`release-${name}`, 150)}; echo done > ${name}.txt`,
      });
      await director({ action: "assign", id: id[name], owner: `worker-${name}`, agent: "director-worker" });
    }
    await started("alpha");
    assert.deepEqual(queue(), [id.beta, id.gamma]);
  });

  stage("after /reload, declining sends nothing and confirming connects without a second launch", async () => {
    const starts = probe("start").length;
    await send("/reload");
    await waitFor(() => probe("start").length > starts, WAIT, "the parent to reload");
    await waitFor(() => probe("notify").some((e) => /disconnected: restored after \/reload/.test(e.message)), WAIT, "the reason");
    await sleep(1500);
    await reconnect("escape", /2 queued; restored after \/reload/);
    await reconnect("enter", /2 queued; restored after \/reload/);
    assert.deepEqual(queue(), [id.beta, id.gamma], "the only slot is still taken");
    assert.equal(launches("alpha"), 1);

    release("alpha");
    await waitForRun(id.alpha);
    await started("beta");
    assert.deepEqual(queue(), [id.gamma]);
  });

  stage("after a killed parent, holds stay in place and the queued task starts once", async () => {
    await session.restart({ crash: true });
    await waitFor(() => probe("notify").some((e) => /disconnected: restored after a restart/.test(e.message)), WAIT, "the reason");
    release("beta");
    await waitForRun(id.beta);
    await sleep(2000);
    assert.equal(existsSync(file("started-gamma")), false, "a free slot alone doesn't launch");
    assert.deepEqual(queue(), [id.gamma]);

    const confirms = probe("confirm").length;
    await command("/heswiredin pause", /user hold/);
    await command("/heswiredin reconnect", /user hold.*Nothing was sent/);
    assert.equal(probe("confirm").length, confirms);
    await command("/heswiredin resume", /1 queued/);
    await sleep(1000);
    assert.equal(existsSync(file("started-gamma")), false, "resuming doesn't use an old context");

    await reconnect("enter", /1 queued; restored after a restart/);
    await started("gamma");
    release("gamma");
    await waitForRun(id.gamma);
    await command("/heswiredin reconnect", /Nothing is queued/);
    for (const name of ["alpha", "beta", "gamma"]) {
      assert.equal(launches(name), 1, `${name} was launched once`);
      assert.equal(attempts(name).length, 1);
    }
  });
});
