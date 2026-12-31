# Messages to running subagents

How `subagent_message`, `subagent_interrupt` and picker answers reach a running subagent, what the reported states mean, and why finished subagents are resumed rather than kept warm.

## In short

- A message goes to a private inbox of **one run**. The process of that run checks that it is meant for it and accepts or refuses it. Nothing is typed into its pane, so your unsent text there stays unsent, and a message starting with `/` or `!` is text, not a command.
- **Accepted** means that exact process has the message and gives it to pi at its next turn boundary. **Read** means it is in the subagent's conversation. Neither means it was acted on, finished or verified.
- A message is written once and never sent again by the extension. If it can't be delivered you are told; if that can't be established, you are told that instead.

```
 parent pi                     subagent-inbox/<run id>/            worker pi (inbox-worker.ts)
 ─────────                     ───────────────────────             ───────────────────────────
 subagent_message ── write ──▶ 000001-<id>.new
                                    │ rename, by whoever is first
                                    ├─ worker: identity matches ─▶ .accepted ──▶ held until pi can take it
                                    ├─ worker: not for me ───────▶ .refused-<why>        │
                                    └─ parent: no answer ────────▶ .withdrawn            │ turn_end, before settling,
                                                                                         │ or a new turn when idle
 reads files; worker process        .read ◀── seen in transcript ◀── transcript entry ◀──┘
 and transcript if in doubt                                          { id, text }
```

## States

