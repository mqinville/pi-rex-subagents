/**
 * Director mode end to end: a real parent pi and real worker pi processes in a
 * scratch Rex session, driven through the terminal like a user would.
 *
 * Both models are scripted by fixtures/scripted-provider.ts, and every pi
 * process uses a temporary PI_CODING_AGENT_DIR. The test makes no LLM calls and
 * doesn't read your pi settings, credentials or sessions.
 *
 *   node --test test/integration/director.test.ts   (from a Rex terminal)
 *
 * The stages build on each other: once one fails, the rest are skipped.
 */
import { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { textOf, type ToolCall } from "./fixtures/scripted-provider.ts";
import { DirectorSession, WAIT, waitForShell } from "./fixtures/director-session.ts";
import { floatingLayers, rexAvailable, sleep, uniqueId, waitFor, type TestEnv } from "./harness.ts";

/** The only tools a director may have. */
const DIRECTOR_TOOLS = [
  "read",
  "subagent",
  "subagent_message",
  "subagents_list",
  "subagent_status",
  "subagent_interrupt",
  "ask_user_question",
  "director_task",
];
const STATUSES = "awaiting review|needs correction|ready|blocked|running|verified|failed";

if (!rexAvailable()) {
  console.log("⚠️  Not inside Rex — skipping director integration tests.");
}

describe("director", { skip: !rexAvailable(), timeout: 180_000 }, () => {
  const session = new DirectorSession();
  const { provider, stage, file, content, probe, send, activeTools, step, director } = session;
  const { assertRefused, createTasks, managedResults, waitForRun } = session;
  let env: TestEnv;

  let toolsBefore: string[];
  let alpha: string;
  let beta: string;
  let gamma: string;

  before(async () => {
    await session.start();
    env = session.env;
  });

  after(() => session.stop());

  // ── Helpers ──

  async function statusOf(id: string): Promise<string> {
    const [text] = await director({ action: "show", id });
    const status = text.match(new RegExp(`^${id} \\[(${STATUSES})\\]`, "m")); // after the slot and usage lines
    assert.ok(status, `show reports a status for ${id}: ${text}`);
    return status[1];
  }

  /** A bash call that leaves a file behind if it runs. */
  function bashProbe(): { call: ToolCall; ran: () => boolean } {
    const file = join(env.dir, `ran-${uniqueId()}`);
    return { call: { name: "bash", args: { command: `touch '${file}'` } }, ran: () => existsSync(file) };
  }

  /** Has the parent call bash and checks it didn't run. Returns the refusal and the tools offered. */
  async function assertBashDenied(): Promise<{ text: string; offered: string[] }> {
    const bash = bashProbe();
    const { results, offered } = await step(bash.call);
    assert.equal(results[0].isError, true, `bash is refused: ${results[0].text}`);
    assert.equal(bash.ran(), false, "bash did not run");
    return { text: results[0].text, offered };
  }

  function assertDirectorTools(tools: string[]): void {
    assert.deepEqual(tools.filter((tool) => !DIRECTOR_TOOLS.includes(tool)), [], "no other tools are active");
    for (const tool of ["read", "subagent", "director_task"]) assert.ok(tools.includes(tool), `${tool} is active`);
  }

  /** Same tools, no more and no fewer. Pi itself lists tools that stayed active first, so order can differ. */
  function assertToolsRestored(tools: string[]): void {
    assert.deepEqual([...tools].sort(), [...toolsBefore].sort());
  }

  // ── Stages ──

  stage("/heswiredin leaves only the director tools", async () => {
    // A selection that differs from pi's defaults, so restoring defaults would show.
    toolsBefore = await activeTools("+grep", "-write");
    assert.ok(toolsBefore.includes("bash") && toolsBefore.includes("grep") && !toolsBefore.includes("write"));

    await send("/heswiredin");
    assertDirectorTools(await activeTools());
  });

  stage("direct work is denied, reading is allowed", async () => {
    writeFileSync(file("note.txt"), "readable");
    const { results, offered } = await step({ name: "read", args: { path: file("note.txt") } });
    assert.equal(results[0].isError, false, results[0].text);
    assert.match(results[0].text, /readable/);
    assertDirectorTools(offered);

    await assertBashDenied();
    const edits = await step(
      { name: "edit", args: { path: file("note.txt"), edits: [{ oldText: "readable", newText: "changed" }] } },
      { name: "write", args: { path: file("direct.txt"), content: "forbidden" } },
    );
    assert.ok(edits.results.every(result => result.isError));
    assert.equal(content("note.txt"), "readable");
    assert.equal(existsSync(file("direct.txt")), false);

    // Even when another extension offers bash to the model, the call itself is blocked.
    await send("/probe-offer bash");
    await waitFor(() => probe("offer").length > 0, WAIT, "the probe to offer bash");
    const blocked = await assertBashDenied();
    assert.ok(blocked.offered.includes("bash"), "bash was offered");
    assert.match(blocked.text, /Director mode/, "blocked by the director, not as an unknown tool");
    const next = await step({ name: "read", args: { path: file("note.txt") } });
    assertDirectorTools(next.offered);
  });

  stage("independent tasks run in parallel and wait for review", async () => {
    [alpha, beta] = await createTasks(
      { title: "write-alpha", checks: ["alpha.txt says final"], files: ["alpha.txt"] },
      { title: "write-beta", checks: ["beta.txt says final"], files: ["beta.txt"] },
    );
    [gamma] = await createTasks({
      title: "join-gamma",
      checks: ["gamma.txt joins both files"],
      files: ["gamma.txt"],
      depends: [alpha, beta],
    });
    assert.equal(new Set([alpha, beta, gamma]).size, 3, "task IDs are unique");

    provider.workers.push(
      {
        marker: "write-alpha",
        taskId: alpha,
        // Each worker waits for the other, so neither finishes unless both run at once.
        command: `touch started-alpha; ${waitForShell("started-beta")}; echo draft > alpha.txt`,
        paths: ["alpha.txt"],
        correction: { marker: "FIX-ALPHA", command: "echo final > alpha.txt" },
      },
      {
        marker: "write-beta",
        taskId: beta,
        command: `touch started-beta; ${waitForShell("started-alpha")}; echo final > beta.txt`,
        paths: ["beta.txt"],
      },
      {
        marker: "join-gamma",
        taskId: gamma,
        command: `touch started-gamma; ${waitForShell("release-gamma", 60)}; cat alpha.txt beta.txt > gamma.txt`,
        paths: ["gamma.txt"],
      },
    );

    assert.equal(await statusOf(alpha), "ready");
    assert.equal(await statusOf(gamma), "blocked");

    // A blocked task can't be assigned.
    await assertRefused({ action: "assign", id: gamma, owner: "early-gamma", agent: "director-worker" }, /blocked/);
    assert.equal(await statusOf(gamma), "blocked");
    const panes = floatingLayers(env).flatMap((layer) => layer.blocks.map((b: any) => b.label));
    assert.ok(!panes.includes("early-gamma"), "no worker started for the blocked task");

    await director(
      { action: "assign", id: alpha, owner: "worker-alpha", agent: "director-worker" },
      { action: "assign", id: beta, owner: "worker-beta", agent: "director-worker" },
    );
    const runs = [await waitForRun(alpha), await waitForRun(beta)];
    assert.notEqual(runs[0].runId, runs[1].runId);
    const review = await step({ name: "read", args: { path: file("alpha.txt") } });
    assert.match(review.results[0].text, /draft/, "the director can inspect the work itself");
    assert.equal(content("beta.txt"), "final");
    assert.equal(await statusOf(alpha), "awaiting review");
    assert.equal(await statusOf(beta), "awaiting review");
  });

  stage("a rejected task goes back to the same worker and unblocks its dependent once verified", async () => {
    const [firstRun] = managedResults(alpha).map((e) => e.details);
    const [betaRun] = managedResults(beta).map((e) => e.details);

    await director({ action: "verify", id: beta, runId: betaRun.runId, text: "beta.txt says final" });
    assert.equal(await statusOf(beta), "verified");
    assert.equal(await statusOf(gamma), "blocked", "one of two dependencies is still open");

    const bypass = await step(
      { name: "subagent_message", args: { name: "worker-alpha", message: "untracked resume" } },
      { name: "subagent", args: { name: "worker-alpha", agent: "director-worker", task: "untracked replacement" } },
    );
    assert.ok(bypass.results.every(r => r.isError && /belongs to a task/.test(r.text)));
    await director({ action: "correct", id: alpha, text: "FIX-ALPHA: alpha.txt says draft, it must say final" });
    const secondRun = await waitForRun(alpha, 2);
    assert.notEqual(secondRun.runId, firstRun.runId, "a correction is a new run");
    assert.equal(secondRun.name, "worker-alpha");
    assert.equal(secondRun.sessionFile, firstRun.sessionFile, "the same worker session continues");
    const corrected = provider.requests.findLast(
      (r) => r.model === "worker" && r.messages.some((m) => textOf(m).includes("FIX-ALPHA")),
    );
    assert.ok(
      corrected?.messages.some((m) => m.role === "assistant" && textOf(m).includes("Finished write-alpha")),
      "the worker still has its first run in context",
    );
    assert.equal(content("alpha.txt"), "final");

    // Evidence for the rejected run doesn't count for the new one.
    await assertRefused({ action: "verify", id: alpha, runId: firstRun.runId, text: "stale" }, /not the latest/);
    assert.equal(await statusOf(alpha), "awaiting review");
    assert.equal(await statusOf(gamma), "blocked");

    await director({ action: "verify", id: alpha, runId: secondRun.runId, text: "alpha.txt says final" });
    assert.equal(await statusOf(alpha), "verified");
    assert.equal(await statusOf(gamma), "ready");
  });

  stage("/reload keeps the mode, the tasks and a running worker", async () => {
    await director({ action: "assign", id: gamma, owner: "worker-gamma", agent: "director-worker" });
    await waitFor(() => existsSync(file("started-gamma")), WAIT, "gamma's worker to start");
    assert.equal(await statusOf(gamma), "running");

    const starts = probe("start").length;
    await send("/reload");
    const start = await waitFor(() => probe("start")[starts], WAIT, "the parent to reload");
    assert.equal(start.reason, "reload");
    await sleep(1000); // reattaching is deferred until after session_start

    assertDirectorTools(await activeTools());
    await assertBashDenied();
    assert.equal(await statusOf(alpha), "verified");
    assert.equal(await statusOf(gamma), "running");

    writeFileSync(file("release-gamma"), "");
    const run = await waitForRun(gamma);
    assert.equal(content("gamma.txt"), "final\nfinal");
    await director({ action: "verify", id: gamma, runId: run.runId, text: "gamma.txt joins both files" });
    assert.equal(await statusOf(gamma), "verified");
  });

  stage("leaving restores exactly the tools from before", async () => {
    await send("/heswiredin off");
    assertToolsRestored(await activeTools());
    const bash = bashProbe();
    const { results } = await step(bash.call);
    assert.equal(results[0].isError, false, results[0].text);
    assert.ok(bash.ran(), "bash works again");

    // Without an argument the command toggles.
    await send("/heswiredin");
    assertDirectorTools(await activeTools());
    await send("/heswiredin");
    assertToolsRestored(await activeTools());

    for (const [id, count] of [[alpha, 2], [beta, 1], [gamma, 1]] as const) {
      assert.equal(managedResults(id).length, count, `${id} has no duplicate results`);
    }
  });
});
