/**
 * Preparing a run: everything its process needs is decided and written here,
 * and nothing is started. index.ts opens the pane and holds the slot; see
 * docs/worker-lifecycle.md.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getSubagentActivityFile } from "../activity.ts";
import type { Assignment } from "../director/delivery.ts";
import { createInbox, inboxDir, type InboxRun } from "../inbox.ts";
import {
  countSessionEntryLines,
  getSessionId,
  seedSubagentSessionFile,
  writeSubagentLoadout,
  type NameRegistryEntry,
  type SubagentLoadout,
} from "../session.ts";
import { createStatusState } from "../status.ts";
import { buildLaunchScript, resolveExecutable, safeFileName } from "./launch-script.ts";
import type { RunningSubagent } from "./worker.ts";
import { assertAtRoot, assertOutsideWorkspaces, checkResumeWorkspace, checkWorkspace } from "./workspace.ts";

/** Absolute path to `pi-extension/subagents`. */
const EXTENSION_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

export interface LaunchRequest {
  agent: string;
  task: string;
  name?: string;
  model?: string;
  cwd?: string;
}

/** The session a run is launched from. */
export interface ParentSession {
  sessionId: string;
  sessionFile: string | null;
  artifactDir: string;
  cwd: string;
  /** Env vars that tie the worker to the session's Rex group. */
  groupEnv: Record<string, string>;
  /** Its workers now, whose checkouts are off limits. */
  live: Iterable<RunningSubagent>;
}

/** How a loadout's permissions become arguments. The same for a launch and a resume, so they can't drift. */
export interface Sandbox {
  childExtensions: string[];
  /** Throws, before writing anything, if a listed tool has no extension behind it. */
  apply(parts: string[], loadout: SubagentLoadout, opts: { artifactDir: string; name: string; runId?: string }): void;
}

/** A run that only lacks its pane. */
export interface PreparedRun {
  worker: Omit<RunningSubagent, "blockId" | "layerId"> & { launchScriptFile: string };
  /** Contents of `worker.launchScriptFile`, not written yet. */
  script: string;
  cwd: string;
}

/** A check said no. The caller tells the model why; any other error is a failure. */
export class LaunchRefused extends Error {}

function refusable(check: () => void): void {
  try {
    check();
  } catch (err: any) {
    throw new LaunchRefused(err?.message ?? String(err));
  }
}

export type SubagentSessionMode = "standalone" | "lineage-only" | "fork";

export interface AgentDefaults {
  model?: string;
  tools?: string;
  skills?: string;
  thinking?: string;
  /**
   * If set (non-empty), this agent is granted the full subagent spawning
   * toolset and may only spawn the listed agents. Presence of this field —
   * not the `tools` list — is what grants spawning. Enforced in the child via
   * the PI_SUBAGENT_ALLOWED env var.
   */
  subagentAgents?: string[];
  autoExit?: boolean;
  interactive?: boolean;
  systemPromptMode?: "append" | "replace";
  sessionMode?: SubagentSessionMode;
  cwd?: string;
  cli?: string;
  body?: string;
  disableModelInvocation?: boolean;
}

export interface AgentDefinition extends AgentDefaults {
  name: string;
  description?: string;
  disableModelInvocation: boolean;
}

/**
 * The full subagent lifecycle/spawning toolset registered by this extension.
 * An agent is granted these (and this extension is loaded into its child
 * process) only when its frontmatter declares a non-empty `subagent_agents`.
 */
export const SPAWNING_TOOLS = [
  "subagent",
  "subagent_message",
  "subagent_interrupt",
  "subagent_status",
  "subagents_list",
] as const;

/** Resolve the global agent config directory, respecting PI_CODING_AGENT_DIR. */
export function getAgentConfigDir(): string {
  return process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}

export function resolveSubagentPaths(
  params: LaunchRequest,
  agentDefs: AgentDefaults | null,
): { effectiveCwd: string | null; localAgentDir: string | null; effectiveAgentDir: string } {
  const rawCwd = params.cwd ?? agentDefs?.cwd ?? null;
  const cwdIsFromAgent = !params.cwd && agentDefs?.cwd != null;
  const cwdBase = cwdIsFromAgent ? getAgentConfigDir() : process.cwd();
  const effectiveCwd = rawCwd
    ? rawCwd.startsWith("/")
      ? rawCwd
      : join(cwdBase, rawCwd)
    : null;
  const localAgentDir = effectiveCwd ? join(effectiveCwd, ".pi", "agent") : null;
  const effectiveAgentDir =
    localAgentDir && existsSync(localAgentDir) ? localAgentDir : getAgentConfigDir();
  return { effectiveCwd, localAgentDir, effectiveAgentDir };
}

