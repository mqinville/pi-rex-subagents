/**
 * A whole project through the director, start to finish: a small command-line
 * tool built by four real workers.
 *
 *   money ──┐
 *           ├─→ report ──→ acceptance
 *   parser ─┘
 *
 * money and parser run at once in their own checkouts. The parser worker fails
 * and is corrected; the parent is killed meanwhile and recovers the result. The
 * report worker claims success with a wrong total, is sent back, and the parent
 * restarts while it works. Every integration is confirmed (once declined) with
 * real keys. acceptance then tests the combined tree, and the test checks the
 * final tree itself: exact files, contents, history and program output.
 *
 * Everything lives in one temporary directory and one scratch Rex session. The
 * models are scripted locally: no LLM calls, credentials or cost.
 *
 *   npm run test:orchestration                               (from a Rex terminal)
 *   node --test test/integration/director-project.test.ts
 *
 * Needs `pi`, `git` 2.38+ and `node` on PATH. Outside Rex the npm entry fails,
 * while the full integration suite skips this file like the others.
 *
 * The stages build on each other: once one fails, the rest are skipped.
 */
import { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { sendKey } from "../../pi-extension/subagents/rex.ts";
import { DirectorSession, WAIT, waitForShell } from "./fixtures/director-session.ts";
import { textOf } from "./fixtures/scripted-provider.ts";
import { floatingLayers, rexAvailable, sleep, waitFor } from "./harness.ts";

if (!rexAvailable()) {
  const problem = "Not inside Rex: the orchestration test needs a Rex terminal.";
  if (process.env.npm_lifecycle_event === "test:orchestration") throw new Error(problem);
  console.log(`⚠️  ${problem} Skipping.`);
}

// ── The project ──

const CHECK = `for t in test/*.test.mjs; do node "$t" || exit 1; done
echo PROJECT-CHECKS-PASSED
`;
const MONEY = `export const format = (cents) => "$" + (cents / 100).toFixed(2);
`;
const MONEY_TEST = `import assert from "node:assert/strict";
import { format } from "../src/money.mjs";
assert.equal(format(1050), "$10.50");
`;
/** What the parser worker leaves uncommitted when it fails. */
const PARTIAL_PARSER = `// PARTIAL-PARSER
`;
const PARSER = `export const parse = (text) =>
  text.trim().split("\\n").map((line) => {
    const [name, quantity, cents] = line.split(",");
    return { name, quantity: Number(quantity), cents: Number(cents) };
  });
`;
const PARSER_TEST = `import assert from "node:assert/strict";
import { parse } from "../src/parser.mjs";
assert.deepEqual(parse("pen,2,150\\n"), [{ name: "pen", quantity: 2, cents: 150 }]);
`;
const report = (amount: string) => `import { readFileSync } from "node:fs";
import { format } from "./money.mjs";
import { parse } from "./parser.mjs";
const items = parse(readFileSync(0, "utf8")).map((i) => ({ name: i.name, amount: ${amount} }));
for (const { name, amount } of items) console.log(name, format(amount));
console.log("total", format(items.reduce((sum, i) => sum + i.amount, 0)));
`;
const reportTest = (quantity: number, total: string) => `import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
const output = execFileSync("node", ["src/report.mjs"], { input: "pen,${quantity},150\\n", encoding: "utf8" });
assert.equal(output, "pen ${total}\\ntotal ${total}\\n");
`;

const ORDER = "pen,2,150\nbook,1,1000\n";
const EXPECTED = "pen $3.00\nbook $10.00\ntotal $13.00\n";
/** The report worker's first version forgets quantities. */
const WRONG = "pen $1.50\nbook $10.00\ntotal $11.50\n";

const BASE_FILES = { ".gitignore": "build/\n", "check.sh": CHECK };
const FINAL_FILES: Record<string, string> = {
  ...BASE_FILES,
  "src/money.mjs": MONEY,
  "src/parser.mjs": PARSER,
  "src/report.mjs": report("i.quantity * i.cents"),
  "test/money.test.mjs": MONEY_TEST,
  "test/parser.test.mjs": PARSER_TEST,
  "test/report.test.mjs": reportTest(2, "$3.00"),
};

/** Shell that writes these files. */
const author = (files: Record<string, string>) =>
  ["mkdir -p src test", ...Object.entries(files).map(([path, text]) => `cat > ${path} <<'END'\n${text}END`)].join("\n");

const NAMES = ["money", "parser", "report", "acceptance"] as const;
type Name = (typeof NAMES)[number];

describe("director project", { skip: !rexAvailable(), timeout: 300_000 }, () => {
  const session = new DirectorSession();
  const { provider, stage, file, content, probe, send, director } = session;
  const { assertRefused, createTasks, managedResults, waitForRun } = session;

  const id = {} as Record<Name, string>;
  /** Reviewed worker commits, by task. */
  const reviewed: Partial<Record<Name, string>> = {};
  let base: string;

  function prepare(): void {
    const repo = session.env.dir;
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    for (const [key, value] of [
      ["user.name", "Director test"],
      ["user.email", "director@example.invalid"],
      ["commit.gpgsign", "false"],
      ["core.hooksPath", "/dev/null"],
    ]) git(repo, "config", key, value);
    // What the harness writes into the project is not part of it.
    appendFileSync(join(repo, ".git", "info", "exclude"), "/.pi/\n/parent.*\n/probe.jsonl\n");
    for (const [path, text] of Object.entries(BASE_FILES)) writeFileSync(join(repo, path), text);
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "base");
    base = head(repo);
    mkdirSync(signal(""));
  }

  before(() => session.start({}, prepare));
  after(() => session.stop());

  // ── Helpers ──

  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const head = (cwd = session.env.dir) => git(cwd, "rev-parse", "HEAD");
  /** Files that signal between the test and the workers, outside every checkout. */
  const signal = (name: string) => join(session.root, "signals", name);
  const release = (name: string) => writeFileSync(signal(name), "");
  const reached = (name: string) => waitFor(() => existsSync(signal(name)), WAIT, `the worker to reach ${name}`);
  const owner = (name: Name) => `worker-${name}`;

  /** The program and the project's own checks, run by the test rather than reported by a worker. */
  const runProgram = (cwd: string) => execFileSync("node", ["src/report.mjs"], { cwd, input: ORDER, encoding: "utf8" });
  const runChecks = (cwd: string) => execFileSync("sh", ["check.sh"], { cwd, encoding: "utf8" }).trim();

  /** A file the extension keeps for this session, found by name. */
  function sessionFile(name: string): string | undefined {
    const root = join(session.agentDir, "sessions");
    const path = readdirSync(root, { recursive: true, encoding: "utf8" }).find((f) => f.endsWith(name));
    return path && join(root, path);
  }

  function board(): any {
    const path = sessionFile("director-tasks.json");
    assert.ok(path, "the task board is saved");
    return JSON.parse(readFileSync(path, "utf8"));
  }

  const attempts = (name: Name): any[] => board().tasks.find((t: any) => t.id === id[name]).attempts;
  const latest = (name: Name): any => attempts(name).at(-1);
  const workspace = (name: Name): string => latest(name).workspace.path;
  const queued = () => board().queue.map((t: any) => t.id);
  const panes = (): string[] => floatingLayers(session.env).flatMap((l) => l.blocks.map((b: any) => b.label));

  /** Model sessions started for a task: requests that carry only its first prompt. */
  const launches = (name: Name) =>
    provider.requests.filter(
      (r) =>
        r.model === "worker" &&
        r.messages.filter((m) => m.role === "user").length === 1 &&
        !r.messages.some((m) => m.role === "tool") &&
        r.messages.some((m) => textOf(m).includes(`job-${name}`)),
    ).length;

  function assertParent(commit: string): void {
    assert.equal(head(), commit);
    assert.equal(git(session.env.dir, "status", "--porcelain"), "");
  }

  /** Review the diff and the worker's evidence, then verify that exact run. */
  async function approve(name: Name, ...diff: string[]): Promise<void> {
    const [text] = await director({ action: "review", id: id[name] });
    const commit = head(workspace(name));
    for (const part of [commit.slice(0, 7), ...diff]) assert.ok(text.includes(part), `"${part}" in:\n${text}`);
    const [evidence] = await director({ action: "show", id: id[name] });
    assert.match(evidence, /PROJECT-CHECKS-PASSED/);
    await director({ action: "verify", id: id[name], runId: latest(name).runId, text: "diff read; project checks passed" });
    assert.equal(latest(name).status, "verified");
    reviewed[name] = commit;
  }

  /** Ask for an integration and answer the user's dialog. Nothing moves before the answer. */
  async function integrate(name: Name, answer: "yes" | "no" = "yes"): Promise<void> {
    const commit = reviewed[name]!;
    const before = head();
    const asked = probe("confirm").length;
    const notified = probe("notify").length;
    await send(`/heswiredin integrate ${id[name]} ${commit}`);
    const dialog = await waitFor(() => probe("confirm")[asked], WAIT, `a confirmation to integrate ${name}`);
    assert.match(dialog.title, /\bmain\b/);
    assert.ok(dialog.message.includes(commit), `the reviewed commit in:\n${dialog.message}`);
    await sleep(1000); // let the dialog render and take input
    assertParent(before);
    await sendKey(session.parent, answer === "yes" ? "enter" : "escape");
    if (answer === "yes") {
      await waitFor(() => latest(name).integrated, WAIT, `${name} to be integrated`);
      assertParent(latest(name).integrated);
      git(session.env.dir, "merge-base", "--is-ancestor", commit, "HEAD");
    } else {
      await waitFor(() => probe("notify").slice(notified).some((e) => /cancelled/.test(e.message)), WAIT, "the refusal");
      assertParent(before);
      assert.ok(!latest(name).approval && !latest(name).integrated);
    }
    await session.waitIdle();
  }

  // ── Stages ──

  stage("the plan starts independent work in parallel and holds the rest", async () => {
    await send("/heswiredin");
    await director({ action: "brief", text: "Build an order report. Commit your work with passing project checks." });
    const isolated = (name: string, files: Record<string, string>) =>
      `${author(files)}\nsh check.sh && git add src test && git commit -qm ${name}`;

    [id.money] = await createTasks({ title: "job-money", checks: ["check.sh passes"], files: ["src/money.mjs", "test/money.test.mjs"] });
    [id.parser] = await createTasks({ title: "job-parser", checks: ["check.sh passes"], files: ["src/parser.mjs", "test/parser.test.mjs"] });
    [id.report] = await createTasks({
      title: "job-report", checks: ["amounts include quantities"], files: ["src/report.mjs", "test/report.test.mjs"],
      depends: [id.money, id.parser],
    });
    [id.acceptance] = await createTasks({
      title: "job-acceptance", checks: ["the combined tree works"], files: ["build/report.txt"], depends: [id.report],
    });

    // money and parser each wait for the other, so neither finishes unless both run at once.
    const meet = (self: Name, other: Name) =>
      `touch ${signal(`started-${self}`)}; ${waitForShell(signal(`started-${other}`), 60)}`;
    provider.workers.push(
      {
        marker: "job-money",
        taskId: id.money,
        command: `${meet("money", "parser")}; ${waitForShell(signal("go"), 60)}\n` +
          isolated("money", { "src/money.mjs": MONEY, "test/money.test.mjs": MONEY_TEST }),
        paths: ["src/money.mjs", "test/money.test.mjs"],
      },
      {
        marker: "job-parser",
        taskId: id.parser,
        command: `${meet("parser", "money")}; ${waitForShell(signal("go"), 60)}\n${author({ "src/parser.mjs": PARTIAL_PARSER })}`,
        paths: ["src/parser.mjs", "test/parser.test.mjs"],
        fail: "invalid request: scripted parser failure",
        // Continues only if the partial work is still in its checkout.
        correction: {
          marker: "FIX-PARSER",
          command: `grep -q PARTIAL-PARSER src/parser.mjs || exit 1; touch ${signal("fixing-parser")}; ` +
            `${waitForShell(signal("finish-parser"), 60)}\n` +
            isolated("parser", { "src/parser.mjs": PARSER, "test/parser.test.mjs": PARSER_TEST }),
        },
      },
      {
        marker: "job-report",
        taskId: id.report,
        command: isolated("report", { "src/report.mjs": report("i.cents"), "test/report.test.mjs": reportTest(1, "$1.50") }),
        paths: ["src/report.mjs", "test/report.test.mjs"],
        correction: {
          marker: "FIX-REPORT",
          command: `touch ${signal("fixing-report")}; ${waitForShell(signal("finish-report"), 60)}\n` +
            isolated("report-quantities", {
              "src/report.mjs": FINAL_FILES["src/report.mjs"],
              "test/report.test.mjs": FINAL_FILES["test/report.test.mjs"],
            }),
        },
      },
      {
        marker: "job-acceptance",
        taskId: id.acceptance,
        command: `mkdir -p build && sh check.sh && printf '${ORDER.replaceAll("\n", "\\n")}' | node src/report.mjs > build/report.txt`,
        paths: ["build/report.txt"],
      },
    );

    await assertRefused({ action: "assign", id: id.report, owner: owner("report"), agent: "director-worker", isolated: true }, /blocked/);
    await director(
      { action: "assign", id: id.money, owner: owner("money"), agent: "director-worker", isolated: true },
      { action: "assign", id: id.parser, owner: owner("parser"), agent: "director-worker", isolated: true },
      { action: "queue", id: id.report, owner: owner("report"), agent: "director-worker", isolated: true },
      { action: "queue", id: id.acceptance, owner: owner("acceptance"), agent: "director-worker" },
    );
    await reached("started-money");
    await reached("started-parser");
    assert.deepEqual([latest("money").status, latest("parser").status], ["running", "running"]);
    assert.deepEqual(panes().sort(), [owner("money"), owner("parser")]);
    assert.deepEqual(queued(), [id.report, id.acceptance]);
    assert.notEqual(workspace("money"), workspace("parser"));
    for (const name of ["money", "parser"] as const) {
      assert.ok(workspace(name).startsWith(session.root + sep), "checkouts stay in the disposable directory");
      assert.equal(latest(name).workspace.base, base);
    }
    release("go");
  });

  stage("one worker succeeds, the other fails, and nothing dependent starts", async () => {
    await waitForRun(id.money);
    const failed = await waitForRun(id.parser, 1, "failed");
    assert.equal(latest("money").status, "awaiting review");
    assert.equal(latest("parser").status, "failed");
    await assertRefused({ action: "verify", id: id.parser, runId: failed.runId, text: "looks fine" }, /failed, not awaiting review/);
    assert.equal(readFileSync(join(workspace("parser"), "src/parser.mjs"), "utf8"), PARTIAL_PARSER);
    assert.deepEqual(queued(), [id.report, id.acceptance]);
    assert.equal(launches("report") + launches("acceptance"), 0);
    assertParent(base);
  });

  stage("the corrected worker finishes while the killed parent is away, and its result is recovered", async () => {
    const [failed] = attempts("parser");
    await director({ action: "correct", id: id.parser, text: "FIX-PARSER: finish the parser you started" });
    await reached("fixing-parser");
    const running = board();
    await session.restart({
      crash: true,
      whileDown: async () => {
        assert.deepEqual(board(), running, "the board survives the crash");
        release("finish-parser");
        // Its pane stays open until a parent collects the result, so look at the recorded exit.
        const code = () => sessionFile(`${latest("parser").runId}.code`);
        await waitFor(code, WAIT, "the parser worker to finish alone");
        assert.equal(readFileSync(code()!, "utf8").trim(), "0");
        assert.equal(latest("parser").status, "running", "nobody has recorded the result yet");
      },
    });
    await waitForRun(id.parser, 2);

    const fixed = latest("parser");
    assert.equal(fixed.status, "awaiting review");
    assert.equal(fixed.owner, failed.owner);
    assert.equal(fixed.workspace.path, failed.workspace.path, "it continued in its own checkout");
    assert.notEqual(fixed.runId, failed.runId);
    const [first, second] = managedResults(id.parser).map((e) => e.details);
    assert.equal(second.sessionFile, first.sessionFile, "it continued its own conversation");
    assert.deepEqual(queued(), [id.report, id.acceptance], "the queue is restored");
    assertParent(base);
  });

  stage("verified work reaches the parent only when the user confirms", async () => {
    await approve("money", "src/money.mjs", "toFixed(2)");
    await approve("parser", "src/parser.mjs", "Number(quantity)");
    assertParent(base);

    await integrate("money", "no");
    await integrate("money");
    assert.equal(launches("report"), 0, "one of two prerequisites is not enough");
    await integrate("parser");
  });

  stage("the dependent builds on both changes, and its wrong result is rejected", async () => {
    const combined = head();
    await waitForRun(id.report);
    assert.equal(latest("report").workspace.base, combined, "it started from both integrated changes");

    // The worker's own checks pass. Only trying the program shows the defect.
    const path = workspace("report");
    assert.equal(runChecks(path), "PROJECT-CHECKS-PASSED");
    assert.equal(runProgram(path), WRONG);
    const { results } = await session.step({ name: "read", args: { path: join(path, "src/report.mjs") } });
    assert.match(results[0].text, /amount: i\.cents/, "the director can see why");

    const rejected = latest("report").runId;
    await director({ action: "correct", id: id.report, text: "FIX-REPORT: amounts ignore the quantity" });
    await reached("fixing-report");
    await assertRefused({ action: "verify", id: id.report, runId: rejected, text: "stale" }, /running, not awaiting review/);
    assertParent(combined);
  });

  stage("a restarted parent reattaches to the running worker without launching it again", async () => {
    const before = board();
    await session.restart();
    await sleep(1000); // reattaching is deferred until after session_start
    assert.deepEqual(board(), before);
    assert.deepEqual(panes(), [owner("report")]);
    release("finish-report");
    await waitForRun(id.report, 2);
    assert.equal(runProgram(workspace("report")), EXPECTED);
  });

  stage("acceptance runs on the integrated project", async () => {
    await approve("report", "src/report.mjs", "i.quantity * i.cents");
    assert.equal(launches("acceptance"), 0, "verification alone does not release it");
    await integrate("report");
    const run = await waitForRun(id.acceptance);
    assert.ok(!latest("acceptance").workspace, "it ran in the parent checkout");
    assert.equal(readFileSync(file("build/report.txt"), "utf8"), EXPECTED);
    const [evidence] = await director({ action: "show", id: id.acceptance });
    assert.match(evidence, /PROJECT-CHECKS-PASSED/);
    await director({ action: "verify", id: id.acceptance, runId: run.runId, text: "build/report.txt has the right totals" });
  });

  stage("the final tree is exactly the project, with every run accounted for", async () => {
    const final = latest("report").integrated;
    for (const name of ["money", "parser", "report"] as const) {
      const path = workspace(name);
      await send(`/heswiredin cleanup ${id[name]}`);
      await waitFor(() => latest(name).cleaned, WAIT, `${name}'s checkout to be removed`);
      assert.equal(existsSync(path), false);
    }

    const repo = session.env.dir;
    assertParent(final);
    assert.equal(git(repo, "branch", "--show-current"), "main");
    assert.deepEqual(git(repo, "ls-tree", "-r", "--name-only", "HEAD").split("\n"), Object.keys(FINAL_FILES).sort());
    for (const [path, text] of Object.entries(FINAL_FILES)) assert.equal(readFileSync(file(path), "utf8"), text, path);
    assert.equal(runChecks(repo), "PROJECT-CHECKS-PASSED");
    assert.equal(runProgram(repo), EXPECTED);

    for (const commit of [base, ...Object.values(reviewed)]) git(repo, "merge-base", "--is-ancestor", commit, "HEAD");
    assert.equal(git(repo, "log", "--format=%h", "-S", "PARTIAL-PARSER"), "", "failed work never entered the history");
    assert.equal(git(repo, "worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1);
    assert.deepEqual(readdirSync(session.root).filter((f) => f.startsWith("repo")), ["repo"], "no checkout is left behind");

    assert.deepEqual(queued(), []);
    assert.deepEqual(panes(), []);
    assert.equal(probe("confirm").length, 4, "three integrations and one refusal were the user's decision");
    const history = Object.fromEntries(NAMES.map((name) => [name, attempts(name).map((a) => `${a.outcome}: ${a.status}`)]));
    assert.deepEqual(history, {
      money: ["completed: verified"],
      parser: ["failed: failed", "completed: verified"],
      report: ["completed: needs correction", "completed: verified"],
      acceptance: ["completed: verified"],
    });
    for (const name of NAMES) {
      assert.equal(launches(name), 1, `${name} was launched once`);
      assert.deepEqual(managedResults(id[name]).map((e) => e.details.runId), attempts(name).map((a) => a.runId), `${name}'s results arrived once each`);
    }
    assert.equal(content("build/report.txt"), EXPECTED.trim());
  });
});
