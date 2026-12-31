/**
 * Optional per-worker Git worktrees end to end (#7): two isolated workers
 * commit conflicting edits of one file at the same time, the parent checkout
 * stays untouched until the user integrates a reviewed commit, the conflicting
 * worker resolves it in its own checkout, and cleanup removes only what was
 * safely integrated. Real parent and worker pi processes in a scratch Rex
 * session; the repository and every worktree live in one temporary directory.
 *
 * Both models are scripted, so the test makes no LLM calls.
 *
 *   node --test test/integration/director-worktree.test.ts   (from a Rex terminal)
 *
 * The stages build on each other: once one fails, the rest are skipped.
 */
import { textOf } from "./fixtures/scripted-provider.ts";
import { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { sendKey } from "../../pi-extension/subagents/rex.ts";
import { DirectorSession, WAIT, waitForShell } from "./fixtures/director-session.ts";
import { rexAvailable, sleep, waitFor } from "./harness.ts";

if (!rexAvailable()) {
  console.log("⚠️  Not inside Rex — skipping director worktree integration test.");
}

describe("director worktrees", { skip: !rexAvailable(), timeout: 300_000 }, () => {
  const session = new DirectorSession();
  const { provider, stage, file, probe, send, director } = session;
  const { assertRefused, createTasks, managedResults, waitForRun } = session;

  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const head = (cwd = session.env.dir) => git(cwd, "rev-parse", "HEAD");
  /** Files that signal between the test and the workers, outside every checkout. */
  const signal = (name: string) => join(session.root, name);

  let base: string;
  /** Task IDs: two isolated tasks editing shared.txt, and a shared-directory dependent. */
  let alpha: string, beta: string, dependent: string;

  /** A repository with one test, plus a worktree and a file that are not the director's. */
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
    appendFileSync(join(repo, ".git", "info", "exclude"), "/.pi/\n/parent.*\n/probe.jsonl\n/scratch/\n");
    writeFileSync(join(repo, "shared.txt"), "base\n");
    writeFileSync(join(repo, "test.sh"), "test -s shared.txt && echo TESTS-PASSED\n");
    git(repo, "add", "shared.txt", "test.sh");
    git(repo, "commit", "-qm", "base");
    base = head(repo);

    git(repo, "worktree", "add", "-q", "-b", "unrelated", signal("unrelated"));
    writeFileSync(join(signal("unrelated"), "keep.txt"), "not the director's\n");
    writeFileSync(signal("unrelated.txt"), "not the director's\n");
  }

  before(() => session.start({}, prepare));
  after(() => session.stop());

  // ── Helpers ──

  function board(): any {
    const root = join(session.agentDir, "sessions");
    const files = readdirSync(root, { recursive: true, encoding: "utf8" });
    const path = files.find((f) => f.endsWith("director-tasks.json"));
    assert.ok(path, "the task board is saved");
    return JSON.parse(readFileSync(join(root, path), "utf8"));
  }

  const attempts = (id: string): any[] => board().tasks.find((t: any) => t.id === id).attempts;
  const latest = (id: string): any => attempts(id).at(-1);
  const workspace = (id: string): string => latest(id).workspace.path;

  /** The parent checkout is exactly this commit, with nothing pending. */
  function assertParent(commit: string, content: string): void {
    assert.equal(head(), commit);
    assert.equal(git(session.env.dir, "status", "--porcelain"), "");
    assert.equal(readFileSync(file("shared.txt"), "utf8"), `${content}\n`);
    assert.equal(existsSync(file(join(".git", "MERGE_HEAD"))), false, "no merge is left in progress");
  }

  function assertUnrelated(): void {
    assert.equal(readFileSync(join(signal("unrelated"), "keep.txt"), "utf8"), "not the director's\n");
    assert.equal(readFileSync(signal("unrelated.txt"), "utf8"), "not the director's\n");
    assert.equal(git(signal("unrelated"), "branch", "--show-current"), "unrelated");
  }

  const listed = (path: string) =>
    git(session.env.dir, "worktree", "list", "--porcelain").split("\n").includes(`worktree ${path}`);

  /** Send a user command and return what it notifies. */
  async function command(text: string, expected: RegExp): Promise<string> {
    const seen = probe("notify").length;
    await send(text);
    return waitFor(
      () => probe("notify").slice(seen).find((e) => expected.test(e.message))?.message as string | undefined,
      WAIT,
      `${text} to report ${expected}`,
    );
  }

  const confirms = () => probe("confirm");

  /**
   * Integrate a commit that passes preflight and answer the user's dialog,
   * which names the destination branch and the commit. Nothing moves before that.
   */
  async function integrate(id: string, commit: string, answer: "yes" | "no" = "yes"): Promise<void> {
    const seen = confirms().length;
    const before = head();
    await send(`/heswiredin integrate ${id} ${commit}`);
    const dialog = await waitFor(() => confirms()[seen], WAIT, `a confirmation to integrate ${id}`);
    const text = `${dialog.title}\n${dialog.message}`;
    assert.match(text, /\bmain\b/, "the destination branch");
    assert.ok(text.includes(commit.slice(0, 7)), `the target commit in:\n${text}`);
    await sleep(1000); // let the dialog render and take input
    assert.equal(head(), before, "nothing is integrated while the dialog is open");
    await sendKey(session.parent, answer === "yes" ? "enter" : "escape");
    if (answer === "yes") await waitFor(() => latest(id).integrated, WAIT, `${id} to be integrated`);
    else await sleep(2000);
    await session.waitIdle();
  }

  /** Review the diff, then record the verification. Returns the reviewed commit. */
  async function approve(id: string, ...diff: string[]): Promise<string> {
    const [text] = await director({ action: "review", id });
    for (const part of ["diff --git", "shared.txt", ...diff]) assert.ok(text.includes(part), `"${part}" in:\n${text}`);
    const commit = head(workspace(id));
    assert.ok(text.includes(commit.slice(0, 7)), `the reviewed commit in:\n${text}`);
    const [evidence] = await director({ action: "show", id });
    assert.match(evidence, /TESTS-PASSED/, "the worker's test run is shown");
    await director({
      action: "verify", id, runId: latest(id).runId, text: "diff reviewed; test.sh printed TESTS-PASSED",
    });
    assert.equal(latest(id).status, "verified");
    return commit;
  }

  const isolatedWork = (name: string, id: string) => {
    const commit = `sh test.sh && git add shared.txt && git commit -qm ${name} && git rev-parse HEAD`;
    provider.workers.push({
      marker: `job-${name}`,
      taskId: id,
      command:
        `pwd -P > ${signal(`cwd-${name}`)}; touch ${signal(`started-${name}`)}; ` +
        `${waitForShell(signal(`release-${name}`), 150)}; echo ${name} > shared.txt && ${commit}`,
      paths: ["shared.txt"],
      // Merge the parent's branch, which conflicts, and resolve it keeping both.
      correction: {
        marker: `FIX-${name}`,
        command:
          `pwd -P > ${signal(`fixed-cwd-${name}`)}; git merge main >/dev/null 2>&1; ` +
          `printf 'alpha\\nbeta\\n' > shared.txt && ${commit}`,
      },
    });
  };

  // ── Stages ──

  stage("two isolated workers run at once in their own checkouts of one file", async () => {
    await send("/heswiredin");
    for (const name of ["alpha", "beta"]) {
      const [id] = await createTasks({ title: `job-${name}`, checks: ["sh test.sh passes"], files: ["shared.txt"] });
      if (name === "alpha") alpha = id;
      else beta = id;
      isolatedWork(name, id);
    }
    [dependent] = await createTasks({
      title: "job-dependent", checks: ["sees the integrated file"], files: ["dependent.txt"], depends: [alpha],
    });
    provider.workers.push({
      marker: "job-dependent",
      taskId: dependent,
      command: "mkdir -p scratch && cp shared.txt scratch/dependent.txt && pwd -P && sh test.sh",
      paths: ["scratch/dependent.txt"],
    });

    await command("/heswiredin limit 2", /slots/);
    await director({ action: "assign", id: alpha, owner: "worker-alpha", agent: "director-worker", isolated: true });
    await director({ action: "queue", id: beta, owner: "worker-beta", agent: "director-worker", isolated: true });
    await director({ action: "queue", id: dependent, owner: "worker-dependent", agent: "director-worker" });

    for (const name of ["alpha", "beta"]) {
      await waitFor(() => existsSync(signal(`started-${name}`)), WAIT, `${name}'s worker to start`);
    }
    assert.notEqual(workspace(alpha), workspace(beta));
    for (const [name, id] of [["alpha", alpha], ["beta", beta]]) {
      const path = workspace(id);
      assert.ok(path.startsWith(session.root + sep), `${path} is inside the disposable directory`);
      assert.ok(!path.startsWith(session.env.dir + sep), `${path} is outside the parent checkout`);
      assert.equal(latest(id).workspace.base, base);
      assert.equal(latest(id).owner, `worker-${name}`);
      assert.equal(readFileSync(signal(`cwd-${name}`), "utf8").trim(), path, `${name} works in its checkout`);
      assert.ok(listed(path));
    }
    assert.equal(attempts(dependent).length, 0, "the dependent task waits");
    assertParent(base, "base");
  });

  stage("/reload mid-run keeps both workspaces and launches nothing twice", async () => {
    const saved = board();
    const starts = probe("start").length;
    await send("/reload");
    await waitFor(() => probe("start")[starts], WAIT, "the parent to reload");
    await sleep(1000); // reattaching is deferred until after session_start
    assert.deepEqual(board().tasks, saved.tasks);
    assert.deepEqual(board().queue, saved.queue);
  });

  stage("a message reaches the isolated worker in its own checkout and changes no record", async () => {
    const saved = board();
    const { results } = await session.step({ name: "subagent_message", args: { name: "worker-alpha", message: "STEER-ALPHA" } });
    assert.match(results[0].text, /Message accepted by running subagent/);
    assert.deepEqual(board().tasks, saved.tasks);
    assertParent(base, "base");
  });

  stage("both commit conflicting changes while the parent stays untouched", async () => {
    for (const name of ["alpha", "beta"]) writeFileSync(signal(`release-${name}`), "");
    await waitForRun(alpha);
    await waitForRun(beta);
    for (const [name, id] of [["alpha", alpha], ["beta", beta]]) {
      assert.equal(latest(id).status, "awaiting review");
      const steered = provider.requests.filter((r) =>
        r.messages.some((m) => textOf(m).includes("STEER-ALPHA")) && r.messages.some((m) => textOf(m).includes(`job-${name}`)) && r.model === "worker");
      assert.equal(steered.length > 0, name === "alpha", "only its own worker read the message");
      assert.equal(readFileSync(signal(`cwd-${name}`), "utf8").trim(), workspace(id));
      assert.equal(readFileSync(join(workspace(id), "shared.txt"), "utf8"), `${name}\n`);
      assert.notEqual(head(workspace(id)), base);
      assert.equal(git(workspace(id), "status", "--porcelain"), "");
    }
    assertParent(base, "base");
  });

  stage("verification needs a review of a clean committed head", async () => {
    const verify = { action: "verify", id: alpha, runId: latest(alpha).runId, text: "looks right" };
    // The dependent's first director call after the reload reconnects dispatch.
    await assertRefused(verify, /review/i);

    const stray = join(workspace(alpha), "uncommitted.txt");
    await director({ action: "review", id: alpha });
    writeFileSync(stray, "not committed\n");
    await assertRefused(verify, /clean|uncommitted|commit|changed/i);
    rmSync(stray);
    assert.equal(latest(alpha).status, "awaiting review");
  });

  let alphaHead: string;
  let merged: string;

  stage("the dependent stays blocked until the first commit is approved and integrated", async () => {
    alphaHead = await approve(alpha, "-base", "+alpha");
    await sleep(2000);
    assert.equal(attempts(dependent).length, 0, "verification alone does not put the change in the parent");
    assertParent(base, "base");

    // Only the exact reviewed commit is accepted.
    await command(`/heswiredin integrate ${alpha} ${base}`, /./);
    assert.equal(confirms().length, 0, "a failed preflight asks nothing");
    assertParent(base, "base");
    assert.ok(!latest(alpha).integrated);

    await integrate(alpha, alphaHead, "no");
    assertParent(base, "base");
    assert.ok(!latest(alpha).integrated, "declining leaves it unintegrated");
    assert.equal(attempts(dependent).length, 0);

    await integrate(alpha, alphaHead);
    merged = latest(alpha).integrated;
    assert.ok(merged);
    assertParent(merged, "alpha");
    git(session.env.dir, "merge-base", "--is-ancestor", alphaHead, merged);

    await waitForRun(dependent);
    assert.equal(readFileSync(file(join("scratch", "dependent.txt")), "utf8"), "alpha\n");
    assert.ok(!latest(dependent).workspace, "it ran in the shared directory");
    assertParent(merged, "alpha");
  });

  let betaHead: string;
  let betaPath: string;

  stage("the second approval conflicts without losing either change", async () => {
    betaHead = await approve(beta, "-base", "+beta");
    betaPath = workspace(beta);
    // Git itself agrees these two commits can't be merged.
    assert.throws(
      () => git(betaPath, "merge-tree", "--write-tree", "--name-only", merged, betaHead),
      (error: any) => error.status === 1 && /CONFLICT \(content\).*shared\.txt/.test(error.stdout),
    );
    const seen = confirms().length;
    await send(`/heswiredin integrate ${beta} ${betaHead}`);
    await waitFor(() => latest(beta).conflict, WAIT, "the conflict to be recorded");
    await session.waitIdle();
    assert.match(latest(beta).conflict, /reviewed commit conflicts with refs\/heads\/main in: shared\.txt$/);
    assert.equal(confirms().length, seen, "a conflicting preflight asks nothing");
    assert.ok(!latest(beta).integrated);
    assertParent(merged, "alpha");
    assert.equal(head(betaPath), betaHead);
    assert.equal(git(betaPath, "status", "--porcelain"), "");
  });

  stage("after a restart the original worker resolves it in the same checkout", async () => {
    await session.restart();
    assert.ok(latest(beta).conflict);
    assert.equal(workspace(beta), betaPath);

    if (latest(beta).status === "verified") await director({ action: "reopen", id: beta, text: "merge conflict" });
    await director({ action: "correct", id: beta, text: "FIX-beta: merge main and keep both lines" });
    await waitForRun(beta, 2);
    assert.equal(latest(beta).owner, "worker-beta");
    assert.equal(workspace(beta), betaPath);
    assert.equal(readFileSync(signal("fixed-cwd-beta"), "utf8").trim(), betaPath);
    assert.equal(readFileSync(join(betaPath, "shared.txt"), "utf8"), "alpha\nbeta\n");
    git(betaPath, "merge-base", "--is-ancestor", betaHead, "HEAD");
    assertParent(merged, "alpha");
  });

  stage("cleanup removes the integrated checkout and keeps unrelated and unmerged work", async () => {
    const starts = probe("start").length;
    await send("/reload");
    await waitFor(() => probe("start")[starts], WAIT, "the parent to reload");
    await sleep(1000);

    const alphaPath = workspace(alpha);
    const fixed = head(betaPath);
    await command(`/heswiredin cleanup ${beta}`, /./);
    assert.equal(head(betaPath), fixed, "unmerged work is kept");

    await send(`/heswiredin cleanup ${alpha}`);
    await waitFor(() => !existsSync(alphaPath), WAIT, `${alphaPath} to be removed`);
    assert.ok(!listed(alphaPath));
    git(session.env.dir, "merge-base", "--is-ancestor", alphaHead, "HEAD");
    assert.ok(listed(betaPath));
    assert.equal(head(betaPath), fixed);
    assertUnrelated();
    assertParent(merged, "alpha");
  });

  stage("the resolved commit integrates cleanly after its own review, then cleans up", async () => {
    const fixed = await approve(beta, "+beta");
    await integrate(beta, fixed);
    assertParent(latest(beta).integrated, "alpha\nbeta");

    await send(`/heswiredin cleanup ${beta}`);
    await waitFor(() => !existsSync(betaPath), WAIT, `${betaPath} to be removed`);
    assert.ok(!listed(betaPath));
    assertUnrelated();
    for (const [id, count] of [[alpha, 1], [beta, 2], [dependent, 1]] as const) {
      assert.equal(managedResults(id).length, count, `${id} has no duplicate results`);
    }
  });
});
