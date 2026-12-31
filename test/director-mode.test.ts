import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ENTRY_TYPE, parseCommand, registerMode, type DirectorMode } from "../pi-extension/subagents/director/mode.ts";

// These tests run real pi sessions with a scripted model, so tool restoration, /reload, /tree and
// forks behave as in pi rather than as in a fake of it.

const DIRECTOR = [
  "read", "subagent", "subagent_message", "subagent_interrupt", "subagent_status", "subagents_list",
  "ask_user_question", "director_task",
];
const CONTRACT_TOOLS = DIRECTOR.filter((n) => n !== "read" && n !== "director_task");

type Request = { tools: string[]; prompt: string };

interface World {
  session: AgentSession;
  mode: DirectorMode;
  pi: ExtensionAPI;
  requests: Request[];
  executed: string[];
  notes: string[];
  errors: string[];
  status: Map<string, string | undefined>;
  hooks: { available: () => boolean; summary: () => string; tasks: () => string; prompt: () => string };
  /** Calls that reach the scheduler, the workspace actions or the queue. */
  effects: string[];
  respond: (...r: any[]) => void;
}

let dir: string;
let open: AgentSession[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wired-"));
  open = [];
});
afterEach(() => {
  for (const s of open) s.dispose();
  rmSync(dir, { recursive: true, force: true });
});

async function start(
  sessionManager: SessionManager,
  opts: { systemPrompt?: string; reason?: "startup" | "resume" | "fork" | "new"; extra?: (pi: ExtensionAPI) => void; noDirectorTask?: boolean } = {},
): Promise<World> {
  const w = { effects: [], requests: [], executed: [], notes: [], errors: [], status: new Map() } as unknown as World;
  w.hooks = { available: () => true, summary: () => "2 running\n1 done", tasks: () => "T1 build", prompt: () => "T1: build [running]" };

  const tool = (pi: ExtensionAPI, name: string, extra: object = {}) =>
    pi.registerTool({
      name, label: name, description: name, parameters: Type.Object({}),
      promptGuidelines: [`Guideline of ${name}.`],
      async execute() {
        w.executed.push(name);
        return { content: [{ type: "text", text: "ok" }], details: undefined };
      },
      ...extra,
    });

  const factory = (pi: ExtensionAPI) => {
    w.pi = pi;
    w.mode = registerMode(pi, {
      available: () => w.hooks.available(), summary: () => w.hooks.summary(),
      tasks: () => w.hooks.tasks(), prompt: () => w.hooks.prompt(),
      control: (input) => (w.effects.push(input), "controlled"),
      reconnect: async () => (w.effects.push("reconnect"), "reconnected"),
      workspace: async (input) => (w.effects.push(input), "done"),
      changed: () => void w.effects.push("wake"),
    });
    for (const name of CONTRACT_TOOLS) tool(pi, name);
    if (!opts.noDirectorTask) tool(pi, "director_task", { defaultActive: false });
    tool(pi, "web_enable");
    tool(pi, "web_search", { defaultActive: false });
    tool(pi, "scripted", { defaultActive: false, exposure: "codemode" });
    opts.extra?.(pi);
  };

  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({
    cwd: dir, agentDir: dir, settingsManager, extensionFactories: [factory],
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    systemPrompt: opts.systemPrompt,
  });
  await resourceLoader.reload();
  const faux = fauxProvider();
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
  modelRuntime.registerNativeProvider(faux.provider);
  w.respond = (...responses) =>
    faux.appendResponses(
      responses.map((r) => (context: any) => {
        w.requests.push({
          tools: getCurrentTools(context.messages).map((t) => t.name).sort(),
          prompt: getCurrentSystemPrompt(context.messages) ?? "",
        });
        return r;
      }),
    );

  const { session } = await createAgentSession({
    cwd: dir, agentDir: dir, model: faux.getModel(), modelRuntime, resourceLoader, settingsManager, sessionManager,
    sessionStartEvent: { type: "session_start", reason: opts.reason ?? "startup" },
  });
  open.push(session);
  w.session = session;
  await session.bindExtensions({
    mode: "rpc",
    uiContext: {
      notify: (m: string) => void w.notes.push(m),
      setStatus: (k: string, v?: string) => void w.status.set(k, v),
    } as any,
    onError: (e) => void w.errors.push(e.error),
  });
  return w;
}

