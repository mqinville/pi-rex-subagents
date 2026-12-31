/**
 * Pi extension loaded only into the evaluated director. It observes and never
 * decides: it records when the director works or waits for the user, and what
 * the user did, without the text of any message.
 *
 * It also ends the evaluation's Rex session if the runner, which does the
 * metering, is gone. Nothing may keep spending unwatched.
 */
import { execFile } from "node:child_process";
import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export type ProbeEvent = { at: number } & (
  | { kind: "start" | "busy" | "idle" | "prompt-end" | "message" | "wired" }
  | { kind: "prompt"; dialog: string }
  | { kind: "confirm"; commits: string[]; accepted: boolean }
);

export default function (pi: ExtensionAPI) {
  const { PI_EVAL_PROBE: file, PI_EVAL_RUNNER: runner, PI_EVAL_SESSION: session, PI_EVAL_REX: rex } = process.env;
  if (!file || !runner || !session || !rex) throw new Error("Only for the model evaluation");
  const record = (entry: Record<string, unknown>) => appendFileSync(file, JSON.stringify({ at: Date.now(), ...entry }) + "\n");

  setInterval(() => {
    try {
      process.kill(Number(runner), 0);
    } catch {
      execFile(rex, ["kill", session], () => process.exit(1));
    }
  }, 5000).unref();

  pi.on("session_start", (_event, ctx) => {
    const { ui } = ctx;
    const confirm = ui.confirm.bind(ui);
    ui.confirm = async (title, message, opts) => {
      const accepted = await confirm(title, message, opts);
      record({ kind: "confirm", commits: message.match(/\b[0-9a-f]{40}\b/g) ?? [], accepted });
      return accepted;
    };
    const notify = ui.notify.bind(ui);
    ui.notify = (message, type) => {
      if (message.startsWith("Wired in")) record({ kind: "wired" });
      notify(message, type);
    };
    record({ kind: "start" });
  });
  pi.on("agent_start", () => record({ kind: "busy" }));
  pi.on("agent_settled", () => record({ kind: "idle" }));
  pi.on("ui_prompt_start", (event) => record({ kind: "prompt", dialog: event.kind }));
  pi.on("ui_prompt_end", () => record({ kind: "prompt-end" }));
  // The brief is a command, so this only sees what the user types.
  pi.on("input", (event) => {
    if (event.source === "interactive") record({ kind: "message" });
  });
}
