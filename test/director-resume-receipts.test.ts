/**
 * Whether an ended run got the message it was resumed with, when its transcript
 * was damaged by a crash. Getting this wrong replays the instruction.
 */
import { afterEach, describe, it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInbox, inboxDir } from "../pi-extension/subagents/inbox.ts";
import * as subagentsModule from "../pi-extension/subagents/index.ts";
import { readableNewEntries } from "../pi-extension/subagents/session.ts";
import { createStatusState } from "../pi-extension/subagents/status.ts";

const api = (subagentsModule as any).__test__;
const TEXT = 'run the "migration"';
const line = (entry: unknown) => `${JSON.stringify(entry)}\n`;
const message = (role: string, text: string) => line({ type: "message", message: { role, content: [{ type: "text", text }] } });
const HEADER = line({ type: "session", id: "s" });
const RECEIPT = message("user", `<file name="x">\n${TEXT}\n</file>`);
const TORN = message("assistant", "working on it").slice(0, 40);

let runs = 0;

/** A run that was resumed with TEXT and has ended, leaving `added` after the `before` entries. */
function endedResume(t: TestContext, added: string, before = HEADER, entriesBefore = 1) {
  const id = `run-${++runs}`; // what was reported once stays so for the whole process
  const root = mkdtempSync(join(tmpdir(), "receipts-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const session = join(root, "worker.jsonl");
  writeFileSync(session, before + added);
  const artifacts = join(root, "artifacts", "p1");
  const pidFile = join(root, "w.pid");
  writeFileSync(pidFile, "999999");
  const run = { name: "w", sessionFile: session, exitCodeFile: join(root, "w.code"), pidFile, launchScriptFile: "/x.sh" };
  createInbox(inboxDir(artifacts, id), { ...run, resumedWith: TEXT, entriesBefore });
  const parent: any[] = [];
  api.setLatestCtx({ sessionManager: { getEntries: () => parent }, ui: { notify() {} } });
  return { id, session, artifacts, run, parent, lost: (text = TEXT) => api.lostOutcome(artifacts, session, text) };
}

afterEach(() => {
  api.runningSubagents.clear();
  api.setLatestCtx(null);
});

describe("receipt of a resume message", () => {
  const cases: Array<[string, string, string | undefined]> = [
    ["intact, with the message", RECEIPT, "read"],
    ["intact, without it: resuming again is right", message("assistant", TEXT), undefined],
    ["nothing written: resuming again is right", "", undefined],
    ["torn after the message", RECEIPT + TORN, "read"],
    ["torn before the message", `${TORN}\n${RECEIPT}`, "read"],
    ["torn on both sides of the message", `${TORN}\n${RECEIPT}${TORN}`, "read"],
    ["the message itself is torn", RECEIPT.slice(0, -20), "uncertain"],
    ["torn, without the message", message("assistant", "hi") + TORN, "uncertain"],
    ["valid JSON that is no entry, after the message", `${RECEIPT}null\n`, "read"],
    ["valid JSON that is no entry, without the message", "null\n", "uncertain"],
    ["a user message without content", line({ type: "message", message: { role: "user" } }), undefined],
  ];
  for (const [name, added, expected] of cases) {
    it(name, (t) => assert.equal(endedResume(t, added).lost()?.state, expected));
  }

  it("ignores damage and the same text from before the resume", (t) => {
    const before = `${HEADER}${RECEIPT}${TORN}\n`;
    assert.equal(endedResume(t, message("assistant", "hi"), before, 3).lost(), undefined);
  });

  it("is uncertain if the transcript got shorter or can't be read", (t) => {
    assert.equal(endedResume(t, "", HEADER, 5).lost()?.state, "uncertain");
    const r = endedResume(t, RECEIPT);
    rmSync(r.session);
    assert.deepEqual(r.lost(), { id: r.id, state: "uncertain" });
  });

  it("does not hold up another message, or one whose outcome is on record", (t) => {
    const r = endedResume(t, TORN);
    assert.equal(r.lost("something else"), undefined);
    r.parent.push({ type: "message", message: { role: "toolResult", details: { messageId: r.id } } });
    assert.equal(r.lost(), undefined);
  });

  for (const [name, added, state] of [["read", RECEIPT + TORN, "read"], ["uncertain", TORN, "uncertain"]]) {
    it(`a repeat to a later live run is not sent, once, when the receipt is ${name}`, async (t) => {
      const r = endedResume(t, added);
      const inbox = inboxDir(r.artifacts, "live");
      createInbox(inbox, { ...r.run, resumedWith: "a later follow-up", entriesBefore: 2 });
      const live = {
        ...r.run, id: "live", task: "t", blockId: "b", layerId: null, startTime: 0, inbox, registryDir: r.artifacts,
        statusState: createStatusState({ source: "pi", startTimeMs: 0 }),
      };
      api.runningSubagents.set("live", live);
      const result = await api.steerSubagent(live, TEXT);
      assert.deepEqual(result, { ok: true, earlier: { id: r.id, state } });
      assert.equal(r.lost(), undefined, "its sender knows now, so the next repeat is on purpose");
    });
  }
});

it("readableNewEntries keeps every readable entry and says if one is missing", (t) => {
  const { session } = endedResume(t, `${RECEIPT}${TORN}\n${message("assistant", "b")}`);
  const { entries, damaged } = readableNewEntries(session, 1);
  assert.deepEqual(entries.map((e: any) => e.message.role), ["user", "assistant"]);
  assert.equal(damaged, true);
  assert.equal(readableNewEntries(session, 3).damaged, false);
  appendFileSync(session, "\n\n");
  assert.equal(readableNewEntries(session, 3).damaged, false, "blank lines are no damage");
});
