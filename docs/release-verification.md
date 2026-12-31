# Release verification (#9)

Evidence for one revision, recorded on 2026-12-31.

**Candidate:** `3f00d2c1c8ed4871e6e8e4f80ca088d6490decf7` (local, not pushed). The only addition for this check is `test/integration/director-release.test.ts`; no production code or shared fixture changed.

**Environment:** macOS 26.6.2, Node 26.10.0, pi 1.11.0, Rex 1.0.1 (`fd6318a`, API revision 31), Git 2.50.1 (Apple Git-155).

**Conclusion:** every requested suite passes and no failure is left unexplained. Not everything in #4–#8 is confirmed: see [Outstanding](#outstanding). #5, #6 and #7 have no known gap; #4 and #8 do.

## Results

| Check | Run in | Pass | Fail | Skip |
| --- | --- | --- | --- | --- |
| `npm run typecheck` | main pi session (maintainer) and worker | yes | – | – |
| `npm test` | main pi session (maintainer), 91 s | 634 | 0 | 0 |
| `npm test` | worker, inherited `PI_*` variables removed, 119 s | 634 | 0 | 0 |
| `npm test` | worker, environment as inherited | 628 | 6 | 0 |
| `director-project.test.ts` | worker, `PI_*` removed | 8 | 0 | 0 |
| `director-queue.test.ts` | same | 10 | 0 | 0 |
| `director-worktree.test.ts` | same | 10 | 0 | 0 |
| `director.test.ts` | same | 6 | 0 | 0 |
| `messaging.test.ts` | same | 21 | 0 | 0 |
| `director-release.test.ts` (new) | same | 6 | 0 | 0 |

The integration files ran one after another, one `node --test --test-concurrency=1` per file, once each. They use real pi processes and Rex panes with a local scripted provider: no paid calls. Other processes, including unit test runs, used the machine during the messaging run.

**Not run:** `subagent-lifecycle.test.ts` makes paid model calls and stays opt-in (`npm run test:integration` includes it). `rex-surface.test.ts` and the messaging benchmark were not requested. `npm run typecheck` covers the extension, not the tests.

## The six failures in worker sessions

They come from the test environment, not the candidate. A subagent's shell inherits variables that tell the extension it is running inside a subagent, and six tests assume a main session. Setting one variable at a time in a clean environment gives:

| Variable | Effect | Failing tests |
| --- | --- | --- |
| `PI_SUBAGENT_SESSION` | `isMainSession()` is false, so features of the main session are not registered | `ask-user.test.ts`: "tool aborted: picker closes…", "after /reload or restart: asked again once…", "a subagent that is no longer waiting…"; `long-tool.test.ts`: "does not repeat an alert after a reload…" |
| `PI_SUBAGENT_ALLOWED` | only the listed agents can be seen and spawned | `test.ts`: "lists visible agents from discovery", "rejects a top-level spawn naming an unknown agent" |

None of the other inherited `PI_*` variables causes a failure in these three files.

**Required environment:** run the tests from a main session or an ordinary terminal. Inside a subagent, remove the variables for the command only:

```sh
env $(env | grep -oE '^PI_(REX_SUBAGENTS|SUBAGENT)_[A-Z_]*' | sed 's/^/-u /') npm test
```

The tests could clear both variables themselves; that is not done here.

## Mistyped commands and file scopes

`test/integration/director-release.test.ts` checks these in a scratch Rex session:

- **Mode off:** `budget 5 USD`, `budget 5 dollars per day`, `limit 2 workers`, `on now` and `integrate T1 now` show the usage. The tools stay the same, no mode entry or board is saved, and no model request is made.
- **Mode on, with a task held by a spent budget:** `budget 5 USD`, `budget 5 dollars per day`, `budget off now`, `limit 9 workers` and `resume now` leave the saved board identical, start nothing and make no model request. `budget 5` then starts the task.
- **No declared files:** with free slots, a task with files waits for a running task without them, and the reverse. `assign` is refused with the reason, `queue` waits, and the task starts once the other ends.
- **Declared files:** disjoint tasks run at the same time. A task on `left/inner.txt` waits for one on `left`.
- **Switching off:** a running director worker finishes, its one result is recorded for review, and the parent starts no turn.

The test detects the original problems. With the same tests and fixtures, the code before the command fix (`8b3d6ef`) fails the first stage, and the code before the file scope fix (`ca40acc`) passes it and fails the second. Later stages are skipped after a failure, so they were not tried separately against old code.

## Acceptance criteria

"Real" means real pi and Rex processes with scripted models. "Unit" means Rex or pi is mocked.