| Reported | Meaning | Repeat it? |
| --- | --- | --- |
| `accepted` | The intended process has it and reads it at its next turn boundary | No |
| `read` | It is in the conversation | No |
| `queued` | The subagent is still starting. Saved for this run only; accepted or refused once it is up | No |
| failed (`NOT delivered`) | It was refused or withdrawn and will not be read. The reason is given | Yes, if still wanted |
| `UNCERTAIN` | None of the above can be established, for example after a crash in the middle of writing the transcript | Look first |
| `manual` (`Nothing was sent`) | A subagent without an inbox: started by an older version, or Claude Code. See [below](#older-subagents-and-claude-code) | Not while it runs. The user can enter it in the pane |

If a run ends with messages it never read, you get a note naming them, followed by the run's result. `subagent_status` shows messages that are waiting.

**The same text again** while the first is unread, or when the first call was cut off before you learned its outcome (abort, crash, restart), is recognized as the same message and not sent twice, even if the run has ended since and whether or not a later run of the same conversation is already live. The same goes for the message a finished subagent was resumed with. If it can't be told whether the earlier run read it, you are told that it is uncertain and nothing is sent. Once you were told the outcome, the same text is a new instruction.

**Stopping.** After an interrupt or Escape, messages that were accepted but not read wait with the subagent, also across a `/reload` in its pane. The next message lets it continue; they go first, in the same turn. An interrupt and the messages around it are handled one at a time.

## Interrupts

`subagent_interrupt` presses no key. A key reaches whatever the pane shows when it arrives, and that can be your own conversation after `/new`, `/resume` or `/fork`. Instead the parent leaves a stop request (`stop-<id>.new`) in the run's inbox directory. The worker checks it and aborts its turn in one step, with nothing in between:

| The worker finds | It does | Reported |
| --- | --- | --- |
| Its own conversation, working on the turn that was in progress when the interrupt was called | aborts it, as Escape would | `interrupted`, once its activity file shows the stop; `not-confirmed` after 8 s without that |
| Another conversation in the pane | nothing | `other-conversation` |
| That turn is over and the next one runs or is starting | nothing | `not-taken` |
| Nothing running | nothing | `idle`; a given message is still sent |
| No answer within 5 s (frozen, blocked, or a worker started before stop requests existed) | the parent takes the request back | `not-taken` |

- A request taken back can't stop anything later: removing it and answering it exclude each other. If the parent dies first, the request expires after the same 5 s.
- A "turn" here is everything until pi settles, including automatic retries.
- The interrupt counts from the moment it was called, also if it then waits for earlier messages to the same subagent.
- A subagent parked on `ask_question` is not interrupted (`asking`); answer it. If it works although its question is open, because its own subagent's result started a turn, that turn can be stopped. The question stays open, and a message given with the interrupt is not sent, because it would be taken as the answer.
- New instructions given with the interrupt are sent only after a confirmed stop, or if nothing was running, and never while a question is open. They go through the inbox, with its own checks.
- An interrupt called while the other conversation is idle reports `idle`; it does not look at which conversation that is. A message given with it is refused.

## What is guaranteed, and what is not

Holds under the tested failures (frozen or killed worker, parent killed or reloaded mid-call, `/reload` in the worker, replaced run):

- A message enters the conversation **at most once**. Instruction and receipt are the same transcript entry, so no crash can separate them.
- "NOT delivered" is only said once the message was refused, taken back, or its process is gone and its transcript lacks it.
- A worker cannot exit over a message it accepted without giving it back: the last look at the inbox and the decision to exit happen without anything in between.
- A run only accepts messages with its own run id, parent session, conversation, task and workspace. A new run (resume, correction) has a new id and inbox. `/new`, `/resume` or `/fork` in the pane makes it refuse.
- A message an earlier run read, or may have read, while the parent was down is not sent to the next run of that conversation unless you repeat it after being told.
- For an isolated worker, the parent also checks that it still owns the checkout, and the worker that its directory was not replaced.

Does not hold:

- **No exactly-once execution.** Reading happens at most once; what the model does with it, and whether a killed turn had side effects, is not tracked.
- **No protection from power loss.** pi does not flush its transcript to disk, and neither does this.
- **A repeated text from a nested tool call** (a tool calling `subagent_message`) can be taken for the earlier one, once, after a restart, because pi doesn't keep such results. You are told it was not sent.
- If pi takes over a minute to start a turn it was asked for while looking idle (another extension holding up `agent_settled`), the message is reported as uncertain, although it may still be read.
- Records of ended runs are kept until their outcome is in the parent's transcript, for a week at most, and are only cleared while that session is used. A cut-off call repeated later than that is sent again.
- If a question is answered in the pane and the next one asked in the moment before the parent's picker opens, the picker can show the first and answer the second.
- The inbox is private to your user, not to a process. Any program running as you, such as a worker with a shell, can write there, as it can to transcripts.

A finished subagent is not resumed while its previous process still runs, for example in the minute Rex keeps a closed pane for undo: two processes would write one session.

## Older subagents and Claude Code

Whether a run has an inbox is recorded when it is launched; it is never guessed from a missing reply. Runs started before inboxes existed, and all `cli: claude` runs, have none.

**Compatibility change: nothing is typed into these panes any more.** Earlier versions pasted the message if the process was alive and reading. That does not show *which conversation* the pane is on: after `/new`, `/resume` or `/fork` (in Claude Code, `/clear` or `/resume`) the process and its activity file look the same, and the message ended up in the user's own chat. These programs offer no way to check, so while such a run is live:

| | Older pi subagent | Claude Code |
| --- | --- | --- |
| `subagent_message` | refused, nothing sent | refused, nothing sent |
| Answer from the parent's picker | not delivered; returned to the parent in full, with the request to show it to you for entering by hand | the same (Claude Code has no `ask_question`) |
| `subagent_interrupt` | refused, nothing sent | refused, as before |
| What you type in the pane | works as always | works as always |
| Its result | arrives as always | arrives as always |
| Follow-up once the run has ended | `subagent_message` resumes its own conversation, in a new run with an inbox | start a new subagent; it can't be resumed by name |

To pass a message on while it runs, look at the pane, check that it still shows the subagent's work, and enter the text there yourself.

## When something looks wrong

1. `subagent_status` with the name shows waiting messages; the pane shows `✉ n from parent`.
2. "Did not accept it in time": the process is suspended or blocked. The message was taken back, so repeating it is safe. Look at the pane.
3. "Uncertain": search the session file for the text. If it is there as `pi-subagent.message`, it was read.
4. "Nothing was sent … can't be verified which conversation": an older or Claude Code run. Enter the message in its pane, or wait for its result.
5. The files are in `<sessions>/artifacts/<parent session id>/subagent-inbox/<run id>/`. They can be deleted when that run is over; the only loss is recognizing repeated messages.

## Measurements

`node test/bench/communication.ts` from a Rex terminal; MacBook with M3 Pro and 18 GB, macOS 26.6, Node 26, Rex 1.0.1, pi 1.11.0. Real pi processes and Rex panes, a local scripted provider that answers at once, so **no model time is included**. `LAB_EXTENSION` runs the same script against another checkout; "before" is d66583d.

| Median (p90), ms | Before | After | n |
| --- | --- | --- | --- |
| Message to an idle worker, until its model request | 49 (54) | 43 (50) | 60 |
| The `subagent_message` call itself | 46 (51) | 39 (50) | 60 |
| Spawn, until the first model request | 442 (482) | 438 (467) | 20 |
| Resume, until the first model request | 441 (514) | 444 (471) | 20 |

| Messages sent at a bad moment | Before | After |
| --- | --- | --- |
| Before the worker is up (10) | 10 reported delivered, 0 read | 10 saved, 10 read |
| 0 ms after the request for its last reply (10) | 10 reported delivered, 0 read | 6 accepted and read, 4 refused with the reason |
| 50 ms after it (10) | 1 reported delivered and lost, 9 errors | 10 refused with the reason |
| 150 ms to 1.2 s after it (50) | 50 resumed and read | 49 resumed and read, 1 refused with the reason |
| **Lost without a word (80)** | **21** | **0** |
| Unsent text in the worker's pane | submitted with the message | untouched |

Delivery was the reason for the change; speed was not. Limits: one machine, small samples, other programs running, memory as resident size of the process tree.

## Why there are no warm workers

The alternative is to keep a finished worker's process for its next assignment instead of exiting and resuming.

| | Exit and resume | Warm process |
| --- | --- | --- |
| Follow-up until the model request, short conversation | 444 ms | 43 ms |
| The same, 2 MB transcript | 809 ms | 48 ms |
| The same, tools and extensions of the bundled `worker` | 501 ms | not measured |
| Memory while idle | none | 126–167 MB per worker, 206 MB with the 2 MB transcript; no steady growth over 60 follow-ups |
| CPU while idle | none | about 0.1 % |
| Processes and panes while idle | none | 2 processes and a pane |
| Prompt sent to the model | identical prefix (checked), so provider caching works the same | the same |
| Integration and cleanup of its worktree | allowed: the process is gone | must stay blocked, or the process must be retired first |
| Permissions, profile, workspace | checked again at every launch, in the launch script too | need a second path that revalidates inside a running process |
| Run identity | one process, one run | rebinding a live process to a new run, activity file, exit code and inbox |
| Concurrency slot | released on exit | held while idle, or work starts outside the scheduler |

In this machine's own history, completed resumed runs took a median of 219 s (n = 25). Saving well under a second of that does not justify holding memory per idle worker and weakening "one run, one process", which the scheduler, usage totals, cleanup and this inbox rely on. **Not implemented.** An agent without `auto-exit` already stays open and takes messages at the warm latency above, visibly holding its slot. Reconsider if follow-ups become much shorter than the startup time, or startup much slower.

## Maintenance and audit handoff (#4–#8)

**Modules.** `inbox.ts`: files, states, the parent's side; no pi or Rex. `inbox-worker.ts`: accepting, holding and handing to pi. `subagent-done.ts`: exit decision, questions. `index.ts`: `steerNow` (checks and transport), `inOrder`, `manualOnly` (runs without an inbox), `finishInbox`, `pruneInboxes`, `lostOutcome`, launch and resume (`openInbox`), `reattachSubagents`. `interrupt.ts`: stop requests, both sides, and the confirmation of the stop. `state.ts`, `session.ts`: running state, registry, loadouts. `director/`: `mode` (tools), `tasks` (board), `scheduler` (queue, permits), `delivery` (result receipts), `usage`, `workspaces`, `worktree`, `evidence`, `integration`; see [worker-worktrees.md](worker-worktrees.md).

**Invariants.**

1. The director has no write tools; only slash commands integrate, clean up or change limits (#4, #7).
2. Only a verified, and if isolated integrated, prerequisite unblocks a task. A result belongs to the attempt with its run id (#5).
3. A launch consumes its ticket and permit once and is never replayed. A slot is held until the process is gone (#6).
4. A message never launches, resumes or authorizes anything, takes no slot and does not touch the board. Resuming passes admission as before (#6, #8).
5. An isolated conversation runs only in its own workspace, checked at launch, resume and messaging (#7, #8).
6. The rename away from `.new` has one winner. Only the worker accepts; only the parent withdraws (#8).
7. The transcript entry is the only receipt for reading. `.read` is a shortcut for it (#8).
8. Accepted messages stay out of pi's own queue: Escape drops or moves what is in it (#8).
9. Nothing may be awaited between `inbox.settled()` and `inbox.close()` in `subagent-done.ts` (#8).
10. No message is ever typed into a pane, with or without an inbox, and no interrupt presses a key there (#8).
11. Before a message goes to a live run, the inboxes of earlier runs of its conversation are checked for a lost outcome (`lostOutcome`). They are kept until the parent's transcript has that outcome, not just a note about it (#8).
12. A stop request is checked and carried out without awaiting anything in between, and never for a turn that began after the interrupt was called (#8).

**What survives.** Parent reload or restart: running state with the inbox flag, inbox files, registry, board, receipts. In memory only: `runningSubagents`, reported ids (rebuilt from the parent's transcript), send order. Worker `/reload`: accepted files, the open question (`<session>.asking`), the stop (`parked`). Worker exit: the transcript.

**Assumptions about pi 1.11** to recheck on updates: `turn_end` and `agent_before_settle` persist returned entries before the next request; `isIdle()` is false during runs and compaction; runs asked for during `agent_settled` start after all handlers; transcript writes are synchronous; `ctx.abort()` does what Escape does during a run, and a replaced session's `ctx` throws.

**Tests.** `test/inbox.test.ts` (protocol, injected failures), `test/interrupt.test.ts` (stop requests: switched pane, later turn, timeout, expiry), `test/integration/messaging.test.ts` (real workers, free; one test kills a real parent process mid-call, with `crash-parent.ts`), `test/integration/director*.test.ts` (scheduler and worktrees with live messages, free).

**Not tested.** Power loss, full disks, sleep and wake during a call, network file systems, two parents on one session, other pi versions, Claude Code in a real pane (the refusal is unit-tested), very long sessions with real models, a really killed launch script (Rex closes its pane; only simulated).

**Worth stressing.** Many workers messaged at once under load; random SIGKILL of parent and worker around accept, turn end and exit, checking each id in the transcript; `/reload` in both panes at the same moment; an extension with a slow `agent_settled` handler; interrupts racing normal completion.

**Look closely at.** `workerAlive` (launch script or pi) guards slots, reattachment and resume. Ordinary results are still delivered at best effort if the parent crashes. `messageRecorded` depends on the shape of tool results in pi's transcript. `transcriptMessages` reads the whole session file.