const sorted = (names: string[]) => [...names].sort();
const active = (w: World) => sorted(w.session.getActiveToolNames());
const cmd = (w: World, args = "") => w.session.prompt(`/heswiredin${args ? ` ${args}` : ""}`);
const say = async (w: World, text = "hi", ...responses: any[]) => {
  w.respond(...(responses.length ? responses : [fauxAssistantMessage("ok")]));
  await w.session.prompt(text);
};
const persisted = () => SessionManager.create(dir, join(dir, "sessions"));
const reopen = (w: World) => SessionManager.open(w.session.sessionFile!, join(dir, "sessions"));
const last = (w: World) => w.requests.at(-1)!;

describe("director mode: switching", () => {
  it("leaves a normal session alone", async () => {
    const w = await start(SessionManager.inMemory(dir));
    const before = active(w);
    assert.ok(before.includes("bash") && !before.includes("director_task"));
    await say(w);
    assert.deepEqual(last(w).tools, before);
    assert.match(last(w).prompt, /coding assistant running inside pi/);
    assert.doesNotMatch(last(w).prompt, /director_|You are now the director/);
    assert.equal(w.status.get("heswiredin"), undefined);
    assert.deepEqual(w.errors, []);
  });

  it("toggles, keeps to the allowed tools and restores the exact previous ones", async () => {
    const w = await start(SessionManager.inMemory(dir));
    w.pi.setActiveTools(["read", "bash", "subagent", "ask_user_question", "web_search"]);
    const before = active(w);
    await cmd(w);
    assert.equal(w.mode.active(), true);
    // Tools that were inactive before are not granted.
    assert.deepEqual(active(w), sorted(["read", "subagent", "ask_user_question", "director_task"]));
    assert.equal(w.status.get("heswiredin"), "WIRED IN · 2 running 1 done");
    await cmd(w);
    assert.equal(w.mode.active(), false);
    assert.deepEqual(active(w), before);
    assert.equal(w.status.get("heswiredin"), undefined);
  });

  it("does not lose the snapshot when switched on twice", async () => {
    const w = await start(SessionManager.inMemory(dir));
    const before = active(w);
    await cmd(w, "on");
    await cmd(w, "ON");
    assert.match(w.notes.at(-1)!, /already on/);
    await cmd(w, "off");
    assert.deepEqual(active(w), before);
    await cmd(w, "off");
    assert.match(w.notes.at(-1)!, /already off/);
  });

  it("refuses without Rex, subagent or director_task", async () => {
    const w = await start(SessionManager.inMemory(dir));
    const before = active(w);
    w.hooks.available = () => false;
    await cmd(w, "on");
    w.hooks.available = () => { throw new Error("boom"); };
    await cmd(w, "do something");
    assert.match(w.notes.at(-1)!, /boom.*not sent/);
    w.hooks.available = () => true;
    assert.deepEqual(active(w), before);
    w.pi.setActiveTools(["read"]);
    await cmd(w, "on");
    assert.match(w.notes.at(-1)!, /subagent tool is not active/);
    assert.equal(w.mode.active(), false);
    assert.equal(w.requests.length, 0);

    const w2 = await start(SessionManager.inMemory(dir), { noDirectorTask: true });
    await cmd(w2, "on");
    assert.match(w2.notes.at(-1)!, /director_task tool is not registered/);
    assert.equal(w2.mode.active(), false);
  });

  it("refuses to change while pi is running, but still answers status and tasks", async () => {
    const w = await start(SessionManager.inMemory(dir), {
      extra: (pi) => {
        pi.on("agent_start", async () => {
          for (const args of ["", "off", "do more", "status", "tasks"]) await w.session.prompt(`/heswiredin ${args}`);
        });
      },
    });
    await cmd(w, "on");
    w.notes.length = 0;
    await say(w);
    assert.equal(w.mode.active(), true);
    assert.equal(w.notes.filter((n) => /pi is busy/.test(n)).length, 3);
    assert.match(w.notes[3], /Director mode is on\.\nTools: read, subagent/);
    assert.equal(w.notes[4], "T1 build");
    assert.equal(w.requests.length, 1);
  });

  it("sends a directive, also one that starts with a keyword", async () => {
    const w = await start(SessionManager.inMemory(dir));
    w.respond(fauxAssistantMessage("ok"));
    await cmd(w, "status page is broken, fix it");
    await w.session.agent.waitForIdle();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(w.mode.active(), true);
    assert.equal(w.requests.length, 1);
    const user = w.session.messages.find((m) => m.role === "user") as any;
    assert.equal(user.content[0].text, "status page is broken, fix it");
  });
});

