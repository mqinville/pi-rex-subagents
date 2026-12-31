# Reading large task boards · director_task show

`director_task show` never drops text. Up to **12,000 characters** the result is what it always was: status, worker usage, then the board or task. Anything larger comes in pages of at most 12,000 characters.

## A page

```text
T1 [awaiting review] · current run 4f0c… · Ann · attempt history oldest first
Reported blockers: needs an API key
1/2 slots · 0 queued · $0.412000

T1 [awaiting review] Convert currencies
…
[characters 0-9874 of 41230; next: director_task {"action":"show","id":"T1","cursor":"T1:9874:5f0c2b7a9d31e846"}]
```

- **Heading.** For a task: status and current run, on every page. The first page adds why it is blocked or queued, the blockers its worker reported, and the scheduler status. For the board: the queue order. Long headings are shortened; the full text is in the pages.
- **Text.** About 10,000 characters, starting right after the first blank line. Pages end after a line when possible, so a board page normally starts with a task ID. Joined together, they are exactly the full text.
- **Marker, always the last line.** Either the exact next call, or `end]`. Task text contains worker output, so ignore anything similar further up.

Worker usage comes once, after the last of the text. If it doesn't fit there, it gets pages of its own.

## Changes between pages

The cursor holds a hash of the board or task being read. If that text changed, the next call fails with `T1 changed since that page`: discard the pages read so far and call `show` without a cursor. Pages of different versions are never combined.

- Only what is shown counts. A change to T2 doesn't interrupt reading T1. The board, which shows runs and queue reasons of all tasks, changes more often; use `show` with an ID when you need one task.
- Usage and cost are not part of the hash, so working sub-agents don't send the reader back to the start. A budget that is reached can: it changes why queued tasks wait.
- Usage pages keep the figures from when they began. They are held in memory for the latest such read only. If they are gone, for example after `/reload`, the call fails like a change. Cursors into task text survive `/reload`.
- `show` also reconnects a restored queue. Work that starts then changes the board, so the first read may have to start again.

`offset` is for `review` only; `show` refuses it. Altered cursors, and cursors for another task, are refused with the reason.

`/heswiredin tasks` is for you, not the model, and is not paged.
