# pi-rex-subagents

Async subagents for [pi](https://pi.dev), running in [Rex](https://www.superlogical.com/rex) panes. Spawn a sub-agent, keep working in the main session, and get the result steered back when it finishes. Fully non-blocking.

This is a Rex-only port of [pi-interactive-subagents](https://github.com/amosblomqvist/pi-interactive-subagents). See [Acknowledgements](#acknowledgements).

## How it works

`subagent()` returns immediately. Each sub-agent runs in its own Rex terminal block. All sub-agents of a pi session share **one floating layer** in that session's window, side by side in equal columns. Your main pi pane is never split or resized, and spawning never moves focus. A live widget above the input tracks every running sub-agent. When one finishes, its result is steered into the main session as a message that starts a new turn.

```
╭─ Subagents ──────────────────────────── 2 running ─╮
│ ⟳ 00:23  scout (scout)        active · bash 7s     │
│ ○ 00:45  scout-2 (scout)      waiting 2m           │
╰────────────────────────────────────────────────────╯
```

- **Layout.** The first spawn creates the floating layer. Later spawns add columns to it, or rows with `layout.direction: "rows"`. Columns are re-evened after every spawn and exit (debounced, best effort, and only for panes this extension created). A sub-agent that spawns its own children puts them in the same layer. If you minimize the layer, new spawns leave it minimized. Anything you move, resize or dock stays where you put it. When the last sub-agent pane closes, the layer goes away.
- **Panes are tracked by full block ID.** Each pane is labelled with the sub-agent's name, but the label is only for display. You can pop a single sub-agent out of the layer and it keeps working.
- **Finishing.** On success the result is collected and the pane closes. On failure (nonzero exit, or a provider error after retries) the failure is reported and the pane stays open so you can read it. The widget marks it failed, and `/subagents-clear` closes failed panes. A failed sub-agent counts as finished and never blocks its parent. Closing a pane by hand reports that sub-agent as **cancelled**.
- **Exit detection** uses `rex wait` on the block. The launch script also writes its exit code to a sidecar file, so the result survives even when nobody was watching.
- **/reload and pi restarts.** The main session persists its running sub-agents (block, layer, session file, start time, activity file) under its session ID. On shutdown it stops watching but leaves them running. On the next `session_start` it reattaches: widget, steering, questions and results all come back. Results that arrived while pi was away are collected on reattachment. Director results additionally use a durable inbox; ordinary results are best-effort if pi crashes during delivery. After `/reload` it can start a turn; after a restart it is shown without starting one. If a block is gone and no exit was recorded, the sub-agent is reported as **lost** and stays resumable by name. Sub-agents that spawn children still close those children when they exit.

## Commands

| Command | What it does |
| --- | --- |
| `/heswiredin [directive]` | Toggle director mode, or enable it and submit a directive |
| `/heswiredin on` / `/heswiredin off` | Explicitly enter or leave director mode |
| `/heswiredin status` / `/heswiredin tasks` | Inspect the mode and tool selection, or show the task board |
| `/heswiredin strict on` / `strict review` / `strict off` | Require evidence for each acceptance check, optionally with an independent review, or restore default verification |
| `/heswiredin reconnect` | Reconnect a restored or interrupted queue. Asks first, because it starts a director turn |
| `/heswiredin review T1 [offset]` | Inspect the isolated checkout's Git evidence and cleanup eligibility |
| `/heswiredin integrate T1 <full worker SHA>` | Preview and confirm the exact Git integration, or reconcile a previous interrupted approval |
| `/heswiredin cleanup T1` | Remove only the unchanged, owned, integrated worktree after safety checks |
| `/heswiredin limit 2` / `/heswiredin budget 5` | Set the session's worker slots or soft USD threshold (`budget off` clears it) |
| `/heswiredin pause` / `/heswiredin resume` | Hold or release new director launches, without interrupting workers |
| `/heswiredin cancel T4` / `/heswiredin prioritize T4` | Withdraw a queued assignment or move it to the front |
| `/subagent <agent> [task]` | Spawn a sub-agent directly |
| `/subagents-view minimize` | Minimize the sub-agent layer (programs keep running) |
| `/subagents-view restore` | Bring it back |
| `/subagents-view enlarge` | Toggle between near-full-window and the previous size |
| `/subagents-view dock` | Move all sub-agents into the tiled layout beside the main pane (stacked). Spawns while docked join the docked group |
| `/subagents-view float` | Put them all back into one floating layer |
| `/subagent-focus <name>` | Restore the layer if it is minimized, then focus that sub-agent (autocompletes running names) |
| `/subagent-focus` or `Ctrl+Alt+S` | Move into the Subagents box (see below) |
| `/subagents-clear` | Close the panes of failed sub-agents |

### Director mode

```text
/heswiredin Update the API and client in parallel. Assign separate file owners, then have a third worker run integration tests once both changes are verified.
/heswiredin tasks
/heswiredin off
```

Use a persistent main pi session in Rex. Switch modes while the parent is idle and has no messages queued. `WIRED IN` in the footer shows live task counts; the Subagents box still shows the actual workers. You can chat, change requirements, answer questions and use the panes as usual. A directive while already on starts another request. Use exact command forms: `/heswiredin budget 5 USD` is rejected without starting a request or changing the budget; use `/heswiredin budget 5`. For a directive that looks like a command, start with a different verb, e.g. `/heswiredin Set a limit of 5 requests per second in the API`. Switching off restores the previous active tool set, not a preset.

The director can `read`, coordinate workers, manage tasks and ask questions. The extension limits active tools **and** blocks other tool calls at execution time, including nested calls. It does not grant previously disabled worker tools. This is a division of responsibilities, not a sandbox: workers retain their own profiles and permissions. Parent-only review extensions do not automatically run in workers. Shared tasks can run together only when both declare non-overlapping `files`. An omitted or empty list reserves the whole shared checkout, even for a read-only task. Use `queue` to let a conflicting assignment wait. These declarations guide scheduling; they don't lock files or constrain ad hoc workers. Opt into [worker worktrees](docs/worker-worktrees.md) for filesystem separation.

- **Tasks:** the director sets a shared brief, creates tasks with acceptance checks and dependencies, then authorizes named assignments. Only verified prerequisites count; isolated prerequisites also require integration. Creating a task alone never starts work.
- **Review:** each assignment asks for a final JSON report with the task ID, summary, paths, checks and blockers. A successful process exit means *awaiting review*, even if the report is missing or invalid. The director reads relevant files, requests independent checks as needed and records evidence for a specific run. Verification is a judgment, not user approval or proof that a test ran. [Strict verification](docs/strict-verification.md) can require per-check observations and an independent verdict tied to the reviewed revision. It never replaces your integration approval.
- **Corrections:** the director can send the work back to the original session. Each retry gets a fresh run ID; stale results cannot verify a newer attempt. Reopening verified work invalidates dependent reviews. If a session cannot be resumed, inspect partial work before assigning a new owner with a reason.
- **Leaving:** disabling the mode does not stop workers or erase tasks. Director-owned results remain visible without waking the unrestricted parent. Existing unrelated workers retain their normal behavior. Re-enter to continue.
- **Recovery:** mode and previous tools follow the pi session branch; forks start off. The board and workers belong to the parent session, not a transcript branch: `/tree` does not undo real work. `artifacts/<sessionId>/director-tasks.json` and `director-results/` hold the board and pending results. After `/reload` or resume, inspect `/heswiredin tasks` if a dispatch was interrupted. A moved board must be managed from its original workspace. Use one parent process per session.

### Isolated coding workers

```text
/heswiredin on
/heswiredin limit 2
Assign two named workers with isolated:true to edit different parts of parser.ts. Have them commit and test in their own worktrees. Queue a shared test task depending on both. Review the Git evidence and give me the two approval commands.
/heswiredin tasks
/heswiredin review T1
/heswiredin integrate T1 <full reviewed worker SHA>
/heswiredin cleanup T1
```

Shared is still the default. Isolated assignments get **committed HEAD at dispatch**, not staged, unstaged, untracked or ignored files. Nothing is stashed or copied from the live checkout. The director can review and verify, **not approve**. Confirm each integration yourself with the parent clean and workers idle. Conflicts keep both checkouts for correction. Cleanup is separate and never automatic. See the [workflow, prerequisites, safety limits and recovery guide](docs/worker-worktrees.md).

### Scheduling and spending

```text
/heswiredin on
/heswiredin limit 2
/heswiredin budget 5
Create separate API, web and docs tasks and a test task depending on API and web. Assign the first three to separate workers now. Queue the test worker in advance. Review and verify the API and web runs before tests start.
/heswiredin tasks
```

The recommended defaults are **2 direct workers, no budget**. Limits are saved with this parent's board; no config file is needed. Only slash commands change them. Lowering the limit or pausing doesn't evict workers. `/heswiredin off` stops scheduling and restores ordinary subagent behavior and the previous tools. Turning it back on counts any existing direct workers and keeps the queue and policy.

- `director_task assign(id, owner, agent)` authorizes ready work and queues excess. `queue` takes the same arguments and also permits unverified dependencies or a file overlap, including a shared task reserving the whole checkout by omitting `files`. `correct(id, text)` queues a correction for the original worker, resuming its saved conversation and permissions when available. A rejected result stays rejected even if the correction is cancelled.
- The queue is in authorization order. The oldest **eligible** ticket wins. To avoid starvation, later conflicting tasks can bypass a task waiting only for files at most once per configured slot. Disjoint and isolated work can still proceed. [Queue stall notices](docs/queue-stalls.md) explain prolonged waits without starting a model turn. `/heswiredin tasks` shows queue positions, blocking dependencies or files, current runs, capacity, pause reason and usage. `cancel` withdraws a ticket, not the task or a running process. `prioritize` moves it first without overriding any check. Both are available to the director too. Cancel before editing a queued task; changing the shared brief requires an empty queue.
- One direct worker occupies one slot from reservation through process exit. This includes ad hoc spawns and resumes, interactive workers, unanswered questions and interrupted workers parked in their panes. Answer, steer or close the pane to let them finish. Rex may keep a closed pane alive for undo; a director worker keeps its slot until it stops. Exited failures, saved conversations and work awaiting verification cost no slots. Ad hoc launches at capacity are refused, not silently queued. Live steering and answers do not start another process and are not gated. Nested workers belong to their immediate parent's session, not this queue: a worker waiting for a child cannot exhaust the child's capacity. **Neither limit is a process-tree cap.**
- Worker usage is the sum of Pi records in each direct worker transcript once, across all runs and branches, excluding inherited fork history. Input, output and both cache counts are reported separately. USD is Pi's recorded model cost (generally calculated from pricing, not a bill). Unknown pricing, missing data and Claude Code usage are marked incomplete; the known subtotal is not the full cost. Totals include prior ordinary workers in this session but not the director, grandchildren, or provider work not logged by Pi. Old overwritten registrations from before this version cannot be reconstructed.
- `budget` is a **soft dispatch threshold**, not a hard cap. Usage is checked at admission, on worker events and when inspecting the board. A reached threshold or unknown cost with a budget set pauses new launches. Running requests can overshoot. Inspect usage before raising the amount or using `budget off`; `resume` alone does not override a budget. A local model recorded at zero without an explicit provider charge also counts as unknown.
- **Large boards:** `director_task show` returns large boards and histories in pages of at most 12,000 characters. Follow the last line’s `cursor` until `end`. If the text changes, start again or request a single task by ID. See [Reading large task boards](docs/task-pagination.md).
- **Recovery:** the queue survives reload and restart. Existing workers reattach automatically. Pi exposes guarded nested calls only inside a tool context, never to a slash command, so a restored queue can't reconnect by itself: it waits for the next `director_task` call. The same applies after `/tree` or pressing Esc during a dispatch; a launch still waiting for permission then stays queued. The board belongs to the session and is unchanged by `/tree`; on a branch where the mode is off, the queue stays off. `/heswiredin reconnect` says why the queue is disconnected and, once you confirm, starts one director turn on the current model to make that call. The turn is billed as usual, and eligible workers can then start. It sends nothing if the queue is empty, already connected or held (a pause, budget, recovery or integration hold, or changed worker profile): clear the hold first. `/heswiredin tasks` itself is read-only. Dispatch uses current Pi permission hooks and checks the saved profile, prompt and resume identity. If they changed, cancel and authorize again. A launch consumes its ticket before opening a pane; a one-shot permit allows the process to start only after recovery records are saved. An unconfirmed run is not replayed. Inspect the pane and board before retrying or clearing a recovery hold. A stale board lock after a crash requires confirming no other parent is running before removing the named `.lock` file and reloading.

### Selecting in the Subagents box

| Input | What it does |
| --- | --- |
| `Ctrl+Alt+S` | Move keyboard focus into the box, and back out |
| ↑/↓ | Move the selection |
| Enter | Go to the selected sub-agent's pane (restores the layer if it is minimized) |
| Esc | Back to the editor. Any other key also goes back and is typed there |
| Click a row | Go to that sub-agent's pane |
| Click the border | Focus the box; then hover or scroll to move the selection |

The mouse works in pi's fullscreen mode. In regular mode the terminal keeps mouse input, so use the keyboard.

## Tools

| Tool | Description |
| --- | --- |
| `director_task` | *(director mode only)* `brief`, `create`, `show`, `update`, `assign`, `queue`, `cancel`, `prioritize`, `correct`, `review`, `reviewer`, `verify`, `reopen`. Assignments launch asynchronously. |
| `subagent` | Spawn a sub-agent in its own Rex pane (async) |
| `subagent_message` | Message a sub-agent by name. Steers it if it is running, resumes its session if it has finished |
| `subagent_interrupt` | Cancel a running sub-agent's current turn by name, including a stuck tool call, keeping its session and pane. Optional new instructions are sent once the stop is confirmed |
| `subagent_status` | Read-only report on the sub-agents this session spawned, running or finished: an overview, or one by name with its recent steps |
| `subagents_list` | List available agent definitions |
| `ask_user_question` | *(main session only)* Ask the user 1–4 multiple-choice questions in a picker. With `subagent`, the answer goes straight to that sub-agent |
| `ask_question` | *(sub-agent sessions only)* Ask the orchestrator a question, optionally with suggested answers, and wait for the reply |

### Spawning

```typescript
subagent({ agent: "scout", task: "Analyze the auth module" });
subagent({ agent: "worker", name: "dark-mode", task: "Implement the dark mode toggle" });
```

| Parameter | Type | Default | Description |
| --------- | ---- | ------- | ----------- |
| `agent` | string | required | Which agent to spawn (must be known and permitted) |
| `task` | string | required | Task prompt |
| `name` | string | agent name | Display name for the pane and widget. Names are unique, and duplicates get a suffix (`scout`, `scout-2`, …) |
| `model` | string | agent's model | Override the model for this spawn |
| `cwd` | string | agent's `cwd`, else the parent's cwd | Working directory (see [Role folders](#role-folders)) |

### Messaging

`subagent_message` is addressed **by name only**. Names are unique per session and persist after a sub-agent finishes, so the same name works either way:

```typescript
subagent_message({ name: "scout", message: "Also check the auth middleware" });
```

- **Running.** The message goes to a private inbox of that exact run, not through the terminal, and the result says what became of it: **accepted** by the process it was meant for (it reads it at its next turn boundary), **queued** while it is still starting, **not delivered** with the reason, or **uncertain**. Accepted is not done: the completion still comes back as a steer message. It arrives as plain text, so a leading `/` or `!` runs nothing, and what you have typed in the pane stays there, unsent. If a run ends without reading a message, the parent is told.
- **Never sent twice.** Nothing is resent automatically or typed as a fallback. If the parent repeats a message that is still unread, or whose outcome it never learned (an aborted call, a crash), it is recognized as the same one, also when a later run of that sub-agent is already live. If it can't be told whether it was read, the parent is told so and nothing is sent.
- **Started by an older version, or `cli: claude`.** **Nothing is sent while it runs.** It has no inbox, and its pane may show another conversation (`/new`, `/resume`, `/clear`) without any way to tell, so a pasted message could land in your own chat. Earlier versions did paste it. You can still type in the pane yourself, and its result still arrives. Once an older pi sub-agent has ended, `subagent_message` resumes it as usual; for Claude Code, start a new sub-agent.
- **Finished.** The session is resumed with the message as the follow-up task, like a fresh spawn: fire-and-forget, always autonomous, with the result steered back later. A failed sub-agent's old pane is replaced.

States, guarantees, limits, recovery and measurements: [docs/messaging.md](docs/messaging.md).

Every spawn records name → session file in `artifacts/<sessionId>/subagent-registry.json`, so names stay addressable across pi restarts. **Resume replays the original sandbox** from `<session>.loadout.json`: tool allowlist, backing extensions, `childExtensions`, model, thinking level, system prompt, spawn whitelist and cwd.

### Interrupting

`subagent_interrupt` frees a sub-agent that is stuck inside a tool call, such as a hung `bash` command. A plain `subagent_message` can't: pi picks it up only after the current tool call ends.

```typescript
subagent_interrupt({ name: "researcher" });
subagent_interrupt({ name: "researcher", message: "Skip /tmp; search only the repo" });
```

- **How.** The worker checks the conversation and turn before aborting the running tool call. No key is sent to the pane. Switching conversations or starting a new turn prevents a delayed request from stopping it. The session and pane stay. An auto-exit sub-agent does not exit and nothing is reported to the parent: it parks as `waiting`.
- **Confirmed, never assumed.** It reports success only after the sub-agent's activity file shows the turn stopped. If that doesn't happen within 8 seconds it reports failure and sends nothing else. Requests not taken within 5 seconds are withdrawn so they can't act later. Workers without stop-request support must be reloaded or stopped manually.
- **`message`** is sent only after the stop is confirmed, the same way as `subagent_message`. Without it the sub-agent stays parked until a `subagent_message`. Other messages to it wait until the interrupt is done.
- **Unread messages aren't lost.** Messages the sub-agent had accepted but not read wait with it, and go ahead of the next one, in the same turn.
- **Nothing to interrupt.** An idle sub-agent is not stopped; a given `message` is still sent as a normal one, and the result says so. A sub-agent parked on `ask_question` is refused (answer it instead). If it is working while its question is open, that turn is stopped, the question stays open, and a given `message` is not sent. A finished worker can be resumed with `subagent_message`.
- **Limits.** Only your own running sub-agents, by name. Sub-agents it spawned itself keep running. Claude Code sub-agents (`cli: claude`) are refused, since the stop can't be confirmed for them, and so are ones started by an older version, whose pane may show another conversation. It is never called automatically.

### Checking on a sub-agent

`subagent_status` lets the parent see what its sub-agents are doing without digging through session files. It is read-only: it never steers, resumes or focuses anything.

```typescript
subagent_status({});                                   // one line per sub-agent
subagent_status({ name: "scout" });                    // details and the last 10 steps
subagent_status({ name: "scout", steps: 30, includeResults: true });
```

| Parameter | Type | Default | Meaning |
| --- | --- | --- | --- |
| `name` | string, optional | | Leave out for the overview; set it for details on one sub-agent |
| `steps` | integer, optional | 10 (max 50) | How many recent steps to show |
| `includeResults` | boolean, optional | `false` | Add longer tool results, still capped |
| `includeReasoning` | boolean, optional | `false` | Add the thinking text stored in the session, if any |

- **Overview.** Running sub-agents first, then failed ones whose pane is still open, then finished ones. Each line has the name, agent, state (including *waiting on a question*), elapsed time, the current tool and how long it has run, the time since the last activity, and the cost.
- **Details.** The same line, plus the task, session file, model, tool count, token use, the calls running now, and recent steps: time, tool, argument preview, and ok/failed/running, with short excerpts of assistant text. Calls are paired with their results by id, so parallel calls aren't mixed up.
- **Own sub-agents only.** Names are looked up in this session's running sub-agents and its own registry. It takes no paths or session ids. A worker sees its scouts; the main session sees its workers, not their children. An unknown name returns the list of known ones.
- **Outcomes.** The registry records how each run ended (completed, failed, cancelled, lost) and when, so finished sub-agents report correctly after `/reload` or a restart. Entries from older versions show *finished (outcome unknown)*. A resumed sub-agent shows as running, and its tokens, cost and steps cover the whole session.
- **Bounded, and treated as data.** Each field is capped, and so is the total: about 8 KB, or 24 KB with an include option. The report says what it left out. Sub-agent text is quoted as data, with terminal control sequences removed.
- **Not for polling.** Results still arrive on their own. Use it when the user asks how a sub-agent is doing, after a `subagent_status` alert, or when a result looks wrong. *Time since last activity* is only that: a long silence during a long tool call is normal.
- **Limits.** `cli: claude` sub-agents have no activity file or pi session log, so only their state and task are shown. The session log is read while it is being written; a half-written last line is skipped and reported.

### Long-running tool calls

When one tool call of a sub-agent runs longer than `status.longToolSeconds` (default 180), the parent gets one `subagent_status` message with the sub-agent's name, the tool, how long it has run and a short preview of its arguments:

```
researcher: bash running for 3m — cd /tmp && timeout 240 git clone … ; grep -rln … .
```

- **Only a notice.** Nothing is killed or interrupted. The message tells the parent to look at the call before deciding, since it may be intentional (a dev server, a watch command). It names `subagent_status` and `subagent_interrupt` only if the parent has those tools.
- **Once per call.** It isn't repeated while the call keeps running, or after `/reload` or a restart. Each call is timed on its own, so parallel calls can't hide a hung one.
- **Widget.** The row shows `! … long-running · bash 5m` until the call ends. The end of the call doesn't wake the parent.
- **Exceptions.** `interactive` agents are only marked in the widget. `ask_user_question` is exempt because it waits for a person (`WAITING_TOOLS` in `tool-calls.ts`). `cli: claude` agents report no activity, so they never alert.

The preview is at most 120 characters and is stored in the sub-agent's activity file, under the session's artifacts folder. It can contain anything the command contains.

### ask_question

A sub-agent can ask its orchestrator one question. When the choice is between known alternatives it passes 2–4 suggested answers as `options` (`label`, optional `description`, recommended first); an open question leaves them out. The session **stays open** (parked as `waiting`). Sub-agents always ask the parent, never the user directly.

```typescript
ask_question({
  question: "Where should the session cache live?",
  options: [
    { label: "SQLite file", description: "Survives restarts, no server to run" },
    { label: "In memory", description: "Fastest, lost when the app stops" },
  ],
});
```

The parent gets a `subagent_question` message with the question and the suggestions, then:

1. If the user's instructions, the conversation or the code already settle it, or it's something the parent should handle (a missing tool, say), it answers with `subagent_message({ name, message })` without interrupting you.
2. Otherwise it calls `ask_user_question` with `subagent: "<name>"`, reusing, improving or replacing the suggestions. The picker opens in **your main pane** (never in the sub-agent's), and your answer is sent to the sub-agent word for word by the extension. The parent is told it was already delivered. An answer only counts for the question it was given to: if that one was answered in the pane meanwhile, it is refused. If it can't be delivered (an [older sub-agent](#messaging), for example), the parent gets it back in full with what to do, and you aren't asked again.

While the question is unanswered, the sub-agent reports its own [program status](https://www.superlogical.com/rex/docs/build/program-status) record (`id=pi-subagent.question`, `state=blocked`, `kind=question`, with the question's first line as the message), so Rex shows the pane as needing attention. The record clears as soon as an answer arrives by any route. pi's own working/done/error status (its root record) is untouched. The sub-agent also keeps a `<session>.asking` marker until it is answered; the parent watches it to notice an answer typed in the sub-agent's pane.

If the sub-agent is quit before the question is answered, its run is reported as **failed** with the question, whatever its last message says. A director task then can't be verified; answer it with `correct`, or by messaging an ordinary sub-agent, and the same session continues.

### ask_user_question

The orchestrator's way to ask *you* a clarifying question, like Claude Code's `AskUserQuestion`: a picker with 2–4 suggested answers plus **Other**. It is registered only in the main session; sub-agents never get it.

| Parameter | Type | Description |
| --- | --- | --- |
| `questions` | array, 1–4 | Each has `question`, `header` (short label: picker title and tab), `options` (2–4 `{ label, description? }`, recommended first with " (Recommended)"; never "Other") and `multiSelect` (default `false`) |
| `subagent` | string, optional | The sub-agent whose question this passes on. Your answer is delivered to it automatically |

```
╭─ worker asks · Storage ──────────────────────────────────╮
│                                                          │
│  Where should the session cache live?                    │
│                                                          │
│  ❯ ● 1. SQLite file (Recommended)                        │
│         Survives restarts, no server to run              │
│    ○ 2. In memory                                        │
│         Fastest, lost when the app stops                 │
│    ○ 3. Other…                                           │
│         Type your own answer                             │
│                                                          │
│  ↑↓ move · enter choose · 1-3 pick · esc dismiss         │
╰──────────────────────────────────────────────────────────╯
```

It replaces the chatbox until you answer, and Rex shows the main pane as blocked (`kind=question`) meanwhile. Your draft, including chatbox image and paste chips, comes back afterwards.

| Key | In the picker |
| --- | --- |
| ↑/↓ | Move (wraps) |
| Enter | Choose. On **Other**, open a text field. In multi-select, confirm on the **Submit** row |
| 1–N | Pick directly (multi-select: toggle) |
| Space | Multi-select: toggle `[ ]` / `[x]` |
| Tab, Shift+Tab, ←/→ | Several questions: switch tabs, including the final **Submit** tab where you can review and go back |
| Esc | Dismiss. In the Other field: back to the options, keeping what you typed |

In the Other field, Enter submits (an empty answer does nothing) and Shift+Enter adds a line; accents, dead keys, IME and pasted text work. Keys come from your keybindings (`tui.select.*`, `tui.input.*`). **Typing guard:** the picker ignores all input until it has been open 500 ms and you have paused typing for 300 ms, so a picker that pops up while you type can't be answered by accident.

What happens next:

- **Answered** with `subagent`: steered into the sub-agent with the question and a note that you answered. The parent sees your choice and that it was delivered. If delivery fails or the sub-agent has finished, your answer is returned to the parent with the reason, and nothing is resumed automatically.
- **Answered** without `subagent`: your choices go back to the agent.
- **Esc**: not an answer. The agent is told not to guess or ask again, and its turn ends (`terminate: true`, which only takes effect when every tool call in that batch ends the turn). A sub-agent stays parked; answer it in chat or in its pane.
- **Settled elsewhere**: if you answer in the sub-agent's pane, or it exits or its pane closes while the picker is open, the picker closes and the parent is told why.
- **Interrupted** (tool abort, pi restart, UI reset): the picker closes cleanly. If the sub-agent is still waiting, you are asked again once, when pi is idle; the parent gets a note with the outcome but no new turn.
- **No TUI** (`-p`, `--mode json`, `--mode rpc`): an "unavailable" result, immediately.

Several pending questions are shown one after another (`executionMode: "sequential"` plus a queue), never stacked. The transcript shows each answer compactly, e.g. `✓ Storage: SQLite file`. If another extension already registers `ask_user_question`, this one is not registered and pi shows a warning.

## Bundled agents

| Agent | Model | Thinking | Tools | Role |
| ----- | ----- | -------- | ----- | ---- |
| **scout** | `anthropic/claude-haiku-5-5` | low | `read`, `grep`, `find`, `ls` | Fast read-only codebase recon |
| **researcher** | `anthropic/claude-haiku-5-5` | medium | `web_search`, `fetch_content`, `safe_bash` | Web research, synthesized into a sourced brief |
| **worker** | `anthropic/claude-sonnet-5-6` | medium | `read`, `write`, `edit`, `bash`, `web_search`, `fetch_content` + spawning | Clear, well-scoped implementation; may spawn `scout` and `researcher` |
| **worker-heavy** | `anthropic/claude-opus-5-6` | medium | `read`, `write`, `edit`, `bash`, `web_search`, `fetch_content` + spawning | Hard or ambiguous implementation; may spawn `scout` and `researcher` |
| **reviewer** | `openai/gpt-6.3-astra` | high | `read`, `grep`, `find`, `ls`, `safe_bash` | Independent code review; reports problems, told not to edit |

All five are autonomous (`auto-exit: true`) and carry their identity in the system prompt (`system-prompt: append`). The web tools come from [pi-web-access](https://www.npmjs.com/package/pi-web-access) (`pi install npm:pi-web-access`).

## Custom agents

Place a `.md` file in `.pi/agents/` (project) or `~/.pi/agent/agents/` (global). Discovery priority is **project > global > package-bundled**.

```markdown
---
name: my-agent
description: Does something specific
model: anthropic/claude-sonnet-5-5
thinking: medium
tools: read, edit, write, safe_bash, web_search
session-mode: lineage-only
auto-exit: true
---

You are a specialized agent that does X...
```

### Frontmatter reference

| Field | Type | Description |
| ----- | ---- | ----------- |
| `name` | string | Agent name (used in `agent: "my-agent"`) |
| `description` | string | Shown in `subagents_list` |
| `model` | string | Default model |
| `thinking` | string | `minimal`, `low`, `medium`, or `high` |
| `tools` | string | Strict tool allowlist. Built-ins: `read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`. Extension-backed: `web_search`, `fetch_content`, `get_search_content`, `source_check` (pi-web-access), `safe_bash`, legacy `web_fetch`/`video_extract`/`youtube_search`/`google_image_search` (from `~/.pi/agent/extensions/<name>/index.ts`), and anything in `toolExtensions`. A listed tool with no backing extension **fails the spawn** with a clear message instead of starting an agent without it |
| `subagent_agents` | string | Comma-separated agent names this agent may spawn. **This field grants the spawning toolset** and restricts spawn targets to the list |
| `skills` | string | Comma-separated skill names to auto-load |
| `session-mode` | string | `standalone` (default), `lineage-only`, or `fork` |
| `system-prompt` | string | `append` or `replace`: pass the body as `--append-system-prompt` / `--system-prompt`. If omitted, the body is prepended to the task instead |
| `auto-exit` | boolean | Shut down once the agent has finished (see below) |
| `interactive` | boolean | If `true`, stall/recovery notices and long-tool alerts don't wake the parent |
| `cwd` | string | Default working directory |
| `disable-model-invocation` | boolean | Hide from `subagents_list`; still spawnable by explicit name |
| `cli` | string | `claude` runs the agent via the Claude Code CLI instead of pi. The parent gets its result but can't message, interrupt or resume it; type in its pane instead (see [Messaging](#messaging)) |

### auto-exit

With `auto-exit: true`, the session shuts down when pi has **settled** (`agent_settled`, after any retries or compaction), and the last assistant message becomes the summary. An Escape/abort leaves the session open. A run that ends in a provider error is reported to the parent as a failure. The session stays open while an `ask_question` is unanswered or while its own child sub-agents are still running.

## Tool access control

Access is **whitelist-only**. Every restricted sub-agent is launched with `--no-extensions` (no extension discovery, no built-in extensions) and `--tools <allowlist>`. Only the extensions backing the listed tools, plus `childExtensions`, are loaded back in with explicit `-e`. Spawn targets are pinned at every depth through `PI_SUBAGENT_ALLOWED`. Extensions can register more tools for sub-agents at runtime with `registerToolExtension(name, path)` on the `__pi_interactive_subagents` process global.

Children are launched with `OSC7577_TOKEN` **unset**. Rex sets that token in every terminal so programs can register how to resume after a Rex restart. Without it, Rex cannot bring a sub-agent back on its own, outside this extension's control and possibly without its tool restrictions. Resuming goes only through `subagent_message`. No environment variables or secrets go into Rex block options; the sub-agent's env lives in its launch script, under the session's artifacts folder.

## Role folders

`cwd` starts a sub-agent in a directory with its own config, so role-specific setups (AGENTS.md/CLAUDE.md, skills, extensions) apply:

```typescript
subagent({ agent: "worker", cwd: "agents/sre", task: "Review the deployment pipeline" });
```

## Configuration

Copy `config.json.example` to `config.json` in the package root (it is gitignored):

```json
{
  "status": { "enabled": true, "longToolSeconds": 180 },
  "layout": {
    "direction": "columns",
    "bounds": [0.04, 0.06, 0.92, 0.82],
    "enlargedBounds": [0.01, 0.01, 0.98, 0.98],
    "startMinimized": false
  },
  "launch": { "interactiveShell": true },
  "childExtensions": [],
  "toolExtensions": {}
}
```

| Key | Meaning |
| --- | --- |
| `status.enabled` | Live status classification in the widget, stall/recovery notices and long-tool alerts |
| `status.longToolSeconds` | Alert the parent when one tool call runs longer than this many seconds (default `180`, `0` turns it off). See [Long-running tool calls](#long-running-tool-calls) |
| `layout.direction` | `columns` (default) or `rows` inside the floating layer |
| `layout.bounds` | Default position and size of the floating layer, `[x, y, w, h]` as fractions of the window |
| `layout.enlargedBounds` | Rect used by `/subagents-view enlarge` |
| `layout.startMinimized` | Open each new floating layer minimized (default `false`). The widget still shows progress; select a sub-agent in it (`Ctrl+Alt+S` or a click) or run `/subagents-view restore` to see the panes |
| `launch.interactiveShell` | Run the launch script through your shell's interactive config (`~/.zshrc`), like a command you type. The script also carries pi's `PATH` |
| `childExtensions` | Extra extensions (paths or `npm:` sources) loaded into every restricted child, for example a provider-login extension your models depend on. Children start with `--no-extensions`, so without this they can't log in |
| `toolExtensions` | Map extra tool names to the extension that provides them |

## Requirements

- [pi](https://pi.dev) 1.11 or newer
- [Rex](https://www.superlogical.com/rex) 1.0 or newer. pi must run **inside a Rex terminal** (`REX_BLOCK` is set), with the `rex` CLI reachable. Outside Rex the extension still loads, and the tools return setup advice instead.
- Optional: [pi-web-access](https://www.npmjs.com/package/pi-web-access) for the researcher's and worker's web tools.

```bash
pi install ~/pi-rex-subagents     # or: pi -e ~/pi-rex-subagents   to try it once
```

If another package also registers a `subagent` tool (for example `npm:pi-subagents`), they conflict and the first one loaded wins. Check with `pi list`.

## Development

```bash
npm install
npm test                  # unit tests (Rex mocked)
npm run typecheck
npm run test:orchestration  # one complete project in a scratch Rex session, no paid model calls
node --test --test-concurrency=1 test/integration/{director*,messaging}.test.ts  # real Pi/Rex, scripted local provider
node test/bench/communication.ts  # message, resume and startup latency, memory, losses
npm run test:integration  # scratch Rex sessions; paid lifecycle suite skipped by default
# Optional: real model calls, incurs usage costs
PI_TEST_ALLOW_PAID=1 node --test test/integration/subagent-lifecycle.test.ts
```

Run `npm run test:orchestration` from a Rex terminal with Pi, Node and Git 2.38+ on `PATH`. It uses scripted responses to drive real Pi workers through parallel assignments, a failure and correction, parent restart, review and integration. The test confirms integrations only in a disposable Git repository and checks that dependent work sees the integrated changes. It tests orchestration, not a model's ability to plan a project.

[docs/rex-notes.md](docs/rex-notes.md) records the Rex API calls this relies on, with request and response shapes.

## Acknowledgements

Forked from [amosblomqvist/pi-interactive-subagents](https://github.com/amosblomqvist/pi-interactive-subagents) by Amos Blomqvist, a tmux-only fork of [HazAT/pi-interactive-subagents](https://github.com/HazAT/pi-interactive-subagents). HazAT's project originated the subagent architecture, the multiplexer surface layer, and the status widget; its supervision features were inspired by [RepoPrompt](https://repoprompt.com/). This port keeps that work and replaces the tmux surface layer with Rex.

## License

MIT. See [LICENSE](LICENSE).