function getDefaultSessionDirFor(cwd: string, agentDir: string): string {
  const safePath = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  const sessionDir = join(agentDir, "sessions", safePath);
  if (!existsSync(sessionDir)) {
    mkdirSync(sessionDir, { recursive: true });
  }
  return sessionDir;
}

export function resolveEffectiveSessionMode(
  params: LaunchRequest,
  agentDefs: AgentDefaults | null,
): SubagentSessionMode {
  return agentDefs?.sessionMode ?? "standalone";
}

export function resolveLaunchBehavior(
  params: LaunchRequest,
  agentDefs: AgentDefaults | null,
): {
  sessionMode: SubagentSessionMode;
  seededSessionMode: "lineage-only" | "fork" | null;
  inheritsConversationContext: boolean;
  taskDelivery: "direct" | "artifact";
} {
  const sessionMode = resolveEffectiveSessionMode(params, agentDefs);
  const inheritsConversationContext = sessionMode === "fork";
  return {
    sessionMode,
    seededSessionMode: sessionMode === "standalone" ? null : sessionMode,
    inheritsConversationContext,
    taskDelivery: inheritsConversationContext ? "direct" : "artifact",
  };
}

/**
 * Decide whether a subagent is interactive (user-driven, long-running).
 *
 * Resolution order:
 *   1. Explicit `interactive` frontmatter field on the agent.
 *   2. Default: the inverse of `auto-exit`. Agents that auto-exit are
 *      autonomous (scout, researcher) and the parent session should be
 *      woken on stall/recovery transitions. Agents that don't auto-exit are
 *      driven by the user in their own pane (worker) and stall pings are noise.
 */
export function resolveEffectiveInteractive(
  _params: LaunchRequest,
  agentDefs: AgentDefaults | null,
): boolean {
  if (agentDefs?.interactive != null) return agentDefs.interactive;
  return !(agentDefs?.autoExit ?? false);
}

const SUBAGENT_CONTROL_TOOLS = ["ask_question"] as const;

/**
 * Build the child --tools allowlist.
 *
 * Pi 0.70+ applies --tools to built-in, extension, and custom tools. If a
 * subagent definition restricts tools to e.g. "read,bash,write", the child
 * control tools from subagent-done.ts would otherwise be hidden, leaving a
 * manually resumed or user-touched subagent unable to call ask_question.
 */
export function buildSubagentToolAllowlist(
  effectiveTools?: string,
  opts?: { grantSpawning?: boolean },
): string | null {
  const requested = (effectiveTools ?? "")
    .split(",")
    .map((tool) => tool.trim())
    .filter(Boolean);

  const grantSpawning = opts?.grantSpawning ?? false;

  // No explicit tool restriction and no spawning grant → don't pass --tools at
  // all (the child keeps its default toolset).
  if (requested.length === 0 && !grantSpawning) return null;

  const allow = new Set(requested);
  if (grantSpawning) {
    for (const tool of SPAWNING_TOOLS) allow.add(tool);
  }
  for (const tool of SUBAGENT_CONTROL_TOOLS) {
    allow.add(tool);
  }

  return [...allow].join(",");
}

/**
 * Build the positional prompt args for a Pi CLI subagent launch.
 *
 * In artifact-backed launches (lineage-only, standalone), Pi's buildInitialMessage()
 * concatenates @file content with messages[0] into one initial prompt. That breaks
 * /skill: expansion because the message no longer starts with "/skill:". Only
 * messages[1..] are sent as separate follow-up prompts where /skill: is recognized.
 *
 * When there are skill prompts AND artifact-backed delivery, we prepend an empty
 * first positional message so that /skill: args land in messages[1..] and arrive
 * as standalone prompts in the child session.
 */