### #4 Director mode: gaps remain

| Criterion | Evidence | State |
| --- | --- | --- |
| Two parallel tasks; follow-up to one worker with its context | real: `director.test.ts` | met |
| No direct edits or commands | real: `director.test.ts`, also when another extension offers `bash` | met |
| The same after a worker result wakes the director | unit: `director-mode.test.ts` (custom messages) | real check outstanding |
| A failed worker is not done | real: `director-queue`, `director-project` | met |
| An unanswered question is not done | unit: a parked worker keeps its slot (`director-scheduler`); real: a question is answered once (`messaging`), outside the director | outstanding, see 1 |
| Survives reload and resume | real: `director.test.ts` (reload), `director-queue` and `director-project` (restart) | met |
| No leak into other sessions or child agents | unit: forks and new sessions (`director-mode`); by code, only main sessions register the mode | met, not run for real |
| Off restores the exact tools | real: `director.test.ts` | met |
| Active workers on exit; unrelated ones untouched | real: director worker (`director-release`) | ordinary worker at the same time outstanding |
| Mistyped commands do nothing | real: `director-release`; unit: `director-mode` | met |

### #5 Tasks and verified results: no known gap

| Criterion | Evidence |
| --- | --- |
| IDs, dependencies, statuses, cycles; only verified work unblocks | unit: `director-tasks`; real: `director.test.ts`, `director-project` |
| Structured reports; missing or malformed ones need review | unit: `director-reports`, `director-tasks` |
| Verify or correct on the same worker | real: `director.test.ts`, `director-project` |
| Restore; stale or duplicate results change nothing | unit: `director-tasks`, `director-delivery`; real: `director-project` (parent killed and restarted) |

### #6 Queue, limits and usage: no known gap

| Criterion | Evidence |
| --- | --- |
| Queue order, positions, cancellation, cap, dependencies | real: `director-queue` |
| Shared file scopes | real: `director-release`, both orders; unit: `director-tasks`, `director-scheduler`, `director-isolation` |
| Failure, cancellation, reconnection without leaked slots or double launches | real: `director-queue`; unit: `director-scheduler` |
| Nested and parked workers | documented; parked workers unit-tested. Nested workers at a full cap were not run for real |
| Usage without double counting, unknown prices, budget pause | real: `director-queue` (totals, budget); unit: `usage`, `director-scheduler` (unknown prices) |

### #7 Worktrees: no known gap

| Criterion | Evidence |
| --- | --- |
| Base, path and owner recorded; dirty parent; no shared fallback | unit: `director-worktree`, `director-isolation`; real: `director-worktree` |
| Kept on follow-up and reattach; evidence before integration | real: `director-worktree`; unit: `director-evidence` |
| Conflicts, explicit approval | real: `director-worktree` (conflict, approval), `director-project` (declined once); unit: `director-integration` |
| Only owned, integrated checkouts are removed | real and unit: `director-worktree` |

### #8 Messaging: gaps remain

| Criterion | Evidence | State |
| --- | --- | --- |
| Private channel; queued, acknowledged and failed are distinct | real: `messaging`; unit: `inbox` | met |
| Deduplicated retries, disconnects, shutdown, restart, stale endpoints | real: `messaging`; unit: `inbox` | outstanding across a replacement run, see 2 |
| Never to the wrong session | real: a replaced run (`messaging`); unit: `inbox` | outstanding for older workers, see 3 |
| Manual use, questions, interrupt, resume, older workers | real: `messaging` | met, except 1 and 3 |
| Warm workers compared | [messaging.md](messaging.md#why-there-are-no-warm-workers), not measured again | met, not implemented on purpose |

## Outstanding

The first three come from the audits of #4 and #8, by reading the code. They are **neither confirmed nor ruled out**, and the passing suites do not cover them.

1. **Clean exit while asking (#4, #8).** A worker that quits normally while its question is open may lose the `.asking` marker before the parent checks it, and so look completed.
2. **`lostOutcome` across a replacement run (#8).** Run A reads a message, the parent dies before recording that, and a different follow-up starts run B. Repeating the first message while B is live may skip the check and deliver it twice.
3. **Switched conversation in an older worker (#8).** Workers without an inbox are typed to if they are alive and reading. If the user switched conversations in that pane, the message may reach the wrong one.

Also not shown with real processes:

4. A forbidden tool call in the turn that a worker result starts (#4).
5. Switching off with a director worker and an ordinary worker both active (#4).

Until 1–3 are reproduced and fixed, or ruled out, #4 and #8 should stay open.
