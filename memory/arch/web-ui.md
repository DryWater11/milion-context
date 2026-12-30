# Web UI — the local page

Part of the spec; index in [SPEC.md](../SPEC.md).

**Where.** `src/ui/` (the page: plain ES modules, no build), `src/control.ts` (serves it and its data, and checks who asks), `openUI` in `src/lifetime.ts` (`mc ui`).

## Design

- The running proxy serves the page at `/_mc/ui`, its files from a fixed list at `/_mc/ui/<name>`, and its data at `/_mc/api/`. The files are read once at start, so an edited checkout never gives a running proxy half-new files.
- **Who may ask:**

| Address | Needs |
|---|---|
| all | exactly one `Host`: `127.0.0.1` or `localhost` with the proxy's port |
| page files | GET, `Sec-Fetch-Site` `none` or `same-origin` |
| data | `X-MC-Control: 1`, `Sec-Fetch-Site: same-origin`, and an `Origin`, if sent, that is ours |
| data, any method but GET | also our own `Origin` |

- The page is type-checked through JSDoc (`src/ui/tsconfig.json`).
- `poll` in `src/ui/app.js` refreshes a view every 3 s: never while the tab is hidden, at once when it is shown again, never two requests at a time. A view stops it when the user leaves.
- **Sessions.** `GET /_mc/api/sessions` lists them through the reader that `mc sessions` uses (`src/sessions.ts`). It yields between sessions, agents and every 32 files. Unlike the command, the page skips what it cannot read. Both show the harness.
- **Delete.** `DELETE /_mc/api/sessions/<id>` takes the full ID only. 409 `active` while a request of it runs, always; 409 `recent` if used in the last hour, unless `?confirm=1`; 404 if gone.
- **Session detail.** `GET /_mc/api/sessions/<id>[/<agent>]` gives the saved samples, folds and blocks; `?version=` with the last version gets 204 when nothing changed. `…/blocks/<block>/originals` gives a block's original messages as text, only on request.
- **Folds and blocks.** A saved fold names the blocks it touched (`blockIds`), because a rewrite keeps the block's creation time, and the request that made it (`sampleId`), because requests of one session can overlap. Folds from before that are matched by time.
- **Cache use.** `src/engine/cache.ts` turns each reply's usage into input, cached and price paid, saved with the session (last 1,200 replies; not `side_reply`, `compaction` or a foreign history, whose misses would look like a fold or an expired cache). The kernel's `buildCacheReport` splits the misses and prices each fold; the page shows the hit rate, folds paid back, and one fold's cost with its block.
  - Costs are in input tokens, never dollars. The cache write price is the average paid (1.25× for 5 minutes, 2× for an hour, from the reply); the read price depends on the model (`readPrice`: 0.1×, 0.05× or 0.025×) and must be checked when a new model comes out.
  - A fold's size is counted locally, so it is scaled by the measured ratio of real to local tokens (`budget.factor`).
  - Not shown: sessions and folds from before this was saved, and a fold no reply has used yet.
  - Known limit: in pi, replies sent while a fold sleeps still count towards its payback.
- **Sent context.** `src/engine/sent.ts` keeps the last body sent of the 20 most recently used sessions (an agent counts as one), in memory only. Every round replaces it, except those of `side_reply` and `compaction`. `GET …/sent/context` lists its entries, `…/sent/context/<index>?version=` gives one entry's text, or `gone` for an
  older version. Entries are made on the first read, in slices of 3 ms.
- **Estimated sizes.** The chart matches each sample to its first available reply by ID (before later rounds shrink the input). Without a matching report it labels the saved reading as estimated. Entries and blocks are counted locally, which is 1.6 to 1.7 times too low. The detail carries the session's measured ratio (`scale`, from `budget.factor`) and the page multiplies every local size by it. The ratio is 1 until two replies have been measured.
- **Config.** `GET /_mc/api/config?scope=&model=` gives a scope's settings with source and inherited value; `POST` saves or resets one. Scopes are the global file, the connected projects and those of saved sessions, named by a hash: the page never sends a path. A save names the `version` it saw: 409 with the current
  values if the file changed, 422 for a bad value, 503 with the scopes if this one could not be looked up or read in time; the page then keeps what it shows. `port` is not editable there, because connected projects have the old one in their settings.
- **Logs.** `GET /_mc/api/logs?session=&problems=&before=&after=` gives 100 lines, newest first, out of all kept days. A cursor is `<date>:<byte offset>`; files are read backwards in chunks. The filters run on the server. A session prefix links to its page only if exactly one saved session begins with it.
- `mc ui` starts the proxy if needed, prints the address and opens the browser (`BROWSER`, or the system's own). A proxy too old to have the page (no `ui` in `/_mc/status`) gets a message instead.

## Invariants

- `/_mc/status` and `/_mc/stop` stay closed to every web page, ours included.
- Everything that comes from a session, a config file or a log is put in as text, never as HTML. ESLint forbids `innerHTML` and its relatives, and the page's `Content-Security-Policy` allows only our own files.
- The sent context is never written to disk or logged, and base64 data is never kept in it. It goes with its session's folder: `drop` on delete and expiry, a check of the folder on every read and later round, and a sweep every 30 s.
- `src/ui/` imports nothing from outside itself and nothing from the network.

## Traps

- **A tab hidden and shown during a request** lost its refresh, because the pending request counted as one.
- **A detached browser must not keep the caller's directory** as its working directory: Windows would lock it.
- **Project roots are looked up without blocking.** A path on a disconnected share would stall every streamed reply. At most two lookups run at once, shared by all readers; a list waits 500 ms, then shows the folder's name.
- **State files are read in a worker thread, one at a time.** Parsing a 50 MB session in the proxy's thread would stall replies, and several at once could exhaust its memory. Even one block's originals load the whole state.
- **A merged block has no originals of its own**: `capture` sees only what was still visible at the fold. `savedDetail` collects them from the child blocks. A fixture with an invented archive hid this, so test merges through the engine.
- **A block summary cannot be recognised by its text.** `render` in `src/engine/anthropic.ts` notes which sent part belongs to which block. That code prepares what the model receives: after a change there, compare the bodies with the version before.

## Tests

`tests/ui-access.test.ts`: the access rules, against a proxy whose upstream must never be called. `tests/cache.test.ts`: the cache arithmetic. `tests/ui-detail.test.ts`: the detail data, the sent context against the body the fake model received, the worker queue, and a reply that streams while a 50 MB session opens. `tests/ui.test.ts`: the page in the installed Chrome or Edge, headless, through `tests/browser.ts`; skipped without one. Any console
error, failed request or policy violation fails the test. Browser time is virtual where a test needs a poll interval to pass. The browser that `mc ui` opens is only tested through `BROWSER`.
