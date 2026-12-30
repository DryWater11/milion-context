# milion-context — Source Layout

Part of the spec; index in [SPEC.md](SPEC.md). One line per source file. Update it when a file is added, removed or
renamed.

## `src/`

| File | What it does | Main items | Spec |
|---|---|---|---|
| `src/cli.ts` | The `mc` command: `--version`, `on`, `off`, `status`, `ui`, `sessions`, `config`, `start`, `stop`, and `serve` with its options, request log and stop | `serve`, `configure` | [forwarding.md](arch/forwarding.md) |
| `src/proxy.ts` | The proxy server: streams requests and replies, cancels, answers 502, reports each request once | `createProxy`, `Completion` | [forwarding.md](arch/forwarding.md) |
| `src/claude-code.ts` | Reads Claude Code's requests: which are compressed, the session key, the session's label | `route`, `uncompressible`, `sessionLabel` | [claude-code.md](arch/claude-code.md) |
| `src/pi.ts` | Reads pi's Codex requests in the proxy: labels, body, summary or conversation | `labels`, `codexBody`, `piSession` | [pi.md](arch/pi.md) |
| `src/pi-extension.ts` | The helper extension inside pi: starts the proxy, sets the address, labels requests | default export | [pi.md](arch/pi.md) |
| `src/engine/host.ts` | The engine host: session state, folding, running our tools; the `Format` interface | `createEngine`, `Format` | [compression.md](arch/compression.md) |
| `src/engine/anthropic.ts` | The Anthropic format: conversion, prompt and tools in the request, cache marks, round records | `anthropic` | [compression.md](arch/compression.md) |
| `src/engine/responses.ts` | The Codex (OpenAI Responses) format: conversion, prompt and tools, rendering, round records | `responses` | [pi.md](arch/pi.md) |
| `src/engine/inject.ts` | The prompt, the tool list and the nudges, for any format | `prompt`, `ownTools`, `createNudge`, `isOwnTool` | [compression.md](arch/compression.md) |
| `src/engine/budget.ts` | The context size given to the kernel: reported usage or an estimate | `createBudget` | [compression.md](arch/compression.md) |
| `src/engine/cache.ts` | Cache use per reply, the split of misses and fold payback | `readUsage`, `cacheReport` | [web-ui.md](arch/web-ui.md) |
| `src/engine/marks.ts` | Keeps cache marks stable and within the limit of 4 | `createMarks` | [compression.md](arch/compression.md) |
| `src/engine/receipt.ts` | What the model reads after a `compress`; repeat history and breaker | `createReceipts` | [compression.md](arch/compression.md) |
| `src/engine/restore.ts` | `decompress`, search and image recovery from stored originals | `createArchive`, `capture` | [compression.md](arch/compression.md) |
| `src/engine/images.ts` | Image shrinking and reading originals | `prepareImages`, `readOriginal` | [compression.md](arch/compression.md) |
| `src/engine/status.ts` | The `acp_status` report | `status`, `createAnalysis` | [compression.md](arch/compression.md) |
| `src/engine/markers.ts` | Writes the visible `[ACP]` lines and removes them from later requests | `markers`, `strip` | [compression.md](arch/compression.md) |
| `src/engine/session.ts` | A session's state, to and from plain data | `newSession`, `snapshot`, `hydrate` | [compression.md](arch/compression.md) |
| `src/engine/adoption.ts` | Finds a fork's parent, copies its blocks, cleans up after `/compact` | `history`, `adopt`, `compact` | [compression.md](arch/compression.md) |
| `src/sessions.ts` | The session list for `mc sessions` and the page, delete and expiry | `listSessions`, `readSessions`, `deleteSession`, `scheduleExpiry` | [compression.md](arch/compression.md) |
| `src/store.ts` | The session folders and atomic writes; a request's working directory | `openStore`, `requestDirectory`, `atomic` | [compression.md](arch/compression.md) |
| `src/filter.ts` | Removes imitated tags and `[ACP]` lines from streamed text | `createFilter` | [compression.md](arch/compression.md) |
| `src/loop.ts` | Joins upstream rounds into one reply, streamed or not | `relayStream`, `relayMessage` | [compression.md](arch/compression.md) |
| `src/codex-loop.ts` | Joins Codex rounds into one streamed reply | `codexLoop` | [pi.md](arch/pi.md) |
| `src/config.ts` | The config files: read, validate, resolve per project and model, edit | `createConfig`, `UsageError` | [config.md](arch/config.md) |
| `src/settings.ts` | The settings and their defaults | `defaults`, `Settings` | [config.md](arch/config.md) |
| `src/connect.ts` | `mc on` and `mc off`: edits the settings of Claude Code or pi and keeps the record to undo it | `connect`, `connectionStatus`, `connectPi`, `piStatus` | [claude-code.md](arch/claude-code.md), [pi.md](arch/pi.md) |
| `src/pi-entries.ts` | Reads the entries of pi's settings: packages, extensions, patterns | `packages`, `exclusion`, `billion` | [pi.md](arch/pi.md) |
| `src/status.ts` | `mc status`: connection, proxy, config files, problems | `reportStatus` | [claude-code.md](arch/claude-code.md) |
| `src/lifetime.ts` | `mc start`, `mc stop` and `mc ui`; asks the running proxy who it is | `start`, `stop`, `status`, `openUI` | [lifetime.md](arch/lifetime.md) |
| `src/control.ts` | The control address `/_mc/` inside the proxy; serves the page and its data | `control`, `reserved`, `loadPage` | [lifetime.md](arch/lifetime.md) |
| `src/ui/index.html`, `src/ui/style.css`, `src/ui/icon.svg` | The page's frame and look | — | [web-ui.md](arch/web-ui.md) |
| `src/detail.ts`, `src/detail-worker.ts` | One session's data for the page, read in a worker thread | `detail` | [web-ui.md](arch/web-ui.md) |
| `src/engine/detail.ts` | Samples, folds, blocks and originals out of a saved state | `savedDetail` | [web-ui.md](arch/web-ui.md) |
| `src/engine/sent.ts` | The last body sent per session, in memory | `sentContexts` | [web-ui.md](arch/web-ui.md) |
| `src/ui/config.js` | The config view: scopes, model rules, save and reset | `config` | [web-ui.md](arch/web-ui.md) |
| `src/ui/logs.js` | The log view: filters, live lines, older pages | `logs` | [web-ui.md](arch/web-ui.md) |
| `src/ui/detail.js` | The session page | `detail` | [web-ui.md](arch/web-ui.md) |
| `src/ui/chart.js`, `src/ui/chart.css` | The context size chart | `chart` | [web-ui.md](arch/web-ui.md) |
| `src/ui/app.js` | Tabs, the proxy's state, refreshing, the Sessions view | `poll` | [web-ui.md](arch/web-ui.md) |
| `src/logs.ts` | The background proxy's daily log files: writing, and reading for the page | `createLogs`, `readLogs` | [lifetime.md](arch/lifetime.md) |
| `src/upstream.ts` | The upstream client, the only module with outbound connections | `createUpstream` | [forwarding.md](arch/forwarding.md) |