describe("director mode: command grammar", () => {
  const sha = "a1".repeat(20);
  const malformed = [
    "on now", "off please", "on 1", "off.", "status 2", "status?", "tasks all", "reconnect now", "reconnect T1", "reconnect.", "pause now", "resume all", "pause T1",
    "limit", "limit 0", "limit -1", "limit 1.5", "limit 1e3", "limit abc", "limit two", "limit 2 3", "limit 2 workers",
    "limit=2", "limit: 2", "limit 2.", "limit 9007199254740992", `limit ${"9".repeat(400)}`,
    "budget", "budget 0", "budget -5", "budget $5", "budget 5 USD", "Budget 5 usd", "budget 5 US dollars", "budget USD 5",
    "budget 5usd", "budget 1,5", "budget 1e400", "budget NaN", "budget Infinity", "budget off now", "budget:5",
    `budget ${"9".repeat(400)}`, `budget 0.${"0".repeat(400)}1`,
    "strict", "strict 1", "strict yes", "strict on now", "strict=on", "strict on for every task", "strict review please", "strict off until Monday", "strict enable",
    "cancel", "cancel 1", "cancel T1 T2", "cancel T1 and T2", "cancel all", "prioritize", "prioritize T1 now", "prioritize first",
    "review", "review 1", "review T1 abc", "review T1 -1", "review T1 2 3", "review T1 99999999999999999999",
    "integrate", "integrate T1", `integrate 1 ${sha}`, "integrate T1 abc1234", `integrate T1 ${sha} now`,
    "cleanup", "cleanup 1", `cleanup T1 ${sha}`, "cleanup T1 force",
    // An amount or a task ID first: never a prompt, however much follows.
    "budget 5 dollars per day", "budget $5 for this session only", "budget €5 max per run", "budget USD 5 per day",
    "budget off for the rest of today", "budget: 5 dollars per day", "budget=5 and then fix the tests",
    "budget -5 dollars a day", "budget .5 each hour", "limit 5 requests per second in the gateway",
    "limit 2 then fix the parser", "limit off for now please thanks", "review T1 2 extra", "review T1 and report back",
    "review T1, then merge it", "review T1-T3 before lunch", "cancel T1 because it is stale", "cancel #T1 right away",
    "prioritize T2 over everything else",
  ];
  const directives = [
    "status page is broken, fix it", "do something", "do more", "on it: fix the login bug", "off-by-one error in the parser",
    "status: the build fails, fix it", "tasks are failing in CI", "pause button does nothing", "reconnect the websocket client", "resume the work on the parser",
    "limit the API to 5 requests per second", "budget page shows 5 USD twice",
    "cancel button is broken", "prioritize the failing tests", "review auth.ts", "review the changes from T1",
    "budgeting screen is wrong", "budget off-by-one error in the totals", "review t1.ts for leaks",
    "strict typing", "strict mode is missing in tsconfig", "strict on-call rotation page",
    "limit retries to 3", "cancel the T1 button handler", "statuses\nshould refresh", "fix limit 2",
  ];

  it("tells commands, mistyped commands and directives apart", () => {
    for (const input of malformed) assert.equal(parseCommand(input).kind, "invalid", input);
    for (const input of directives) assert.equal(parseCommand(input).kind, "directive", input);
    for (const input of ["", "on", " OFF ", "Status", "tasks"]) assert.equal(parseCommand(input).kind, "mode", input);
    assert.deepEqual(parseCommand("Reconnect"), { kind: "reconnect" });
    for (const input of ["limit 2", "budget 5", "budget .5", "budget OFF", "pause", "resume", "strict on", "Strict review", "strict off", "cancel t1", "prioritize T12"]) {
      assert.deepEqual(parseCommand(input), { kind: "control", input: input.toLowerCase() }, input);
    }
    for (const input of ["review T1", "review T1 20", `integrate T1 ${sha}`, `integrate T1 ${"b".repeat(64)}`, "cleanup T1"]) {
      assert.deepEqual(parseCommand(input), { kind: "workspace", input: input.toLowerCase() }, input);
    }
  });

  for (const state of ["off", "on"]) {
    it(`changes, sends and wakes nothing for a mistyped command while ${state}`, async () => {
      const w = await start(SessionManager.inMemory(dir));
      if (state === "on") await cmd(w, "on");
      const tools = active(w);
      const entries = w.session.sessionManager.getEntries().length;
      w.effects.length = 0;
      for (const input of malformed) {
        w.notes.length = 0;
        await cmd(w, input);
        assert.match(w.notes.join("\n"), /usage: \/heswiredin .*Nothing was changed or sent/, input);
      }
      assert.equal(w.mode.active(), state === "on");
      assert.deepEqual(active(w), tools);
      assert.equal(w.session.sessionManager.getEntries().length, entries);
      assert.deepEqual(w.effects, []);
      assert.equal(w.requests.length, 0);
    });
  }

  it("runs valid commands only while on", async () => {
    const w = await start(SessionManager.inMemory(dir));
    await cmd(w, "budget 5");
    assert.match(w.notes.at(-1)!, /switch on before/);
    await cmd(w, "reconnect");
    assert.match(w.notes.at(-1)!, /requires interactive director mode/);
    assert.deepEqual(w.effects, []);
    await cmd(w, "on");
    w.effects.length = 0;
    await cmd(w, "Budget 5");
    await cmd(w, "limit 2");
    await cmd(w, "reconnect");
    assert.deepEqual(w.effects, ["budget 5", "limit 2", "reconnect"]);
    assert.equal(w.notes.at(-1), "reconnected");
    assert.equal(w.requests.length, 0);
  });
});

