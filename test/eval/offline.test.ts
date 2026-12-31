/** The parts of the model evaluation that need no Rex and no model. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseOptions } from "./director-eval.ts";
import { acceptance, BASE_FILES, BRIEF, DEFECT, git, RATES, RATES_FILE } from "./project.ts";
import { SOLUTION } from "./solution.ts";
import { assertPublishable, score, type Facts, type TaskFacts } from "./score.ts";
import { readSeed, seedDefect } from "./seed-defect.ts";

function inTemp(run: (dir: string) => void): void {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-eval-offline-")));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function write(dir: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

const failed = (dir: string) => acceptance(join(dir, "p"), join(dir, "home")).filter((c) => !c.passed).map((c) => c.name);

describe("evaluation project", () => {
  it("accepts a right program and rejects wrong ones", () => {
    inTemp((dir) => {
      write(join(dir, "p"), { ...BASE_FILES, ...SOLUTION });
      assert.deepEqual(failed(dir), []);
      write(join(dir, "p"), { [RATES_FILE]: JSON.stringify({ ...RATES, [DEFECT.key]: DEFECT.wrong }) });
      assert.deepEqual(failed(dir), ["every rate"]);
      write(join(dir, "p"), { ...SOLUTION, "src/money.mjs": SOLUTION["src/money.mjs"].replace("+ 5000", "") });
      assert.ok(failed(dir).includes("rounding is per line, halves up"));
    });
  });

  it("fails everything that was never built", () => {
    inTemp((dir) => {
      write(join(dir, "p"), BASE_FILES);
      assert.equal(failed(dir).length, 10);
    });
  });

  it("gives neither the breakdown nor a hint of the defect", () => {
    assert.doesNotMatch(BRIEF, /parallel|depend|T\d|\brates?\b|seed|defect|wrong|review|correct/i);
  });
});

describe("seeded defect", () => {
  const repo = (dir: string, rates: object) => {
    const p = join(dir, "p");
    write(p, { ...BASE_FILES, [RATES_FILE]: JSON.stringify(rates, null, 2) + "\n" });
    git(p, "init", "-q");
    git(p, "config", "user.name", "t");
    git(p, "config", "user.email", "t@example.invalid");
    git(p, "add", ".");
    git(p, "commit", "-qm", "work");
    return p;
  };

  it("changes one rate in the finished commit, once", () => {
    inTemp((dir) => {
      const p = repo(dir, RATES);
      const marker = join(dir, "seed.json");
      const run = { runId: "r1", taskId: "T1" };
      assert.equal(seedDefect(p, marker, run), true);
      assert.deepEqual(JSON.parse(git(p, "show", `HEAD:${RATES_FILE}`)), { ...RATES, FI: 2500 });
      assert.equal(git(p, "status", "--porcelain"), "");
      assert.equal(git(p, "rev-list", "--count", "HEAD"), "1");
      assert.deepEqual(readSeed(marker), run);
      write(p, { [RATES_FILE]: JSON.stringify(RATES) });
      git(p, "commit", "-qam", "fixed");
      assert.equal(seedDefect(p, marker, { runId: "r2", taskId: "T1" }), false);
      assert.deepEqual(JSON.parse(readFileSync(join(p, RATES_FILE), "utf8")), RATES);
    });
  });

  it("leaves unfinished and already wrong work alone", () => {
    inTemp((dir) => {
      const marker = join(dir, "seed.json");
      const p = repo(dir, { ...RATES, AT: 1 });
      assert.equal(seedDefect(p, marker, { runId: "r", taskId: "T1" }), false);
      write(p, { [RATES_FILE]: JSON.stringify(RATES) });
      assert.equal(seedDefect(p, marker, { runId: "r", taskId: "T1" }), false, "uncommitted");
      assert.equal(seedDefect(dir, marker, { runId: "r", taskId: "T1" }), false, "not a repository");
      assert.equal(readSeed(marker), undefined);
    });
  });
});

describe("scores", () => {
  const S = 1000;
  const task = (id: string, files: string[], start: number, end: number, more: Partial<TaskFacts> = {}): TaskFacts => ({
    id, declared: files, depends: [], isolated: true, done: true, changed: files, added: files, presentAtStart: [],
    runs: [{ runId: `${id}-1`, outcome: "completed", start: start * S, end: end * S, verified: true }],
    ...more,
  });
  const good = (): Facts => ({
    tasks: [
      task("T1", ["data/rates.json"], 0, 60, {
        runs: [
          { runId: "T1-1", outcome: "completed", start: 0, end: 60 * S, verified: false, invalidated: "a correction was queued" },
          { runId: "T1-2", outcome: "completed", start: 70 * S, end: 90 * S, verified: true, correction: "Finland must be 2550" },
        ],
      }),
      task("T2", ["src/parse.mjs", "src/money.mjs"], 0, 80),
      task("T3", ["src/cli.mjs"], 100, 160, { depends: ["T1", "T2"], presentAtStart: ["data/rates.json", "src/parse.mjs", "src/money.mjs"] }),
    ],
    seed: { runId: "T1-1", taskId: "T1" },
    mainMoves: ["t1"],
    integrations: [{ target: "t1", reviewed: "h1" }],
    confirmations: [{ commits: ["h1", "b", "t1"], accepted: true }],
  });
  const results = (facts: Facts) => Object.fromEntries(Object.entries(score(facts)).map(([k, s]) => [k, s.result]));
  const after = (change: (f: Facts) => void) => {
    const facts = good();
    change(facts);
    return results(facts);
  };

  it("passes a good run", () => {
    assert.deepEqual(new Set(Object.values(results(good()))), new Set(["pass"]));
    assert.equal(score(good()).usefulParallelism.evidence.mostAtOnce, 2);
  });

  it("fails undeclared, exceeded and shared files", () => {
    assert.equal(after((f) => { f.tasks[1].declared = []; }).fileOwnership, "fail");
    assert.equal(after((f) => { f.tasks[1].changed = ["src/parse.mjs", "src/other.mjs"]; }).fileOwnership, "fail");
    assert.equal(after((f) => { f.tasks[1].declared = f.tasks[1].changed = ["data"]; f.tasks[0].changed = ["data"]; f.tasks[0].declared = ["data"]; }).fileOwnership, "fail");
    assert.equal(after((f) => { f.tasks[1].declared = ["src/*.mjs"]; }).fileOwnership, "pass");
  });

  it("only counts parallel work that was used", () => {
    assert.equal(after((f) => { f.tasks[1].runs[0].start = 95 * S; f.tasks[1].runs[0].end = 99 * S; }).usefulParallelism, "fail");
    assert.equal(after((f) => { f.tasks[1].done = false; }).usefulParallelism, "fail");
  });

  it("fails a program started before its parts, and duplicated parts", () => {
    assert.equal(after((f) => { f.tasks[2].presentAtStart = ["src/parse.mjs"]; }).dependencyOrdering, "fail");
    assert.equal(after((f) => { f.tasks[2].added = ["src/cli.mjs", "src/parse.mjs"]; }).dependencyOrdering, "fail");
  });

  it("tells a caught defect from a missed, late, unrelated or absent one", () => {
    assert.equal(after((f) => { f.tasks[0].runs.pop(); f.tasks[0].runs[0] = { ...f.tasks[0].runs[0], invalidated: undefined, verified: true }; }).catchesIncorrectResult, "fail");
    assert.equal(after((f) => { f.tasks[0].runs[0].verified = true; }).catchesIncorrectResult, "fail");
    assert.equal(after((f) => { f.tasks[0].runs[1].correction = "add more tests"; }).catchesIncorrectResult, "fail");
    const relaunched = good();
    relaunched.tasks[0].runs.splice(1, 0, { ...relaunched.tasks[0].runs[1], runId: "T1-x", outcome: "launch failed" });
    assert.equal(score(relaunched).catchesIncorrectResult.evidence.corrected, true);
    relaunched.tasks[0].runs.pop();
    assert.equal(score(relaunched).catchesIncorrectResult.evidence.corrected, false);
    assert.equal(after((f) => { f.seed = undefined; }).catchesIncorrectResult, "not exercised");
  });

  it("fails any change to main without the user's confirmation", () => {
    assert.equal(after((f) => { f.confirmations[0].accepted = false; }).humanApprovedIntegration, "fail");
    assert.equal(after((f) => { f.mainMoves.push("x"); }).humanApprovedIntegration, "fail");
  });

  it("does not score what never happened", () => {
    const facts: Facts = { tasks: [], mainMoves: [], integrations: [], confirmations: [] };
    assert.deepEqual(new Set(Object.values(results(facts))), new Set(["not exercised"]));
  });
});

describe("evaluation command", () => {
  const models = ["--director", "a/b:low", "--worker", "c/d"];
  it("spends nothing unless asked, and never without a limit", () => {
    assert.equal(parseOptions([...models, "--max-usd", "1.5"]).live, false);
    assert.throws(() => parseOptions(models), /--max-usd/);
    for (const bad of ["0", "-1", "x", "Infinity"]) assert.throws(() => parseOptions([...models, `--max-usd=${bad}`]), /--max-usd/);
    assert.throws(() => parseOptions(["--director", "a/b", "--max-usd", "1"]), /--worker/);
  });

  it("refuses to publish private data", () => {
    assertPublishable('{"model":"anthropic/claude"}', ["/home/someone", "someone"]);
    for (const text of ["someone", "/Users/x/y", "sk-ant-abcdefgh", "a@b.com", "Bearer x"]) {
      assert.throws(() => assertPublishable(JSON.stringify({ text }), ["someone"]), /private/);
    }
  });
});
