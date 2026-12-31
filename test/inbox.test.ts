/**
 * The message inbox: protocol, the worker's side against a stand-in for pi, and
 * the parent's steering on top. Failures are injected where one side stops:
 * before accepting, after accepting, and while the transcript is written.
 */
import { after, afterEach, before, describe, it, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createInbox, INBOX_ENTRY, inboxDir, listInbox, lostMessage, MAX_MESSAGE_BYTES, MAX_PENDING, messageState, moveMessage, pendingCount,
  postMessage, processInstance, readMessage, removeInbox, servingProcessAlive, settleInbox, transcriptMessages, withdrawMessage, type InboxAddress, type PostOptions,
} from "../pi-extension/subagents/inbox.ts";
import { InboxWorker } from "../pi-extension/subagents/inbox-worker.ts";
import subagentDoneExtension from "../pi-extension/subagents/subagent-done.ts";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import { createWorkspace, git } from "../pi-extension/subagents/director/worktree.ts";
import { __setRexRunner } from "../pi-extension/subagents/rex.ts";
import { createStatusState } from "../pi-extension/subagents/status.ts";
import { legacyWorker } from "./legacy-worker.ts";

const parentApi = (subagentsModule as any).__test__;
/** An idle worker may have read a message by the time the call returns. */
const taken = (d: { state: string }) => assert.match(d.state, /^(accepted|read)$/);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One run: its inbox, a stand-in for the worker's pi, and the parent's view of it. */
function setup(t: TestContext, over: Partial<InboxAddress> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "inbox-")));
  const dir = join(root, "inbox");
  createInbox(dir);
  const session = join(root, "worker.jsonl");
  writeFileSync(session, `${JSON.stringify({ type: "session", id: "s" })}\n`);
  const me: InboxAddress = { run: "r1", parent: "p1", session, task: null, workspace: null, ...over };

  const entries: any[] = [];
  const persist = (entry: any) => {
    entries.push(entry);
    appendFileSync(session, `${JSON.stringify(entry)}\n`);
  };
  const s = {
    root, dir, me, session, entries, persist,
    idle: true, alive: true as boolean | null, question: undefined as string | undefined, answered: 0, aborted: false, file: session,
    /** Texts pi was given, each with whether it started a turn. */
    sent: [] as Array<{ text: string; turn: boolean }>,
    rejects: false,
    rejected: 0,
    workers: [] as InboxWorker[],
    probe: { alive: () => s.alive, sessionFile: session },
    ctx: {
      isIdle: () => s.idle,
      get signal() { return s.aborted ? AbortSignal.abort() : undefined; },
      ui: { setStatus() {} },
      sessionManager: { getSessionFile: () => s.file, getEntries: () => entries },
    } as any,
    /** Start (or, with "reload", restart) the worker's side. */
    serve(reason = "startup") {
      const worker = new InboxWorker({
        sendMessage(m: any, o: any) {
          s.sent.push({ text: m.content, turn: !!o.triggerTurn });
          if (s.rejects) return;
          persist({ type: "custom_message", ...m });
          if (o.triggerTurn) s.idle = false;
        },
      } as any, dir, me, { question: () => s.question, accepted: () => { s.question = undefined; s.answered++; }, rejected: () => { s.rejected++; } });
      s.workers.push(worker);
      worker.start(s.ctx, reason);
      return worker;
    },
    /** What pi does with the entries a boundary handler returns. */
    boundary(worker: InboxWorker, outcome = "completed") {
      const result = worker.boundary({ outcome, entries: [] });
      for (const entry of result?.entries ?? []) persist(entry);
      return result;
    },
    post: (text: string, opts: PostOptions = {}, to: Partial<InboxAddress> = {}) =>
      postMessage(dir, { ...me, ...to }, text, s.probe, { acceptMs: 3000, startMs: 60, ...opts }),
    state: (id: string) => messageState(dir, id, s.probe),
    texts: () => entries.filter((e) => e.customType === INBOX_ENTRY).map((e) => e.content),
    files: () => listInbox(dir).map((m) => m.state + (m.reason ? `:${m.reason}` : "")),
  };
  t.after(() => {
    for (const w of s.workers) w.shutdown("reload");
    rmSync(root, { recursive: true, force: true });
  });
  return s;
}

/** A worker that finished its first turn and waits. */
function idleWorker(t: TestContext, over?: Partial<InboxAddress>) {
  const s = setup(t, over);
  const worker = s.serve();
  worker.runStarted();
  worker.runEnded();
  worker.settled(false);
  return { s, worker };
}

/** Make it the current run of its id, as launching it does. */
function register<T extends { id: string }>(running: T): T {
  parentApi.runningSubagents.set(running.id, running);
  return running;
}

afterEach(() => parentApi.runningSubagents.clear());

describe("delivery", () => {
  it("is accepted by the worker, then read, as two separate facts", async (t) => {
    const s = setup(t);
    const worker = s.serve();
    worker.runStarted();
    s.idle = false;

    const sent = await s.post("do this");
    assert.equal(sent.state, "accepted");
    assert.deepEqual(s.texts(), [], "accepted is not read");
    assert.equal(s.state(sent.id).state, "accepted");
    assert.deepEqual(pendingCount(s.dir), { queued: 0, accepted: 1 });

    const result = s.boundary(worker);
    assert.equal(result?.continue, true);
    assert.deepEqual(s.texts(), ["do this"]);
    assert.equal(s.entries[0].details.id, sent.id, "the transcript entry is the receipt");
    worker.reconcile();
    assert.deepEqual(s.files(), ["read"]);
    assert.equal(s.state(sent.id).state, "read");
    assert.equal(s.boundary(worker), undefined, "delivered once");
  });

  it("starts a turn when the worker is idle", async (t) => {
    const { s } = idleWorker(t);
    taken(await s.post("wake up"));
    await pause(10);
    assert.deepEqual(s.sent, [{ text: "wake up", turn: true }]);
  });

  it("keeps text literal and private", async (t) => {
    const { s } = idleWorker(t);
    for (const text of ["!rm -rf /", "/quit", "two\nlines \"$HOME\" ✓"]) {
      s.idle = true;
      await s.post(text);
      await pause(10);
      assert.equal(s.texts().at(-1), text);
    }
    assert.equal(statSync(s.dir).mode & 0o777, 0o700);
    for (const file of readdirSync(s.dir)) assert.equal(statSync(join(s.dir, file)).mode & 0o777, 0o600, file);
  });

  it("before the worker is up: queued, then accepted, and read only after its first task has begun", async (t) => {
    const s = setup(t);
    const sent = await s.post("early");
    assert.equal(sent.state, "queued");
    const worker = s.serve();
    assert.equal(s.state(sent.id).state, "accepted");
    await pause(20);
    assert.deepEqual(s.sent, [], "it must not take the place of the first task");
    worker.runStarted();
    s.boundary(worker);
    assert.deepEqual(s.texts(), ["early"]);
  });

  it("waits for a worker that comes up during the call", async (t) => {
    const s = setup(t);
    const sending = s.post("hello", { startMs: 1000 });
    await pause(60);
    s.serve();
    assert.equal((await sending).state, "accepted");
  });

  it("keeps the order of concurrent and earlier messages", async (t) => {
    const s = setup(t);
    const worker = s.serve();
    worker.runStarted();
    s.idle = false;
    const running: any = register({ id: "r1", name: "w", inbox: s.dir, sessionFile: s.session, registryDir: "/artifacts/p1", ...legacyWorker("r1", s.root) });
    const texts = Array.from({ length: 8 }, (_, i) => `step ${i}`);
    const results = await Promise.all(texts.map((text) => parentApi.steerSubagent(running, text)));
    assert.ok(results.every((r: any) => r.ok && r.delivery.state === "accepted"));
    assert.equal(new Set(results.map((r: any) => r.delivery.id)).size, 8);
    s.boundary(worker);
    assert.deepEqual(s.texts(), texts);
  });

  it("holds messages while pi is busy compacting, then delivers", async (t) => {
    const { s } = idleWorker(t);
    s.idle = false; // compaction: no run, but not idle
    assert.equal((await s.post("later")).state, "accepted");
    await pause(20);
    assert.deepEqual(s.sent, []);
    s.idle = true;
    await pause(1100); // the safety scan
    assert.deepEqual(s.texts(), ["later"]);
  });
});

