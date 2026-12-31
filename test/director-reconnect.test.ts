import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  type AgentSession, type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { registerDirector } from "../pi-extension/subagents/director/index.ts";
import { Board } from "../pi-extension/subagents/director/tasks.ts";

// Real pi sessions with a scripted model: nested calls, permission hooks, /reload, /tree, aborts and
// cold restarts are pi's own. Only the worker processes are fake, and they outlive a session.

type Permission = "allow" | "deny" | "ask" | "hang";

interface World {
  session: AgentSession;
  pi: ExtensionAPI;
  notes: string[];
  errors: string[];
  confirms: string[];
  status: () => string;
  requests: () => number;
  /** What a finished worker does once its result is recorded. */
  wake: () => void;
  /** Answers the reconnect confirmation. */
  answer: () => boolean | Promise<boolean>;
}

let dir: string;
let open: AgentSession[];
/** Worker name → run ID, for the workers running now. */
let live: Map<string, string>;
/** Every launch that got past the permission hook and the board. */
let launches: string[];
/** Every worker launch the permission hook saw. */
let asked: string[];
let permission: Permission;
let dialogs: Array<(allow: boolean) => void>;
let profile: string;
/** Keeps a launch that has taken its ticket from finishing, as while its pane opens. */
let opening: Promise<void> | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "reconnect-"));
  open = [];
  live = new Map();
  launches = [];
  asked = [];
  permission = "allow";
  dialogs = [];
  profile = "same";
  opening = undefined;
});
afterEach(() => {
  for (const s of open) s.dispose();
  rmSync(dir, { recursive: true, force: true });
});

