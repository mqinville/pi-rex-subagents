/**
 * Release regressions of director mode (#9), with real parent and worker pi
 * processes in a scratch Rex session:
 *
 * - a mistyped command, such as `/heswiredin budget 5 USD`, doesn't switch the
 *   mode on, reach the model, change a limit or wake waiting work;
 * - a shared task without declared files never runs beside another shared task,
 *   whichever starts first, while tasks with disjoint files do;
 * - switching off lets a running worker finish without waking the parent.
 *
 * Every "nothing started" check is followed by the same task starting once its
 * real obstacle is gone, so a queue that is merely stuck can't pass.
 *
 * Both models are scripted and priced locally: no LLM calls, no cost.
 *
 *   node --test test/integration/director-release.test.ts   (from a Rex terminal)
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

/** Long enough for a launch or model request that shouldn't happen to show up. */
const SETTLE = 2000;

if (!rexAvailable()) {
  console.log("⚠️  Not inside Rex — skipping director release integration test.");
}

describe("director release regressions", { skip: !rexAvailable(), timeout: 300_000 }, () => {
  const session = new DirectorSession();
  const { provider, stage, file, probe, send, activeTools, director } = session;
  const { assertRefused, createTasks, managedResults, waitForRun } = session;

  /** Task IDs by short name. */
  const id: Record<string, string> = {};

  before(() => session.start({ cost: { input: 100, output: 100, cacheRead: 100, cacheWrite: 100 } }));
  after(() => session.stop());

  // ── Helpers ──

  const marker = (name: string) => `job-${name}.`;
  const owner = (name: string) => `worker-${name}`;
  const work = (name: string) => ({ id: id[name], owner: owner(name), agent: "director-worker" });
  const started = (name: string) => existsSync(file(`started-${name}`));
  const release = (name: string) => writeFileSync(file(`release-${name}`), "");
  const parentRequests = () => provider.requests.filter((r) => r.model === "parent").length;

  /** The saved task board, if there is one. */
  function board(): any {
    const root = join(session.agentDir, "sessions");
    if (!existsSync(root)) return undefined;
    const path = readdirSync(root, { recursive: true, encoding: "utf8" }).find((f) => f.endsWith("director-tasks.json"));
    return path && JSON.parse(readFileSync(join(root, path), "utf8"));
  }

  /** A task whose worker runs until released. Without `files` it declares none. */
  async function create(name: string, files?: string[]): Promise<void> {
    [id[name]] = await createTasks({ title: marker(name), checks: [`${name} is done`], ...(files ? { files } : {}) });
    provider.workers.push({
      marker: marker(name),
      taskId: id[name],
      command: `touch started-${name}; ${waitForShell(`release-${name}`, 120)}; echo done`,
      paths: files ?? [],
    });
  }

  /** Exactly these workers run, each launched once, and exactly these tasks wait, in the board and in Rex. */
  async function assertState(running: string[], queued: string[]): Promise<void> {
    for (const name of running) await waitFor(() => started(name), WAIT, `${name}'s worker to start`);
    await sleep(SETTLE);
    const ids = (names: string[]) => names.map((name) => id[name]);
    const now = board().tasks.filter((t: any) => t.attempts.at(-1)?.status === "running");
    assert.deepEqual(now.map((t: any) => t.id).sort(), ids(running).sort());
    assert.deepEqual(board().queue.map((q: any) => q.id), ids(queued));

    const panes = floatingLayers(session.env).flatMap((layer) => layer.blocks.map((b: any) => b.label));
    for (const name of running) assert.equal(panes.filter((p) => p === owner(name)).length, 1, `one pane for ${name}`);
    for (const name of queued) {
      assert.equal(started(name), false, `${name} has not started`);
      assert.ok(!panes.includes(owner(name)), `${name} has no pane`);
      const requests = provider.requests.filter((r) => r.model === "worker" && r.messages.some((m) => textOf(m).includes(marker(name))));
      assert.equal(requests.length, 0, `${name} made no model request`);
    }
  }

  async function finish(...names: string[]): Promise<void> {
    names.forEach(release);
    for (const name of names) await waitForRun(id[name]);
  }

  async function policy(command: string, holds: (policy: any) => boolean): Promise<void> {
    await send(`/heswiredin ${command}`);
    await waitFor(() => holds(board().policy ?? {}), WAIT, `/heswiredin ${command}`);
  }

  /** Type a mistyped command; it must be answered with its usage. */
  async function mistype(command: string): Promise<void> {
    const seen = probe("notify").length;
    await send(`/heswiredin ${command}`);
    const word = command.split(" ")[0];
    await waitFor(
      () => probe("notify").slice(seen).some((e) => e.message.includes(`usage: /heswiredin ${word}`) && /Nothing was changed or sent/.test(e.message)),
      WAIT,
      `the usage of ${command}`,
    );
  }

  // ── Stages ──

  stage("mistyped commands don't switch the mode on or reach the model", async () => {
    const tools = await activeTools();
    assert.ok(tools.includes("bash") && !tools.includes("director_task"));
    for (const command of ["budget 5 USD", "budget 5 dollars per day", "limit 2 workers", "on now", "integrate T1 now"]) {
      await mistype(command);
      assert.deepEqual(await activeTools(), tools, `${command} changed the tools`);
    }
    await sleep(SETTLE);
    assert.equal(provider.requests.length, 0, "no model request");
    assert.equal(session.parentEntries().filter((e) => e.customType === "heswiredin-mode").length, 0, "no mode was recorded");
    assert.equal(board(), undefined, "no task board was saved");
  });

  stage("a task without declared files runs first: a task with files waits for it", async () => {
    await send("/heswiredin");
    assert.ok((await activeTools()).includes("director_task"));
    await create("wide-first");
    await create("narrow-second", ["narrow.txt"]);
    await policy("limit 4", (p) => p.limit === 4); // slots are never what they wait for

    await director({ action: "assign", ...work("wide-first") });
    await assertState(["wide-first"], []);
    await assertRefused({ action: "assign", ...work("narrow-second") }, /declares no files, so it may write anywhere/);
    await director({ action: "queue", ...work("narrow-second") });
    await assertState(["wide-first"], ["narrow-second"]);

    await finish("wide-first");
    await assertState(["narrow-second"], []);
  });

  stage("a task with files runs first: a task without declared files waits for it", async () => {
    await create("wide-second");
    await assertRefused({ action: "assign", ...work("wide-second") }, /declares no files, so it may write anywhere/);
    await director({ action: "queue", ...work("wide-second") });
    await assertState(["narrow-second"], ["wide-second"]);

    await finish("narrow-second");
    await assertState(["wide-second"], []);
    await finish("wide-second");
  });

  stage("tasks with disjoint files run at once; one inside a running task's directory waits", async () => {
    await create("left", ["left"]);
    await create("right", ["right.txt"]);
    await create("inside-left", ["left/inner.txt"]);
    await director({ action: "assign", ...work("left") }, { action: "assign", ...work("right") });
    await director({ action: "queue", ...work("inside-left") });
    await assertState(["left", "right"], ["inside-left"]);

    await finish("right");
    await assertState(["left"], ["inside-left"]); // still the directory, not a slot
    await finish("left");
    await assertState(["inside-left"], []);
    await finish("inside-left");
  });

  stage("mistyped commands don't change a limit or wake waiting work", async () => {
    await create("held", ["held.txt"]);
    await policy("budget 0.0001", (p) => p.budget === 0.0001); // already spent
    await director({ action: "assign", ...work("held") });
    await assertState([], ["held"]);

    const saved = board();
    const requests = provider.requests.length;
    for (const command of ["budget 5 USD", "budget 5 dollars per day", "budget off now", "limit 9 workers", "resume now"]) {
      await mistype(command);
    }
    await assertState([], ["held"]);
    assert.deepEqual(board(), saved, "the board, its queue and its limits are unchanged");
    assert.equal(provider.requests.length, requests, "no model request");

    // The exact form does what the mistyped one must not.
    await policy("budget 5", (p) => p.budget === 5);
    await assertState(["held"], []);
  });

  stage("switching off lets the running worker finish without waking the parent", async () => {
    await send("/heswiredin off");
    const tools = await activeTools();
    assert.ok(tools.includes("bash") && !tools.includes("director_task"));
    const requests = parentRequests();
    release("held");
    await waitFor(() => managedResults(id.held).length > 0, WAIT, "the late result");
    await sleep(SETTLE);
    assert.equal(managedResults(id.held).length, 1);
    assert.equal(managedResults(id.held)[0].details.status, "completed");
    assert.equal(parentRequests(), requests, "the late result starts no turn");
    assert.equal(board().tasks.find((t: any) => t.id === id.held).attempts.at(-1).status, "awaiting review");
    for (const name of Object.keys(id)) assert.equal(managedResults(id[name]).length, 1, `${name} has one result`);
  });
});
