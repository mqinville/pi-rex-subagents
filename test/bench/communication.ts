/**
 * Latency, resource and delivery measurements for parent → worker messages.
 * Real pi processes and Rex panes, scripted local provider (replies at once),
 * so the numbers exclude model time. Run from a Rex terminal:
 *
 *   node test/bench/communication.ts [samples]
 *   LAB_EXTENSION=/path/to/another/checkout node test/bench/communication.ts
 *
 * Prints one JSON object. Times are ms.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { CommsLab } from "../integration/fixtures/comms-lab.ts";
import { sleep } from "../integration/harness.ts";

const samples = Number(process.argv[2] ?? 12);
const only = process.env.BENCH_ONLY?.split(",");
const wants = (name: string) => !only || only.includes(name);
const lab = new CommsLab();
const out: Record<string, unknown> = { extension: process.env.LAB_EXTENSION ?? "working tree", samples };

const summary = (values: number[]) => {
  const s = [...values].sort((a, b) => a - b);
  const at = (q: number) => Math.round(s[Math.min(s.length - 1, Math.floor(q * s.length))]);
  return { n: s.length, min: at(0), median: at(0.5), p90: at(0.9), max: at(1) };
};

/** The process tree under a worker's launch script, from one `ps` call. */
function tree(pidFile: string): Array<{ pid: number; rss: number; cpu: string; command: string }> {
  const root = Number(readFileSync(pidFile, "utf8"));
  const rows = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,rss=,time=,command="], { encoding: "utf8", maxBuffer: 1 << 26 })
    .split("\n").map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/)).filter((m) => m !== null);
  const pids = new Set([root]);
  for (let size = 0; size !== pids.size;) {
    size = pids.size;
    for (const m of rows) if (pids.has(Number(m[2]))) pids.add(Number(m[1]));
  }
  return rows.filter((m) => pids.has(Number(m[1])))
    .map((m) => ({ pid: Number(m[1]), rss: Number(m[3]), cpu: m[4], command: m[5].slice(0, 80) }));
}
const cpuSeconds = (time: string) => time.split(":").reduce((total, part) => total * 60 + Number(part), 0);
const total = (name: string) => {
  const rows = tree(lab.running(name).pidFile);
  return { processes: rows.length, rssMB: Math.round(rows.reduce((n, r) => n + r.rss, 0) / 1024), cpu: rows.reduce((n, r) => n + cpuSeconds(r.cpu), 0) };
};

