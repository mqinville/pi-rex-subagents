/**
 * /heswiredin: a session mode in which the main agent only delegates.
 *
 * While on, the model gets a fixed set of tools (those of DIRECTOR_TOOLS that were active when the
 * mode was switched on, plus director_task), a `tool_call` guard blocks everything else, and the
 * system prompt describes the director role. Switching off restores the previous tools exactly.
 *
 * State is a custom entry on the session branch, bound to the session id: it survives /reload and
 * resume and follows /tree, but a fork or clone that copies the entry starts with the mode off.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const COMMAND = "heswiredin";
export const ENTRY_TYPE = "heswiredin-mode";
export const STATUS_KEY = "heswiredin";
export const DIRECTOR_TASK_TOOL = "director_task";

/** Tools kept in the mode, if they were active before it. */
const DIRECTOR_TOOLS = [
  "read",
  "subagent",
  "subagent_message",
  "subagent_interrupt",
  "subagent_status",
  "subagents_list",
  "ask_user_question",
];

const SUBCOMMANDS = [
  { value: "on", label: "on", description: "Turn director mode on" },
  { value: "off", label: "off", description: "Turn it off and restore the previous tools" },
  { value: "status", label: "status", description: "Show the mode, its tools and a summary" },
  { value: "tasks", label: "tasks", description: "Show tasks, queue and worker usage" },
  { value: "review", label: "review", description: "Inspect Git evidence and cleanup safety: T1 [offset]" },
  { value: "integrate", label: "integrate", description: "Approve a verified worktree: T1 <full reviewed SHA>" },
  { value: "cleanup", label: "cleanup", description: "Remove a safe integrated worktree: T1" },
  ...["limit", "budget", "pause", "resume", "cancel", "prioritize"].map(value => ({ value, label: value, description: "Manage the director queue" })),
];

const ROLE_PROMPT = `The user has switched on director mode ("wired in"). You are now the director of a team of subagents: you plan, delegate, follow up and report; subagents do the work. Where this section conflicts with your general role, this section applies. The user's and the project's instructions still apply, to you and to the work you delegate.

- You cannot edit files, run commands or browse the web yourself, and calls to any tool outside your list are blocked. Delegate that work. Do not look for a way around this.
- Use read only for what you need to plan, brief or review. Leave broad exploration to a subagent.
- Run project work through director_task: split the request into tasks with a clear outcome and assign them there, which also starts the worker. Use subagent directly only for ad hoc investigation.
- Subagents do not see this conversation. Give each one the goal, relevant paths, constraints, and how to verify the result.
- Run independent tasks in parallel. Never let two subagents edit the same files in the same checkout at the same time.
- Results arrive automatically. After delegating, continue with independent work or end your turn; never poll.
- Check a result against its task before accepting it, and use the correct action of director_task if it falls short. Never report work as done or verified without a result that shows it.
- Decide what the request, the conversation or the code settles. Ask the user only for decisions that are really theirs.`;

export interface ModeHooks {
  /** Whether subagents can be started now. Checked when switching on and before a directive. */
  available: () => boolean;
  /** Short text for the footer, after "WIRED IN". */
  summary: () => string;
  /** Text shown by `/heswiredin tasks`. */
  tasks: () => string;
  /** Current task state for the system prompt. */
  prompt: () => string;
  control?: (input: string) => string;
  workspace?: (input: string, ctx: ExtensionContext) => Promise<string>;
  changed?: () => void;
}

export interface DirectorMode {
  active: () => boolean;
  allows: (tool: string) => boolean;
  /** Redraw the footer status. Safe to call at any time. */
  refresh: () => void;
}

interface ModeEntry {
  active: boolean;
  sessionId: string;
  /** Active tools before the mode was switched on, without director_task. */
  tools: string[];
}

function parseEntry(data: unknown): ModeEntry | undefined {
  const d = data as Partial<ModeEntry> | null | undefined;
  if (!d || typeof d.active !== "boolean" || typeof d.sessionId !== "string") return undefined;
  if (!Array.isArray(d.tools) || !d.tools.every((t) => typeof t === "string")) return undefined;
  return { active: d.active, sessionId: d.sessionId, tools: d.tools };
}

/** The branch's last mode entry, and whether pi recorded a prompt or tool change after it (or at all). */
function readBranch(ctx: ExtensionContext): { entry?: ModeEntry; recordedSince: boolean } {
  let entry: ModeEntry | undefined;
  let recordedSince = false;
  for (const e of ctx.sessionManager.getBranch()) {
    if (e.type === "custom" && e.customType === ENTRY_TYPE) {
      const parsed = parseEntry(e.data);
      if (!parsed) continue;
      entry = parsed;
      recordedSince = false;
    } else if (e.type === "message" && e.message.role === "system") {
      recordedSince = true;
    }
  }
  return { entry, recordedSince };
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const set = new Set(a);
  return set.size === new Set(b).size && b.every((name) => set.has(name));
}

