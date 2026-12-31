# Strict verification · /heswiredin

By default the director may accept a finished task on its own judgment, with a line of evidence, even if the worker's report is missing. Switch on strict verification when you want more than that, for example for unattended work.

| Command | Effect |
| --- | --- |
| `/heswiredin strict on` | A valid worker report, no open blockers and an observation of every acceptance check |
| `/heswiredin strict review` | The same, plus an independent review |
| `/heswiredin strict off` | Back to the default |

Only you can change it: the director has no action for it. It is saved with this session's task board, survives `/reload` and restarts, and shows in the footer. New sessions and forks start without it.

It applies to every verification from then on, including work that is already running or awaiting review. Tasks verified earlier keep their status; the command lists them, and the board marks them `verified without strict evidence`. Have them reopened if they need it too.

**Verification never approves an integration.** Isolated work still waits for your own `/heswiredin integrate`, and its dependents wait for that.

## What is required

1. **The worker's report** is present and valid, lists at least one check and has no blockers. Everything in it is a claim.
2. **A reviewed revision.** `review(id)` records what the evidence is about, and `verify` must name it:
   - isolated: the clean, committed HEAD of the task's checkout;
   - shared: a fingerprint of HEAD plus the content of every file Git doesn't ignore, in the whole checkout.
3. **One observation per acceptance check**, with its exact text, `pass` or `fail`, and what the director saw. A missing, repeated, unknown or failed check is refused, and so is text that only repeats the worker's claim.
4. **No objection from a reviewer.** With `strict review`, at least one independent review must pass as well.

```js
director_task({action:'review', id:'T1'})    // returns runId, revision and what is needed
director_task({action:'reviewer', id:'T1'})  // the prompt for an independent reviewer
director_task({action:'verify', id:'T1', runId:'…', revision:'…', text:'Checked parser and tests',
  observations:[{check:'parser tests pass', result:'pass', observed:'tester ran npm test: 42 of 42 passed'}]})
```

`director_task show` keeps the worker's reported checks, the reviews and the director's observations apart.

### Independent review

The director gives the `reviewer` prompt to a new ordinary subagent. The extension reads the verdict from that worker's own result, not from the director, and records it only if the reviewer never worked on the task and names the latest run and the revision reviewed last. Each reviewer's last verdict counts, so a second reviewer can't outvote an objection: correct the task, or have the same reviewer look again. A review uses a worker slot and costs a model run.

A verdict is saved before you are told about it. If it can't be put on the board, for example because another pi process holds or changed it, every strict verification is refused until it is, also after a restart. `review` and `verify` try again by themselves. If the message says to reload, `/reload` first. A result file that can't be read blocks too, since it could hold an objection; the message names it.

## When it is refused

A refusal lists everything that is missing and changes nothing. Dependent tasks stay blocked.

| Problem | Way out |
| --- | --- |
| Report missing, malformed or without checks; blocker; failed check | `correct(id, text)` on the original worker, then review the new run |
| Checkout or commit changed since the review | `review` again and observe again. Earlier reviews don't count for the new revision |
| Another shared task is running | Wait for it, or use `isolated:true` for parallel work |
| A reviewer's result may be missing from the board | Follow the message, then `review` or `verify` again |
| No review, or one that objects | `reviewer`, or correct the work |

Evidence never carries over to another run. A saved strict verification whose evidence no longer adds up makes the board refuse to load.

## Limits

- The extension checks that observations are complete, consistent and current. It can't tell whether the director really looked, whether your acceptance checks are good enough, or whether a reviewer was thorough. A wrong result can still pass weak checks.
- Shared strict work needs Git, without submodules or nested repositories that aren't ignored, and a Pi worker whose directory really is in the parent checkout: symlinks are resolved, and another repository inside the project doesn't count. Changes to ignored files, dependencies, services or the environment go unnoticed. Test output that isn't ignored makes evidence stale.
- **Claude Code agents** leave no record of where they ran, so shared tasks can't be assigned to them while a strict policy is on. It can't be switched on while such a task is queued; tasks they already work on are listed, and need a new Pi worker. They can still be reviewers.
- The fingerprint reads every file that isn't ignored, on review and on verify. That can take a moment in a large repository.
- Shared tasks can't be verified while another one runs. With many queued shared tasks, verification and what depends on it may wait for a quiet moment. `/heswiredin pause` creates one, but also holds new reviewers and test workers until you resume.
- This is not a sandbox. A worker with a shell can edit the board file.
- While a strict policy is saved, versions of this extension without the feature refuse the board. Use `strict off` before downgrading.

## Maintenance

`director/strict.ts` holds the requirements, the shared fingerprint and the texts, `reports.ts` parses reports and reviews, and `Board.verify` enforces them; the same rules check saved boards on load, which also refuses a review by anybody who worked on the task and a report for another task. Reviewer results stay in `director-results/`, marked `unapplied`, until the board has them. The policy is `policy.verification` in `director-tasks.json`; attempts have the optional fields `snapshot`, `reviews` and `strict`. Boards without them behave as before.

Tests: `node --test test/director-strict.test.ts` and, from a Rex terminal, `node --test test/integration/director-strict.test.ts` (real pi and Rex, scripted models, no cost).
