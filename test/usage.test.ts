/** Usage of the workers a session spawned directly (issue #6). Session logs here are synthetic. */
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { UsageMeter } from "../pi-extension/subagents/director/usage.ts";
import {
  corruptRegistryPath,
  markNameResumed,
  nameRegistryPath,
  readNameRegistry,
  recordNameOutcome,
  registerName,
  seedSubagentSessionFile,
} from "../pi-extension/subagents/session.ts";
import { formatOverview, readSessionInfo } from "../pi-extension/subagents/status-tool.ts";

let root: string;
let dir: string;
let meter: UsageMeter;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "usage-"));
  dir = join(root, "artifacts");
  mkdirSync(dir);
  meter = new UsageMeter();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const T0 = Date.UTC(2025, 0, 1);
const iso = (ms: number) => new Date(ms).toISOString();
const usage = (cost: unknown = 0.01) => ({ input: 100, output: 20, cacheRead: 5, cacheWrite: 3, totalTokens: 128, cost });
const priced = (total = 0.01) => usage({ total });
const header = () => ({ type: "session", version: 3, id: "h", timestamp: iso(T0), cwd: "/w" });
const assistant = (u: unknown, t = T0 + 1000, content: unknown[] = [{ type: "text", text: "x" }]) => ({
  type: "message", id: "a", parentId: null, timestamp: iso(t), message: { role: "assistant", content, usage: u },
});
const path = (name: string) => join(root, `${name}.jsonl`);
const lines = (...entries: unknown[]) => entries.map((e) => JSON.stringify(e) + "\n").join("");
function session(name: string, ...entries: unknown[]): string {
  writeFileSync(path(name), lines(header(), ...entries));
  return path(name);
}
const register = (name: string, sessionFile: string, extra = {}) =>
  registerName(dir, name, { sessionFile, sessionId: null, ...extra });
const near = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);

