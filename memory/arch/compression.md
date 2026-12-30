# Compression — the engine and the reply loop

Part of the spec; index in [SPEC.md](../SPEC.md).

**Where.** `src/engine/host.ts` (the engine host), `src/engine/anthropic.ts` (the Anthropic format), `src/engine/responses.ts` (the Codex format), `src/loop.ts` and `src/codex-loop.ts` (join upstream rounds into one reply),
`src/claude-code.ts` (which requests take part), `converse` in `src/proxy.ts`. Settings: [config.md](config.md). Which requests are
compressed: [claude-code.md](claude-code.md). Beside the host in `src/engine/`: `inject.ts` (prompt, tools, nudges), `budget.ts` (context size), `marks.ts`
(cache marks), `receipt.ts` (what the model reads after a `compress`, and the breaker), `restore.ts` (`decompress`, search),
`images.ts` (image shrinking), `status.ts` (`acp_status`), `markers.ts` (the `[ACP]` lines). `src/filter.ts` cleans the model's text; `session.ts` and `adoption.ts` in `src/engine/` hold a session's
state and pass it to forks; `src/store.ts` saves it, and `src/sessions.ts` lists, deletes and expires the folders.

## Design

- **The host knows no wire format.** A `Format` (in `host.ts`) turns a request into kernel messages and back, and adds the prompt, tools, cache marks, nudge and round records.
  `anthropic.ts` serves Claude Code, `responses.ts` serves pi. `budget.ts`, `images.ts` and `sent.ts` have a branch for each. The rest of this page describes Claude Code; what differs for Codex is in [pi.md](pi.md).
- The harness always sends its full history. Each request is folded again from that history and the session's state; the harness never
  sees a fold.
- State is kept per session ID, plus the agent ID for a subagent, in a folder: see "Session folders".
- Our tools are added to the request, and our prompt is appended to `system`. A harness tool with one of our names is dropped.
- **Rounds.** A reply that calls only our tools is not finished: the calls run, and the request goes upstream again with the new fold plus
  the rounds so far. A reply that also calls a harness tool goes back to the harness. After 10 rounds the reply ends with `max_tokens`,
  which Claude Code resumes from.
- **The joined stream** has one `message_start`, renumbered blocks without our calls, and the last round's `message_delta` with the merged usage.
  The start carries the first round's whole context size in `input_tokens` and no cache counts: Claude Code shows it while the reply streams, and
  keeps every start count that the end does not replace with a value above 0. So the end's `input_tokens` is at least 1.
- The context size given to the kernel is the last reply's input tokens, cached ones included. When the last request got no usage report,
  it is an estimate of the body sent. A committed compress lowers it until the shorter request is sent.
  The kernel cuts large results at 95% of `modelContextLimit` and repeats the cuts until the next fold. It ignores whether the size is an estimate, so `fold()` in `src/engine/host.ts` keeps estimates below that threshold: only a reported size can cut.
  `measuredCuts` in a save says its cuts follow this rule; a save without it loses its cuts once, when loaded.
- **Committing a compress.** Only a fold that shrinks the context is committed. A kernel rejection still commits the returned state, because it
  holds the dead references later nudges must avoid. Repeated failures arm the breaker, which tells the model to stop.
- **Nudges** are a trailing user message in the request only. A nudged request answered with a 4xx takes back the "shown" stamps and holds nudges
  until a request succeeds.
- **`decompress` returns a copy**; the block stays folded. Long content, images and `toFile` go to a new file in the session's `exports/`.
- **Large-result storage** (setting `largeResults`, off). Tool results of 4000 tokens or more are sent as an `[acp-stored …]` placeholder;
  the kernel's content store holds the originals in `state.json`, saved before the placeholder goes upstream. `acp_retrieve` is offered only
  while it is on. Switched off again, the originals are sent and stored ones are kept.
- **Image shrinking** (setting `images`, off). Images are encoded before `begin`, because the engine is synchronous; `preparing` in `src/proxy.ts`
  keeps the order of a session's requests meanwhile. Only the outgoing copy changes, with a note beside it. Originals are read from the resent history.
- **Markers.** Each of our calls shows the user an `[ACP]` text block. The harness sends it back as model text, so the exact strings we wrote are removed from
  assistant messages before anything else runs. They are remembered by length and hash only, because forks inherit them and some name another session's ID.
- **The text filter** removes message tags and `[ACP]` lines the model imitates, from streamed text only, never from thinking or tool input.
- A fold stays when its request fails later: it is still valid for the history the harness sends again.

## Session folders

`~/.local/share/milion-context/sessions/<directory name>-<hash of its path>/<session-id>/` ([ADR 0004](../adr/0004-one-folder-per-session.md)):

| Item | Content |
|---|---|
| `state.json` | Version, SHA-256 digest and everything needed to continue. Its rename is the commit point of a save |
| `meta.json` | IDs, harness (only for pi), project, directory, times, model, label, and the history fingerprint that fork matching reads |
| `exports/` | Files written by `decompress`, `acp_retrieve` and `acp_read_original_image` |
| `agents/<agent-id>/` | The same for one subagent |