try {
  await lab.start();

  if (wants("cold")) {
    const spawn: number[] = [], resume: number[] = [], exit: number[] = [], toolCall: number[] = [];
    for (let i = 0; i < samples; i++) {
      const name = `cold${i}`;
      let t = Date.now();
      await lab.spawn(name, "lab-auto", `COLD-${i}-FIRST`);
      toolCall.push(Date.now() - t);
      spawn.push((await lab.until(() => lab.provider.seen(`COLD-${i}-FIRST`)[0], "first request")).at - t);
      await lab.waitResult(name);
      exit.push(lab.results(name)[0].at - lab.provider.seen(`COLD-${i}-FIRST`)[0].at);
      t = Date.now();
      await lab.message(name, `COLD-${i}-SECOND`);
      resume.push((await lab.until(() => lab.provider.seen(`COLD-${i}-SECOND`)[0], "resumed request")).at - t);
      await lab.waitResult(name, 2);
    }
    out.spawnToolCall = summary(toolCall);
    out.spawnToFirstRequest = summary(spawn);
    out.replyToResult = summary(exit);
    out.resumeToFirstRequest = summary(resume);
  }

  // What a warm worker would save: the same follow-up to a long conversation,
  // once to a live idle worker and once by resuming it.
  if (wants("long")) {
    const big = "context ".repeat(30_000); // 240 KB a message
    await lab.spawn("long", "lab-stay", "LONG-FIRST");
    await lab.waitPhase("long", "waiting");
    for (let i = 0; i < 8; i++) {
      await lab.message("long", `LONG-FILL-${i}. ${big}`);
      await lab.until(() => lab.provider.seen(`LONG-FILL-${i}.`)[0], "fill");
      await lab.waitPhase("long", "waiting");
      await sleep(100);
    }
    const { sessionFile, pidFile } = lab.running("long");
    const warm: number[] = [], cold: number[] = [];
    for (let i = 0; i < samples; i++) {
      const t = Date.now();
      await lab.message("long", `LONG-WARM-${i}.`);
      warm.push((await lab.until(() => lab.provider.seen(`LONG-WARM-${i}.`)[0], "warm")).at - t);
      await lab.waitPhase("long", "waiting");
      await sleep(100);
    }
    out.longConversation = { transcriptMB: Number((statSync(sessionFile).size / 1e6).toFixed(1)), idleMB: total("long").rssMB };
    execFileSync("/usr/bin/pkill", ["-TERM", "-P", readFileSync(pidFile, "utf8").trim()]);
    await lab.waitResult("long");
    for (let i = 0; i < samples; i++) {
      const t = Date.now();
      await lab.message("long", `LONG-COLD-${i}.`);
      cold.push((await lab.until(() => lab.provider.seen(`LONG-COLD-${i}.`)[0], "cold")).at - t);
      await lab.waitResult("long", i + 2);
    }
    Object.assign(out.longConversation as object, { warmToRequest: summary(warm), resumeToRequest: summary(cold) });
  }

  // Resuming with everything the bundled worker loads.
  if (wants("full")) {
    await lab.spawn("full", "lab-full", "FULL-FIRST");
    await lab.waitResult("full");
    const resume: number[] = [];
    for (let i = 0; i < samples; i++) {
      const t = Date.now();
      await lab.message("full", `FULL-${i}.`);
      resume.push((await lab.until(() => lab.provider.seen(`FULL-${i}.`)[0], "resumed request")).at - t);
      await lab.waitResult("full", i + 2);
    }
    out.fullProfileResumeToRequest = summary(resume);
  }

  if (wants("idle")) {
    await lab.spawn("idle", "lab-stay", "IDLE-FIRST");
    await lab.waitPhase("idle", "waiting");
    const call: number[] = [], request: number[] = [];
    await sleep(3000);
    const memory = [total("idle").rssMB];
    for (let i = 0; i < samples * 3; i++) {
      const t = Date.now();
      await lab.message("idle", `IDLE-FOLLOW-${i}.`);
      call.push(Date.now() - t);
      request.push((await lab.until(() => lab.provider.seen(`IDLE-FOLLOW-${i}.`)[0], "follow-up request")).at - t);
      await lab.waitPhase("idle", "waiting");
      await sleep(50);
      if (i % samples === samples - 1) memory.push(total("idle").rssMB);
    }
    const before = total("idle");
    await sleep(20_000);
    const after = total("idle");
    out.idleSteerToolCall = summary(call);
    out.idleSteerToRequest = summary(request);
    out.idleMemoryMB = { afterFollowUps: memory, final: after.rssMB, processes: after.processes };
    out.idleCpuPercent = Number((((after.cpu - before.cpu) / 20) * 100).toFixed(2));
  }

  // Every message is sent to a worker whose name still resolves as running, at
  // a chosen moment after its last reply. Which of them does a model ever see?
  if (wants("shutdown")) {
    const rows: Array<Record<string, unknown>> = [];
    for (const delay of [0, 50, 150, 300, 600, 900, 1200]) {
      const row: Record<string, number> = { delay, sent: 0, claimedDelivered: 0, seenByModel: 0, silentlyLost: 0, refused: 0, resumed: 0 };
      for (let i = 0; i < Math.max(3, Math.round(samples / 2)); i++) {
        const name = `race${delay}x${i}`;
        const text = `RACE-${delay}-${i}-LATE`;
        await lab.spawn(name, "lab-auto", `RACE-${delay}-${i}-FIRST`);
        await lab.until(() => lab.provider.seen(`RACE-${delay}-${i}-FIRST`)[0], "first request");
        await sleep(delay);
        const reply = await lab.message(name, text);
        row.sent++;
        const status = reply.details?.status;
        if (status === "started") row.resumed++;
        else if (reply.details?.error) row.refused++;
        else row.claimedDelivered++;
        await lab.waitResult(name, status === "started" ? 2 : 1);
        await sleep(1500); // a late turn would show up
        const seen = lab.provider.seen(text).length > 0;
        if (seen) row.seenByModel++;
        else if (!reply.details?.error) row.silentlyLost++;
      }
      rows.push(row);
    }
    out.messagesDuringShutdown = rows;
  }

  // Sent right after the spawn call returns, before pi has started.
  if (wants("startup")) {
    let lost = 0;
    const count = Math.max(4, Math.round(samples / 2));
    const outcomes: string[] = [];
    for (let i = 0; i < count; i++) {
      const name = `early${i}`;
      lab.provider.script(`EARLY-${i}-FIRST`, async (_r, turn) => {
        if (turn === 0) await sleep(1500);
        return { text: "ok" };
      });
      await lab.spawn(name, "lab-auto", `EARLY-${i}-FIRST`);
      const reply = await lab.message(name, `EARLY-${i}-SECOND`);
      outcomes.push(reply.details?.error ? "error" : reply.details?.status);
      await lab.waitResult(name);
      await sleep(500);
      if (!lab.provider.seen(`EARLY-${i}-SECOND`).length) lost++;
    }
    out.messagesBeforeStart = { sent: count, outcomes: [...new Set(outcomes)], neverSeenByModel: lost };
  }

  // The user has typed something, unsent, in the worker's pane.
  if (wants("draft")) {
    const { api } = await import("../integration/harness.ts");
    await lab.spawn("draft", "lab-stay", "DRAFT-FIRST");
    await lab.waitPhase("draft", "waiting");
    await sleep(500);
    const block = lab.running("draft").blockId;
    api(block, "block.event", { block_id: block, event: { type: "paste", payload: { text: "my unsent draft" } } });
    await sleep(500);
    await lab.message("draft", "DRAFT-STEER");
    const request = await lab.until(() => lab.provider.seen("DRAFT-STEER")[0], "steer");
    await sleep(500);
    out.unsentDraft = { submittedWithSteer: request.text.includes("my unsent draft"), stillInEditor: lab.screen("draft").includes("my unsent draft") };
  }
} finally {
  await lab.stop();
}
console.log(JSON.stringify(out, null, 2));
process.exit(0);