export function registerMode(pi: ExtensionAPI, hooks: ModeHooks): DirectorMode {
  /** Tools to restore when switching off; set exactly while the mode is on. */
  let snapshot: string[] | undefined;
  /** Restored tools that were not registered yet, such as those of an MCP server still connecting. */
  let missing: string[] = [];
  let currentCtx: ExtensionContext | undefined;

  const isActive = () => snapshot !== undefined;
  const directorTools = (tools: readonly string[]) => [
    ...DIRECTOR_TOOLS.filter((name) => tools.includes(name)),
    DIRECTOR_TASK_TOOL,
  ];
  const isRegistered = (name: string) => pi.getAllTools().some((t) => t.name === name);

  /** Hook text on display paths: a failing hook must not break the mode. */
  function text(hook: () => string): string {
    try {
      return hook()?.trim() ?? "";
    } catch {
      return "";
    }
  }

  function setTools(names: string[]): void {
    if (!sameSet(names, pi.getActiveTools())) pi.setActiveTools(names);
  }

  function restoreTools(ctx: ExtensionContext, tools: string[]): void {
    setTools(tools);
    const registered = new Set(pi.getAllTools().map((t) => t.name));
    missing = tools.filter((name) => !registered.has(name));
    if (missing.length > 0) {
      ctx.ui.notify(
        `Director mode: could not restore ${missing.join(", ")} (not registered now). They are restored if they register before the next prompt.`,
        "warning",
      );
    }
  }

  function save(ctx: ExtensionContext, active: boolean, tools: string[]): void {
    pi.appendEntry<ModeEntry>(ENTRY_TYPE, { active, sessionId: ctx.sessionManager.getSessionId(), tools });
  }

  function refresh(): void {
    try {
      const summary = isActive() ? text(hooks.summary).replace(/\s+/g, " ") : "";
      currentCtx?.ui.setStatus(STATUS_KEY, isActive() ? `WIRED IN${summary ? ` · ${summary}` : ""}` : undefined);
    } catch {
      // The context goes stale when the session is replaced.
    }
  }

  /** Why the mode may not change now, if it may not. */
  function busy(ctx: ExtensionContext): string | undefined {
    if (!ctx.isIdle()) return "pi is busy. Wait for it to finish, or press Esc first.";
    if (ctx.hasPendingMessages()) return "messages are still queued. Let them run first.";
    return undefined;
  }

  function unavailable(): string | undefined {
    try {
      return hooks.available() ? undefined : "subagents are not available here (is pi running in Rex?).";
    } catch (err) {
      return `subagents are not available: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  /** Returns why the mode could not be switched on, if it could not. */
  function switchOn(ctx: ExtensionContext): string | undefined {
    const blocked = busy(ctx) ?? unavailable();
    if (blocked) return blocked;
    const before = pi.getActiveTools().filter((name) => name !== DIRECTOR_TASK_TOOL);
    if (!before.includes("subagent")) return "the subagent tool is not active.";
    if (!isRegistered(DIRECTOR_TASK_TOOL)) return `the ${DIRECTOR_TASK_TOOL} tool is not registered.`;

    // Saved first: if that throws, nothing has changed.
    save(ctx, true, before);
    snapshot = before;
    missing = [];
    setTools(directorTools(before));
    if (!sameSet(directorTools(before), pi.getActiveTools())) {
      switchOff(ctx);
      return "pi did not accept the director's tools.";
    }
    refresh();
    hooks.changed?.();
    return undefined;
  }

  function switchOff(ctx: ExtensionContext): void {
    if (!snapshot) return;
    save(ctx, false, snapshot);
    const tools = snapshot;
    snapshot = undefined;
    restoreTools(ctx, tools);
    refresh();
  }

  /** Take over the state of the current branch, after pi has restored the tools recorded on it. */
  function sync(ctx: ExtensionContext, reload: boolean): void {
    currentCtx = ctx;
    const previous = snapshot;
    const { entry, recordedSince } = readBranch(ctx);
    snapshot = undefined;
    missing = [];

    if (entry?.active && entry.sessionId === ctx.sessionManager.getSessionId()) {
      snapshot = entry.tools;
      setTools(directorTools(snapshot));
    } else if (entry?.active) {
      // Copied by a fork or clone: pi restored the director's tools from the transcript.
      save(ctx, false, entry.tools);
      restoreTools(ctx, entry.tools);
    } else if (entry && !recordedSince && !reload) {
      // Switched off, but no request has recorded the restored tools since. (/reload keeps the live ones.)
      restoreTools(ctx, entry.tools);
    } else if (!entry && previous && !recordedSince) {
      // /tree to before the first request: pi has no recorded tools and kept the director's.
      restoreTools(ctx, previous);
    }

    if (!isActive()) {
      const active = pi.getActiveTools();
      if (active.includes(DIRECTOR_TASK_TOOL)) setTools(active.filter((name) => name !== DIRECTOR_TASK_TOOL));
    }
    refresh();
  }

  pi.on("session_start", (event, ctx) => sync(ctx, event.reason === "reload"));

  pi.on("session_tree", (_event, ctx) => {
    const was = isActive();
    sync(ctx, false);
    hooks.changed?.();
    if (was !== isActive()) {
      ctx.ui.notify(`Director mode is ${isActive() ? "on" : "off"} at this point of the session.`, "info");
    }
  });

  pi.on("session_shutdown", () => {
    currentCtx = undefined;
  });

  // Other extensions may have activated tools since (web_enable, a connecting MCP server, /tools).
  pi.on("turn_start", () => {
    if (snapshot) setTools(directorTools(snapshot));
  });

  // Runs for user prompts and for custom messages such as subagent results.
  pi.on("before_agent_start", (event) => {
    if (!snapshot) {
      const found = missing.filter(isRegistered);
      if (found.length > 0) pi.setActiveTools([...new Set([...pi.getActiveTools(), ...found])]);
      missing = [];
      return;
    }

    const tools = directorTools(snapshot);
    setTools(tools);
    const options = event.systemPromptOptions;
    options.selectedTools = [...tools];

    // Own sections, so the user's prompt, rules, project context and skills stay as they are.
    const state = text(hooks.prompt);
    options.sections.director_mode = ROLE_PROMPT;
    if (state) options.sections.director_tasks = state;

    // A prompt forced by another extension hides all sections.
    if (options.forceSystemPrompt !== undefined) {
      options.forceSystemPrompt += `\n\n<director_mode>\n${ROLE_PROMPT}\n</director_mode>${state ? `\n\n<director_tasks>\n${state}\n</director_tasks>` : ""}`;
    }
  });

  // Also sees calls made by other tools, and tools that are callable without being active.
  pi.on("tool_call", (event) => {
    if (snapshot) {
      if (directorTools(snapshot).includes(event.toolName)) return;
      return {
        block: true,
        reason: `Director mode: ${event.toolName} is not available. Delegate this work instead. Only the user can leave the mode, with /${COMMAND} off.`,
      };
    }
    if (event.toolName === DIRECTOR_TASK_TOOL) {
      return { block: true, reason: `${DIRECTOR_TASK_TOOL} only works in director mode (/${COMMAND}).` };
    }
  });

  pi.registerCommand(COMMAND, {
    description: "Director mode: the agent only delegates to subagents (on, off, status, tasks, or a directive)",
    getArgumentCompletions: (prefix) => {
      const items = SUBCOMMANDS.filter((item) => item.value.startsWith(prefix.toLowerCase()));
      return items.length > 0 ? items : null;
    },
    handler: async (args, ctx) => {
      currentCtx = ctx;
      const input = args.trim();
      const reject = (reason: string) => ctx.ui.notify(`Director mode: ${reason}`, "warning");

      if (/^(?:(?:integrate|cleanup)(?:\s|$)|review\s+t\d+(?:\s+\d+)?$)/i.test(input)) {
        if (!isActive() || !hooks.workspace || !ctx.hasUI) return reject("workspace actions require interactive director mode.");
        try { ctx.ui.notify(await hooks.workspace(input.toLowerCase(), ctx), "info"); }
        catch (error) { reject(String(error)); }
        return;
      }
      if (hooks.control && /^(?:(?:limit|budget|cancel|prioritize)(?:\s+\S+)?|pause|resume)$/i.test(input)) {
        if (!isActive()) return reject("switch on before managing the scheduler.");
        try { ctx.ui.notify(hooks.control(input.toLowerCase()), "info"); }
        catch (error) { reject(String(error)); }
        return;
      }
      // Only the whole input is a keyword: "status page is broken" is a directive.
      switch (input.toLowerCase()) {
        case "status": {
          const summary = text(hooks.summary);
          const lines = snapshot
            ? ["Director mode is on.", `Tools: ${directorTools(snapshot).join(", ")}`]
            : ["Director mode is off."];
          if (summary) lines.push(summary);
          ctx.ui.notify(lines.join("\n"), "info");
          refresh();
          return;
        }
        case "tasks":
          ctx.ui.notify(text(hooks.tasks) || "No director tasks.", "info");
          return;
        case "":
        case "on":
        case "off": {
          const on = input ? input.toLowerCase() === "on" : !isActive();
          if (on === isActive()) {
            ctx.ui.notify(`Director mode is already ${on ? "on" : "off"}.`, "info");
            return;
          }
          const problem = on ? switchOn(ctx) : busy(ctx);
          if (problem) return reject(problem);
          if (!on) switchOff(ctx);
          ctx.ui.notify(on ? "Wired in: the agent now only delegates." : "Director mode off: tools restored.", "info");
          return;
        }
        default: {
          const problem = isActive() ? (busy(ctx) ?? unavailable()) : switchOn(ctx);
          if (problem) return reject(`${problem} The directive was not sent.`);
          pi.sendUserMessage(input);
        }
      }
    },
  });

  return { active: isActive, refresh, allows: tool => !!snapshot && directorTools(snapshot).includes(tool) && pi.getActiveTools().includes(tool) };
}