export function buildPiPromptArgs(params: {
  effectiveSkills?: string;
  taskDelivery: "direct" | "artifact";
  taskArg: string;
}): string[] {
  const skillPrompts = (params.effectiveSkills ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((skill) => `/skill:${skill}`);

  const needsSeparator = params.taskDelivery === "artifact" && skillPrompts.length > 0;

  return [
    ...(needsSeparator ? [""] : []),
    ...skillPrompts,
    params.taskArg,
  ];
}

// Resuming a finished session is always autonomous: the relaunched agent runs
// its follow-up task to completion and the harness delivers the result as a
// steer message (fire-and-forget). An interactive resume would park the pane
// waiting for the user, contradicting that result-delivery model.
export function resolveResumeLaunchBehavior(): { autoExit: boolean; interactive: boolean } {
  return { autoExit: true, interactive: false };
}

/** Sidecar paths for a subagent run (exit code + PID written by the launch script). */
function runSidecars(artifactDir: string, id: string): { exitCodeFile: string; pidFile: string } {
  const dir = join(artifactDir, "subagent-exit");
  mkdirSync(dir, { recursive: true });
  return { exitCodeFile: join(dir, `${id}.code`), pidFile: join(dir, `${id}.pid`) };
}

/** Create a run's inbox. Returns its path and the env vars that tell the worker who it is. */
function openInbox(
  artifactDir: string, id: string, parent: string, run: InboxRun, director?: Assignment,
): { inbox: string; env: Record<string, string> } {
  const inbox = inboxDir(artifactDir, id);
  createInbox(inbox, run);
  return {
    inbox,
    env: {
      PI_SUBAGENT_INBOX: inbox,
      PI_SUBAGENT_PARENT: parent,
      ...(director?.taskId ? { PI_SUBAGENT_TASK: director.taskId } : {}),
      ...(director?.workspace ? { PI_SUBAGENT_WORKSPACE: director.workspace.id } : {}),
    },
  };
}

/** Prepare a new worker. Throws if it may not run as asked. */
export function prepareLaunch(
  params: LaunchRequest,
  agentDefs: AgentDefinition,
  director: Assignment | undefined,
  parent: ParentSession & { sessionFile: string },
  sandbox: Sandbox,
): PreparedRun {
  const startTime = Date.now();
  const subagentName = params.name || params.agent || "subagent";
  const id = director?.runId ?? Math.random().toString(16).slice(2, 10);

  const effectiveModel = params.model ?? agentDefs?.model;
  const effectiveTools = agentDefs?.tools;
  const effectiveSkills = agentDefs?.skills;
  const effectiveThinking = agentDefs?.thinking;
  const effectiveInteractive = resolveEffectiveInteractive(params, agentDefs);

  const { sessionId, artifactDir } = parent;

  // Config dir and profile resolve as for a shared launch; only the working
  // directory moves into an isolated workspace.
  const { effectiveCwd, localAgentDir, effectiveAgentDir } = resolveSubagentPaths(params, agentDefs);
  const workspace = director?.workspace;
  if (workspace) {
    if (params.cwd || agentDefs?.cwd) throw new Error("An isolated worker cannot also set cwd");
    if (agentDefs?.cli === "claude") throw new Error("Isolated workspaces are not supported for Claude Code agents");
    checkWorkspace(workspace, { session: sessionId, owner: subagentName, taskId: director?.taskId });
  }
  const targetCwdForSession = workspace?.path ?? effectiveCwd ?? parent.cwd;
  assertAtRoot(director, targetCwdForSession, parent.cwd);
  assertOutsideWorkspaces(artifactDir, targetCwdForSession, parent.live, workspace?.id);
  const sessionDir = getDefaultSessionDirFor(targetCwdForSession, effectiveAgentDir);

  // Generate a deterministic session file path for this subagent.
  // This eliminates race conditions when multiple agents launch simultaneously —
  // each agent knows exactly which file is theirs.
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 23) + "Z";
  const uuid = [
    id,
    Math.random().toString(16).slice(2, 10),
    Math.random().toString(16).slice(2, 10),
    Math.random().toString(16).slice(2, 6),
  ].join("-");
  const subagentSessionFile = join(sessionDir, `${timestamp}_${uuid}.jsonl`);

  const launchBehavior = resolveLaunchBehavior(params, agentDefs);
  const { inheritsConversationContext } = launchBehavior;

  // Build the task message
  // Only full-context fork mode inherits prior conversation state.
  // Blank-session modes need the wrapper instructions and artifact-backed handoff.
  const modeHint = agentDefs?.autoExit
    ? "Complete your task autonomously. When you are finished, simply stop — your session ends automatically."
    : "Complete your task. The user can interact with you at any time, and the session ends when the user exits the pane.";
  const summaryInstruction = agentDefs?.autoExit
    ? "Your FINAL assistant message should summarize what you accomplished."
    : "Your FINAL assistant message (before the user exits) should summarize what you accomplished.";
  // An agent with a non-empty subagent_agents list is granted the spawning
  // toolset and may only spawn the listed agents (enforced via PI_SUBAGENT_ALLOWED).
  const grantSpawning = !!(agentDefs?.subagentAgents && agentDefs.subagentAgents.length > 0);
  const identity = agentDefs?.body ?? null;
  const systemPromptMode = agentDefs?.systemPromptMode;
  const identityInSystemPrompt = systemPromptMode && identity;
  const roleBlock = identity && !identityInSystemPrompt ? `\n\n${identity}` : "";
  const fullTask = inheritsConversationContext
    ? params.task
    : `${roleBlock}\n\n${modeHint}\n\n${params.task}\n\n${summaryInstruction}`;

  const scriptFile = join(
    artifactDir,
    "subagent-scripts",
    `${safeFileName(subagentName || "subagent", "subagent")}-${id}.sh`,
  );
  const { exitCodeFile, pidFile } = runSidecars(artifactDir, id);

  // ── Claude Code CLI path ──
  if (agentDefs?.cli === "claude") {
    const sentinelFile = `/tmp/pi-claude-${id}-done`;
    const pluginDir = join(EXTENSION_DIR, "plugin");

    const argv: string[] = [resolveExecutable("claude"), "--dangerously-skip-permissions"];
    if (existsSync(pluginDir)) argv.push("--plugin-dir", pluginDir);
    if (effectiveModel) argv.push("--model", effectiveModel);
    if (agentDefs.body) argv.push("--append-system-prompt", agentDefs.body);
    // Always pass the task as the prompt — even for resumed sessions,
    // the caller's task is the follow-up instruction.
    argv.push(params.task);

    const script = buildLaunchScript({
      header: [
        `Claude Code subagent launch script for ${subagentName}`,
        `Generated: ${new Date().toISOString()}`,
      ],
      env: { PI_CLAUDE_SENTINEL: sentinelFile, ...parent.groupEnv },
      path: process.env.PATH,
      // Rex starts blocks in $HOME unless told otherwise; run where the parent runs.
      cwd: effectiveCwd ?? parent.cwd,
      argv,
      exitCodeFile,
      pidFile,
      gated: !!director,
    });

    const worker: PreparedRun["worker"] = {
      id, director,
      name: subagentName,
      task: params.task,
      agent: params.agent,
      startTime,
      sessionFile: subagentSessionFile,
      launchScriptFile: scriptFile,
      exitCodeFile,
      pidFile,
      cli: "claude",
      sentinelFile,
      interactive: effectiveInteractive,
      registryDir: artifactDir,
      statusState: createStatusState({
        source: "claude",
        startTimeMs: startTime,
      }),
    };

    return { worker, script, cwd: effectiveCwd ?? parent.cwd };
  }

  // ── Pi CLI path ──

  const parts: string[] = [resolveExecutable("pi")];
  parts.push("--session", subagentSessionFile);
  parts.push("-e", join(EXTENSION_DIR, "subagent-done.ts"));

  // Resolve the config dir the child sees: a target-local .pi/agent/ wins,
  // else the propagated global dir. Captured once so the launch env and the
  // resume snapshot agree.
  const resolvedAgentDir =
    localAgentDir && existsSync(localAgentDir)
      ? localAgentDir
      : process.env.PI_CODING_AGENT_DIR ?? null;

  // Default-deny model: when an agent restricts its tools (or is granted the
  // spawning toolset), we disable global extension discovery and re-enable only
  // the extensions backing the whitelisted tools. Bare/fork spawns with no tool
  // restriction keep their full default toolset and all global extensions.
  const toolAllowlist = buildSubagentToolAllowlist(effectiveTools, { grantSpawning });

  // Snapshot the fully-resolved sandbox beside the session file so a later
  // `subagent_message({ name })` resume can replay the exact same
  // restriction instead of relaunching pi with all global extensions + tools.
  const loadout: SubagentLoadout = {
    agent: params.agent ?? null,
    toolAllowlist,
    model: effectiveModel ?? null,
    thinking: effectiveThinking ?? null,
    systemPromptMode: systemPromptMode ?? null,
    identity: identityInSystemPrompt ? identity : null,
    spawnable: agentDefs?.subagentAgents ?? null,
    autoExit: agentDefs?.autoExit ?? false,
    cwd: targetCwdForSession,
    agentDir: resolvedAgentDir,
    childExtensions: toolAllowlist ? [...sandbox.childExtensions] : null,
    ...(workspace ? { workspace: workspace.id } : {}),
  };

  // Apply model, identity, and the default-deny tool/extension restriction via
  // the shared helper (same code path resume uses — they can't drift). Throws
  // before anything is written when a listed tool has no backing extension.
  sandbox.apply(parts, loadout, { artifactDir, name: subagentName, runId: id });

  if (launchBehavior.seededSessionMode) {
    seedSubagentSessionFile({
      mode: launchBehavior.seededSessionMode,
      parentSessionFile: parent.sessionFile,
      childSessionFile: subagentSessionFile,
      childCwd: targetCwdForSession,
    });
  }
  writeSubagentLoadout(subagentSessionFile, loadout);

  const activityFile = getSubagentActivityFile(artifactDir, id);
  mkdirSync(dirname(activityFile), { recursive: true });

  // Subagent identity + config dir propagation + spawn allowlist.
  const env: Record<string, string> = {};
  if (resolvedAgentDir) env.PI_CODING_AGENT_DIR = resolvedAgentDir;
  if (grantSpawning && agentDefs?.subagentAgents) env.PI_SUBAGENT_ALLOWED = agentDefs.subagentAgents.join(",");
  env.PI_SUBAGENT_NAME = subagentName;
  if (params.agent) env.PI_SUBAGENT_AGENT = params.agent;
  if (agentDefs?.autoExit) env.PI_SUBAGENT_AUTO_EXIT = "1";
  env.PI_SUBAGENT_SESSION = subagentSessionFile;
  env.PI_SUBAGENT_ID = id;
  env.PI_SUBAGENT_ACTIVITY_FILE = activityFile;
  const { inbox, env: inboxEnv } = openInbox(
    artifactDir, id, sessionId, { name: subagentName, sessionFile: subagentSessionFile, exitCodeFile, pidFile, launchScriptFile: scriptFile }, director,
  );
  Object.assign(env, inboxEnv, parent.groupEnv);

  // Pass task and skill prompts to the sub-agent.
  // Only full-context fork mode gets a direct task argument because it already
  // inherits the parent conversation. Blank-session modes use artifact-backed
  // handoff so the wrapper instructions arrive as the initial user message.
  let taskArg: string;
  if (launchBehavior.taskDelivery === "direct") {
    taskArg = fullTask;
  } else {
    const artifactName = `context/${safeFileName(subagentName, "subagent")}-${id}.md`;
    const artifactPath = join(artifactDir, artifactName);
    mkdirSync(dirname(artifactPath), { recursive: true });
    writeFileSync(artifactPath, fullTask, "utf8");
    taskArg = `@${artifactPath}`;
  }

  for (const promptArg of buildPiPromptArgs({
    effectiveSkills,
    taskDelivery: launchBehavior.taskDelivery,
    taskArg,
  })) {
    parts.push(promptArg);
  }

  const script = buildLaunchScript({
    header: [
      `Subagent launch script for ${subagentName}`,
      `Generated: ${new Date().toISOString()}`,
      `Session: ${subagentSessionFile}`,
    ],
    env,
    path: process.env.PATH,
    cwd: targetCwdForSession,
    argv: parts,
    exitCodeFile,
    pidFile,
    gated: !!director,
    workspace,
  });

  const worker: PreparedRun["worker"] = {
    id, director,
    name: subagentName,
    task: params.task,
    agent: params.agent,
    startTime,
    sessionFile: subagentSessionFile,
    launchScriptFile: scriptFile,
    exitCodeFile,
    pidFile,
    activityFile,
    inbox,
    interactive: effectiveInteractive,
    registryDir: artifactDir,
    statusState: createStatusState({
      source: "pi",
      startTimeMs: startTime,
    }),
  };

  return { worker, script, cwd: targetCwdForSession };
}