describe("director mode: runs", () => {
  it("uses the dedicated prompt for user and custom messages, and drops it when off", async () => {
    const w = await start(SessionManager.inMemory(dir));
    await say(w);
    await cmd(w, "on");
    await say(w);
    assert.deepEqual(last(w).tools, sorted(DIRECTOR));
    assert.match(last(w).prompt, /You are now the director/);
    assert.match(last(w).prompt, /<director_tasks>\nT1: build \[running\]/);
    assert.match(last(w).prompt, /Guideline of subagent\./);
    assert.doesNotMatch(last(w).prompt, /Guideline of web_enable/);

    w.hooks.prompt = () => "T1: build [done]";
    w.respond(fauxAssistantMessage("ok"));
    await w.session.sendCustomMessage({ customType: "result", content: "done", display: true }, { triggerTurn: true });
    assert.match(last(w).prompt, /You are now the director/);
    assert.match(last(w).prompt, /T1: build \[done\]/);

    await cmd(w, "off");
    await say(w);
    assert.doesNotMatch(last(w).prompt, /director_|You are now the director/);
    assert.match(last(w).prompt, /coding assistant running inside pi/);
    assert.ok(last(w).tools.includes("bash") && !last(w).tools.includes("director_task"));
  });

  it("keeps the user's own system prompt and rules", async () => {
    const w = await start(SessionManager.inMemory(dir), {
      systemPrompt: "You are Peanut.",
      extra: (pi) => {
        pi.on("before_agent_start", (event) => { event.systemPromptOptions.sections.rules = "- Always use tabs."; });
      },
    });
    await cmd(w, "on");
    await say(w);
    assert.match(last(w).prompt, /^You are Peanut\./);
    assert.match(last(w).prompt, /<rules>\n- Always use tabs\.\n<\/rules>/);
    assert.match(last(w).prompt, /<director_mode>[\s\S]*You are now the director/);
  });

  it("adds the prompt to one forced by another extension, and survives a failing hook", async () => {
    const w = await start(SessionManager.inMemory(dir));
    await cmd(w, "on");
    w.hooks.prompt = () => { throw new Error("boom"); };
    await say(w);
    assert.match(last(w).prompt, /You are now the director/);
    assert.deepEqual(w.errors, []);

    const handlers = new Map<string, any>();
    const entries = [{ type: "custom", customType: ENTRY_TYPE, data: { active: true, sessionId: "s", tools: ["subagent"] } }];
    registerMode(
      { on: (n: string, h: any) => handlers.set(n, h), registerCommand() {}, getActiveTools: () => [], getAllTools: () => [], setActiveTools() {} } as any,
      { available: () => true, summary: () => "", tasks: () => "", prompt: () => "BOARD" },
    );
    handlers.get("session_start")({ reason: "startup" }, { ui: { setStatus() {} }, sessionManager: { getBranch: () => entries, getSessionId: () => "s" } });
    const systemPromptOptions = { forceSystemPrompt: "FORCED", toolGuidelines: {}, promptGuidelines: [], sections: {} };
    handlers.get("before_agent_start")({ systemPromptOptions });
    assert.match(systemPromptOptions.forceSystemPrompt, /^FORCED\n\n<director_mode>[\s\S]*BOARD/);
  });

  it("blocks other tools, including tools activated meanwhile and nested calls", async () => {
    const w = await start(SessionManager.inMemory(dir), {
      extra: (pi) => {
        // Like pi-web-access re-adding its loader, but after the mode's own handler.
        pi.on("before_agent_start", (event) => { event.systemPromptOptions.selectedTools.push("web_enable"); });
        pi.registerTool({
          name: "subagents_list", label: "l", description: "l", parameters: Type.Object({}),
          async execute(_id, _p, _s, _u, ctx) {
            const r = await ctx.executeTool("scripted", {});
            return { content: r.result.content, details: undefined };
          },
        });
      },
    });
    await cmd(w, "on");
    await say(
      w, "go",
      fauxAssistantMessage([fauxToolCall("web_enable", {}), fauxToolCall("subagents_list", {}), fauxToolCall("subagent", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage("ok"),
    );
    assert.deepEqual(w.executed, ["subagent"]);
    const results = w.session.messages.filter((m) => m.role === "toolResult") as any[];
    // A handler that runs later can still declare it for one request, but it is not callable and is gone after that.
    assert.deepEqual(last(w).tools, sorted(DIRECTOR));
    assert.match(results[0].content[0].text, /web_enable not found/);
    assert.match(results[1].content[0].text, /Director mode: scripted is not available/);
  });

  it("blocks a tool that becomes active during a turn", async () => {
    const w = await start(SessionManager.inMemory(dir), {
      extra: (pi) => pi.on("message_end", () => pi.setActiveTools([...pi.getActiveTools(), "web_search"])),
    });
    await cmd(w, "on");
    const call = () => fauxAssistantMessage(fauxToolCall("web_search", {}), { stopReason: "toolUse" });
    await say(w, "go", call(), call(), fauxAssistantMessage("ok"));
    assert.deepEqual(w.executed, []);
  });

  it("removes tools registered while on", async () => {
    const w = await start(SessionManager.inMemory(dir));
    const before = active(w);
    await cmd(w, "on");
    w.pi.registerTool({ name: "late", label: "l", description: "l", parameters: Type.Object({}), async execute() { throw new Error("no"); } });
    assert.ok(active(w).includes("late"));
    await say(w);
    assert.deepEqual(last(w).tools, sorted(DIRECTOR));
    await cmd(w, "off");
    assert.deepEqual(active(w), before);
  });

  it("blocks director_task while off", async () => {
    const w = await start(SessionManager.inMemory(dir));
    w.pi.setActiveTools([...w.pi.getActiveTools(), "director_task"]);
    await say(w, "go", fauxAssistantMessage(fauxToolCall("director_task", {}), { stopReason: "toolUse" }), fauxAssistantMessage("ok"));
    assert.deepEqual(w.executed, []);
  });
});

describe("director mode: sessions", () => {
  it("survives /reload with the exact snapshot", async () => {
    const w = await start(SessionManager.inMemory(dir));
    w.pi.setActiveTools(["read", "bash", "subagent"]); // web_enable off: a reload re-activates it
    await cmd(w, "on");
    await say(w);
    await w.session.reload();
    assert.equal(w.mode.active(), true);
    assert.deepEqual(active(w), sorted(["read", "subagent", "director_task"]));
    await cmd(w, "off");
    assert.deepEqual(active(w), sorted(["read", "bash", "subagent"]));
  });

  it("is still on after resume, and off restores the tools", async () => {
    const w = await start(persisted());
    const before = active(w);
    await cmd(w, "on");
    await say(w);
    const r = await start(reopen(w), { reason: "resume" });
    assert.equal(r.mode.active(), true);
    assert.deepEqual(active(r), sorted(DIRECTOR));
    await cmd(r, "off");
    assert.deepEqual(active(r), before);
  });

  it("does not come back with the director's tools when resumed after off without a request", async () => {
    const w = await start(persisted());
    const before = active(w);
    await cmd(w, "on");
    await say(w);
    await cmd(w, "off");
    const r = await start(reopen(w), { reason: "resume" });
    assert.equal(r.mode.active(), false);
    assert.deepEqual(active(r), before);
  });

  it("keeps later tool changes when resumed after off", async () => {
    const w = await start(persisted());
    await say(w);
    await cmd(w, "on");
    await say(w);
    await cmd(w, "off");
    w.pi.setActiveTools(["read", "subagent"]);
    await say(w);
    const r = await start(reopen(w), { reason: "resume" });
    assert.deepEqual(active(r), ["read", "subagent"]);
  });

  it("restores a tool that registers only after off", async () => {
    const late = (pi: ExtensionAPI) =>
      pi.registerTool({ name: "late", label: "l", description: "l", defaultActive: false, parameters: Type.Object({}), async execute() { throw new Error("no"); } });
    const w = await start(persisted(), { extra: late });
    w.pi.setActiveTools([...w.pi.getActiveTools(), "late"]);
    await cmd(w, "on");
    await say(w);
    const r = await start(reopen(w), { reason: "resume" });
    await cmd(r, "off");
    assert.ok(r.notes.some((n) => /could not restore late/.test(n)));
    late(r.pi);
    await say(r);
    assert.ok(last(r).tools.includes("late"));
  });

  it("does not leak into a fork or a new session", async () => {
    const w = await start(persisted());
    const before = active(w);
    await cmd(w, "on");
    await say(w);
    const forked = SessionManager.forkFrom(w.session.sessionFile!, dir, join(dir, "sessions"));
    const f = await start(forked, { reason: "fork" });
    assert.equal(f.mode.active(), false);
    assert.deepEqual(active(f), before);
    assert.equal(f.status.get("heswiredin"), undefined);
    await say(f);
    assert.deepEqual(last(f).tools, before);

    const n = await start(persisted(), { reason: "new" });
    assert.equal(n.mode.active(), false);
    assert.deepEqual(active(n), before);
    assert.equal(w.mode.active(), true);
  });

  it("follows /tree", async () => {
    const w = await start(SessionManager.inMemory(dir));
    const before = active(w);
    await say(w, "first");
    const normal = w.session.sessionManager.getLeafId()!;
    await cmd(w, "on");
    await say(w, "second");
    const wired = w.session.sessionManager.getLeafId()!;

    await w.session.navigateTree(normal);
    assert.equal(w.mode.active(), false);
    assert.deepEqual(active(w), before);
    assert.match(w.notes.at(-1)!, /off at this point/);

    await w.session.navigateTree(wired);
    assert.equal(w.mode.active(), true);
    assert.deepEqual(active(w), sorted(DIRECTOR));
    await cmd(w, "off");
    assert.deepEqual(active(w), before);
  });

  it("restores the tools when /tree goes before the first request", async () => {
    const w = await start(SessionManager.inMemory(dir));
    const before = active(w);
    w.pi.appendEntry("other", {});
    const root = w.session.sessionManager.getLeafId()!;
    await cmd(w, "on");
    await say(w);
    await w.session.navigateTree(root);
    assert.equal(w.mode.active(), false);
    assert.deepEqual(active(w), before);
  });

  it("ignores malformed entries", async () => {
    const sm = SessionManager.inMemory(dir);
    sm.appendCustomEntry(ENTRY_TYPE, { active: true, sessionId: sm.getSessionId(), tools: "bash" });
    sm.appendCustomEntry(ENTRY_TYPE);
    const w = await start(sm);
    assert.equal(w.mode.active(), false);
    assert.ok(active(w).includes("bash"));
  });

  it("refresh is safe after the session has ended", async () => {
    const w = await start(SessionManager.inMemory(dir));
    await cmd(w, "on");
    w.hooks.summary = () => "3 running";
    w.mode.refresh();
    assert.equal(w.status.get("heswiredin"), "WIRED IN · 3 running");
    w.session.dispose();
    w.mode.refresh();
  });
});