## `scripts/`

| File | What it does | Main items | Spec |
|---|---|---|---|
| `scripts/update-kernel.ts` | Replaces `vendor/acp-kernel` with the `kernel/` folder of a billion-context tag | `--tag`, `--proxy` | [spec_build.md](spec_build.md) |
| `scripts/record-replay.ts` | Records the installed billion-context 0.1.219 in a temporary home | — | [spec_test.md](spec_test.md) |
| `scripts/replay-isolation.ts` | Preloaded into that billion-context: blocks every connection except to the fake model | — | [spec_test.md](spec_test.md) |
| `scripts/kernel-resolver.ts` | Lets Node run the kernel's tests from source by trying `.ts` for a missing `.js` import | — | [spec_build.md](spec_build.md) |

## `vendor/`

| File | What it does | Main items | Spec |
|---|---|---|---|
| `vendor/acp-kernel/` | The kernel, an unmodified upstream copy; its `dist/` is built, not committed | — | [ADR 0001](adr/0001-unmodified-kernel-copy.md) |
| `vendor/acp-kernel.json` | Where the copy came from: tag, commit, version, git tree hash | `tree` | [spec_build.md](spec_build.md) |

## `tests/`

| File | What it does | Main items | Spec |
|---|---|---|---|
| `tests/cli.test.ts` | Runs `src/cli.ts` as a process and checks output and exit code | — | [spec_test.md](spec_test.md) |
| `tests/kernel.test.ts` | Imports the four kernel entry points as built and calls them | — | [spec_test.md](spec_test.md) |
| `tests/serve.test.ts` | Runs `mc serve` as a process: options, taken port, log content, upstream proxy, stopping | — | [forwarding.md](arch/forwarding.md) |
| `tests/config.test.ts` | Config files, precedence, project search, `mc config`, overlapping projects | — | [config.md](arch/config.md) |
| `tests/connect.test.ts` | `mc on` and `mc off` over settings files, failed writes, worktrees, the start hook | — | [claude-code.md](arch/claude-code.md) |
| `tests/connect-pi.test.ts` | `mc on pi` and `mc off pi`: settings, lock, every form of billion-context, the installed pi | — | [pi.md](arch/pi.md) |
| `tests/status.test.ts` | `mc status` over settings, records, config and proxy states | — | [claude-code.md](arch/claude-code.md) |
| `tests/lifetime.test.ts` | Start, stop, the control address and the logs, with real background proxies | — | [lifetime.md](arch/lifetime.md) |
| `tests/ui-access.test.ts` | Who may read the page and its data | — | [web-ui.md](arch/web-ui.md) |
| `tests/ui.test.ts` | The page in a real browser | — | [web-ui.md](arch/web-ui.md) |
| `tests/ui-detail.test.ts` | The session detail data, its worker queue and the sent context | — | [web-ui.md](arch/web-ui.md) |
| `tests/ui-fixture.ts` | An invented session with merged blocks and a subagent | `mergedSession` | [web-ui.md](arch/web-ui.md) |
| `tests/browser.ts` | Drives the installed Chrome or Edge | `withBrowser` | [web-ui.md](arch/web-ui.md) |
| `tests/proxy.test.ts` | Forwarding against local servers: bytes, headers, streaming, cancel, errors, upstream proxy | — | [forwarding.md](arch/forwarding.md) |
| `tests/compress.test.ts` | Folding and joined replies against a scripted fake model | — | [compression.md](arch/compression.md) |
| `tests/requests.test.ts` | Injected prompt, tools, nudges and preserved fields | — | [compression.md](arch/compression.md) |
| `tests/budget.test.ts` | Context size: usage, estimates, credit | — | [compression.md](arch/compression.md) |
| `tests/marks.test.ts` | Cache marks over several turns | — | [compression.md](arch/compression.md) |
| `tests/receipts.test.ts` | Compress receipts, repeats and the breaker | — | [compression.md](arch/compression.md) |
| `tests/tools.test.ts` | The other tools, markers and exports | — | [compression.md](arch/compression.md) |
| `tests/filter.test.ts` | The text filter, split at every position | — | [compression.md](arch/compression.md) |
| `tests/images.test.ts` | Image shrinking and `acp_read_original_image` | — | [compression.md](arch/compression.md) |
| `tests/large-results.test.ts` | Large-result storage and `acp_retrieve` | — | [compression.md](arch/compression.md) |
| `tests/session-commands.test.ts` | Session list, delete, expiry and the search for traces | — | [compression.md](arch/compression.md) |
| `tests/sessions.test.ts` | Session folders: restart, damage, deletion, forks, `/compact`, overlap | — | [compression.md](arch/compression.md) |
| `tests/session-clips.test.ts` | Which cuts of large results survive a reload | — | [compression.md](arch/compression.md) |
| `tests/pi-sessions.test.ts` | pi sessions: resume, forks, branches, compaction, harness | — | [pi.md](arch/pi.md) |
| `tests/pi-helper.ts`, `tests/pi-installed.ts` | Runs the installed pi with a temporary home and an invented login; the session tests that need it | `installedTests` | [pi.md](arch/pi.md) |
| `tests/temp.ts` | A temporary data folder per test | `tempRoot` | [spec_test.md](spec_test.md) |
| `tests/replay.test.ts` | Compares our requests with billion-context's recorded ones | `allowedDifferences` | [spec_test.md](spec_test.md) |
| `tests/replay-cases.ts` | The invented conversations | `cases` | [spec_test.md](spec_test.md) |
| `tests/replay-driver.ts` | Plays them as a harness against a proxy and a fake model; shared by the test and the recorder | `driver`, `normalize` | [spec_test.md](spec_test.md) |
| `tests/fixtures/replay/` | The recorded requests | — | [spec_test.md](spec_test.md) |
| `tests/live-pi.ts` | Live pi sessions on Codex: fold, search, decompress, restart, `--print`, `/compact`, and measurements; uses the user's login | — | [spec_test.md](spec_test.md) |
| `tests/live.ts` | Real Claude Code sessions through `mc serve`, and through `mc on` with the start hook, one of them watched in the page; uses the user's login | — | [spec_test.md](spec_test.md) |
| `tests/fixtures/test-only-*.pem` | Self-signed certificate and key for 127.0.0.1, used only by tests | — | [spec_test.md](spec_test.md) |

## Root configuration

| File | What it does | Main items | Spec |
|---|---|---|---|
| `package.json` | Scripts, the `mc` bin entry, dependency ranges | `typecheck`, `lint`, `test` | [spec_build.md](spec_build.md) |
| `tsconfig.json` | Strict type check without output; only syntax Node can strip | `erasableSyntaxOnly` | [spec_build.md](spec_build.md) |
| `src/ui/tsconfig.json` | Type check of the page through JSDoc | `checkJs` | [spec_build.md](spec_build.md) |
| `tsconfig.kernel.json` | Compiles the vendored kernel to its `dist/`, mapping its self-imports to source | `paths` | [spec_build.md](spec_build.md) |
| `eslint.config.js` | Lint rules; ignores `vendor/` and the skill scripts | `recommendedTypeChecked` | [spec_build.md](spec_build.md) |