export interface ResumeRequest {
  name: string;
  message: string;
  entry: NameRegistryEntry;
  loadout: SubagentLoadout;
  /** The task board sent it, and keeps track of the message. */
  scheduled: boolean;
}

/**
 * Prepare another run of a finished worker, with the permissions it was launched
 * with. The caller has made sure that nothing else writes the conversation.
 */
export function prepareResume(
  { name, message, entry, loadout, scheduled }: ResumeRequest,
  director: Assignment | undefined,
  parent: ParentSession,
  sandbox: Sandbox,
): PreparedRun {
  const startTime = Date.now();
  const { autoExit, interactive } = resolveResumeLaunchBehavior();
  const id = director?.runId ?? Math.random().toString(16).slice(2, 10);
  const { sessionId, artifactDir } = parent;
  const sessionPath = entry.sessionFile;
  refusable(() => checkResumeWorkspace(entry, loadout, director, {
    session: sessionId,
    owner: name,
    artifactDir,
    cwd: parent.cwd,
    live: parent.live,
  }));

  const resumedSessionId = entry.sessionId ?? getSessionId(sessionPath) ?? name;

  // Record entry count before resuming so we can extract new messages.
  // Count lines cheaply (no per-line JSON.parse) so resuming a large
  // transcript doesn't block the UI.
  const entryCountBefore = countSessionEntryLines(sessionPath);

  // Build pi resume command (raw argv; quoted when the script is written).
  const parts = [resolveExecutable("pi"), "--session", sessionPath];
  // Load subagent-done extension so the agent can self-terminate if needed
  parts.push("-e", join(EXTENSION_DIR, "subagent-done.ts"));

  // Replay the model, identity, and default-deny tool/extension sandbox.
  refusable(() => sandbox.apply(parts, loadout, { artifactDir, name, runId: id }));

  const activityFile = getSubagentActivityFile(artifactDir, id);
  mkdirSync(dirname(activityFile), { recursive: true });

  let resumeMsgFile: string | undefined;
  if (message) {
    resumeMsgFile = join(artifactDir, "subagent-resume", `${safeFileName(name, "resume")}-${id}.md`);
    mkdirSync(dirname(resumeMsgFile), { recursive: true });
    writeFileSync(resumeMsgFile, message, "utf8");
    parts.push(`@${resumeMsgFile}`);
  }

  // Replay the snapshot's config dir + spawn whitelist so the resumed
  // process resolves the same agents/extensions and keeps the same
  // nested-spawn restriction it originally ran with.
  const env: Record<string, string> = {};
  const resumeAgentDir = loadout.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? null;
  if (resumeAgentDir) env.PI_CODING_AGENT_DIR = resumeAgentDir;
  if (loadout.spawnable && loadout.spawnable.length > 0) env.PI_SUBAGENT_ALLOWED = loadout.spawnable.join(",");
  if (loadout.agent) env.PI_SUBAGENT_AGENT = loadout.agent;
  env.PI_SUBAGENT_NAME = name;
  env.PI_SUBAGENT_SESSION = sessionPath;
  env.PI_SUBAGENT_ID = id;
  env.PI_SUBAGENT_ACTIVITY_FILE = activityFile;
  if (autoExit) env.PI_SUBAGENT_AUTO_EXIT = "1";
  const { exitCodeFile, pidFile } = runSidecars(artifactDir, id);
  const launchScriptFile = join(
    artifactDir,
    "subagent-scripts",
    `${safeFileName(name, "resume")}-resume-${id}.sh`,
  );
  const { inbox, env: inboxEnv } = openInbox(
    artifactDir, id, sessionId, {
      name, sessionFile: sessionPath, exitCodeFile, pidFile, launchScriptFile,
      ...(scheduled ? {} : { resumedWith: message.trim(), entriesBefore: entryCountBefore }), // the board tracks scheduled ones
    }, director,
  );
  Object.assign(env, inboxEnv, parent.groupEnv);
  const script = buildLaunchScript({
    header: [
      `Subagent resume script for ${name}`,
      `Generated: ${new Date().toISOString()}`,
      `Session: ${sessionPath}`,
      ...(resumeMsgFile ? [`Resume message file: ${resumeMsgFile}`] : []),
    ],
    env,
    path: process.env.PATH,
    // Resume in the subagent's original cwd so its tools operate where they did before.
    cwd: loadout.cwd ?? parent.cwd,
    argv: parts,
    exitCodeFile,
    pidFile,
    gated: !!director,
    workspace: director?.workspace,
  });

  const worker: PreparedRun["worker"] = {
    id, director,
    name,
    task: message,
    agent: loadout.agent ?? undefined,
    startTime,
    sessionFile: sessionPath,
    launchScriptFile,
    exitCodeFile,
    pidFile,
    activityFile,
    interactive,
    entryCountBefore,
    resumedSessionId,
    inbox,
    registryDir: artifactDir,
    statusState: createStatusState({
      source: "pi",
      startTimeMs: startTime,
    }),
  };
  return { worker, script, cwd: loadout.cwd ?? parent.cwd };
}