describe("refusals", () => {
  for (const [field, value] of Object.entries({ run: "r0", parent: "p0", session: "/other.jsonl", task: "T9", workspace: "w9" })) {
    it(`another ${field} is refused and never read`, async (t) => {
      const { s } = idleWorker(t);
      const sent = await s.post("not for you", {}, { [field]: value });
      assert.deepEqual([sent.state, sent.reason], ["failed", "identity"]);
      assert.deepEqual(s.sent, []);
    });
  }

  it("a message for an earlier process of the same run is refused", async (t) => {
    const s = setup(t);
    writeFileSync(join(s.dir, "hello.json"), JSON.stringify({ v: 1, instance: "1-1" }));
    const sending = s.post("stale");
    rmSync(join(s.dir, "hello.json")); // even if the record of that process is gone
    s.serve();
    assert.equal((await sending).reason, "identity");
  });

  it("a second process never serves a run's inbox", async (t) => {
    const s = setup(t);
    writeFileSync(join(s.dir, "hello.json"), JSON.stringify({ v: 1, instance: "1-1" }));
    s.serve();
    const sent = await s.post("hi", { acceptMs: 50 });
    assert.deepEqual([sent.state, sent.reason], ["failed", "unresponsive"]);
    assert.deepEqual(s.files(), ["withdrawn"]);
  });

  it("another conversation in the pane gets nothing", async (t) => {
    const { s } = idleWorker(t);
    s.file = join(s.root, "other.jsonl");
    assert.equal((await s.post("hi")).reason, "conversation");
    s.file = s.session;
    taken(await s.post("hi again"));
  });

  it("a replaced checkout is refused", async (t) => {
    const cwd = process.cwd();
    t.after(() => process.chdir(cwd));
    const s = setup(t, { workspace: "w1" });
    const checkout = join(s.root, "checkout");
    mkdirSync(checkout);
    process.chdir(checkout);
    s.serve();
    assert.equal((await s.post("fine")).state, "accepted");
    renameSync(checkout, `${checkout}-old`);
    mkdirSync(checkout);
    assert.equal((await s.post("wrong place")).reason, "workspace");
  });

  it("malformed files are refused without disturbing others", async (t) => {
    const s = setup(t);
    const good = await s.post("good");
    const bad = ["not json", "{}", JSON.stringify({ ...readMessage(s.dir, listInbox(s.dir)[0].file), id: randomUUID() })];
    bad.forEach((content, i) => writeFileSync(join(s.dir, `00001${i}-${randomUUID()}.new`), content));
    writeFileSync(join(s.dir, "../evil.new"), "x");
    writeFileSync(join(s.dir, "stray.txt"), "x");
    s.serve();
    assert.equal(s.state(good.id).state, "accepted");
    assert.deepEqual(s.files(), ["accepted", "refused:malformed", "refused:malformed", "refused:malformed"]);
  });

  it("an answer is refused once the question was answered elsewhere", async (t) => {
    const { s } = idleWorker(t);
    s.question = "q1";
    taken(await s.post("SQLite", { answer: "q1" }));
    assert.equal(s.answered, 1);
    assert.equal((await s.post("Redis", { answer: "q1" })).reason, "answered");
    s.question = "q2";
    assert.equal((await s.post("Redis", { answer: "q1" })).reason, "answered", "an answer to an earlier question is not one to this");
    assert.equal(s.question, "q2");
  });

  it("limits size and unread messages, and forgets old settled ones", async (t) => {
    const s = setup(t);
    assert.equal((await s.post("x".repeat(MAX_MESSAGE_BYTES + 1))).reason, "large");
    for (let i = 0; i < MAX_PENDING; i++) await s.post(`m${i}`, { startMs: 0 });
    assert.equal((await s.post("one more", { startMs: 0 })).reason, "full");
    const worker = s.serve();
    worker.runStarted();
    s.boundary(worker);
    worker.reconcile();
    s.idle = false;
    for (let i = 0; i < 25; i++) {
      await s.post(`n${i}`);
      s.boundary(worker);
      worker.reconcile();
    }
    assert.ok(listInbox(s.dir).length <= 51);
    assert.equal(s.texts().length, MAX_PENDING + 25);
  });
});

