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
- **Sessions.** `GET /_mc/api/sessions` lists them through the reader that `mc sessions` uses (`src/sessions.ts`). It yields between sessions, agents and every 32 files. Unlike the command, the page skips what it cannot read.
- **Delete.** `DELETE /_mc/api/sessions/<id>` takes the full ID only. 409 `active` while a request of it runs, always; 409 `recent` if used in the last hour, unless `?confirm=1`; 404 if gone.
- `mc ui` starts the proxy if needed, prints the address and opens the browser (`BROWSER`, or the system's own). A proxy too old to have the page (no `ui` in `/_mc/status`) gets a message instead.

## Invariants

- `/_mc/status` and `/_mc/stop` stay closed to every web page, ours included.
- Everything that comes from a session, a config file or a log is put in as text, never as HTML. ESLint forbids `innerHTML` and its relatives, and the page's `Content-Security-Policy` allows only our own files.
- `src/ui/` imports nothing from outside itself and nothing from the network.

## Traps

- **A tab hidden and shown during a request** lost its refresh, because the pending request counted as one.
- **A detached browser must not keep the caller's directory** as its working directory: Windows would lock it.

- **Project roots are looked up without blocking.** A path on a disconnected share would stall every streamed reply. At most two lookups run at once, shared by all readers; a list waits 500 ms, then shows the folder's name.
- **Code that runs in the proxy must not write to the console**: `mc start` has closed its stderr. Use `warn`.

## Tests

`tests/ui-access.test.ts`: the access rules, against a proxy whose upstream must never be called. `tests/ui.test.ts`: the page in the installed Chrome or Edge, headless, through `tests/browser.ts`; skipped without one. Any console
error, failed request or policy violation fails the test. Browser time is virtual where a test needs a poll interval to pass. The browser that `mc ui` opens is only tested through `BROWSER`.