- State is loaded for each request. Overlapping requests of a session share one live copy; a deletion or failed save retires it.
- **Saving** is synchronous, when a request is sent and before a compress is reported. The committed bytes are compared first: a file changed or
  removed by someone else stops the request and is left as it is.
- **A new session ID** inherits from the saved session with the longest matching history: its whole history begins this one, or it breaks off only in
  its last 20 %. A subagent looks only at its parent session. The parent's folder is never written.
- pi's sessions differ in forks, branches and compaction: [pi.md](pi.md).
- **After `/compact`** the first request starts with Claude Code's summary; blocks that are not fully present are dropped with their originals. A
  `compaction` request that still carries the old history drops nothing. The boundary replaces the live state object, so an older request that is still running keeps its own view
  and can neither change nor save the new one; its `compress` fails. A history that is only shorter (rewind, retry) drops nothing either.

### Listing, deleting and expiry

- **Last use** is the latest of a session and its subagents. Every conversation request counts: unchanged state still updates `meta.json`, at most once a minute. A folder without readable
  metadata is shown as damaged and counts by its newest file.
- **The label** is the first user message with real text, without what Claude Code adds, at most 80 characters (`sessionLabel` in `src/claude-code.ts`). The first request that yields one sets it, side replies and compactions do not, and it is never replaced. It is never logged.
- `mc sessions` lists the sessions of this project with their harness, `--all` those of every project. `mc sessions delete <id>` takes a unique prefix over all projects and refuses a session used in the last hour
  without `--force`.
- **A delete** renames the folder to a random name in `.trash` beside `sessions/`, in one step, then removes it; the next delete or expiry finishes an interrupted removal. Links are never followed.
- The next request of a deleted session succeeds: uncompressed, or like any fork if a surviving session shares its history.
- **Expiry** (`sessionExpiryDays`) runs in every `mc serve` at start and daily, reads the setting each time, and skips sessions with a request in progress. A broken global config skips the run with a warning.

## Invariants

- System, tools and unknown body fields are the same in every round of a request.
- Tool-use IDs, thinking signatures and the `message_delta` fields (`safeguard_results` sits in its `delta`) pass unchanged.
- A request carries at most 4 cache marks, counting `system`, tools and blocks the converter passes through raw.
- After a failed compress the current fold is reused: folding again could mark a nudge as shown that is never sent.
- A round replays as call and result pairs, also when every call failed, and every request ends with a user message.
- The model never chooses where a file is written, and no existing file is overwritten.
- Nothing about a session is stored outside its folder: after a delete its full ID is nowhere in the data folder, logs included, except in text the user or a model wrote. Session and agent IDs are checked before they become a path.
- The filter keeps text when in doubt: losing part of an answer is worse than showing a stray tag.
- Our calls run only when the stop reason is `tool_use`: a reply cut off by a limit may hold half a call.
- A failure of our own code ends the request with a 409 `invalid_request_error` and `x-should-retry: false`, or a stream error event once
  the reply has started; it never goes on uncompressed.

## Traps

- **Claude Code retries a 400** about 12 times with features removed (2.1.354), even with `x-should-retry: false`. A 409 with that header is sent once.
- **Leaving the `for await` loop over a reply destroys it.** At `message_stop` the HTTP reply is still open, so returning there looked
  like an upstream failure and cut off Claude Code. The loop reads to the end. Local fake servers that end at once hide this.
- **The kernel's converter throws on a `tool_result` without `content`**, which the API allows; the host fills in an empty string.
- **The kernel never folds the first user message.** A fold that includes it reports success and leaves that text in place.
- **billion-context replays a failed round as assistant text**, which the API rejects as a prefill (400, seen on Sonnet and Opus). The replay test's fake model
  accepts anything, so a change to the loop needs a live check.
- **A system message is valid only after a user message and before a reply or the end.** Claude Code declares connector tools in one (`tool_addition`). When a fold
  breaks its position, the kernel makes it a user message without the tools, so `placeTools` in `marks.ts` moves it before the kernel converts the history.
- **Cache marks of different lifetimes have an order**: a 1-hour mark after a 5-minute one is a 400. Claude Code uses 1 hour for `main` and 5 minutes for
  `compaction`.
- **Message IDs come from the text and its occurrence number**, so a repeated "continue" gets an old ID. One shared ID proves nothing.
- **An empty text block is rejected upstream**, and the filter can empty one.
- **`safeguard_results` is keyed by tool-use ID**, so a joined-away round has none the harness could use.

## Tests

`tests/compress.test.ts` with a scripted fake model; `tests/requests.test.ts`, `tests/budget.test.ts`, `tests/marks.test.ts` and
`tests/receipts.test.ts` for the parts; `tests/tools.test.ts` for the other tools, markers and exports; `tests/filter.test.ts` for the text filter; `tests/sessions.test.ts` for the folders; `tests/session-commands.test.ts` for list, delete and expiry; `tests/large-results.test.ts` for large-result storage; `tests/images.test.ts` for images; `tests/replay.test.ts` against billion-context; `live compress in auto mode` and `live session across a proxy restart` in `tests/live.ts` with real Claude Code.
