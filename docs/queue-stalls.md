# Waiting and stalled queues · /heswiredin

Why queued director tasks haven't started, when you are told about it, and how long a task can be passed by later ones.

## Why a task waits

`/heswiredin tasks` and `director_task show` give a reason for every queued task and, where someone can act, the next step. A task's own obstacles come first; "can start" appears only when a slot is free and dispatch is running.

| Reason | Next step |
| --- | --- |
| Unverified dependency | The first step that unblocks it, also through several unassigned tasks: assign, review and verify, correct, or wait for its worker. A dependency that is queued itself shows its own reason |
| Awaits integration | Your approval: `/heswiredin integrate T1 <reviewed SHA>` |
| Interrupted integration | Reconcile it with the same `integrate` command |
| Checkout lacks a prerequisite or isn't clean | Inspect it, or cancel and assign a fresh isolated worker |
| Overlapping or undeclared files | Wait for the named worker, or check its pane |
| Behind an earlier task that was passed too often | See [fairness](#fairness); `/heswiredin prioritize` overrides it |
| Worker's previous process is still open | Let it exit, or finish it in its pane |
| No free slot | Wait, answer or close a parked worker, or raise `/heswiredin limit` |
| Disconnected from Pi's permission checks | Reconnect as described there |
| Paused: user hold, budget, changed profile or fault | The command in the text |

## Stall notices

You get **one warning per cause**, naming all tasks behind it:

- after **10 minutes** when someone has to act: assign, review, correct, integrate, reconcile, reconnect or repair a checkout;
- after **30 minutes** when running work is in the way: slots, files or an open pane. That can be perfectly healthy. A tool call that runs too long has its own alert.

A cause that lasts isn't announced again. It stays in the footer as `N stalled`, and in the details under `Stalled:`, until it is gone. A new run that needs a review, or a worker that starts or ends while others wait for a slot, is progress and starts a new clock.

A user hold, budget, unavailable workers and mode off are never stalls. They stop the clocks, which start over afterwards; what was announced before isn't repeated. A pause for a budget, changed profile or fault is still reported once when it begins, as before.

Notices go to you, not to the model: they start no turn and cost nothing. Nothing is approved, cancelled, retried or restarted for you. There is no polling: one timer is set for the next notice that could be due, and none while dispatch is held or everything was announced. It doesn't keep pi running and ends with the session.

Limits: clocks and announcements live in memory, so after `/reload` or a restart waits count from zero and a cause that persists is announced once more. Only queued tasks are watched; a finished task that nothing queued depends on doesn't stall the queue.

## Fairness

The oldest task that can start goes first, and later ones may pass a task that can't. Without a bound, a task that needs the whole checkout could wait until all narrower work is done.

**Rule:** while a task waits *only for files*, count the later tasks that start and conflict with it. Once there were as many as the slot limit, the rest that conflict wait behind it.

- Tasks with other files, and isolated ones, still start and never count.
- A task waiting for a dependency, integration or checkout repair holds nobody else up.
- `prioritize` overrides the order. A worker that never exits still blocks tasks that conflict with it; cancel the waiting task to release those behind it.
- The count is saved with the ticket and ends when it starts or is cancelled. Boards from older versions load as before. An older version refuses a board on which a waiting task was passed.

### Why the slot limit

A simulation (300 random workloads per row; 60 narrow tasks of 5–25 minutes arriving as others finish, one 10-minute whole-checkout task queued second) shows what each bound costs. All tasks shared; times in minutes:

| Slots | Bound | Whole-checkout task starts | All done | Slots in use |
| --- | --- | --- | --- | --- |
| 2 | none | 455 | 465 | 98.0% |
| 2 | 0 (strict order) | 15 | 472 | 96.4% |
| 2 | **limit** | 27 | 469 | 97.0% |
| 2 | 2 × limit | 42 | 470 | 97.0% |
| 4 | none | 233 | 243 | 93.8% |
| 4 | 0 (strict order) | 15 | 254 | 89.7% |
| 4 | **limit** | 26 | 250 | 91.1% |
| 4 | 2 × limit | 41 | 250 | 91.1% |
| 8 | none | 122 | 132 | 86.0% |
| 8 | **limit** | 25 | 141 | 80.9% |
| 8 | 2 × limit | 41 | 142 | 80.2% |

Emptying the checkout costs 1–3% of the total time with 2–4 slots and 7% with 8. Waiting longer than one set of slots doesn't lower that cost, it only delays the task. With half of the tasks isolated the difference between bounds is under 1%. This is a model, not a measurement of real projects.

## Maintenance

`director/stalls.ts` holds the clocks and has no timers or pi calls. `tasks.ts` derives a task's own obstacles, the causes and the reservation; `scheduler.ts` adds slots, holds and connection, owns the timer and takes a replaceable `Clock`. Cause keys contain run or authorization IDs, so an old announcement can't hide a new problem. Tests: `node --test test/director-stalls.test.ts`.
