/**
 * Messages to running subagents, end to end (#8): real pi workers in real Rex
 * panes and a scripted local provider. The parent is this process (see
 * comms-lab.ts), so failures can be injected at exact moments: workers are
 * frozen and killed, and the parent goes away in the middle of a call.
 *
 *   node --test test/integration/messaging.test.ts   (from a Rex terminal)
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { INBOX_ENTRY, listInbox, postMessage } from "../../pi-extension/subagents/inbox.ts";
import { CommsLab, type LabReply } from "./fixtures/comms-lab.ts";
import { api, rexAvailable, sleep } from "./harness.ts";

const ROOT = join(import.meta.dirname, "../..");

describe("messages to running subagents", { skip: !rexAvailable(), timeout: 300_000 }, () => {
  const lab = new CommsLab();
  before(() => lab.start());
  after(() => lab.stop());

  const file = (name: string) => join(lab.env.dir, name);
  const waitFor = (name: string) => `for i in $(seq 300); do [ -f ${name} ] && break; sleep .1; done; echo released`;
  /** A worker whose first turn runs a tool until `release()`; later turns only reply. */
  async function busy(name: string, agent: "lab-auto" | "lab-stay" = "lab-auto") {
    const marker = `BUSY-${name}.`;
    lab.provider.script(marker, (_r, turn): LabReply => (turn === 0 ? { bash: waitFor(`go-${name}`) } : { text: `${name} replied` }));
    await lab.spawn(name, agent, marker);
    await lab.until(() => lab.activity(name)?.toolActive, `${name} to run its tool`);
    return { release: () => writeFileSync(file(`go-${name}`), "") };
  }
  async function idle(name: string) {
    await lab.spawn(name, "lab-stay", `IDLE-${name}.`);
    await lab.waitPhase(name, "waiting");
    await sleep(300);
  }
  /** Copies of `text` in the worker's transcript, as messages from the parent. */
  const copies = (name: string, text: string) =>
    lab.transcript(name).split("\n").filter((l) => l.includes(INBOX_ENTRY) && l.includes(text)).length;
  const notes = (name: string) =>
    lab.sent.filter((s) => s.message.customType === "subagent_status" && s.message.content.includes(`"${name}" ended, and`)).map((s) => s.message);
  const signal = (name: string, sig: string) => process.kill(lab.pi(name), sig);
  const type = (name: string, text: string) => {
    const block = lab.running(name).blockId;
    api(block, "block.event", { block_id: block, event: { type: "paste", payload: { text } } });
  };
  /** Enter text in a worker's pane, as its user would. */
  const submit = async (name: string, text: string) => {
    type(name, text);
    await sleep(300);
    const block = lab.running(name).blockId;
    execFileSync("rex", ["send-key", "-s", block, "-b", block, "enter"]);
  };
  const accepted = (r: { text: string; details: any }) => assert.match(r.details?.delivery ?? r.text, /^(accepted|read)$/, r.text);

  it("three busy workers each accept their own message, long before they are done", async () => {
    const names = ["ann", "bob", "cy"];
    const workers = await Promise.all(names.map((n) => busy(n)));
    const replies = await Promise.all(names.map((n) => lab.message(n, `ONLY-FOR-${n}`)));
    for (const [i, name] of names.entries()) {
      assert.equal(replies[i].details.delivery, "accepted");
      assert.match(replies[i].text, /accepted by.*next turn boundary.*not that it acted on it/);
      assert.equal(copies(name, "ONLY-FOR"), 0, "accepted, not read");
      assert.equal(lab.results(name).length, 0, "accepted, not finished");
      assert.match((await lab.tool("subagent_status", { name })).text, /1 message accepted but not read yet/);
    }
    for (const w of workers) w.release();
    for (const name of names) {
      await lab.waitResult(name);
      for (const other of names) assert.equal(copies(name, `ONLY-FOR-${other}`), other === name ? 1 : 0, `${other}'s message in ${name}`);
      assert.deepEqual(notes(name), []);
    }
  });

  it("several messages arrive in order, in the turn after the tool call", async () => {
    const { release } = await busy("order");
    await Promise.all(["M-1", "M-2", "M-3"].map((m) => lab.message("order", m)));
    release();
    await lab.waitResult("order");
    const next = lab.provider.seen("BUSY-order.")[1];
    assert.match(next.text, /M-1[\s\S]*M-2[\s\S]*M-3/);
  });

  it("a frozen worker: clear failure, nothing read after it thaws, and a repeat arrives once", async () => {
    await idle("frozen");
    signal("frozen", "SIGSTOP");
    const lost = await lab.message("frozen", "FROZEN-1");
    assert.match(lost.details.error, /NOT delivered.*did not accept it in time.*withdrawn/);
    signal("frozen", "SIGCONT");
    await sleep(2500);
    assert.equal(lab.provider.seen("FROZEN-1").length, 0);

    accepted(await lab.message("frozen", "FROZEN-1"));
    await lab.until(() => copies("frozen", "FROZEN-1"), "the repeated message");
    await sleep(1500);
    assert.equal(copies("frozen", "FROZEN-1"), 1);
  });

  it("the parent dies during a call and restarts: the repeated call finds the message, sent once", async () => {
    const { release } = await busy("orphan");
    await lab.cutOff("subagent_message", { name: "orphan", message: "ORPHAN-1" });
    await sleep(500);
    await lab.load("startup");
    const retry = await lab.message("orphan", "ORPHAN-1");
    accepted(retry);
    assert.match(retry.text, /already sent this message; it was NOT sent again/);
    release();
    await lab.waitResult("orphan");
    assert.equal(copies("orphan", "ORPHAN-1"), 1);
  });

  it("the parent reloads while workers are active: messages and results still arrive", async () => {
    const { release } = await busy("reload");
    accepted(await lab.message("reload", "BEFORE-RELOAD"));
    await lab.unload("reload");
    await lab.load("reload");
    accepted(await lab.message("reload", "AFTER-RELOAD"));
    release();
    await lab.waitResult("reload");
    assert.deepEqual([copies("reload", "BEFORE-RELOAD"), copies("reload", "AFTER-RELOAD")], [1, 1]);
  });

  it("the parent dies during a call and the worker finishes meanwhile: repeating it resumes nothing", async () => {
    const { release } = await busy("gone");
    await lab.cutOff("subagent_message", { name: "gone", message: "GONE-1" });
    release();
    await lab.until(() => copies("gone", "GONE-1"), "the message to be read");
    await sleep(1500);
    await lab.load("startup");
    await lab.waitResult("gone");
    const retry = await lab.message("gone", "GONE-1");
    assert.match(retry.text, /an earlier run of it read it and has ended since. It was NOT sent again/);
    await sleep(1000);
    assert.equal(lab.running("gone"), undefined);
    assert.equal((await lab.message("gone", "GONE-1")).details.status, "started", "asked again on purpose");
    await lab.waitResult("gone", 2);

    // The same for a call that resumes it: while the new run works, and after it has ended.
    lab.provider.script("GONE-2", (_r, turn) => (turn === 0 ? { bash: waitFor("go-gone2") } : { text: "ok" }));
    void lab.tools.get("subagent_message").execute("c", { name: "gone", message: "GONE-2" }, undefined, undefined, lab.ctx);
    await lab.until(() => lab.activity("gone")?.toolActive, "the resumed run");
    await lab.unload();
    await lab.load("startup");
    assert.match((await lab.message("gone", "GONE-2")).text, /resumed with this very message.*NOT sent again/);
    writeFileSync(file("go-gone2"), "");
    await lab.waitResult("gone", 3);
    assert.equal(new Set(lab.provider.seen("GONE-2").flatMap((r) => r.messages.filter((m) => JSON.stringify(m).includes("GONE-2")).map((m) => JSON.stringify(m)))).size, 1);
  });

  it("the parent is killed before it learns that a message was read: repeating it while a later run is live sends nothing", async () => {
    const { release } = await busy("crossed");
    const { inbox } = lab.running("crossed");
    await lab.crashDuring("subagent_message", { name: "crossed", message: "CROSSED-1" }, () => listInbox(inbox).some((m) => m.state === "accepted"));
    release();
    await lab.until(() => copies("crossed", "CROSSED-1"), "run A to read the message");
    await sleep(1500);
    await lab.load("startup");
    await lab.waitResult("crossed");

    lab.provider.script("CROSSED-NEXT", (_r, turn) => (turn === 0 ? { bash: waitFor("go-crossed2") } : { text: "ok" }));
    assert.equal((await lab.message("crossed", "CROSSED-NEXT")).details.status, "started");
    await lab.until(() => lab.activity("crossed")?.toolActive, "run B to work");
    const now = lab.running("crossed");
    assert.notEqual(now.inbox, inbox);

    const retry = await lab.message("crossed", "CROSSED-1");
    const sent = listInbox(now.inbox).length;
    // Once told, the same text is a new instruction.
    const again = sent ? undefined : await lab.message("crossed", "CROSSED-1");
    writeFileSync(file("go-crossed2"), "");
    await lab.waitResult("crossed", 2);
    assert.equal(sent, 0, `run B was sent it again: ${retry.text}`);
    assert.match(retry.text, /earlier run.*NOT sent again/);
    accepted(again!);
    assert.equal(copies("crossed", "CROSSED-1"), 2, "once for run A, once on purpose");
  });

  it("the launch script looks dead (simulated) but pi lives: messages still reach it", async () => {
    await idle("orphaned");
    const { pidFile } = lab.running("orphaned");
    const pi = lab.pi("orphaned");
    // Really killing the script would make Rex close the pane, so only its PID record points to a dead process.
    writeFileSync(`${pidFile}.saved`, readFileSync(pidFile));
    writeFileSync(pidFile, "999999");
    accepted(await lab.message("orphaned", "ORPHANED-1"));
    await lab.until(() => copies("orphaned", "ORPHANED-1"), "the message");
    writeFileSync(pidFile, readFileSync(`${pidFile}.saved`));
    process.kill(pi, "SIGTERM");
    await lab.waitResult("orphaned");
    assert.deepEqual(notes("orphaned"), []);
  });

  it("a worker killed before reading: the parent is told, and resuming with the message delivers it once", async () => {
    await busy("killed");
    accepted(await lab.message("killed", "KILLED-1"));
    signal("killed", "SIGKILL");
    await lab.waitResult("killed");
    assert.match(notes("killed")[0].content, /"KILLED-1": not delivered/);
    assert.equal(copies("killed", "KILLED-1"), 0);

    assert.equal((await lab.message("killed", "KILLED-1")).details.status, "started");
    await lab.waitResult("killed", 2);
    const user = lab.provider.requests.at(-1)!.messages.filter((m) => JSON.stringify(m).includes("KILLED-1"));
    assert.equal(user.length, 1);
  });

  it("a transcript cut off mid-write: reported as uncertain, never replayed", async () => {
    await busy("torn");
    accepted(await lab.message("torn", "TORN-1"));
    const { sessionFile } = lab.running("torn");
    signal("torn", "SIGKILL");
    appendFileSync(sessionFile, `{"type":"custom_message","customType":"${INBOX_ENTRY}","content":"TORN`);
    await lab.waitResult("torn");
    assert.match(notes("torn")[0].content, /"TORN-1": delivery uncertain, check before repeating/);
    await sleep(1000);
    assert.equal(lab.provider.seen("TORN-1").length, 0);
  });

  it("a replaced run: nothing meant for the old process reaches the new one, and no pane is typed into", async () => {
    await busy("stale");
    const old = { ...lab.running("stale") };
    signal("stale", "SIGKILL");
    await lab.waitResult("stale");
    lab.provider.script("STALE-RESUME", (_r, turn) => (turn === 0 ? { bash: waitFor("go-stale2") } : { text: "ok" }));
    await lab.message("stale", "STALE-RESUME");
    const now = await lab.until(() => lab.running("stale"), "the resumed run");
    await lab.until(() => lab.activity("stale")?.toolActive, "its tool");
    assert.notEqual(now.id, old.id);

    assert.match((await lab.mod.__test__.steerSubagent({ ...old, registryDir: lab.artifacts }, "STALE-1")).error, /that run is over/);
    // Even in the new run's inbox, the old address is refused by the process itself.
    const address = { run: old.id, parent: lab.sessionId, session: now.sessionFile, task: null, workspace: null };
    const misdirected = await postMessage(now.inbox, address, "STALE-2", { alive: () => true, sessionFile: now.sessionFile });
    assert.deepEqual([misdirected.state, misdirected.reason], ["failed", "identity"]);
    writeFileSync(file("go-stale2"), "");
    await lab.waitResult("stale", 2);
    assert.equal(lab.provider.seen("STALE-1").length + lab.provider.seen("STALE-2").length, 0);
    assert.ok(!lab.screen("stale").includes("STALE-1"));
  });

  it("text the user is typing stays unsent, and what they do send still works", async () => {
    await idle("draft");
    type("draft", "my unsent draft");
    await sleep(300);
    accepted(await lab.message("draft", "!touch pwned"));
    const request = await lab.until(() => lab.provider.seen("!touch pwned")[0], "the message");
    assert.ok(!request.text.includes("my unsent draft"));
    assert.ok(!existsSync(file("pwned")), "a message is text, not a command");
    await lab.waitPhase("draft", "waiting");
    execFileSync("rex", ["send-key", "-s", lab.running("draft").blockId, "-b", lab.running("draft").blockId, "enter"]);
    await lab.until(() => lab.provider.seen("my unsent draft")[0], "the user's own message");
  });

  it("a question is answered once: a late picker answer is refused", async () => {
    lab.provider.script("ASKER.", (r, turn) =>
      turn === 0 ? { call: { name: "ask_question", args: { question: "Which database?" } } } : { text: `got it` });
    await lab.spawn("asker", "lab-auto", "ASKER.");
    await lab.until(() => lab.sent.some((s) => s.message.customType === "subagent_question"), "the question");
    await lab.waitPhase("asker", "waiting");
    const running = lab.mod.__test__.runningSubagents.get(lab.running("asker").id);
    const { id } = JSON.parse(readFileSync(`${running.sessionFile}.asking`, "utf8"));
    accepted(await lab.message("asker", "SQLite"));
    const late = await lab.mod.__test__.steerSubagent(running, "Redis", { answer: id });
    assert.match(late.error, /already answered|finished|ended|over/);
    await lab.waitResult("asker");
    assert.equal(lab.provider.seen("Redis").length, 0);
    assert.equal(copies("asker", "SQLite"), 1);
  });

  it("interrupting a hung tool keeps earlier messages, and the new one follows them", async () => {
    await busy("hung");
    accepted(await lab.message("hung", "HUNG-EARLIER"));
    const r = await lab.tool("subagent_interrupt", { name: "hung", message: "HUNG-NEW" });
    assert.equal(r.details.status, "interrupted", r.text);
    assert.equal(r.details.messageDelivered, true);
    await lab.waitResult("hung");
    assert.match(lab.provider.seen("HUNG-NEW")[0].text, /HUNG-EARLIER[\s\S]*HUNG-NEW/);
    assert.deepEqual([copies("hung", "HUNG-EARLIER"), copies("hung", "HUNG-NEW")], [1, 1]);
  });

  it("an interrupted worker stays parked with its messages until the next one", async () => {
    await busy("parked");
    accepted(await lab.message("parked", "PARKED-1"));
    assert.equal((await lab.tool("subagent_interrupt", { name: "parked" })).details.status, "interrupted");
    await sleep(2000);
    assert.equal(lab.provider.seen("PARKED-1").length, 0);
    assert.equal(lab.results("parked").length, 0);
    accepted(await lab.message("parked", "PARKED-2"));
    await lab.waitResult("parked");
    assert.match(lab.provider.seen("PARKED-2")[0].text, /PARKED-1[\s\S]*PARKED-2/);
  });

  it("a stopped worker stays stopped when it is reloaded in its pane, with its messages", async () => {
    await busy("reloaded", "lab-stay");
    accepted(await lab.message("reloaded", "RELOADED-1"));
    assert.equal((await lab.tool("subagent_interrupt", { name: "reloaded" })).details.status, "interrupted");
    await sleep(500);
    const block = lab.running("reloaded").blockId;
    type("reloaded", "/reload");
    await sleep(300);
    execFileSync("rex", ["send-key", "-s", block, "-b", block, "enter"]);
    await sleep(3000);
    assert.equal(lab.provider.seen("RELOADED-1").length, 0);
    accepted(await lab.message("reloaded", "RELOADED-2"));
    const request = await lab.until(() => lab.provider.seen("RELOADED-2")[0], "both messages");
    assert.match(request.text, /RELOADED-1[\s\S]*RELOADED-2/);
  });

  it("an interrupt never stops another conversation the user opened in the pane", async () => {
    await busy("moved", "lab-stay");
    await submit("moved", "/new");
    await lab.until(() => !lab.activity("moved")?.toolActive, "the worker's own turn to end");
    await sleep(2000);
    lab.provider.script("MOVED-OWN-CHAT", (_r, turn) => (turn === 0 ? { bash: waitFor("go-moved-own") } : { text: "ok" }));
    await submit("moved", "MOVED-OWN-CHAT");
    // The other conversation reports through the same activity file: only its content tells them apart.
    await lab.until(() => lab.provider.seen("MOVED-OWN-CHAT").length === 1 && lab.activity("moved")?.toolActive, "the user's own turn to run its tool");

    const results = [
      await lab.tool("subagent_interrupt", { name: "moved" }),
      await lab.tool("subagent_interrupt", { name: "moved", message: "MOVED-NEW-PLAN" }),
    ];
    await sleep(1000);
    const working = lab.activity("moved")?.toolActive;
    writeFileSync(file("go-moved-own"), "");
    assert.equal(working, true, `the user's own turn was stopped: ${results[0].text}`);
    const next = await lab.until(() => lab.provider.seen("MOVED-OWN-CHAT")[1], "the user's own turn to go on");
    assert.match(JSON.stringify(next.messages), /released/, "its tool ran to the end");
    for (const r of results) {
      assert.equal(r.details.status, "other-conversation", r.text);
      assert.equal(r.details.messageDelivered, false);
      assert.match(r.details.error, /different conversation.*Nothing was stopped/s);
    }
    assert.equal(lab.provider.seen("MOVED-NEW-PLAN").length, 0);
  });

  it("an interrupt a frozen worker did not take is withdrawn: it stops nothing once the worker thaws", async () => {
    const { release } = await busy("iced");
    signal("iced", "SIGSTOP");
    const r = await lab.tool("subagent_interrupt", { name: "iced", message: "ICED-NEW" });
    signal("iced", "SIGCONT");
    assert.equal(r.details.status, "not-taken", r.text);
    assert.match(r.details.error, /withdrawn.*Nothing was stopped/s);
    await sleep(2500);
    assert.equal(lab.activity("iced")?.toolActive, true, "still working");
    release();
    await lab.waitResult("iced");
    assert.equal(lab.provider.seen("ICED-NEW").length, 0);
  });

  it("a hung tool in a turn its own subagent's result started can be stopped, and the worker's question stays open", async () => {
    writeFileSync(join(lab.env.dir, ".pi", "agents", "asking-lead.md"), [
      "---", "name: asking-lead", "description: lab worker", "model: scripted/worker",
      "tools: read, bash", "subagent_agents: lab-auto", "auto-exit: true", "---", "", "Lab worker.",
    ].join("\n"));
    lab.provider.script("KID-OF-TORN-LEAD.", (_r, turn): LabReply => (turn === 0 ? { bash: waitFor("go-lead-kid") } : { text: "KID-DONE" }));
    lab.provider.script("ASKING-LEAD.", (r, turn): LabReply =>
      turn === 0 ? { call: { name: "subagent", args: { agent: "lab-auto", name: "lead-kid", task: "KID-OF-TORN-LEAD." } } }
        : turn === 1 ? { call: { name: "ask_question", args: { question: "Which database?" } } }
          : r.text.includes("SQLite") ? { text: "Using SQLite." }
            : r.text.includes("KID-DONE") ? { bash: waitFor("never") } : { text: "Waiting." });
    await lab.tool("subagent", { name: "asklead", agent: "asking-lead", task: "ASKING-LEAD." });
    const marker = `${lab.running("asklead").sessionFile}.asking`;
    await lab.until(() => existsSync(marker), "the question");
    await lab.waitPhase("asklead", "waiting");
    await sleep(500);
    const asked = readFileSync(marker, "utf8");
    const parked = await lab.tool("subagent_interrupt", { name: "asklead", message: "NOT-AN-ANSWER" });
    assert.equal(parked.details.status, "asking", parked.text);

    writeFileSync(file("go-lead-kid"), "");
    await lab.until(() => lab.activity("asklead")?.toolActive, "the tool in the turn the child's result started");
    const r = await lab.tool("subagent_interrupt", { name: "asklead", message: "NOT-AN-ANSWER" });
    assert.equal(r.details.status, "interrupted", r.text);
    assert.equal(r.details.messageDelivered, false);
    await sleep(1500);
    assert.equal(lab.activity("asklead").phase, "waiting");
    assert.equal(readFileSync(marker, "utf8"), asked, "the same question is still open");
    assert.equal(lab.results("asklead").length, 0);
    assert.equal(lab.provider.seen("NOT-AN-ANSWER").length, 0);

    accepted(await lab.message("asklead", "SQLite"));
    assert.match((await lab.waitResult("asklead")).message.content, /Using SQLite/);
    assert.ok(!existsSync(marker));
  });

  it("a message during compaction waits for it", async () => {
    lab.provider.script("COMPACT-ME", async (r) => {
      if (JSON.stringify(r.messages).includes("summar")) await sleep(2500);
      return { text: "word ".repeat(200) };
    });
    await lab.spawn("compact", "lab-stay", `COMPACT-ME ${"early ".repeat(2000)}`);
    await lab.waitPhase("compact", "waiting");
    accepted(await lab.message("compact", `again ${"filler ".repeat(30_000)}`));
    await lab.until(() => copies("compact", "again"), "a second turn");
    await lab.waitPhase("compact", "waiting");
    await sleep(1000);
    const before = lab.provider.requests.length;
    type("compact", "/compact");
    await sleep(300);
    execFileSync("rex", ["send-key", "-s", lab.running("compact").blockId, "-b", lab.running("compact").blockId, "enter"]);
    await lab.until(() => lab.provider.requests.length > before, `the summary request\n${lab.screen("compact").slice(-600)}`);
    accepted(await lab.message("compact", "DURING-COMPACTION"));
    await lab.until(() => lab.provider.seen("DURING-COMPACTION")[0], "the message after compaction");
    const lines = lab.transcript("compact").split("\n");
    assert.ok(lines.findIndex((l) => l.includes('"type":"compaction"')) < lines.findIndex((l) => l.includes("DURING-COMPACTION")));
    assert.equal(copies("compact", "DURING-COMPACTION"), 1);
  });

  it("a nested worker messages its own subagent the same way", async () => {
    lab.provider.script("LEAD.", (_r, turn): LabReply =>
      turn === 0 ? { call: { name: "subagent", args: { agent: "lab-stay", name: "kid", task: "KID-TASK" } } }
        : turn === 1 ? { bash: "sleep 2" }
          : turn === 2 ? { call: { name: "subagent_message", args: { name: "kid", message: "TO-THE-KID" } } }
            : { text: "ok" });
    await lab.spawn("lead", "lab-lead", "LEAD.");
    const request = await lab.until(() => lab.provider.requests.find((r) => r.text.includes("KID-TASK") && r.text.includes("TO-THE-KID") && !r.text.includes("LEAD.")), "the nested message");
    assert.ok(request);
    await lab.until(() => lab.transcript("lead").includes('"delivery":"accepted"') || lab.transcript("lead").includes('"delivery":"read"'), "its acknowledgement");
  });

  it("a worker launched by the previous version is not typed to: its pane may show another conversation", async () => {
    const previous = file("previous");
    mkdirSync(previous);
    execFileSync("/bin/sh", ["-c", `git archive d66583d | tar -x -C "$0"`, previous], { cwd: ROOT });
    symlinkSync(join(ROOT, "node_modules"), join(previous, "node_modules"));
    await lab.unload();
    await lab.load("startup", previous);
    await idle("veteran");
    assert.equal(lab.running("veteran").inbox, undefined);
    await lab.unload("reload");
    await lab.load("reload", ROOT);
    // The user moves the pane to another conversation, and works there. Its activity file looks as before.
    await submit("veteran", "/new");
    await sleep(2000);
    await submit("veteran", "THE-USERS-OWN-CHAT");
    await lab.until(() => lab.provider.seen("THE-USERS-OWN-CHAT")[0], "the other conversation");
    await lab.waitPhase("veteran", "waiting");
    assert.ok(!lab.transcript("veteran").includes("THE-USERS-OWN-CHAT"));
    await sleep(500);

    const r = await lab.message("veteran", "FOR-THE-VETERAN");
    await sleep(1500);
    assert.deepEqual(lab.provider.seen("FOR-THE-VETERAN").map((q) => q.text), [], r.text);
    assert.match(r.details.error, /Nothing was sent.*which conversation.*in its pane/s);
    assert.ok(!lab.screen("veteran").includes("FOR-THE-VETERAN"));
    signal("veteran", "SIGKILL");
    await lab.waitResult("veteran");
    // The alternative the refusal names: its own conversation, in a new run with an inbox.
    assert.equal((await lab.message("veteran", "RESUMED-VETERAN")).details.status, "started");
    const resumed = await lab.until(() => lab.provider.seen("RESUMED-VETERAN")[0], "the resumed run");
    assert.match(resumed.text, /IDLE-veteran\./);
    assert.ok(!resumed.text.includes("THE-USERS-OWN-CHAT"));
    assert.ok(lab.running("veteran").inbox);
  });

  it("workers killed at random moments: what the parent is told always matches the transcript", async (t) => {
    const outcomes: Record<string, number> = {};
    for (let round = 0; round < 6; round++) {
      const names = Array.from({ length: 4 }, (_, i) => `chaos${round}x${i}`);
      for (const name of names) {
        // Short tools, so turn boundaries come about every 100 ms; the last reply lets the worker exit.
        lab.provider.script(`CHAOS-${name}.`, (_r, turn) => (turn < 8 ? { bash: "sleep .05" } : { text: "done" }));
        await lab.spawn(name, "lab-auto", `CHAOS-${name}.`);
      }
      await Promise.all(names.map(async (name) => {
        await lab.until(() => lab.activity(name)?.phase === "active", `${name} to work`);
        const { sessionFile } = lab.running(name);
        const pi = lab.pi(name);
        const kill = setTimeout(() => { try { process.kill(pi, "SIGKILL"); } catch {} }, Math.random() * 900);
        await sleep(Math.random() * 600);
        const text = `CHAOS-MESSAGE-${name}.`;
        const reply = await lab.message(name, text);
        await lab.waitResult(name);
        clearTimeout(kill);
        if (reply.details?.status === "started") return void (outcomes.resumed = (outcomes.resumed ?? 0) + 1); // it had ended before the call
        const read = readFileSync(sessionFile, "utf8").split("\n").filter((l) => l.includes(INBOX_ENTRY) && l.includes(text)).length;
        const note = notes(name)[0]?.content ?? "";
        const told = reply.details.error ? "refused" : note.includes("not delivered") ? "accepted, then given back" : note ? "uncertain" : "read";
        outcomes[told] = (outcomes[told] ?? 0) + 1;
        assert.ok(read <= 1, `${name}: ${read} copies`);
        if (told !== "uncertain") assert.equal(read, told === "read" ? 1 : 0, `${name}: told ${told}, ${reply.text}`);
      }));
    }
    t.diagnostic(JSON.stringify(outcomes));
  });

  it("none of this showed the user a warning", () => {
    assert.deepEqual(lab.notices, []);
  });

  it("message files are only readable by this user, and gone with the run", async () => {
    const { release } = await busy("private");
    await lab.message("private", "SECRET");
    const { inbox } = lab.running("private");
    assert.equal(execFileSync("stat", ["-f", "%Lp", inbox], { encoding: "utf8" }).trim(), "700");
    const [m] = listInbox(inbox);
    assert.ok(readFileSync(join(inbox, m.file), "utf8").includes("SECRET"));
    release();
    await lab.waitResult("private");
    assert.ok(!existsSync(inbox));
  });
});
