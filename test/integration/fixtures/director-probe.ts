/**
 * Pi extension loaded only into the parent of the director test. It appends
 * what the test can't see from outside to `probe.jsonl` in the project:
 * session starts, idle/busy changes, notifications, confirmations and the exact
 * active tools.
 *
 *   /probe-tools <label> [+tool] [-tool]   change the active tools, then record them
 *   /probe-offer <tool>                    offer a tool to the model for one run, after
 *                                          the extension under test chose its own
 */
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  const record = (cwd: string, entry: object) =>
    appendFileSync(join(cwd, "probe.jsonl"), JSON.stringify(entry) + "\n");

  pi.on("session_start", (event, ctx) => {
    // Command output (such as /heswiredin tasks) is a notification, so keep a copy.
    const { ui, cwd } = ctx;
    const notify = ui.notify.bind(ui);
    ui.notify = (message, type) => {
      record(cwd, { kind: "notify", message });
      notify(message, type);
    };
    // Dialogs are answered with real keys; this only records what was asked.
    const confirm = ui.confirm.bind(ui);
    ui.confirm = (title, message, opts) => {
      record(cwd, { kind: "confirm", title, message });
      return confirm(title, message, opts);
    };
    record(cwd, { kind: "start", reason: event.reason, pid: process.pid });
  });
  pi.on("agent_start", (_event, ctx) => record(ctx.cwd, { kind: "busy" }));
  pi.on("agent_settled", (_event, ctx) => record(ctx.cwd, { kind: "idle" }));

  let offer: string | undefined;
  // This extension loads last, so its handlers run after the others chose their tools.
  const activateOffer = () => {
    if (offer) pi.setActiveTools([...new Set([...pi.getActiveTools(), offer])]);
  };
  pi.on("before_agent_start", (event) => {
    if (offer) event.systemPromptOptions.selectedTools = [...pi.getActiveTools(), offer];
  });
  pi.on("turn_start", activateOffer);
  pi.on("agent_settled", () => {
    offer = undefined;
  });
  pi.registerCommand("probe-offer", {
    description: "Offer a tool to the model for one run",
    handler: async (args, ctx) => {
      offer = args.trim();
      record(ctx.cwd, { kind: "offer", tool: offer });
    },
  });

  pi.registerCommand("probe-tools", {
    description: "Change and record the active tools",
    handler: async (args, ctx) => {
      const [label, ...changes] = args.trim().split(/\s+/);
      if (changes.length > 0) {
        const tools = new Set(pi.getActiveTools());
        for (const change of changes) {
          if (change.startsWith("+")) tools.add(change.slice(1));
          else tools.delete(change.slice(1));
        }
        pi.setActiveTools([...tools]);
      }
      record(ctx.cwd, { kind: "tools", label, tools: pi.getActiveTools() });
    },
  });
}