async function start(sessionManager: SessionManager, reason: "startup" | "resume" = "startup"): Promise<World> {
  const w = { notes: [], errors: [], confirms: [], answer: () => true } as unknown as World;
  let status: string | undefined;
  w.status = () => status ?? "";

  const factory = (pi: ExtensionAPI) => {
    w.pi = pi;
    const director = registerDirector(pi, {
      directory: () => dir,
      available: () => true, lookup: () => undefined, busy: (name) => live.has(name),
      live: () => [...live.keys()].map((name) => ({ name, sessionFile: join(dir, name) })), occupied: () => live.size, profile: () => profile,
    });
    w.wake = director.wake;
    pi.on("session_start", (event, ctx) => {
      director.recover(ctx, [...live.values()], event.reason === "reload");
    });
    // A permission extension. "ask" is a dialog that an abort dismisses as a refusal; "hang" ignores aborts.
    pi.on("tool_call", async (event, ctx) => {
      if (event.toolName !== "subagent") return;
      asked.push((event.input as { name: string }).name);
      if (permission === "deny") return { block: true, reason: "denied by the user" };
      if (permission === "allow") return;
      const allowed = await new Promise<boolean>((resolve) => {
        dialogs.push(resolve);
        if (permission === "ask") ctx.signal?.addEventListener("abort", () => resolve(false));
      });
      if (!allowed) return { block: true, reason: "denied by the user" };
    });
    pi.registerTool({
      name: "subagent", label: "s", description: "s",
      parameters: Type.Object({ name: Type.String(), agent: Type.String(), task: Type.String() }),
      async execute(callId, params) {
        const assignment = director.scheduled(callId, "subagent", params) ?? director.claim(params.name);
        assert.ok(assignment);
        live.set(params.name, assignment.runId);
        launches.push(params.name);
        await opening;
        return { content: [{ type: "text", text: "started" }], details: { id: assignment.runId } };
      },
    });
  };

  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({
    cwd: dir, agentDir: dir, settingsManager, extensionFactories: [factory],
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await resourceLoader.reload();
  const faux = fauxProvider();
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
  modelRuntime.registerNativeProvider(faux.provider);
  let requests = 0;
  w.requests = () => requests;
  scripts.set(w, (...responses) => faux.appendResponses(responses.map((r) => () => (requests++, r))));

  const { session } = await createAgentSession({
    cwd: dir, agentDir: dir, model: faux.getModel(), modelRuntime, resourceLoader, settingsManager, sessionManager,
    sessionStartEvent: { type: "session_start", reason },
  });
  open.push(session);
  w.session = session;
  await session.bindExtensions({
    mode: "rpc",
    uiContext: {
      notify: (m: string) => void w.notes.push(m),
      setStatus: (_: string, v?: string) => void (status = v),
      confirm: async (title: string, message: string) => (w.confirms.push(`${title}\n${message}`), w.answer()),
    } as any,
    onError: (e) => void w.errors.push(e.error),
  });
  await tick();
  return w;
}

const scripts = new WeakMap<World, (...r: any[]) => void>();
const respond = (w: World, ...r: any[]) => scripts.get(w)!(...r);
const tick = () => new Promise((r) => setTimeout(r, 20));
const until = async (check: () => unknown) => {
  for (let i = 0; !check(); i++) {
    assert.ok(i < 200, `timed out waiting for ${check}`);
    await tick();
  }
};
let calls = 0;
const task = (args: object) =>
  fauxAssistantMessage(fauxToolCall("director_task", args as any, { id: `call_${++calls}` }), { stopReason: "toolUse" });
const done = () => fauxAssistantMessage("ok");
const cmd = (w: World, args: string) => w.session.prompt(`/heswiredin ${args}`);
async function director(w: World, ...actions: object[]) {
  respond(w, ...actions.map(task), done());
  await w.session.prompt("go");
  await tick();
}
/** `/heswiredin reconnect`, with the director doing as it is asked. */
async function reconnect(w: World) {
  respond(w, task({ action: "show" }), done());
  await cmd(w, "reconnect");
  await tick();
  await w.session.agent.waitForIdle();
  await tick();
}
const board = () => new Board(dir);
const queued = () => board().queue.map((t) => t.owner);
const assign = (n: number) => ({ action: "assign", id: `T${n}`, owner: `w${n}`, agent: "worker" });
const create = (n: number) => ({ action: "create", title: `job ${n}`, checks: ["done"], files: [`f${n}`] });
const file = () => SessionManager.create(dir, join(dir, "sessions"));

/** One worker running, one queued behind it. */
async function runningAndQueued(w: World) {
  await cmd(w, "on");
  await cmd(w, "limit 1");
  await director(w, create(1), create(2), assign(1), assign(2));
  assert.deepEqual(launches, ["w1"]);
  assert.deepEqual(queued(), ["w2"]);
}

/** After a reconnect with w1 still running: nothing starts until its slot is free, then w2 starts once. */
async function onlyTheQueuedOneStarts(w: World) {
  assert.deepEqual(launches, ["w1"], "the running worker is not launched again");
  await cmd(w, "limit 2");
  await tick();
  await onlyTheQueuedOneStarted(w);
}

async function onlyTheQueuedOneStarted(w: World) {
  assert.deepEqual(launches, ["w1", "w2"]);
  assert.deepEqual(queued(), []);
  await cmd(w, "pause");
  await cmd(w, "resume");
  await cmd(w, "reconnect");
  await tick();
  assert.deepEqual(launches, ["w1", "w2"], "a consumed ticket is not replayed");
  assert.deepEqual(w.errors, []);
}

describe("reconnecting a director queue", () => {
  it("after /reload, with one worker running and one queued", async () => {
    const w = await start(SessionManager.inMemory(dir));
    await runningAndQueued(w);
    await w.session.reload();
    await tick();
    assert.match(w.notes.at(-1)!, /disconnected: restored after \/reload; .*\/heswiredin reconnect/);
    await cmd(w, "limit 2"); // free capacity alone must not launch through the old context
    await tick();
    assert.deepEqual(launches, ["w1"]);
    await cmd(w, "limit 1");

    const requests = w.requests();
    await reconnect(w);
    assert.equal(w.confirms.length, 1);
    assert.match(w.confirms[0], /1 queued; restored after \/reload[\s\S]*starts a director turn[\s\S]*billed/);
    assert.equal(w.requests(), requests + 2, "one turn: the call and its answer");
    await onlyTheQueuedOneStarts(w);
  });

  it("after a cold restart, with one worker running and one queued", async () => {
    const w = await start(file());
    await runningAndQueued(w);
    const path = w.session.sessionFile!;
    w.session.dispose();
    const r = await start(SessionManager.open(path, join(dir, "sessions")), "resume");
    assert.match(r.notes.at(-1)!, /restored after a restart/);
    await reconnect(r);
    await onlyTheQueuedOneStarts(r);
  });

  it("after /tree: stays off on a branch without the mode, and needs a fresh context back on it", async () => {
    const w = await start(SessionManager.inMemory(dir));
    await director(w); // a turn before the mode
    const before = w.session.sessionManager.getLeafId()!;
    await runningAndQueued(w);
    const wired = w.session.sessionManager.getLeafId()!;
    const saved = JSON.stringify([board().queue, board().policy]);

    await w.session.navigateTree(before);
    live.delete("w1"); // a free slot changes nothing
    await tick();
    await cmd(w, "reconnect");
    assert.match(w.notes.at(-1)!, /requires interactive director mode/);
    assert.equal(w.confirms.length, 0);
    assert.equal(JSON.stringify([board().queue, board().policy]), saved, "the board belongs to the session, not the branch");

    await w.session.navigateTree(wired);
    await tick();
    assert.match(w.notes.join("\n"), /disconnected: session branch changed/);
    assert.deepEqual(launches, ["w1"], "the context of the other branch is not reused");
  });

  it("after /tree within the mode, with one worker running and one queued", async () => {
    const w = await start(SessionManager.inMemory(dir));
    await runningAndQueued(w);
    const here = w.session.sessionManager.getLeafId()!;
    await director(w, { action: "show" });
    await w.session.navigateTree(here);
    assert.match(w.notes.at(-1)!, /session branch changed/);
    await reconnect(w);
    await onlyTheQueuedOneStarts(w);
  });

  for (const kind of ["ask", "hang"] as const) {
    it(`after Esc during a permission prompt that ${kind === "ask" ? "closes as a refusal" : "stays open"}`, async () => {
      const w = await start(SessionManager.inMemory(dir));
      await cmd(w, "on");
      await director(w, create(1), create(2), assign(1));
      permission = kind;
      respond(w, task(assign(2)));
      const turn = w.session.prompt("go");
      await until(() => dialogs.length === 1);
      await w.session.abort();
      await turn;
      assert.deepEqual(queued(), ["w2"], "the ticket is kept, not failed");
      assert.equal(board().attempt("T2"), undefined);
      assert.equal(w.notes.filter((n) => /turn interrupted during dispatch/.test(n)).length, 1, "reported once");
      await cmd(w, "limit 3");
      await tick();
      assert.deepEqual(asked, ["w1", "w2"], "the aborted context is not used again");

      permission = "allow";
      await reconnect(w);
      assert.deepEqual(launches, ["w1", "w2"], "not blocked by the old prompt");
      dialogs[0](true); // the abandoned prompt is approved after all
      await tick();
      await onlyTheQueuedOneStarted(w);
    });
  }

  it("keeps a ticket whose prompt was opened in the background when the turn is aborted", async () => {
    const w = await start(SessionManager.inMemory(dir));
    await runningAndQueued(w);
    await w.session.reload();
    permission = "ask";
    await cmd(w, "limit 2");
    // The reconnect's own call returns at once; its prompt is still open when the next request is aborted.
    respond(w, task({ action: "show" }));
    respond(w, done());
    const hold = Promise.withResolvers<void>();
    w.pi.on("turn_end", () => hold.promise);
    await cmd(w, "reconnect");
    await until(() => dialogs.length === 1);
    const aborted = w.session.abort();
    hold.resolve();
    await aborted;
    await tick();
    assert.deepEqual(queued(), ["w2"]);
    assert.equal(board().attempt("T2"), undefined);
    assert.deepEqual(launches, ["w1"]);
  });

  /** w1 runs, w2 and w3 are queued, and a director turn that has already called director_task is held open. */
  async function heldTurn(w: World) {
    await runningAndQueued(w);
    await director(w, create(3), assign(3));
    const hold = Promise.withResolvers<void>();
    let held = false;
    w.pi.on("turn_end", () => ((held = true), hold.promise));
    respond(w, task({ action: "show" })); // aborted before a second request
    const turn = w.session.prompt("go");
    await until(() => held);
    return {
      /** Esc; the turn stays open, still unwinding, until `end`. */
      abort: () => {
        const aborted = w.session.abort();
        return { end: async () => { hold.resolve(); await aborted; await turn; await tick(); } };
      },
    };
  }

  /** w3 is still queued and unasked, then starts once after a reconnect. */
  async function restIsDisconnected(w: World) {
    assert.deepEqual(asked, ["w1", "w2"]);
    assert.deepEqual(queued(), ["w3"]);
    assert.equal(w.notes.filter((n) => /disconnected: turn interrupted during dispatch/.test(n)).length, 1, "reported once");
    w.wake();
    await tick();
    assert.deepEqual(asked, ["w1", "w2"], "a later wake doesn't use the old context");
    await reconnect(w);
    assert.deepEqual(launches, ["w1", "w2", "w3"]);
    assert.deepEqual(w.errors, []);
  }

  it("Esc during a launch that a finished worker started keeps that launch and holds the next", async () => {
    const w = await start(SessionManager.inMemory(dir));
    const turn = await heldTurn(w);
    const pane = Promise.withResolvers<void>();
    opening = pane.promise;
    await cmd(w, "limit 3");
    live.delete("w1");
    w.wake();
    await until(() => launches.length === 2);
    const { end } = turn.abort();
    pane.resolve();
    await end();
    assert.equal(board().attempt("T2")?.status, "running", "the committed launch completed");
    assert.equal(board().attempt("T2")?.runId, live.get("w2"));
    await restIsDisconnected(w);
  });

  it("Esc during a launch that show started keeps that launch and holds the next", async () => {
    const w = await start(SessionManager.inMemory(dir));
    await runningAndQueued(w);
    await director(w, create(3), assign(3));
    await w.session.reload();
    await cmd(w, "limit 3");
    const pane = Promise.withResolvers<void>();
    opening = pane.promise;
    const hold = Promise.withResolvers<void>();
    w.pi.on("turn_end", () => hold.promise);
    respond(w, task({ action: "show" })); // aborted before a second request
    const turn = w.session.prompt("go");
    await until(() => launches.length === 2);
    const aborted = w.session.abort();
    pane.resolve();
    hold.resolve();
    await Promise.all([aborted, turn]);
    await tick();
    assert.equal(board().attempt("T2")?.status, "running");
    await restIsDisconnected(w);
  });

  it("starts nothing when a worker finishes while an aborted turn is still unwinding", async () => {
    const w = await start(SessionManager.inMemory(dir));
    const turn = await heldTurn(w);
    const { end } = turn.abort();
    await cmd(w, "limit 3"); // also wakes the queue
    live.delete("w1");
    w.wake();
    await tick();
    await end();
    assert.deepEqual(asked, ["w1"], "no permission prompt either");
    assert.deepEqual(queued(), ["w2", "w3"]);
    assert.equal(board().attempt("T2"), undefined);
    assert.match(w.notes.at(-1)!, /disconnected: turn interrupted during dispatch/);
    await reconnect(w);
    assert.deepEqual(launches, ["w1", "w2", "w3"]);
  });

  it("still applies the current permissions: a refusal is a failed launch, not a bypass", async () => {
    const w = await start(SessionManager.inMemory(dir));
    await runningAndQueued(w);
    await w.session.reload();
    await cmd(w, "limit 2");
    permission = "deny";
    // One more answer than usual, for the message that reports the failed launch.
    respond(w, task({ action: "show" }), done(), done());
    await cmd(w, "reconnect");
    await until(() => board().attempt("T2"));
    await w.session.agent.waitForIdle();
    assert.deepEqual(asked, ["w1", "w2"]);
    assert.deepEqual(launches, ["w1"]);
    assert.match(board().show("T2"), /launch failed[\s\S]*denied by the user/);
  });

  it("sends nothing while a hold would keep the queue from moving", async () => {
    const w = await start(SessionManager.inMemory(dir));
    await runningAndQueued(w);
    await w.session.reload();
    const requests = w.requests();
    const refused = async (reason: RegExp) => {
      await cmd(w, "reconnect");
      await tick();
      assert.match(w.notes.at(-1)!, reason);
      assert.match(w.notes.at(-1)!, /Nothing was sent/);
    };
    await cmd(w, "pause");
    await refused(/user hold/);
    await cmd(w, "resume");
    writeFileSync(join(dir, "w1"), `{"type":"session"}\n${JSON.stringify({ type: "usage", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 2 } } })}\n`);
    await cmd(w, "budget 1");
    await refused(/budget \$1 reached/);
    await cmd(w, "budget off");
    profile = "edited";
    await refused(/T2: worker profile, session or prompt changed; cancel and reauthorize/);
    profile = "same";
    assert.equal(w.confirms.length, 0);
    assert.equal(w.requests(), requests);
    assert.deepEqual(launches, ["w1"]);
    await reconnect(w);
    await onlyTheQueuedOneStarts(w);
  });

  it("a pause made while the reconnect turn runs still holds", async () => {
    const w = await start(SessionManager.inMemory(dir));
    await runningAndQueued(w);
    await w.session.reload();
    await cmd(w, "limit 2");
    w.pi.on("agent_start", () => cmd(w, "pause"));
    await reconnect(w);
    assert.deepEqual(launches, ["w1"]);
    assert.deepEqual(queued(), ["w2"]);
    assert.equal(board().policy.paused, true);
  });

  it("a lost worker pauses the queue, and reconnecting does not override that", async () => {
    const w = await start(file());
    await runningAndQueued(w);
    const path = w.session.sessionFile!;
    w.session.dispose();
    live.clear(); // its launch was never confirmed
    const r = await start(SessionManager.open(path, join(dir, "sessions")), "resume");
    await cmd(r, "reconnect");
    assert.match(r.notes.at(-1)!, /user hold; \/heswiredin resume after inspection/);
    assert.equal(r.confirms.length, 0);
    assert.deepEqual(launches, ["w1"]);
  });

  it("starts no turn when declined, repeated, needless or overtaken by a branch change", async () => {
    const w = await start(SessionManager.inMemory(dir));
    await cmd(w, "on");
    await cmd(w, "reconnect");
    assert.match(w.notes.at(-1)!, /Nothing is queued/);
    await cmd(w, "limit 1");
    await director(w, create(1), create(2), assign(1), assign(2));
    await cmd(w, "reconnect");
    assert.match(w.notes.at(-1)!, /already connected/);
    assert.equal(w.confirms.length, 0);
    const leaf = w.session.sessionManager.getLeafId()!;

    await w.session.reload();
    const requests = w.requests();
    w.answer = () => false;
    await cmd(w, "reconnect");
    assert.match(w.notes.at(-1)!, /Not reconnected\. Nothing was sent/);

    const open = Promise.withResolvers<boolean>();
    w.answer = () => open.promise;
    const first = cmd(w, "reconnect");
    await until(() => w.confirms.length === 2);
    await cmd(w, "reconnect");
    assert.match(w.notes.at(-1)!, /already waiting for confirmation/);
    w.pi.appendEntry("other", {});
    await w.session.navigateTree(leaf);
    open.resolve(true);
    await first;
    await tick();
    assert.match(w.notes.at(-1)!, /session changed meanwhile\. Nothing was sent/);
    assert.equal(w.requests(), requests);
    assert.deepEqual(launches, ["w1"]);
  });

  it("says so when the director ends the turn without reconnecting", async () => {
    const w = await start(SessionManager.inMemory(dir));
    await runningAndQueued(w);
    await w.session.reload();
    respond(w, done());
    await cmd(w, "reconnect");
    await tick();
    assert.match(w.notes.at(-1)!, /disconnected: restored after \/reload/);
    assert.deepEqual(queued(), ["w2"]);
    await reconnect(w);
    await onlyTheQueuedOneStarts(w);
  });
});
