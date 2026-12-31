/**
 * A worker waits for the answer to its question while its own subagent
 * finishes: real nested pi workers in Rex and a scripted local provider. The
 * child's result starts a turn in the worker, but it answers nothing.
 *
 *   node --test test/integration/pending-question.test.ts   (from a Rex terminal)
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pasteAndSubmit } from "../../pi-extension/subagents/rex.ts";
import { CommsLab, type LabReply } from "./fixtures/comms-lab.ts";
import { rexAvailable, sleep } from "./harness.ts";

describe("a pending question and the worker's own subagents", { skip: !rexAvailable(), timeout: 180_000 }, () => {
  const lab = new CommsLab();
  before(async () => {
    await lab.start();
    writeFileSync(join(lab.env.dir, ".pi", "agents", "asking-lead.md"), [
      "---", "name: asking-lead", "description: lab worker", "model: scripted/worker",
      "tools: read, bash", "subagent_agents: lab-auto", "auto-exit: true", "---", "", "Lab worker.",
    ].join("\n"));
  });
  after(() => lab.stop());

  /** A worker that starts a child, asks, and has since read the child's result. Returns its question's marker file. */
  async function askingAfterChildResult(name: string): Promise<string> {
    const release = join(lab.env.dir, `go-${name}`);
    lab.provider.script(`KID-OF-${name}.`, (_r, turn): LabReply =>
      turn === 0 ? { bash: `for i in $(seq 300); do [ -f '${release}' ] && break; sleep .1; done` } : { text: `KID-RESULT-${name}` });
    lab.provider.script(`ASKING-${name}.`, (r, turn): LabReply =>
      turn === 0 ? { call: { name: "subagent", args: { agent: "lab-auto", name: `${name}-kid`, task: `KID-OF-${name}.` } } }
        : turn === 1 ? { call: { name: "ask_question", args: { question: "Which database?" } } }
          : { text: r.text.includes("SQLite") ? "Using SQLite." : "All done." });
    await lab.tool("subagent", { name, agent: "asking-lead", task: `ASKING-${name}.` });
    const marker = `${lab.running(name).sessionFile}.asking`;
    await lab.until(() => existsSync(marker), "the question");
    await lab.waitPhase(name, "waiting");
    await sleep(500);
    const asked = readFileSync(marker, "utf8");

    writeFileSync(release, "");
    await lab.until(() => lab.provider.requests.some((r) => r.text.includes(`ASKING-${name}.`) && r.text.includes(`KID-RESULT-${name}`)), "the turn its child's result starts");
    await sleep(3000); // it would have exited by now
    assert.equal(lab.results(name).length, 0, "still waiting for the answer");
    assert.equal(readFileSync(marker, "utf8"), asked, "the same question is still open");
    assert.equal(lab.activity(name).phase, "waiting");
    return marker;
  }

  const questions = (name: string) => lab.sent.filter((s) => s.message.customType === "subagent_question" && s.message.details.name === name);

  for (const [name, answer] of [
    ["steered", () => lab.message("steered", "SQLite")],
    ["typed", () => pasteAndSubmit(lab.running("typed").blockId, "SQLite")],
  ] as const) {
    it(`the child's result leaves it open; an answer ${name === "typed" ? "typed in the pane" : "from the parent"} ends it`, async () => {
      const marker = await askingAfterChildResult(name);
      await answer();
      const { message } = await lab.waitResult(name);
      assert.equal(message.details.status, "completed");
      assert.match(message.content, /Using SQLite/);
      assert.ok(!existsSync(marker));
      assert.equal(questions(name).length, 1);
    });
  }

  it("quitting after the child's result, without an answer, is a failure", async () => {
    await askingAfterChildResult("quitter");
    await pasteAndSubmit(lab.running("quitter").blockId, "/quit");
    const { message } = await lab.waitResult("quitter");
    assert.equal(message.details.status, "failed");
    assert.match(message.content, /unanswered question: Which database\?/);
  });
});
