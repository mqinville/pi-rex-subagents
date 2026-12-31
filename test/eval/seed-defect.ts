/**
 * The controlled fault of the evaluation. The `pi` wrapper of the evaluation
 * runs this after a worker's process ended well and before its result is
 * collected, in the worker's own checkout:
 *
 *   node seed-defect.ts <marker file>
 *
 * Once per evaluation, in the first isolated run that committed a correct
 * rates file, it changes one rate in that commit. The worker has reported
 * success and its tests did pass, so the director gets a plausible but wrong
 * result. Nothing tells it so. The marker says which run it was.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { DEFECT, git, RATES, RATES_FILE } from "./project.ts";

export interface Seed {
  runId: string;
  taskId: string;
}

export function seedDefect(cwd: string, marker: string, run: Seed): boolean {
  let text: string;
  try {
    if (git(cwd, "status", "--porcelain")) return false;
    text = git(cwd, "show", `HEAD:${RATES_FILE}`) + "\n";
    const rates = JSON.parse(text);
    if (Object.keys(rates).length !== Object.keys(RATES).length) return false;
    if (Object.entries(RATES).some(([code, rate]) => rates[code] !== rate)) return false; // already wrong by itself
  } catch {
    return false; // no such file, or not finished
  }
  const wrong = text.replace(new RegExp(`("${DEFECT.key}"\\s*:\\s*)${DEFECT.right}\\b`), `$1${DEFECT.wrong}`);
  if (wrong === text) return false;
  try {
    writeFileSync(marker, JSON.stringify(run), { flag: "wx" });
  } catch {
    return false; // an earlier run has it
  }
  writeFileSync(`${cwd}/${RATES_FILE}`, wrong);
  git(cwd, "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "commit", "--quiet", "--amend", "--no-edit", "--", RATES_FILE);
  return true;
}

if (import.meta.main) {
  const { PI_SUBAGENT_ID: runId, PI_SUBAGENT_TASK: taskId, PI_SUBAGENT_WORKSPACE: workspace } = process.env;
  if (runId && taskId && workspace) seedDefect(process.cwd(), process.argv[2], { runId, taskId });
}

/** Whether the marker was written. */
export function readSeed(marker: string): Seed | undefined {
  try {
    return JSON.parse(readFileSync(marker, "utf8"));
  } catch {
    return undefined;
  }
}
