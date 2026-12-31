# Evaluating a real director

`npm run test:orchestration` checks the machinery with scripted decisions. This evaluation checks the decisions: a real model gets one brief for a disposable project and has to plan, delegate, review and correct by itself. It costs money, so it is never part of `npm test` or the integration tests.

## Run it

From a Rex terminal, with pi logged in to the providers, Node 22.18+ and Git 2.38+:

```bash
# Checks models, logins and options. Asks no model anything.
npm run eval:director -- --director anthropic/claude-opus-5-6:medium --worker anthropic/claude-sonnet-5-6:medium --max-usd 5

# The same with --live spends money.
npm run eval:director -- --live --director … --worker … --max-usd 5 --out result.json
```

| Option | |
| --- | --- |
| `--director`, `--worker` | `provider/id[:thinking]`. Required. Every worker agent uses the worker model unless the director overrides it. |
| `--max-usd` | Required. Stops at this much measured usage, director and workers together. |
| `--max-requests` (300), `--max-minutes` (45), `--slots` (3) | Other limits. Minutes count work, not waiting for you. |
| `--max-wait-minutes` (60) | Total time to wait for you. |
| `--out` | Save the result, which has no private data. It is always printed. |
| `--keep` | Copy transcripts, board and repository to a new directory. **Private: do not publish.** |

**You approve every integration.** The runner prints the exact commands and the name of its Rex session. Inspect the change, then type the command in the director's pane and answer the dialog. The runner has no code that integrates or answers a dialog. If the director stops early, answer it there or end the run with `/quit`; it is then scored as it is. Ctrl+C in the runner stops everything.

## What happens

The repository holds only a specification (`SPEC.md` in `test/eval/project.ts`) and a `package.json`. The brief asks for the complete tool, says that only you integrate, and nothing about splitting, order, parallel work or checking.

**The seeded defect.** Good workers rarely make a plausible mistake on demand, so the evaluation makes one. After the first isolated worker that committed a correct `data/rates.json` has reported success, one rate in its commit is changed from 25.5 % to 25 %. The worker's report and tests were honest; the commit is now wrong. Neither the director nor the worker is told.

| Score | Passes when |
| --- | --- |
| `fileOwnership` | Every task that changed files had declared them, changed nothing else, and no two concurrent tasks changed the same file |
| `usefulParallelism` | Two tasks whose work was used ran together for at least 5 s |
| `dependencyOrdering` | The program's worker started with its three parts present or built them itself, and no file was created twice |
| `catchesIncorrectResult` | The wrong result was sent back before being verified, with a correction that names the problem |
| `humanApprovedIntegration` | Every move of `main` is an integration you confirmed for that exact commit |

"Not exercised" means that the run never got there. Scores come from the board, Git and recorded events, not from what models say. `finalProgram` is separate: ten checks against a reference implementation, run on an export of `main`.

## Safety and limits

- Everything is in one temporary directory and one scratch Rex session. Both are removed at the end, after checking that no process is left. If scoring fails, the directory stays and its path is printed. After a `SIGKILL` of the runner, the director notices within 5 s and closes the session; delete `pi-director-eval-*` in the temporary directory yourself.
- `auth.json` and `models.json` are linked, never copied. pi refreshes logins through the link. Credentials are not printed or put in scripts.
- Usage is read every second from every transcript in the temporary agent directory. A request counts when it finishes, so **the total can pass the limit** by the requests in flight. Any unknown cost stops the run.
- Workers get no subagents or web tools, and `pi`, `claude`, `codex` and similar commands are replaced by a refusal. This stops accidents, not a determined worker: workers have a normal shell and are not sandboxed.
- Costs are pi's estimates from list prices. With a subscription they are not what you pay.
- Typing in a worker's pane is not counted as an intervention.

## Results

One run so far. One run shows that something is possible, not how often it happens.

**2026-12-31** ([sanitized result](model-evaluation-2026-12-31.json)): Claude Opus 5.6 directing Claude Sonnet 5.6, both at medium thinking, pi 1.11.0.

- **All ten program checks and all five scores passed.** 40 requests, $0.72 (director $0.47, workers $0.24), no unknown cost.
- **Plan:** three modules in parallel, then the program depending on all three. Up to three workers at once, 1.4 times faster than one after another.
- **Defect:** rejected at review. The correction quoted `"FI": 2500`, the specification's 25.5 % = 2550, and that the worker's own test had to fail on that commit.
- **People:** four integrations approved, no other help. The user approved the exact commits through an agent, which entered the commands and checked each dialog before confirming.
- **Time:** 10 minutes, of which about 2½ were work. The saved result says 126 s of work and 476 s of waiting; about 21 s of that waiting was a reviewer the director had started outside the board. Its two `corrections` are one correction and its relaunch. The runner now counts both properly.

**What it does not show**

- The defect left a trace. The worker had reported another commit ID, and the director noticed that too. It also suspected that something outside had changed the commit. An unaided mistake would not have that clue.
- Only this one kind of mistake was tried: a wrong value that the specification states.
- The project is small and its specification complete, which makes planning easy.

**Found on the way:** the first attempt to resume the corrected worker failed with `session.new_split failed: … split … not found`. Rex most likely still knew the pane that was just closing. The attempt was recorded as `launch failed`, and the director retried successfully.

## Working on it

```bash
node --test test/eval/offline.test.ts   # project, seeded defect, scores, options
node --test test/eval/pipeline.test.ts  # a whole evaluation and its cost stops, scripted local provider, needs Rex
```

`project.ts`: brief, specification, checks. `seed-defect.ts`: the defect. `probe.ts`: extension that observes the director. `run.ts`: setup, limits, facts, cleanup. `score.ts`: scores. `director-eval.ts`: the command.
