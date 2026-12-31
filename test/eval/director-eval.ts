/**
 * npm run eval:director -- [options]
 *
 * Without --live it only checks the setup and prints the plan: no model
 * request, no Rex session. See docs/model-evaluation.md.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { rexAvailable } from "../integration/harness.ts";
import { Evaluation, findExecutable, useOwnLogins, type Options } from "./run.ts";
import { assertPublishable } from "./score.ts";

export function parseOptions(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      live: { type: "boolean", default: false },
      director: { type: "string" },
      worker: { type: "string" },
      "max-usd": { type: "string" },
      "max-requests": { type: "string", default: "300" },
      "max-minutes": { type: "string", default: "45" },
      "max-wait-minutes": { type: "string", default: "60" },
      slots: { type: "string", default: "3" },
      out: { type: "string" },
      keep: { type: "string" },
    },
  });
  const number = (name: "max-usd" | "max-requests" | "max-minutes" | "max-wait-minutes" | "slots", whole = true) => {
    const value = Number(values[name]);
    if (!(value > 0) || !Number.isFinite(value) || (whole && !Number.isSafeInteger(value))) {
      throw new Error(`--${name} needs a positive ${whole ? "whole " : ""}number`);
    }
    return value;
  };
  for (const name of ["director", "worker"] as const) {
    if (!/^[\w.-]+\/[\w./-]+(?::\w+)?$/.test(values[name] ?? "")) throw new Error(`--${name} needs a model as provider/id[:thinking]`);
  }
  const options: Omit<Options, "log"> = {
    director: values.director!,
    worker: values.worker!,
    maxUsd: number("max-usd", false),
    maxRequests: number("max-requests"),
    maxMinutes: number("max-minutes"),
    maxWaitMinutes: number("max-wait-minutes"),
    slots: number("slots"),
  };
  return { options, live: values.live, out: values.out && resolve(values.out), keep: values.keep && resolve(values.keep) };
}

/** Whether pi knows the models and has a login for them. Asks no model anything. */
function checkModels(models: string[]): string[] {
  const dir = mkdtempSync(join(tmpdir(), "pi-director-eval-check-"));
  try {
    useOwnLogins(dir);
    const env = { ...process.env, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1" };
    return [...new Set(models.map((m) => m.replace(/:\w+$/, "")))].flatMap((model) => {
      const [provider, ...id] = model.split("/");
      // Lists only models whose provider has a login.
      const listed = execFileSync(findExecutable("pi"), ["--list-models", id.join("/")], { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      const known = listed.split("\n").some((l) => { const [p, m] = l.trim().split(/\s+/); return p === provider && m === id.join("/"); });
      return known ? [] : [`${model} is unknown to pi, or its provider has no login`];
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const { options, live, out, keep } = parseOptions(process.argv.slice(2));
  const problems = checkModels([options.director, options.worker]);
  if (!rexAvailable()) problems.push("Not inside a Rex terminal");
  for (const path of [out, keep]) if (path && existsSync(path)) problems.push(`${path} already exists`);
  console.log(`Director ${options.director}, workers ${options.worker}, at most ${options.slots} at once.
Stops at $${options.maxUsd} measured usage, any unknown cost, ${options.maxRequests} requests, ${options.maxMinutes} minutes of work or ${options.maxWaitMinutes} minutes of waiting for you.`);
  if (problems.length) throw new Error(problems.join("\n"));
  if (!live) return console.log("Dry run: the setup is ready, no model was asked. Add --live to spend money.");

  const evaluation = new Evaluation({ ...options, log: (line) => console.log(line) });
  const interrupt = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => interrupt.abort());
  let scoring = false;
  try {
    await evaluation.start();
    console.log(`Rex session ${evaluation.label}, project ${evaluation.repo}`);
    await evaluation.run(interrupt.signal);
    scoring = true;
    if (keep) evaluation.keep(keep);
    const json = JSON.stringify(evaluation.result(), null, 2);
    assertPublishable(json, [homedir(), tmpdir(), userInfo().username, evaluation.root]);
    if (out) writeFileSync(out, json + "\n", { flag: "wx" });
    console.log(json);
    scoring = false;
  } finally {
    // What was paid for is not thrown away because it could not be scored or saved.
    if (scoring) {
      await evaluation.stopProcesses();
      console.error(`Not scored. The evidence is still in ${evaluation.root}: private, delete it when done.`);
    } else await evaluation.cleanup();
  }
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
