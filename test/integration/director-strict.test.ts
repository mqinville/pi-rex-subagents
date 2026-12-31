/**
 * Strict verification end to end (#13): a worker claims success for a wrong
 * result, evidence about it is refused, the original worker corrects it, an
 * independent reviewer's own result is tied to the run and revision, and only
 * then does the dependent task start. The policy survives /reload and restart.
 *
 * Both models are scripted, so the test makes no LLM calls.
 *
 *   node --test test/integration/director-strict.test.ts   (from a Rex terminal)
 *
 * The stages build on each other: once one fails, the rest are skipped.
 */
import { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DirectorSession, WAIT } from "./fixtures/director-session.ts";
import { textOf } from "./fixtures/scripted-provider.ts";
import { rexAvailable, sleep, waitFor } from "./harness.ts";

if (!rexAvailable()) {
  console.log("⚠️  Not inside Rex — skipping director strict verification test.");
}

describe("director strict verification", { skip: !rexAvailable(), timeout: 240_000 }, () => {
  const session = new DirectorSession();
  const { provider, stage, file, probe, send, director, assertRefused, createTasks, waitForRun } = session;
  const CHECK = "add.sh 1 1 prints 2";
  let task: string, dependent: string;
  let stale: string;

  const git = (...args: string[]) => execFileSync("git", ["-C", session.env.dir, ...args], { stdio: "ignore" });
  before(() => session.start({}, () => {
    git("init", "-q", "-b", "main");
    // What the harness writes into the project is not part of it.
    appendFileSync(file(join(".git", "info", "exclude")), "/.pi/\n/parent.*\n/probe.jsonl\n");
    writeFileSync(file("add.sh"), "exit 1\n");
    git("add", "add.sh");
    git("-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-qm", "base");
  }));
  after(() => session.stop());

  function board(): any {
    const root = join(session.agentDir, "sessions");
    const path = readdirSync(root, { recursive: true, encoding: "utf8" }).find((f) => f.endsWith("director-tasks.json"))!;
    return JSON.parse(readFileSync(join(root, path), "utf8"));
  }
  const attempts = (id: string): any[] => board().tasks.find((t: any) => t.id === id).attempts;
  const verify = (revision: string, result: string, observed: string) => ({
    action: "verify", id: task, runId: attempts(task).at(-1).runId, text: "checked", revision,
    observations: [{ check: CHECK, result, observed }],
  });
  async function review(): Promise<string> {
    const [text] = await director({ action: "review", id: task });
    const revision = text.match(/^revision: (shared-[0-9a-f]{64})$/m)?.[1];
    assert.ok(revision, text);
    return revision;
  }

  stage("only the user's command switches it on, and the director is told", async () => {
    await send("/heswiredin");
    await send("/heswiredin strict review");
    await waitFor(() => probe("notify").some((e) => /strict verification \+ review/.test(e.message)), WAIT, "the policy");
    await assertRefused({ action: "strict", id: "T1", text: "off" }, /Unknown director action/);
    assert.equal(board().policy.verification, "review");
    const request = provider.requests.findLast((r) => r.model === "parent")!;
    assert.match(request.messages.map(textOf).join("\n"), /The user requires strict verification/);
  });

  stage("a wrong result that its worker calls done is not accepted", async () => {
    [task] = await createTasks({ title: "job-add", checks: [CHECK], files: ["add.sh"] });
    [dependent] = await createTasks({ title: "job-use", checks: ["runs"], files: ["use.txt"], depends: [task] });
    provider.workers.push(
      {
        marker: "Independent review of", taskId: "", paths: [], command: "sh add.sh 1 1",
        reply: (output) => {
          const runId = attempts(task).at(-1).runId;
          const revision = attempts(task).at(-1).snapshot;
          const checks = [{ check: CHECK, result: output.trim() === "2" ? "pass" : "fail", observed: `it printed ${output.trim()}` }];
          return "Reviewed.\n\n```json\n" + JSON.stringify({ taskId: task, runId, revision, checks, blockers: [] }) + "\n```";
        },
      },
      {
        marker: "job-add", taskId: task, paths: ["add.sh"],
        command: "echo 'echo 4' > add.sh; echo 'add.sh 2 2 prints 4: OK'",
        correction: { marker: "FIX-ADD", command: "echo 'echo $(($1 + $2))' > add.sh; sh add.sh 1 1" },
      },
      { marker: "job-use", taskId: dependent, paths: ["use.txt"], command: "sh add.sh 20 3 > use.txt; cat use.txt" },
    );
    await director({ action: "assign", id: task, owner: "adder", agent: "director-worker" });
    await director({ action: "queue", id: dependent, owner: "user", agent: "director-worker" });
    await waitForRun(task);

    await assertRefused({ action: "verify", id: task, runId: attempts(task)[0].runId, text: "looks good" }, /no revision was reviewed[^]*nothing observed/);
    stale = await review();
    await assertRefused(verify(stale, "fail", "sh add.sh 1 1 printed 4"), /printed 4[^]*use correct/);
    await sleep(1000);
    assert.equal(attempts(task)[0].status, "awaiting review");
    assert.equal(attempts(dependent).length, 0, "the dependent task waits");
  });

  stage("after a correction and /reload, old evidence and a missing review are refused", async () => {
    await director({ action: "correct", id: task, text: "FIX-ADD: 1 1 prints 4" });
    await waitForRun(task, 2);
    const starts = probe("start").length;
    await send("/reload");
    await waitFor(() => probe("start")[starts], WAIT, "the parent to reload");
    await sleep(1000);
    assert.equal(board().policy.verification, "review");

    await assertRefused(verify(stale, "pass", "sh add.sh 1 1 printed 2"), /no revision was reviewed/);
    const revision = await review();
    assert.notEqual(revision, stale);
    await assertRefused(verify(stale, "pass", "sh add.sh 1 1 printed 2"), /was reviewed last/);
    await assertRefused(verify(revision, "pass", "sh add.sh 1 1 printed 2"), /no independent review/);
    assert.equal(attempts(dependent).length, 0);
  });

  stage("the reviewer's own result is recorded, and verification then releases the dependent", async () => {
    const [brief] = await director({ action: "reviewer", id: task });
    const { results } = await session.step({ name: "subagent", args: { name: "critic", agent: "director-worker", task: brief } });
    assert.equal(results[0].isError, false, results[0].text);
    const message = await waitFor(
      () => session.parentEntries().find((e) => e.type === "custom_message" && e.details?.name === "critic"), WAIT, "the review");
    assert.match(textOf(message), /Review of T1 recorded for run .*: passes/);
    await session.waitIdle();

    await session.restart();
    assert.equal(board().policy.verification, "review");
    const revision = attempts(task).at(-1).snapshot;
    await director(verify(revision, "pass", "read add.sh; the critic ran it and it printed 2"));
    const attempt = attempts(task).at(-1);
    assert.equal(attempt.status, "verified");
    assert.equal(attempt.strict.revision, revision);
    assert.equal(attempt.reviews[0].by, "critic");

    await waitForRun(dependent);
    assert.equal(readFileSync(file("use.txt"), "utf8"), "23\n");
  });
});