describe("retry and duplicates", () => {
  it("a frozen worker: withdrawn for certain, and never read after it wakes up", async (t) => {
    const s = setup(t);
    writeFileSync(join(s.dir, "hello.json"), JSON.stringify({ v: 1, instance: processInstance() }));
    const sent = await s.post("urgent", { acceptMs: 80 });
    assert.deepEqual([sent.state, sent.reason], ["failed", "unresponsive"]);
    const worker = s.serve("reload"); // it runs again
    await pause(20);
    assert.equal(s.boundary(worker), undefined);
    assert.deepEqual(s.sent, []);

    const again = await s.post("urgent");
    taken(again);
    assert.notEqual(again.id, sent.id, "a withdrawn message can safely be sent anew");
    await pause(20);
    assert.deepEqual(s.texts(), ["urgent"]);
  });

  it("exactly one side wins a race for a message", async (t) => {
    const s = setup(t);
    const { id } = await s.post("race");
    const file = listInbox(s.dir)[0];
    assert.equal(moveMessage(s.dir, file, "accepted"), true);
    assert.equal(moveMessage(s.dir, file, "withdrawn"), false);
    assert.equal(withdrawMessage(s.dir, id, "unresponsive", s.probe).state, "accepted");
  });

  it("the same text while the first is unread is the same message", async (t) => {
    const s = setup(t);
    const worker = s.serve();
    worker.runStarted();
    s.idle = false;
    const first = await s.post("continue");
    const second = await s.post("continue");
    assert.deepEqual([second.id, second.repeated], [first.id, true]);
    s.boundary(worker);
    worker.reconcile();
    assert.deepEqual(s.texts(), ["continue"]);
    assert.notEqual((await s.post("continue")).id, first.id, "once read and reported, it is a new instruction");
  });

  it("a call whose outcome was lost can be repeated without repeating the instruction", async (t) => {
    const { s } = idleWorker(t);
    const lost = await s.post("deploy"); // …and the parent crashes before noting this
    await pause(10);
    const reported = new Set<string>();
    const retry = await s.post("deploy", { reported: (id) => reported.has(id) });
    assert.deepEqual([retry.id, retry.state, retry.repeated], [lost.id, "read", true]);
    assert.deepEqual(s.texts(), ["deploy"]);
    reported.add(lost.id);
    s.idle = true;
    assert.equal((await s.post("deploy", { reported: (id) => reported.has(id) })).repeated, undefined);
  });

  it("finds the first message even if the worker renames it at that moment", async (t) => {
    const s = setup(t);
    const { id } = await s.post("race");
    // What the retry has listed is stale by the time it opens the file.
    const [listed] = listInbox(s.dir);
    moveMessage(s.dir, listed, "accepted");
    const real = Array.prototype.toReversed;
    Array.prototype.toReversed = function (this: any[]) {
      return real.call(this).map((m: any) => (m?.id === id ? listed : m));
    };
    try {
      const retry = await s.post("race");
      assert.deepEqual([retry.id, retry.repeated], [id, true]);
    } finally {
      Array.prototype.toReversed = real;
    }
    assert.equal(listInbox(s.dir).length, 1);
  });

  it("a deliberate repeat is new even if the worker has not renamed the first one yet", async (t) => {
    const s = setup(t);
    const { id } = await s.post("again");
    moveMessage(s.dir, listInbox(s.dir)[0], "accepted");
    s.persist({ type: "custom_message", customType: INBOX_ENTRY, content: "again", details: { id } });
    assert.notEqual((await s.post("again")).id, id);
  });

  it("does not forget old messages whose outcome was lost", async (t) => {
    const s = setup(t);
    const worker = s.serve();
    worker.runStarted();
    s.idle = false;
    const read = async (text: string) => {
      const sent = await s.post(text, { reported: (id) => id !== lost });
      s.boundary(worker);
      worker.reconcile();
      return sent.id;
    };
    let lost = "";
    lost = await read("important");
    for (let i = 0; i < 60; i++) await read(`n${i}`);
    assert.equal(await read("important"), lost);
  });

  it("a duplicated message id is delivered once", async (t) => {
    const s = setup(t);
    const { id } = await s.post("once");
    const [file] = listInbox(s.dir);
    writeFileSync(join(s.dir, `000002-${id}.new`), readFileSync(join(s.dir, file.file)));
    const worker = s.serve();
    worker.runStarted();
    s.boundary(worker);
    assert.deepEqual(s.texts(), ["once"]);
    // Also when only the transcript still knows it, on whatever branch.
    writeFileSync(join(s.dir, `000003-${id}.new`), JSON.stringify({ ...s.me, v: 1, id, createdAt: 1, text: "once" }));
    s.boundary(worker);
    assert.deepEqual(s.texts(), ["once"]);
    assert.ok(s.files().includes("refused:duplicate"));
    assert.deepEqual(settleInbox(s.dir, s.probe), []);
  });

  it("survives /reload of the worker between accepting and reading", async (t) => {
    const s = setup(t);
    const worker = s.serve();
    worker.runStarted();
    s.idle = false;
    const { id } = await s.post("keep me");
    worker.shutdown("reload");
    s.idle = true;
    const next = s.serve("reload");
    await pause(10);
    assert.deepEqual(s.texts(), ["keep me"]);
    next.reconcile();
    assert.equal(s.state(id).state, "read");
  });

  it("does not send again what pi may still take", async (t) => {
    const { s, worker } = idleWorker(t);
    s.rejects = true;
    const { id } = await s.post("slow");
    await pause(10);
    const now = Date.now;
    t.after(() => { Date.now = now; });
    Date.now = () => now() + 61_000;
    worker.reconcile();
    const retry = await s.post("slow");
    assert.deepEqual([retry.id, retry.state, retry.repeated], [id, "uncertain", true]);
    s.persist({ type: "custom_message", customType: INBOX_ENTRY, content: "slow", details: { id } });
    assert.equal(s.state(id).state, "read", "and it did");
  });

  it("reports a message pi never took, instead of sending it again", async (t) => {
    const { s, worker } = idleWorker(t);
    s.rejects = true;
    const { id } = await s.post("lost in pi");
    await pause(10);
    const now = Date.now;
    t.after(() => { Date.now = now; });
    Date.now = () => now() + 61_000;
    worker.reconcile();
    assert.deepEqual([s.state(id).state, s.state(id).reason], ["uncertain", "rejected"], "pi might still take it");
    assert.equal(s.sent.length, 1);
    assert.equal(s.rejected, 1, "the worker gets to decide about its exit again");
  });
});

