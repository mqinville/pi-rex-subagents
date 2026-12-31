import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInbox, INBOX_ENTRY } from "../pi-extension/subagents/inbox.ts";
import { InboxWorker } from "../pi-extension/subagents/inbox-worker.ts";

/**
 * Fields of a running worker that takes messages: this test process serves its
 * inbox, idle, with a stand-in for pi that reads what it is given into `texts`.
 */
export function liveWorker(id: string, dir: string, sessionFile: string) {
  const inbox = join(dir, `${id}-inbox`);
  createInbox(inbox);
  mkdirSync(dirname(sessionFile), { recursive: true });
  writeFileSync(sessionFile, "");
  const entries: any[] = [];
  const texts: string[] = [];
  const worker = new InboxWorker({
    sendMessage(m: any) {
      texts.push(m.content);
      entries.push({ type: "custom_message", customType: INBOX_ENTRY, ...m });
    },
  } as any, inbox, { run: id, parent: "p1", session: sessionFile, task: null, workspace: null }, { question: () => undefined, accepted() {}, rejected() {} });
  worker.start({ isIdle: () => true, ui: { setStatus() {} }, sessionManager: { getSessionFile: () => sessionFile, getEntries: () => entries } } as any, "reload");
  return { fields: { inbox, sessionFile, registryDir: "/artifacts/p1" }, texts, stop: () => worker.shutdown("reload"), quit: () => worker.shutdown("quit") };
}
