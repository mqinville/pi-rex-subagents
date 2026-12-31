/**
 * What ends or interrupts a director's work from outside, with real pi
 * processes in Rex: workers that quit cleanly while their question is open,
 * switching the mode off with every kind of worker running, and a forbidden
 * call made on a turn that a worker's result started.
 *
 * Scripted models and a temporary PI_CODING_AGENT_DIR: no LLM calls.
 *
 *   node --test test/integration/director-interruptions.test.ts   (from a Rex terminal)
 */
import { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pasteAndSubmit } from "../../pi-extension/subagents/rex.ts";
import { DirectorSession, WAIT, waitForShell } from "./fixtures/director-session.ts";
import { callId, textOf } from "./fixtures/scripted-provider.ts";
import { floatingLayers, rexAvailable, sleep, waitFor } from "./harness.ts";

if (!rexAvailable()) {
  console.log("⚠️  Not inside Rex — skipping director interruption tests.");
}

const AGENT = "director-worker";
const QUESTION = "Which database should it use?";

describe("director interruptions", { skip: !rexAvailable(), timeout: 240_000 }, () => {
  const session = new DirectorSession();
  const { provider, stage, file, content, probe, send, step, director, activeTools } = session;
  const { assertRefused, createTasks, managedResults, waitForRun, parentEntries } = session;

  before(() => session.start());
  after(() => session.stop());

  // ── Helpers ──

  const sessionFiles = () => readdirSync(join(session.agentDir, "sessions"), { recursive: true, encoding: "utf8" });

  function attempt(id: string): any {
    const path = sessionFiles().find((f) => f.endsWith("director-tasks.json"));
    assert.ok(path, "the task board is saved");
    const board = JSON.parse(readFileSync(join(session.agentDir, "sessions", path), "utf8"));
    return board.tasks.find((t: any) => t.id === id).attempts.at(-1);
  }

  function pane(owner: string): string {
    const block = floatingLayers(session.env).flatMap((l) => l.blocks).find((b: any) => b.label === owner);
    assert.ok(block, `${owner} has a pane`);
    return block.block_id ?? block.id;
  }

  const results = (name: string) =>
    parentEntries().filter((e) => e.type === "custom_message" && e.customType === "subagent_result" && e.details?.name === name);

  /** The worker asked, told its parent, and waits. */
  async function asking(owner: string): Promise<void> {
    await waitFor(
      () => parentEntries().some((e) => e.customType === "subagent_question" && e.details?.name === owner),
      WAIT,
      `${owner}'s question`,
    );
    await session.waitIdle();
    await sleep(1000); // the worker's turn ends after the question
  }

  /** Quit the worker's pi like a user would, and check it exited with code 0. */
  async function quit(owner: string, runId?: string): Promise<void> {
    await pasteAndSubmit(pane(owner), "/quit");
    if (!runId) return;
    const code = () => sessionFiles().find((f) => f.endsWith(`${runId}.code`));
    await waitFor(code, WAIT, `${owner} to quit`);
    assert.equal(readFileSync(join(session.agentDir, "sessions", code()!), "utf8").trim(), "0", "a clean exit");
  }

  function assertUnanswered(message: any): void {
    assert.equal(message.details.status, "failed");
    assert.match(message.details.errorMessage, /unanswered question/);
    const text = textOf(message);
    assert.match(text, /unanswered question/, "the parent model is told why");
    assert.ok(text.includes(QUESTION), text);
    assert.doesNotMatch(text, /provider/);
  }

  // ── Stages ──

  let asker: string;

  stage("a worker that quits cleanly with its question open has failed, whatever it reported", async () => {
    await send("/heswiredin");
    [asker] = await createTasks({ title: "job-asker", checks: ["asker.txt exists"], files: ["asker.txt"] });
    provider.workers.push({
      marker: "job-asker",
      taskId: asker,
      ask: QUESTION,
      command: "",
      paths: ["asker.txt"],
      correction: { marker: "USE-SQLITE", command: "echo sqlite > asker.txt" },
    });
    await director({ action: "assign", id: asker, owner: "asker", agent: AGENT });
    await asking("asker");
    const { runId } = attempt(asker);
    await quit("asker");

    await waitForRun(asker, 1, "failed");
    assertUnanswered(managedResults(asker)[0]);
    assert.equal(attempt(asker).status, "failed");
    assert.ok(attempt(asker).report, "even though it reported success");
    await assertRefused({ action: "verify", id: asker, runId, text: "it says it is done" }, /failed, not awaiting review/);
  });

  stage("the failure is recorded even while the parent is away, and stays after a restart", async () => {
    const [other] = await createTasks({ title: "job-away", checks: ["away.txt exists"], files: ["away.txt"] });
    provider.workers.push({ marker: "job-away", taskId: other, ask: QUESTION, command: "", paths: [] });
    await director({ action: "assign", id: other, owner: "away", agent: AGENT });
    await asking("away");
    const { runId } = attempt(other);
    await session.restart({ whileDown: () => quit("away", runId) });
    await waitForRun(other, 1, "failed");
    assertUnanswered(managedResults(other)[0]);
    assert.equal(attempt(asker).status, "failed");
    await assertRefused({ action: "verify", id: other, runId, text: "done" }, /failed, not awaiting review/);
  });

  stage("the same worker can continue with the answer, and only that run is accepted", async () => {
    const failed = attempt(asker).runId;
    await director({ action: "correct", id: asker, text: `USE-SQLITE: ${QUESTION} SQLite.` });
    const run = await waitForRun(asker, 2);
    assert.equal(content("asker.txt"), "sqlite");
    await assertRefused({ action: "verify", id: asker, runId: failed, text: "stale" }, /not the latest/);
    await director({ action: "verify", id: asker, runId: run.runId, text: "asker.txt says sqlite" });
    assert.equal(attempt(asker).status, "verified");
  });

  stage("a forbidden call on the turn a result starts is refused", async () => {
    const [task] = await createTasks({ title: "job-trigger", checks: ["it ran"], files: ["trigger.txt"] });
    provider.workers.push({
      marker: "job-trigger", taskId: task, command: `${waitForShell("release-trigger", 60)}; echo done > trigger.txt`, paths: ["trigger.txt"],
    });
    await director({ action: "assign", id: task, owner: "trigger", agent: AGENT });

    // Offered to the model as well, so that only the call itself can be refused.
    await send("/probe-offer bash");
    await waitFor(() => probe("offer").length > 0, WAIT, "the probe to offer bash");
    provider.addReaction("forbidden", "Finished job-trigger", [
      { name: "bash", args: { command: `touch '${file("forbidden.txt")}'` } },
      { name: "write", args: { path: file("forbidden.txt"), content: "x" } },
    ]);
    writeFileSync(file("release-trigger"), "");
    await waitForRun(task);

    const entries = parentEntries();
    const refusals = [0, 1].map((i) => entries.find((e) => e.message?.role === "toolResult" && e.message.toolCallId === callId("forbidden", i)));
    for (const refusal of refusals) assert.equal(refusal?.message.isError, true, JSON.stringify(refusal));
    assert.match(textOf(refusals[0].message), /Director mode: bash is not available/);
    assert.equal(existsSync(file("forbidden.txt")), false);
    assert.ok(provider.stepTools.get("forbidden")!.includes("bash"), "bash was offered");

    // Nothing but the result came before the call.
    const call = entries.findIndex((e) => e.message?.role === "assistant" && JSON.stringify(e.message).includes(callId("forbidden", 0)));
    const before = entries.slice(0, call).findLast((e) => e.type === "custom_message" || ["user", "assistant"].includes(e.message?.role));
    assert.equal(before.customType, "subagent_result");
    assert.equal(before.details.taskId, task);
    await director({ action: "verify", id: task, runId: attempt(task).runId, text: "trigger.txt exists" });
  });

  stage("switching off leaves every running worker alone and starts nothing more", async () => {
    await send("/heswiredin off");
    const toolsBefore = await activeTools();
    const worker = (name: string, taskId = "") => provider.workers.push({
      marker: `job-${name}`, taskId, paths: [`${name}.txt`],
      command: `echo $$ > started-${name}; ${waitForShell(`release-${name}`, 90)}; echo done > ${name}.txt`,
    });
    for (const name of ["plain", "leaver", "adhoc"]) {
      if (name === "leaver") {
        provider.workers.push({ marker: "job-leaver", taskId: "", ask: QUESTION, command: "", paths: [] });
      } else worker(name);
    }
    const started = (name: string) => waitFor(() => existsSync(file(`started-${name}`)), WAIT, `${name} to start`);
    const spawn = async (name: string) => {
      const { results } = await step({ name: "subagent", args: { name, agent: AGENT, task: `job-${name}` } });
      assert.equal(results[0].isError, false, results[0].text);
    };

    await spawn("plain");
    await started("plain");
    await spawn("leaver");
    await asking("leaver");

    await send("/heswiredin");
    await send("/heswiredin limit 4");
    const [late, held] = await createTasks(
      { title: "job-late", checks: ["late.txt exists"], files: ["late.txt"] },
      { title: "job-held", checks: ["held.txt exists"], files: ["held.txt"] },
    );
    await director({ action: "update", id: held, depends: [late] });
    worker("late", late);
    worker("held", held);
    await spawn("adhoc");
    await started("adhoc");
    await director(
      { action: "assign", id: late, owner: "late", agent: AGENT },
      { action: "queue", id: held, owner: "held", agent: AGENT },
    );
    await started("late");

    await send("/heswiredin off");
    assert.deepEqual([...(await activeTools())].sort(), [...toolsBefore].sort());
    await sleep(2000);
    for (const name of ["plain", "adhoc", "late"]) {
      process.kill(Number(content(`started-${name}`)), 0); // throws once its command is gone
      assert.equal(results(name).length, 0, `${name} still works`);
    }
    assert.equal(attempt(late).status, "running");

    // Late results of the director's own workers are recorded, but don't wake the agent.
    const parentRequests = () => provider.requests.filter((r) => r.model === "parent").length;
    const requests = parentRequests();
    writeFileSync(file("release-late"), "");
    writeFileSync(file("release-adhoc"), "");
    await waitForRun(late);
    await waitFor(() => results("adhoc").length > 0, WAIT, "adhoc's result");
    await sleep(2000);
    assert.equal(results("adhoc")[0].details.status, "completed");
    assert.equal(parentRequests(), requests, "no turn was started");
    assert.equal(attempt(late).status, "awaiting review");
    assert.equal(existsSync(file("started-held")), false, "queued work waits");

    // Ordinary workers behave as ever, including one that quits with its question open.
    writeFileSync(file("release-plain"), "");
    await waitFor(() => results("plain").length > 0 && parentRequests() > requests, WAIT, "plain's result to start a turn");
    assert.equal(results("plain")[0].details.status, "completed");
    await session.waitIdle();
    await quit("leaver");
    await waitFor(() => results("leaver").length > 0, WAIT, "leaver's result");
    assertUnanswered(results("leaver")[0]);
    await session.waitIdle();

    // Back on, the late result is reviewed as usual and releases the queue.
    await send("/heswiredin");
    await director({ action: "verify", id: late, runId: attempt(late).runId, text: "late.txt exists" });
    await started("held");
    writeFileSync(file("release-held"), "");
    await waitForRun(held);
    for (const name of ["plain", "leaver", "adhoc", "late", "held"]) assert.equal(results(name).length, 1, `${name} reported once`);
  });
});