describe("shutdown, crashes and recovery", () => {
  it("a message found while settling starts another turn instead of an exit", async (t) => {
    const s = setup(t);
    const worker = s.serve();
    worker.runStarted();
    s.idle = false;
    const { id } = await s.post("just in time");
    worker.runEnded();
    s.idle = true;
    assert.equal(worker.settled(false), true);
    assert.deepEqual(s.texts(), ["just in time"]);
    s.idle = false;
    worker.close();
    assert.equal(s.state(id).state, "read");
  });

  it("a message handed to pi moments before settling also prevents the exit", async (t) => {
    const { s, worker } = idleWorker(t);
    s.rejects = true; // pi has not started the turn yet
    await s.post("in flight");
    await pause(10);
    assert.equal(s.sent.length, 1);
    assert.equal(worker.settled(false), true);
  });

  it("after the decision to exit nothing is accepted, and the sender knows", async (t) => {
    const { s, worker } = idleWorker(t);
    worker.close();
    const sent = await s.post("too late");
    assert.deepEqual([sent.state, sent.reason], ["failed", "closing"]);
    assert.deepEqual(s.sent, []);
  });

  it("closing while a message is on its way withdraws it", async (t) => {
    const s = setup(t);
    writeFileSync(join(s.dir, "hello.json"), JSON.stringify({ v: 1, instance: "1-1" }));
    const sending = s.post("almost");
    writeFileSync(join(s.dir, "closed"), "");
    assert.deepEqual((({ state, reason }) => [state, reason])(await sending), ["failed", "closing"]);
    assert.deepEqual(s.files(), ["withdrawn"]);
  });

  it("accepted, then the worker quits without reading: given back", async (t) => {
    const s = setup(t);
    const worker = s.serve();
    worker.runStarted();
    s.idle = false;
    const { id } = await s.post("unread");
    worker.shutdown("quit");
    s.alive = false;
    assert.deepEqual([s.state(id).state, s.state(id).reason], ["failed", "ended"]);
    assert.deepEqual(settleInbox(s.dir, s.probe), [{ id, text: "unread", state: "failed" }]);
  });

  it("killed after accepting: the transcript alone decides", async (t) => {
    const s = setup(t);
    s.serve().runStarted();
    s.idle = false;
    const { id } = await s.post("critical");
    s.alive = false;
    assert.equal(s.state(id).state, "failed", "never entered the conversation");
    const line = JSON.stringify({ type: "custom_message", customType: INBOX_ENTRY, content: "critical", details: { id } });
    for (const cut of [line.length - 1, line.length - 5, 70]) {
      writeFileSync(s.session, line.slice(0, cut));
      assert.equal(s.state(id).state, "uncertain", "a half-written entry proves nothing");
    }
    writeFileSync(s.session, `${line}\n`);
    assert.equal(s.state(id).state, "read");
    rmSync(s.session);
    assert.equal(s.state(id).state, "uncertain", "an unreadable transcript proves nothing");
    writeFileSync(s.session, `${line}\n`);
    assert.deepEqual(settleInbox(s.dir, s.probe), []);
    assert.deepEqual(s.files(), ["read"]);
  });

  it("a dead launch script is not a dead worker, and a message is taken back before it is called undelivered", async (t) => {
    const s = setup(t);
    const { id } = await s.post("hm");
    s.alive = false;
    assert.equal(s.state(id).state, "queued", "it could still be accepted");
    assert.equal(withdrawMessage(s.dir, id, "exited", s.probe).state, "failed");
    s.serve();
    assert.deepEqual(s.files(), ["withdrawn"]);

    assert.equal(servingProcessAlive(s.dir), true);
    const { TZ } = process.env;
    process.env.TZ = "Pacific/Auckland"; // the laptop has travelled
    try {
      assert.equal(servingProcessAlive(s.dir), true);
    } finally {
      if (TZ === undefined) delete process.env.TZ;
      else process.env.TZ = TZ;
    }
    writeFileSync(join(s.dir, "hello.json"), JSON.stringify({ v: 1, instance: `${process.pid}-1000` }));
    assert.equal(servingProcessAlive(s.dir), false, "the PID was reused");
    rmSync(join(s.dir, "hello.json"));
    assert.equal(servingProcessAlive(s.dir), undefined);
  });

  it("a process that may still be running keeps its message unsettled", async (t) => {
    const s = setup(t);
    s.serve().runStarted();
    s.idle = false;
    const { id } = await s.post("hm");
    s.alive = null;
    assert.equal(s.state(id).state, "accepted");
    assert.deepEqual(settleInbox(s.dir, s.probe).map((m) => m.state), ["uncertain"]);
  });

  it("lost inbox records are uncertain, not failed", (t) => {
    const s = setup(t);
    rmSync(s.dir, { recursive: true });
    assert.equal(s.state(randomUUID()).state, "uncertain");
    assert.deepEqual(settleInbox(s.dir, s.probe), []);
  });

  it("a refusal nobody was told about is reported at the end, one that was returned is not", async (t) => {
    const s = setup(t);
    const queued = await s.post("wrong run", {}, { run: "r0" });
    assert.equal(queued.state, "queued");
    s.serve();
    assert.deepEqual(s.files(), ["refused:identity"]);
    assert.equal((await s.post("wrong too", {}, { run: "r0" })).reason, "identity");
    assert.deepEqual(settleInbox(s.dir, s.probe).map((m) => [m.id, m.state]), [[queued.id, "failed"]]);
  });

  it("nothing is sent to a process that has ended", async (t) => {
    const s = setup(t);
    s.alive = false;
    assert.equal((await s.post("anyone?")).reason, "exited");
    assert.deepEqual(s.files(), []);
  });

  it("mentioning an id is not a receipt for it", (t) => {
    const s = setup(t);
    const id = randomUUID();
    s.persist({ type: "message", message: { role: "assistant", content: `about ${id}` } });
    assert.deepEqual(transcriptMessages(s.session), { ids: new Set(), torn: false });
  });
});

