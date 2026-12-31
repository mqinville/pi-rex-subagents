/** The script a worker's pane runs. */
import { accessSync, constants as fsConstants, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { git, type Workspace } from "../director/worktree.ts";

export function shellEscape(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

/** Absolute path of an executable on this process's PATH, or the bare name. */
export function resolveExecutable(name: string): string {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch {}
  }
  return name;
}

/**
 * Bash condition, true only in the very checkout `w` records, still detached at
 * the HEAD it has now. It runs just before Pi starts: the script may have waited
 * for its permit long after `w` was validated.
 */
function workspaceGuard(w: Workspace): string {
  const q = shellEscape;
  const marker = join(w.admin, "pi-workspace.json");
  const record = readFileSync(marker, "utf8").replace(/\n+$/, "");
  const recorded = JSON.parse(record);
  if (Object.entries(w).some(([key, value]) => recorded[key] !== value)) {
    throw new Error(`Refused isolated workspace ${w.id}: its ownership record does not match`);
  }
  const head = git(w.path, "rev-parse", "--verify", "HEAD^{commit}");
  const sameInode = (path: string, inode: string) =>
    `[[ -d ${q(path)} && ! -L ${q(path)} ]] && read -r ino _ < <(ls -di -- ${q(path)}) && [[ "$ino" == ${q(inode)} ]]`;
  const holds = (path: string, text: string) => `[[ -f ${q(path)} && ! -L ${q(path)} && "$(<${q(path)})" == ${q(text)} ]]`;
  const commondir = q(join(w.admin, "commondir"));
  return [
    `cd ${q(w.path)}`,
    `[[ "$(pwd -P)" == ${q(w.path)} ]]`,
    sameInode(w.path, w.pathInode),
    sameInode(w.admin, w.adminInode),
    holds(join(w.path, ".git"), `gitdir: ${w.admin}`),
    holds(join(w.admin, "gitdir"), join(w.path, ".git")),
    `[[ -f ${commondir} && "$(cd ${q(w.admin)} && cd "$(<${commondir})" && pwd -P)" == ${q(w.common)} ]]`,
    holds(marker, record),
    // Exit status 1 means detached; 0 is a branch, anything else an error.
    `{ git symbolic-ref -q HEAD >/dev/null; [[ $? == 1 ]]; }`,
    `[[ "$(git rev-parse --verify -q 'HEAD^{commit}')" == ${q(head)} ]]`,
  ].join(" &&\n  ");
}

const GIT_REDIRECT_ENV = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
];

/**
 * The script a subagent block runs. It is self-contained (Rex starts it from
 * the login shell, not from this pi process): it carries the subagent's env
 * vars, PATH, cwd and the full command, records its PID, and writes the exit
 * code to a sidecar so a result survives even if nobody was watching.
 *
 * OSC7577_TOKEN is unset so Rex can't bring the subagent back on its own after
 * a restart, outside this extension's control (and possibly without its tool
 * restrictions). Resuming goes only through subagent_message.
 */
export function buildLaunchScript(p: {
  header: string[];
  env: Record<string, string>;
  path?: string;
  cwd?: string | null;
  argv: string[];
  exitCodeFile: string;
  pidFile: string;
  gated?: boolean;
  /** A worker's own checkout, replacing `cwd`: run there or not at all. */
  workspace?: Workspace;
}): string {
  const q = shellEscape;
  const lines = ["#!/bin/bash", ...p.header.map((h) => `# ${h.replace(/[\r\n]+/g, " ")}`)];
  lines.push("unset OSC7577_TOKEN");
  // Rex can create a pane even if its reply is lost. A director process must
  // not run until its parent has committed the block and registry. rmdir
  // consumes the one-shot permit even if the same script is opened twice.
  if (p.gated) {
    const permit = q(`${p.pidFile}.go`);
    lines.push(`for ((i=0; i<600; i++)); do [[ -d ${permit} ]] && break; sleep .1; done`);
    lines.push(`rmdir ${permit} 2>/dev/null || { echo 'Worker launch not committed' >&2; exit 125; }`);
  }
  lines.push(`rm -f ${q(p.exitCodeFile)}`);
  lines.push(`echo $$ > ${q(p.pidFile)}`);
  if (p.path) lines.push(`export PATH=${q(p.path)}`);
  for (const [k, v] of Object.entries(p.env)) lines.push(`export ${k}=${q(v)}`);
  if (p.workspace) {
    // Inherited from the login shell, these would point Git at another checkout.
    lines.push(`unset ${GIT_REDIRECT_ENV.join(" ")}`);
  }
  const failed = (what: string) =>
    `{ echo "subagent: cannot ${what} >&2; echo 1 > ${q(p.exitCodeFile)}; exit 1; }`;
  if (p.workspace) {
    // Rex falls back to $HOME, and the checkout may have been replaced.
    lines.push(`${workspaceGuard(p.workspace)} ||\n  ${failed(`use workspace "${q(p.workspace.path)}`)}`);
  } else if (p.cwd) {
    lines.push(`cd ${q(p.cwd)} || ${failed(`cd to "${q(p.cwd)}`)}`);
  }
  lines.push(p.argv.map(q).join(" "));
  lines.push("code=$?");
  lines.push(`printf '%s\\n' "$code" > ${q(`${p.exitCodeFile}.tmp`)} && mv -f ${q(`${p.exitCodeFile}.tmp`)} ${q(p.exitCodeFile)}`);
  lines.push('exit "$code"');
  return lines.join("\n") + "\n";
}

export function safeFileName(name: string, fallback: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, "")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "") || fallback
  );
}
