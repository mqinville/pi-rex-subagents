/**
 * A worker resumed at the moment another worker's pane closes (#6), against a
 * real Rex server in a scratch session. Shell scripts stand in for the
 * workers: no pi, no LLM calls.
 *
 *   node --test test/integration/rex-immediate-resume.test.ts   (from a Rex terminal)
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  closeSubagentBlock,
  createGroupState,
  spawnSubagentBlock,
  withLayoutLock,
  type GroupContext,
} from "../../pi-extension/subagents/rex.ts";
import { cleanupTestEnv, createTestEnv, floatingLayers, leaves, openTab, rexAvailable, sleep, waitFor, type TestEnv } from "./harness.ts";

const ROUNDS = 40;

describe("immediate resume", { skip: !rexAvailable(), timeout: 120_000 }, () => {
  let env: TestEnv;
  let ctx: GroupContext;

  before(() => {
    env = createTestEnv("immediate-resume");
    ctx = {
      groupKey: "immediate-resume",
      stateDir: join(env.dir, "state"),
      isMain: true,
      group: createGroupState(),
      direction: "columns",
      bounds: [0.05, 0.05, 0.9, 0.85],
      enlargedBounds: [0.01, 0.01, 0.98, 0.98],
      parentBlockId: openTab(env, "main", ["/bin/sh", "-c", "exec sleep 86400"]),
    };
  });
  after(async () => {
    await withLayoutLock(ctx, async () => {});
    cleanupTestEnv(env);
  });

  const spawn = (name: string) =>
    spawnSubagentBlock(ctx, { label: name, command: ["/bin/sh", "-c", `echo ran >> ${join(env.dir, name)}; exec sleep 600`] }, { name });

  it("launches exactly once while another pane closes", async () => {
    const keeper = await spawn("keeper");
    const failures: string[] = [];
    for (let i = 0; i < ROUNDS; i++) {
      const finishing = await spawn(`finishing-${i}`);
      // Sweep the close across the spawn's view and split calls.
      const [resumed] = await Promise.allSettled([
        spawn(`resumed-${i}`),
        sleep((i % 20) * 5).then(() => closeSubagentBlock(ctx, finishing.blockId)),
      ]);
      if (resumed.status === "rejected") {
        failures.push(`round ${i}: ${resumed.reason.message}`);
        continue;
      }
      const file = join(env.dir, `resumed-${i}`);
      await waitFor(() => existsSync(file), 10_000, `resumed-${i} to run`);
      assert.deepEqual(floatingLayers(env).map((l) => leaves(l.layout)), [[keeper.blockId, resumed.value.blockId]]);
      assert.equal(readFileSync(file, "utf8"), "ran\n");
      await closeSubagentBlock(ctx, resumed.value.blockId);
    }
    assert.deepEqual(failures, []);
  });
});