describe("interrupts", () => {
  it("Escape keeps accepted messages for the next one, in order", async (t) => {
    const s = setup(t);
    const worker = s.serve();
    worker.runStarted();
    s.idle = false;
    await s.post("first");
    worker.runEnded();
    s.idle = true;
    assert.equal(worker.settled(true), false, "a stopped worker stays stopped");
    await pause(1100);
    assert.deepEqual(s.sent, []);
    await s.post("second");
    await pause(10);
    assert.deepEqual(s.sent, [{ text: "first", turn: false }, { text: "second", turn: true }]);
  });

  it("a message sent after the stop, before pi has settled, is not parked with it", async (t) => {
    const s = setup(t);
    const worker = s.serve();
    worker.runStarted();
    s.idle = false;
    s.aborted = true;
    await s.post("new plan");
    worker.runEnded();
    s.idle = true;
    assert.equal(worker.settled(true), true);
    assert.deepEqual(s.texts(), ["new plan"]);
  });

  it("a message accepted before the first turn does not undo stopping that turn", async (t) => {
    const s = setup(t);
    const worker = s.serve();
    await s.post("early");
    worker.runStarted();
    s.idle = false;
    worker.runEnded();
    s.idle = true;
    assert.equal(worker.settled(true), false);
    await pause(1100);
    assert.deepEqual(s.sent, []);
  });

  it("a message accepted while pi waits to retry a failed run does not undo stopping the retry", async (t) => {
    const s = setup(t);
    const worker = s.serve();
    worker.runStarted();
    s.idle = false;
    worker.runEnded(false); // provider error; pi will retry
    await s.post("during backoff");
    worker.runStarted();
    worker.runEnded(true);
    s.idle = true;
    assert.equal(worker.settled(true), false);
  });

  it("a wake from before the stop does not undo it", async (t) => {
    const s = setup(t);
    const worker = s.serve();
    worker.runStarted();
    s.idle = false;
    await s.post("x");
    worker.shutdown("reload"); // no scan may see the wake before the stop does
    writeFileSync(join(s.dir, "wake"), "");
    utimesSync(join(s.dir, "wake"), new Date(Date.now() - 1000), new Date(Date.now() - 1000));
    const next = s.serve("reload");
    next.runStarted();
    s.idle = true;
    writeFileSync(join(s.dir, "wake"), "");
    utimesSync(join(s.dir, "wake"), new Date(Date.now() - 1000), new Date(Date.now() - 1000));
    assert.equal(next.settled(true), false);
    await pause(1100);
    assert.deepEqual(s.sent, []);
  });

  it("stays stopped across a /reload of the worker", async (t) => {
    const s = setup(t);
    const worker = s.serve();
    worker.runStarted();
    s.idle = false;
    await s.post("parked");
    worker.runEnded();
    s.idle = true;
    worker.settled(true);
    worker.shutdown("reload");
    s.serve("reload");
    await pause(1100);
    assert.deepEqual(s.sent, []);
    taken(await s.post("go on"));
    await pause(10);
    assert.deepEqual(s.texts(), ["parked", "go on"]);
  });

  it("repeating a parked message, or sending to a full inbox, lets the worker continue", async (t) => {
    const s = setup(t);
    const worker = s.serve();
    worker.runStarted();
    s.idle = false;
    const first = await s.post("continue");
    worker.runEnded();
    s.idle = true;
    worker.settled(true);
    const again = await s.post("continue");
    assert.deepEqual([again.id, again.repeated], [first.id, true]);
    await pause(1100);
    assert.deepEqual(s.texts(), ["continue"], "once");

    worker.runStarted();
    s.idle = false;
    for (let i = 0; i < MAX_PENDING; i++) await s.post(`m${i}`);
    worker.runEnded();
    s.idle = true;
    worker.settled(true);
    assert.equal((await s.post("one more")).reason, "full");
    await pause(1100);
    assert.equal(s.texts().length, 1 + MAX_PENDING);
  });

  it("a message sent while a stopped tool is still ending starts a turn, instead of being read by the dying run", async (t) => {
    const s = setup(t);
    const worker = s.serve();
    worker.runStarted();
    s.idle = false;
    await s.post("before");
    s.aborted = true;
    await s.post("after the stop");
    assert.equal(s.boundary(worker), undefined, "pi calls this turn completed");
    worker.runEnded(true);
    s.idle = true;
    s.aborted = false;
    assert.equal(worker.settled(true), true);
    assert.deepEqual(s.sent, [{ text: "before", turn: false }, { text: "after the stop", turn: true }]);
  });

  it("an aborted or failed turn does not take messages", async (t) => {
    const s = setup(t);
    const worker = s.serve();
    worker.runStarted();
    s.idle = false;
    await s.post("wait");
    assert.equal(s.boundary(worker, "aborted"), undefined);
    assert.equal(s.boundary(worker, "error"), undefined);
    assert.ok(s.boundary(worker));
  });
});

describe("the worker extension (subagent-done.ts)", () => {
  function load(t: TestContext) {
    const s = setup(t);
    const saved = { ...process.env };
    t.after(() => {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
    });
    // This test may itself run inside a subagent: its identity and files are not ours.
    for (const key of Object.keys(process.env)) if (key.startsWith("PI_SUBAGENT_")) delete process.env[key];
    Object.assign(process.env, {
      PI_SUBAGENT_ACTIVITY_FILE: join(s.root, "activity.json"), PI_SUBAGENT_INBOX: s.dir, PI_SUBAGENT_ID: "r1", PI_SUBAGENT_PARENT: "p1", PI_SUBAGENT_SESSION: s.session, PI_SUBAGENT_AUTO_EXIT: "1",
    });
    const handlers = new Map<string, Function>();
    const tools = new Map<string, any>();
    let exits = 0;
    const pi: any = {
      on: (e: string, fn: Function) => handlers.set(e, fn),
      registerTool: (tool: any) => tools.set(tool.name, tool),
      registerShortcut() {}, getAllTools: () => [],
      sendMessage: (m: any, o: any) => {
        s.sent.push({ text: m.content, turn: !!o.triggerTurn });
        if (!s.rejects) s.persist({ type: "custom_message", ...m });
      },
    };
    subagentDoneExtension(pi);
    const reload = () => { subagentDoneExtension(pi); fire("session_start", { reason: "reload" }); };
    const ctx = { ...s.ctx, isIdle: () => s.idle, ui: { setStatus() {}, setWidget() {} }, shutdown: () => exits++ };
    const fire = (type: string, event: object = {}) => handlers.get(type)?.({ type, ...event }, ctx);
    t.after(() => fire("session_shutdown", { reason: "reload" }));
    fire("session_start", { reason: "startup" });
    fire("agent_start");
    s.idle = false;
    const settle = (stopReason = "stop", aborted = false) => {
      fire("agent_end", { messages: [{ role: "assistant", stopReason }] });
      s.idle = true;
      return fire("agent_settled", { aborted });
    };
    return { s, fire, settle, tools, reload, exits: () => exits };
  }

  it("takes messages at turn boundaries and exits once none are left", async (t) => {
    const w = load(t);
    await w.s.post("more work");
    const { entries } = w.fire("turn_end", { outcome: "completed", entries: [] });
    assert.equal(entries.length, 1);
    entries.forEach(w.s.persist);
    w.settle();
    assert.equal(w.exits(), 1);
    assert.ok(existsSync(join(w.s.dir, "closed")));
  });

  it("does not exit past a message that arrived after the last boundary", async (t) => {
    const w = load(t);
    await w.s.post("last minute");
    w.settle();
    assert.equal(w.exits(), 0);
    assert.deepEqual(w.s.texts(), ["last minute"]);
    w.settle();
    assert.equal(w.exits(), 1);
  });

  it("exits after all if pi rejects the message it stayed for", async (t) => {
    const w = load(t);
    w.s.rejects = true;
    const { id } = await w.s.post("rejected");
    w.settle();
    assert.equal(w.exits(), 0);
    const now = Date.now;
    t.after(() => { Date.now = now; });
    Date.now = () => now() + 61_000;
    await pause(1100);
    assert.equal(w.exits(), 1);
    assert.equal(w.s.state(id).reason, "rejected");
  });

  it("a question survives a /reload of the worker, and only its own answer ends it", async (t) => {
    const w = load(t);
    await w.tools.get("ask_question").execute("c", { question: "Which?" });
    w.settle();
    w.fire("session_shutdown", { reason: "reload" });
    const marker = `${w.s.session}.asking`;
    assert.ok(existsSync(marker), "the parent's picker stays open");
    w.reload();
    const { id } = JSON.parse(readFileSync(marker, "utf8"));
    assert.equal(JSON.parse(readFileSync(join(w.s.root, "activity.json"), "utf8")).phase, "waiting");
    assert.equal((await w.s.post("no", { answer: "x" })).reason, "answered");
    taken(await w.s.post("this one", { answer: id }));
    assert.ok(!existsSync(marker));
  });

  it("a failed run still exits, and gives the message back", async (t) => {
    const w = load(t);
    const { id } = await w.s.post("unlucky");
    w.settle("error");
    assert.equal(w.exits(), 1);
    assert.deepEqual([w.s.state(id).state, w.s.state(id).reason], ["failed", "ended"]);
  });

  it("only a message accepted after ask_question answers it", async (t) => {
    const w = load(t);
    await w.s.post("unrelated");
    await w.tools.get("ask_question").execute("c", { question: "Which?" });
    w.fire("turn_end", { outcome: "completed", entries: [] }).entries.forEach(w.s.persist);
    w.settle();
    assert.equal(w.exits(), 0, "still waiting for the answer");
    assert.ok(existsSync(`${w.s.session}.asking`));
    const { id } = JSON.parse(readFileSync(`${w.s.session}.asking`, "utf8"));
    assert.equal((await w.s.post("Too late", { answer: "an earlier question" })).reason, "answered");
    await w.s.post("That one", { answer: id });
    assert.ok(!existsSync(`${w.s.session}.asking`));
    await pause(10);
    assert.deepEqual(w.s.texts(), ["unrelated", "That one"]);
  });
});