describe("UsageMeter", () => {
  it("is zero and known without workers", () => {
    assert.deepEqual(meter.read(join(root, "nope"), []), {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, unknown: false, lines: [],
    });
  });

  it("sums registered and live workers, counting one in both once", () => {
    const a = session("a", assistant(priced()));
    const b = session("b", assistant(priced(0.02)));
    register("a", a);
    const total = meter.read(dir, [{ name: "a", sessionFile: a }, { name: "b", sessionFile: b }]);
    near(total.cost, 0.03);
    assert.deepEqual([total.input, total.output, total.cacheRead, total.cacheWrite], [200, 40, 10, 6]);
    assert.equal(total.unknown, false);
    assert.equal(total.lines.length, 2);
    assert.match(total.lines[0], /^a: in 100, out 20, cache read 5, cache write 3, cost \$0\.0100$/);
  });

  it("counts a resumed transcript once and picks up what was appended", () => {
    const a = session("a", assistant(priced()));
    register("a", a, { runId: "1" });
    near(meter.read(dir, []).cost, 0.01);
    markNameResumed(dir, "a", { runId: "2", startedAt: 1, sessionFile: a });
    appendFileSync(a, lines(assistant(priced(0.05))));
    const total = meter.read(dir, [{ name: "a", sessionFile: a }]);
    near(total.cost, 0.06);
    assert.equal(total.lines.length, 1);
  });

  it("counts tool, extension and summary usage, on every branch", () => {
    register("a", session("a",
      assistant(priced()),
      assistant(priced()),
      { type: "message", id: "t", timestamp: iso(T0 + 1), message: { role: "toolResult", content: [], usage: priced() } },
      { type: "message", id: "p", timestamp: iso(T0 + 1), message: { role: "toolResult", content: [] } },
      { type: "usage", id: "u", timestamp: iso(T0 + 1), kind: "whatever", usage: priced() },
      { type: "compaction", id: "c", timestamp: iso(T0 + 1), usage: priced() },
      { type: "branch_summary", id: "b", timestamp: iso(T0 + 1), usage: priced() },
      { type: "compaction", id: "e", timestamp: iso(T0 + 1), fromHook: true },
    ));
    const total = meter.read(dir, []);
    near(total.cost, 0.06);
    assert.equal(total.unknown, false);
  });

  it("leaves out the history copied into a fork, in subagent_status too", () => {
    const parent = session("parent", assistant(priced(5)), {
      type: "message", id: "u", timestamp: iso(T0 + 2000), message: { role: "user", content: "go" },
    });
    const child = path("child");
    seedSubagentSessionFile({ mode: "fork", parentSessionFile: parent, childSessionFile: child, childCwd: "/w" });
    assert.match(readFileSync(child, "utf8"), /"total":5/);
    register("child", child);
    assert.equal(meter.read(dir, []).cost, 0);
    appendFileSync(child, lines(assistant(priced(), Date.now() + 1000)));
    const total = meter.read(dir, []);
    near(total.cost, 0.01);
    assert.equal(total.input, 100);
    const record = { name: "child", registry: readNameRegistry(dir).child, live: null, failedPane: null };
    assert.match(formatOverview([record], Date.now(), () => readSessionInfo(child)).text, / · \$0\.0100/);
  });

  it("keeps counting replaced sessions, across restarts", () => {
    for (const [i, cost] of [0.01, 0.02, 0.04].entries()) {
      register("w", session(`w${i}`, assistant(priced(cost))), { runId: String(i) });
      recordNameOutcome(dir, "w", { runId: String(i), sessionFile: path(`w${i}`) }, "completed", undefined, 1);
    }
    const total = new UsageMeter().read(dir, []);
    near(total.cost, 0.07);
    assert.equal(total.lines.filter((l) => l.startsWith("w (replaced): ")).length, 2);
    assert.equal(total.lines.length, 3);
  });

  for (const [what, u] of Object.entries({
    "a zero price": usage({ total: 0 }),
    "a missing price": usage(null),
    "a missing total": usage({}),
    "no usage": undefined,
    "zero usage for a real reply": { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
    "a missing token count": { ...priced(0), output: undefined, cost: { total: 0 } },
  })) {
    it(`${what} is unknown and keeps the known subtotal`, () => {
      register("a", session("a", assistant(priced()), assistant(u)));
      const total = meter.read(dir, []);
      near(total.cost, 0.01);
      assert.equal(total.unknown, true);
      assert.match(total.lines[0], /cost at least \$0\.0100 \(incomplete\)/);
    });
  }

  it("accepts zero billed by the provider, and failed requests that used nothing", () => {
    const none = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } };
    register("a", session("a", assistant(usage({ total: 0, totalFromProvider: true })), assistant(none, T0 + 1, [])));
    assert.equal(meter.read(dir, []).unknown, false);
  });

  it("a worker without a transcript is unknown only once it is not running", () => {
    const live = [{ name: "a", sessionFile: path("a") }];
    register("a", path("a"));
    const starting = meter.read(dir, live);
    assert.equal(starting.unknown, false);
    assert.deepEqual(starting.lines, ["a: starting"]);
    assert.equal(meter.read(dir, []).unknown, true);
  });

  it("a Claude Code worker is always unknown", () => {
    const worker = { name: "c", sessionFile: path("c"), cli: "claude" };
    assert.equal(meter.read(dir, [worker]).unknown, true);
    register("c", path("c"), { cli: "claude" });
    register("c", session("d", assistant(priced())));
    const total = new UsageMeter().read(dir, []);
    assert.equal(total.unknown, true);
    near(total.cost, 0.01);
  });

  it("tolerates a half-written last line only while the worker runs", () => {
    const a = session("a", assistant(priced()));
    appendFileSync(a, '{"type":"mess');
    register("a", a);
    assert.equal(meter.read(dir, [{ name: "a", sessionFile: a }]).unknown, false);
    assert.equal(meter.read(dir, []).unknown, true);
    appendFileSync(a, "\n");
    assert.equal(meter.read(dir, [{ name: "a", sessionFile: a }]).unknown, true);
  });

  it("does not reread an unchanged file, and keeps the last totals of a deleted one", () => {
    const a = session("a", assistant(priced()));
    register("a", a);
    utimesSync(a, 1000, 1000);
    near(meter.read(dir, []).cost, 0.01);
    const size = statSync(a).size;
    writeFileSync(a, readFileSync(a, "utf8").replace("0.01", "0.09"));
    utimesSync(a, 1000, 1000);
    assert.equal(statSync(a).size, size);
    near(meter.read(dir, []).cost, 0.01); // same stat: cached
    utimesSync(a, 2000, 2000);
    near(meter.read(dir, []).cost, 0.09);
    rmSync(a);
    const total = meter.read(dir, [{ name: "a", sessionFile: a }]);
    near(total.cost, 0.09);
    assert.equal(total.unknown, true);
  });

  it("keeps known workers through a corrupt registry and stays unknown after it is replaced", () => {
    register("a", session("a", assistant(priced())));
    meter.read(dir, []);
    for (const bad of ["{oops", "[]", "null"]) {
      writeFileSync(nameRegistryPath(dir), bad);
      const total = meter.read(dir, []);
      near(total.cost, 0.01);
      assert.equal(total.unknown, true);
    }
    register("b", session("b", assistant(priced(0.02))));
    assert.equal(readFileSync(corruptRegistryPath(dir), "utf8"), "null");
    const fresh = new UsageMeter().read(dir, []);
    near(fresh.cost, 0.02);
    assert.equal(fresh.unknown, true);
  });

  it("skips invalid registry entries and reports them", () => {
    writeFileSync(nameRegistryPath(dir), JSON.stringify({
      x: null, y: { sessionFile: 3 }, z: { sessionFile: session("z", assistant(priced())), previous: [null] },
    }));
    const total = meter.read(dir, []);
    near(total.cost, 0.01);
    assert.equal(total.unknown, true);
    assert.match(total.lines.at(-1)!, /3 invalid entries/);
  });

  it("keeps artifact dirs apart", () => {
    register("a", session("a", assistant(priced())));
    meter.read(dir, []);
    assert.equal(meter.read(join(root, "other"), []).cost, 0);
  });
});
