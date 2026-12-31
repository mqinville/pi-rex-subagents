import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createSubagentActivityRecorder } from "../pi-extension/subagents/activity.ts";

/**
 * Fields of a running worker without an inbox whose process is provably up and
 * reading. It still can't show which conversation is in its pane. This test
 * process stands in for the launch script.
 */
export function legacyWorker(id: string, dir = mkdtempSync(join(tmpdir(), "legacy-worker-")), phase: "active" | "waiting" = "waiting") {
  const pidFile = join(dir, `${id}.pid`);
  writeFileSync(pidFile, String(process.pid));
  const activityFile = join(dir, `${id}.activity.json`);
  const recorder = createSubagentActivityRecorder({ runningChildId: id, activityFile });
  if (phase === "active") recorder.agentStart();
  else recorder.agentEndWaiting();
  return { pidFile, launchScriptFile: basename(process.execPath), activityFile };
}
