# Worker lifecycle

Who owns a worker's state from the moment its name is reserved until its run is retired, and the order in which that state may change. Read this before changing how workers are launched, recovered or reported.

A **worker** is a name and its conversation. A **run** is one process working on that conversation: every launch and every resume is a new run with its own ID. A director chooses the run ID beforehand; otherwise the launch does.

## Where the code is

`index.ts` registers the tools and commands, and owns the live state, Rex panes and UI. The rest is in `pi-extension/subagents/lifecycle/`. It keeps no state of its own, and gets what it needs as arguments:

| File | Does | Leaves to `index.ts` |
| --- | --- | --- |
| `launch.ts` | Prepares a run, new or resumed | Reserving the name, opening the pane, releasing the script |
| `launch-script.ts`, `workspace.ts` | The script; where a worker may start | |
| `recovery.ts` | Reads saved runs, reserves them, decides what became of each | Watching, finishing, saving |
| `result.ts` | Turns what a run left behind into its result and words it | Closing or keeping the pane |
| `delivery.ts` | Hands the result over, in order | Retiring the run |
| `worker.ts` | The types they share | |

## Who owns what

### Live state

All of it lives in `pi-extension/subagents/index.ts`, in one Pi process, and is gone when that process ends.

| State | Meaning |
| --- | --- |
| `reservedNames` | Names whose launch is under way. Taken before the first `await` |
| `runningSubagents` | Runs that exist or must be assumed to exist, by run ID |
| `failedSubagents` | Finished runs whose pane is kept for reading. They hold no slot |
| `stateReady` | False from `session_start` until recovery has reserved every saved run. Nothing is saved meanwhile |
| `writeWarning` | The last save failed. The director launches nothing until one succeeds |

**A slot** is an entry in `reservedNames` or `runningSubagents`. The director counts both; it keeps no count of its own.

### Durable records

| Record | Written by | Removed |
| --- | --- | --- |
| `rex-subagents.json`: live runs and failed panes | Main session, as a whole, whenever live state changes | Never; it is replaced |
| `subagent-registry.json`: name → conversation, current run, last outcome | The session that spawned the worker | Never |
| `<session>.loadout.json`: tools, model, role and directory | Launch. A resume replays it and is refused without it | Never |
| `subagent-scripts/<name>-<run>.sh` | Launch or resume | Never |
| `subagent-exit/<run>.pid`, `.code` | The launch script | Never |
| `<run>.pid.go`: launch permit, director runs only | The parent, once the records can be read back | The script consumes it |
| `<session>.exit`: provider or agent error | The worker | When the run is retired |
| Inbox of the run | Both, see [messaging](messaging.md) | When nothing in it is needed any more |
| `director-results/<run>.json`: receipt | Director, before the run is retired | When the parent's transcript holds the result |

Paths are relative to the parent session's artifact directory, except those next to the worker's session file.

Nested subagents keep a registry but no `rex-subagents.json`: when one ends, it closes its own workers.

## Transitions

```
            ┌─────────── launch failed ──────────┐
            │                                    ▼
free ──▶ reserved ──▶ running ──▶ ended ──▶ retired ──▶ announced
                       ▲   │
              recovery │   │ parent reloads or exits
                       │   ▼
                      saved
```

**Reserve.** The name is checked and reserved without an `await` in between, so parallel calls can't both get it. A director also hands out the run ID here.

**Prepare.** Everything the process needs is written, except the script: session seed, loadout, inbox and task file. Nothing is started. Permission and workspace checks come first, so a refusal leaves no loadout or inbox behind.

**Open.** The script is written and Rex opens the pane. The run enters `runningSubagents` before its name leaves `reservedNames`, so the slot is never seen free.

**Commit.** The state file and the registry are written. For a director run the script is still waiting: Rex may open a pane although its reply was lost, and a process nobody recorded must not run. Only if both records name this run, and the director still wants it, is the permit created. Otherwise the script gives up by itself and is collected like any failed run. Consuming the permit is atomic, so a script opened twice starts one process.

**Watch.** Ends with an exit code, a closed or vanished pane, or a detach. A detach is not an end: the run stays saved.

**End.** A director run keeps its slot until its *process* is gone, not just its pane. An ordinary run ends with its pane.

**Retire and announce.** The order is fixed:

1. Messages the run never read are settled and noted.
2. Director runs: the receipt is saved, then applied to the task board.
3. The outcome goes into the registry, the run leaves `runningSubagents`, and the state file is saved.
4. The director may use the free slot.
5. The result is sent to the conversation.

If step 2 throws, the run is not retired: its slot stays held and the next recovery tries again. Sending proves nothing, because Pi may only have queued the message; so a receipt stays until the transcript shows it. An ordinary run has no receipt and is retired at step 3 before step 1.

## Recovery

On `session_start` in the main session, after a reload or a restart:

1. Read the state file. If it exists but can't be used, stop. It is left as it is, and nothing is saved over it.
2. **Reserve every saved run before the first `await`.** Any run may finish while another is still being inspected, and finishing saves the whole map. A run missing from it would be erased, and its slot given away.
3. Allow saving again.
4. Settle inboxes of runs that aren't live.
5. The director applies and announces saved receipts. It returns the runs whose result is already known; those are dropped without a second result. Tasks that were running but have no live run are marked lost, and dispatch pauses.
6. Inspect the rest one by one: pane, process, exit code. Then watch, finish or report as lost. A director run is only lost if its process can't be running.

Recovery never launches anything. A result found this way starts a turn after `/reload`, and is only shown after a restart. If the session closes meanwhile, recovery stops and the saved runs stay as they are.

## What must stay true

- A run ID never changes, and `director.runId` equals it.
- One conversation has at most one writing process. When in doubt it counts as running.
- A receipt is saved before its run is retired.
- Nothing is launched twice: not by a repeated call, a lost Rex reply, or recovery.
- Older saved state keeps working: `registryDir`, `inbox`, `askId`, `reportedToolCalls` and `director` are optional, and the registry's `runId` too.
- The director doesn't know Rex. It sees workers through the functions `index.ts` passes to `registerDirector`.