describe("the parent's side", () => {
  const running = (s: ReturnType<typeof setup>, over: object = {}): any => register({
    id: "r1", name: "w", task: "", blockId: "block:1", startTime: 0, inbox: s.dir, sessionFile: s.session,
    registryDir: "/artifacts/p1", ...legacyWorker("r1", s.root), ...over,
  });
  /** Everything Rex was asked to do: a pane is never typed into. */
  const rexCalls: string[][] = [];
  before(() => { restoreRex = __setRexRunner(async (args) => { rexCalls.push(args); return { code: 0, stdout: "", stderr: "" }; }); });
  after(() => { restoreRex(); assert.deepEqual(rexCalls, []); });
  let restoreRex: () => void;

  it("never types into the pane of a worker with an inbox, whatever happens", async (t) => {
    const s = setup(t);
    s.serve().close();
    const r = await parentApi.steerSubagent(running(s), "hi");
    assert.match(r.error, /NOT delivered.*finished and is exiting/);
    rmSync(s.dir, { recursive: true });
    assert.match((await parentApi.steerSubagent(running(s), "hi")).error, /was not sent/);
  });

  it("an older worker or Claude Code is never typed to, however ready it looks; the refusal says what to do instead", async (t) => {
    const s = setup(t);
    const old = running(s, { inbox: undefined, statusState: createStatusState({ source: "pi", startTimeMs: 0 }) });
    for (const phase of ["waiting", "active"] as const) {
      register({ ...old, ...legacyWorker("r1", s.root, phase) });
      const r = await parentApi.handleSubagentSteer({ name: "w", message: "!rm -rf /" });
      assert.match(r.content[0].text, /Nothing was sent.*older version.*which conversation.*ask the user to enter the message in its pane.*once this run has ended, the same subagent_message call resumes/);
      assert.equal(r.details.delivery, "manual");
      assert.ok(r.details.error);
    }
    register({ ...old, cli: "claude", activityFile: undefined });
    const { error } = await parentApi.steerSubagent(parentApi.runningSubagents.get("r1"), "/quit");
    assert.match(error, /Nothing was sent.*Claude Code.*which conversation.*in its pane.*new subagent; a Claude Code run can't be resumed by name/);
  });

  it("sends nothing once an isolated worker's checkout is not its own", async (t) => {
    const s = setup(t);
    const repo = join(s.root, "repo");
    mkdirSync(repo);
    git(repo, "init", "--quiet");
    git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "--allow-empty", "-m", "base");
    const workspace = createWorkspace(repo, "p1", "T1", "w", "r0");
    s.me.task = "T1";
    s.me.workspace = workspace.id;
    s.serve();
    const run = running(s, { director: { runId: "r1", taskId: "T1", workspace } });
    assert.equal((await parentApi.steerSubagent(run, "go")).delivery.state, "accepted");
    git(workspace.path, "checkout", "--quiet", "-b", "oops");
    assert.equal((await parentApi.steerSubagent(run, "detach again")).delivery.state, "accepted", "a wrong branch can be corrected");
    for (const other of [{ owner: "x" }, { session: "p2" }, { task: "T2" }]) {
      const wrong = { ...run, director: { ...run.director, workspace: { ...workspace, ...other } } };
      for (const inbox of [run.inbox, undefined]) { // typing to an older worker is checked just the same
        const r = await parentApi.steerSubagent(register({ ...wrong, inbox }), "go");
        assert.match(r.error, /was not sent: Refused isolated workspace/);
      }
    }
    register(run);
    renameSync(workspace.path, `${workspace.path}-moved`);
    assert.match((await parentApi.steerSubagent(run, "go on")).error, /was not sent/);
    assert.equal(listInbox(s.dir).length, 2);
  });

  it("shows unread messages in subagent_status", async (t) => {
    const s = setup(t);
    s.serve().runStarted();
    s.idle = false;
    await s.post("one");
    parentApi.runningSubagents.set("r1", running(s, { statusState: createStatusState({ source: "pi", startTimeMs: 0 }) }));
    t.after(() => parentApi.runningSubagents.clear());
    assert.match(parentApi.handleSubagentStatus({}, "/artifacts/p1").text, /1 message accepted but not read yet/);
  });

  /** A parent session whose transcript and artifacts survive "restarts", and a run of it that has ended. */
  function endedRun(t: TestContext, id = "r1") {
    const s = setup(t, { run: id });
    const artifacts = join(s.root, "artifacts", "p1");
    const dir = inboxDir(artifacts, id);
    const pidFile = join(s.root, `${id}.pid`);
    writeFileSync(pidFile, "999999");
    const run = { name: "w", sessionFile: s.session, exitCodeFile: join(s.root, `${id}.code`), pidFile, launchScriptFile: "/x.sh" };
    createInbox(dir, run);
    s.dir = dir;
    const entries: any[] = [];
    const sent: any[] = [];
    const flush = () => { for (const [m] of sent) entries.push({ type: "custom_message", ...m }); };
    parentApi.setLatestCtx({ sessionManager: { getEntries: () => entries }, ui: { notify() {} } });
    t.after(() => parentApi.setLatestCtx(null));
    const pi = { sendMessage: (m: any, o: any) => sent.push([m, o]) };
    const put = (n: number, state: string, text: string) => {
      const mid = randomUUID();
      writeFileSync(join(dir, `00000${n}-${mid}.${state}`), JSON.stringify({ v: 1, id: mid, createdAt: 1, ...s.me, text }));
      return mid;
    };
    return { s, artifacts, dir, run, entries, sent, flush, pi, put, finish: () => parentApi.finishInbox(pi, dir, run), prune: () => parentApi.pruneInboxes(pi, artifacts) };
  }

  it("tells the parent about unread messages before the result, without a turn, until that is on record", (t) => {
    const r = endedRun(t);
    const ids = [r.put(1, "accepted", "never read"), r.put(2, "new", "never accepted")];
    r.finish();
    assert.equal(r.sent.length, 1);
    assert.match(r.sent[0][0].content, /"w" ended.*2 messages.*\n• "never read": not delivered\n• "never accepted": not delivered/);
    assert.deepEqual(r.sent[0][1], { triggerTurn: false });
    assert.deepEqual(r.sent[0][0].details.undelivered.map((u: any) => u.id), ids);

    // The parent crashed before the note was saved: the next one makes it again.
    r.prune();
    assert.equal(r.sent.length, 2);
    r.flush();
    r.prune();
    assert.equal(r.sent.length, 2);
    assert.ok(!existsSync(r.dir), "nothing in it is needed any more");
  });

  it("a finished run with nothing open leaves no inbox", (t) => {
    const r = endedRun(t);
    const id = r.put(1, "read", "done");
    r.entries.push({ type: "message", message: { role: "toolResult", details: { messageId: id } } });
    r.finish();
    assert.ok(!existsSync(r.dir));
    assert.deepEqual(r.sent, []);
  });

  it("remembers a message whose sender never learned that the ended run read it", (t) => {
    const r = endedRun(t);
    const id = r.put(1, "read", "deploy");
    r.finish();
    r.prune();
    assert.deepEqual(parentApi.lostOutcome(r.artifacts, r.s.session, "deploy"), { id, state: "read" });
    assert.equal(parentApi.lostOutcome(r.artifacts, r.s.session, "something else"), undefined);
    assert.equal(parentApi.lostOutcome(r.artifacts, "/another.jsonl", "deploy"), undefined);
    r.entries.push({ type: "message", message: { role: "toolResult", details: { messageId: id } } });
    assert.equal(parentApi.lostOutcome(r.artifacts, r.s.session, "deploy"), undefined, "now it knows");
    r.prune();
    assert.ok(!existsSync(r.dir));
  });

  it("remembers what a run was resumed with, once the conversation has it", (t) => {
    const r = endedRun(t);
    createInbox(r.dir, { ...r.run, resumedWith: "carry \"on\"", entriesBefore: 1 });
    const lost = () => parentApi.lostOutcome(r.artifacts, r.s.session, "carry \"on\"");
    assert.equal(lost(), undefined, "it ended before reading it: resuming again is right");
    r.s.persist({ type: "message", message: { role: "user", content: [{ type: "text", text: "<file name=\"x\">\ncarry \"on\"\n</file>" }] } });
    r.finish();
    assert.deepEqual(lost(), { id: "r1", state: "read" });
    r.entries.push({ type: "message", message: { role: "toolResult", details: { id: "r1", status: "started" } } });
    assert.equal(lost(), undefined);
    r.prune();
    assert.ok(!existsSync(r.dir));
  });

  /** The next run of the same conversation, live: only the parent-side lookup differs from any other live run. */
  function nextRun(r: ReturnType<typeof endedRun>, over: object = {}) {
    const dir = inboxDir(r.artifacts, "r2");
    createInbox(dir, { ...r.run, resumedWith: "a different follow-up", entriesBefore: 1 });
    const me = { ...r.s.me, run: "r2" };
    const texts: string[] = [];
    const entries: any[] = [];
    const worker = new InboxWorker({
      sendMessage(m: any) { texts.push(m.content); entries.push({ type: "custom_message", ...m }); r.s.persist(entries.at(-1)); },
    } as any, dir, me, { question: () => "q1", accepted() {}, rejected() {} });
    r.s.workers.push(worker);
    worker.start(r.s.ctx, "reload");
    const run = running(r.s, { id: "r2", inbox: dir, registryDir: r.artifacts, statusState: createStatusState({ source: "pi", startTimeMs: 0 }), ...over });
    return { run, texts, files: () => listInbox(dir).length, send: (message: string, opts?: object) => parentApi.handleSubagentSteer({ name: "w", message }, opts) };
  }

  it("a message an earlier run read, unknown to its sender, is not sent to the live run; the next repeat is", async (t) => {
    const r = endedRun(t);
    const id = r.put(1, "read", "deploy");
    r.finish();
    const live = nextRun(r);
    const retry = await live.send("deploy");
    assert.match(retry.content[0].text, /an earlier run of it read it.*NOT sent again.*send it once more/);
    assert.deepEqual(retry.details, { id: "r2", name: "w", status: "steered", delivery: "read", earlier: true, messageId: id });
    assert.equal(live.files(), 0);
    taken({ state: (await live.send("something else")).details.delivery });
    taken({ state: (await live.send("deploy")).details.delivery });
    assert.deepEqual(live.texts, ["something else", "deploy"]);
  });

  it("an aborted repeat teaches the sender nothing, and an answer to the live run's own question is not a repeat", async (t) => {
    const r = endedRun(t);
    r.put(1, "read", "yes");
    r.finish();
    const live = nextRun(r);
    const abort = new AbortController();
    const cut = live.send("yes", { signal: abort.signal });
    abort.abort();
    await cut;
    assert.equal(live.files(), 0);
    taken({ state: (await live.send("yes", { answer: "q1" })).details.delivery });
    assert.equal((await live.send("yes ")).details.earlier, true, "still unknown to the model");
  });

  it("what an earlier run was resumed with is recognized while a later run is live", async (t) => {
    const r = endedRun(t);
    createInbox(r.dir, { ...r.run, resumedWith: "migrate", entriesBefore: 1 });
    r.s.persist({ type: "message", message: { role: "user", content: [{ type: "text", text: "migrate" }] } });
    r.finish();
    const live = nextRun(r);
    assert.equal((await live.send("migrate")).details.messageId, "r1");
    assert.equal(live.files(), 0);
  });

  it("an earlier outcome that can't be told is not replayed, and its record outlives the note about it", async (t) => {
    const r = endedRun(t);
    const id = r.put(1, "accepted", "deploy");
    appendFileSync(r.s.session, `{"type":"custom_message","customType":"${INBOX_ENTRY}","content":"dep`);
    r.finish();
    assert.match(r.sent[0][0].content, /delivery uncertain/);
    r.flush();
    r.prune();
    assert.ok(existsSync(r.dir), "the cut-off call itself never got an outcome");
    appendFileSync(r.s.session, "\n");
    const live = nextRun(r);
    const retry = await live.send("deploy");
    assert.match(retry.content[0].text, /UNCERTAIN.*NOT sent again.*Look for its effects first/);
    assert.deepEqual([retry.details.delivery, retry.details.messageId], ["uncertain", id]);
    assert.equal(live.files(), 0);
    r.entries.push({ type: "message", message: { role: "toolResult", details: retry.details } });
    r.prune();
    assert.ok(!existsSync(r.dir));
  });

  it("lost messages: certain, unknown and never read are told apart", async (t) => {
    const r = endedRun(t);
    const lost = (text: string, alive: boolean | null) => lostMessage(r.dir, text, { alive: () => alive, sessionFile: r.s.session }, () => false)?.state;
    r.put(1, "accepted", "a");
    r.put(2, "new", "b");
    r.put(3, "withdrawn", "c");
    assert.deepEqual(["a", "b", "c", "d"].map((x) => lost(x, false)), [undefined, undefined, undefined, undefined], "resending is right");
    assert.deepEqual(["a", "b", "c", "d"].map((x) => lost(x, null)), ["uncertain", "uncertain", undefined, undefined], "its process may still run");
  });

  it("new instructions of an interrupt that an earlier run already read are not reported as delivered", async (t) => {
    const r = endedRun(t);
    r.put(1, "read", "new plan");
    r.finish();
    const live = nextRun(r);
    const out = await parentApi.handleSubagentInterrupt({ name: "w", message: "new plan" }, { deps: {
      readActivity: () => ({ ok: true, activity: { phase: "waiting" } }), isAsking: () => false,
    } });
    assert.equal(out.details.messageDelivered, false);
    assert.match(out.content[0].text, /NOT sent again/);
    assert.equal(live.files(), 0);
  });

  it("an outcome that was returned but not saved yet still needs the inbox", (t) => {
    const r = endedRun(t);
    r.put(1, "read", "x");
    r.finish();
    assert.ok(existsSync(r.dir), "the parent may crash before the tool result is saved");
  });

  it("knows a process that still writes the conversation of a run that was given up", (t) => {
    const r = endedRun(t);
    assert.equal(parentApi.survivingRun(r.artifacts, r.s.session), undefined);
    writeFileSync(join(r.dir, "hello.json"), JSON.stringify({ v: 1, instance: processInstance() }));
    assert.equal(parentApi.survivingRun(r.artifacts, r.s.session), "r1");
    assert.equal(parentApi.survivingRun(r.artifacts, "/another.jsonl"), undefined);
    assert.equal(parentApi.workerAlive({ ...r.run, inbox: r.dir }), true, "its launch script is gone, pi is not");
  });

  it("an interrupt whose call was aborted while it waited does nothing", async (t) => {
    const s = setup(t);
    const run = running(s, { statusState: createStatusState({ source: "pi", startTimeMs: 0 }) });
    let release = () => {};
    const first = parentApi.inOrder(run, () => new Promise<void>((r) => { release = r; }));
    const abort = new AbortController();
    let stops = 0;
    const interrupt = parentApi.handleSubagentInterrupt({ name: "w" }, { signal: abort.signal, deps: { requestStop: async () => { stops++; return "stopping"; } } });
    await pause(1);
    abort.abort();
    release();
    await first;
    assert.match((await interrupt).details.error, /Nothing was sent/);
    assert.equal(stops, 0);
  });

  it("keeps the inbox of a process that still runs, although its run was given up", (t) => {
    const r = endedRun(t);
    writeFileSync(join(r.dir, "hello.json"), JSON.stringify({ v: 1, instance: processInstance() }));
    r.prune();
    assert.ok(existsSync(r.dir));
    assert.deepEqual(r.sent, []);
  });

  it("only ever removes inboxes", (t) => {
    const s = setup(t);
    removeInbox(s.dir); // not below subagent-inbox/
    assert.ok(existsSync(s.dir));
    assert.throws(() => inboxDir(s.root, "../.."), /Unusable run id/);
    const elsewhere = join(s.root, "elsewhere", "r1");
    mkdirSync(elsewhere, { recursive: true });
    symlinkSync(join(s.root, "elsewhere"), join(s.root, "subagent-inbox"));
    removeInbox(join(s.root, "subagent-inbox", "r1"));
    parentApi.pruneInboxes({}, s.root);
    assert.ok(existsSync(elsewhere));
  });

  it("a send that waited is dropped once its run is over or replaced", async (t) => {
    const s = setup(t);
    s.serve();
    const run = running(s);
    let release = () => {};
    const first = parentApi.inOrder(run, () => new Promise<void>((r) => { release = r; }));
    const second = parentApi.steerSubagent(run, "too late");
    await pause(1);
    parentApi.runningSubagents.delete(run.id);
    release();
    await first;
    assert.match((await second).error, /that run is over/);
    assert.deepEqual(s.files(), []);
  });

  it("a message waits for an interrupt to finish, new instructions included", async (t) => {
    const s = setup(t);
    const worker = s.serve();
    worker.runStarted();
    s.idle = false;
    const run = running(s, { statusState: createStatusState({ source: "pi", startTimeMs: 0 }) });
    let phase = "active";
    const interrupt = parentApi.handleSubagentInterrupt({ name: "w", message: "new plan" }, { deps: {
      readActivity: () => ({ ok: true, activity: { phase } }), isAsking: () => false,
      requestStop: async () => {
        setTimeout(() => { worker.runEnded(); s.idle = true; worker.settled(true); phase = "waiting"; }, 50);
        return "stopping";
      },
    } });
    const message = parentApi.steerSubagent(run, "meanwhile");
    assert.equal((await interrupt).details.status, "interrupted");
    assert.ok((await message).ok);
    s.idle = true;
    await pause(1100);
    assert.deepEqual(s.texts(), ["new plan", "meanwhile"]);
  });
});

test("a persisted run keeps its inbox; one from before has none", () => {
  const { toPersisted, fromPersisted } = parentApi;
  const base = { id: "a", name: "w", task: "", blockId: "b", startTime: 0, sessionFile: "/s", interactive: false };
  const saved = toPersisted({ ...base, inbox: "/i", registryDir: "/artifacts/p1" });
  assert.equal(fromPersisted(saved).inbox, "/artifacts/p1/subagent-inbox/a", "whatever path was saved");
  assert.equal(fromPersisted(toPersisted(base)).inbox, undefined);
});
