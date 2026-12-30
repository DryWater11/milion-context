# milion-context — Tests

Part of the spec; index in [SPEC.md](SPEC.md).

## Inventory

| Suite | Count | Run with | Notes |
|---|---|---|---|
| CLI version and usage, `tests/cli.test.ts` | 2 | `npm test` | Node's built-in runner; no framework dependency |
| Kernel smoke test, `tests/kernel.test.ts` | 1 | `npm test` | Needs the built `dist/` |
| Forwarding, `tests/proxy.test.ts` | 18 | `npm test` | Local servers only |
| Folding for Codex, `tests/pi-compress.test.ts` | 102 | `npm test` | Through the proxy with a fake Codex server (`tests/pi-codex.ts`), and the engine directly |
| pi sessions, `tests/pi-sessions.test.ts` | 27 | `npm test` | Through the proxy with a fake Codex server; some with the installed pi, skipped without it |
| pi through the proxy, `tests/pi.test.ts` | 5 | `npm test` | The installed pi, temporary home, fake Codex server; skipped without pi |
| `mc serve`, `tests/serve.test.ts` | 10 | `npm test` | Real CLI process, local servers |
| Config, `tests/config.test.ts` | 13 | `npm test` | Temporary home; one test needs the right to create file links and is skipped without it |
| Proxy lifetime and logs, `tests/lifetime.test.ts` | 23 | `npm test` | Real background proxies, temporary home, free ports |
| `mc on` and `mc off`, `tests/connect.test.ts` | 41 | `npm test` | Real CLI, temporary home; one test needs the right to create file links |
| `mc on pi` and `mc off pi`, `tests/connect-pi.test.ts` | 29 | `npm test` | Real CLI, temporary home and agent directory; one test runs the installed pi |
| `mc status`, `tests/status.test.ts` | 41 | `npm test` | Real CLI, temporary home, real and fake proxies |
| Compression, `tests/compress.test.ts` | 24 | `npm test` | Scripted fake model |
| Other tools and text filter, `tests/tools.test.ts`, `filter` | 9, 13 | `npm test` | The engine directly |
| Request parts, `tests/requests.test.ts`, `budget`, `marks`, `receipts` | 11, 9, 9, 8 | `npm test` | The engine's modules |
| Cache arithmetic, `tests/cache.test.ts` | 4 | `npm test` | Invented replies and folds |
| `mc sessions` and expiry, `tests/session-commands.test.ts` | 19 | `npm test` | Real CLI beside a proxy, temporary home; searches the data folder for a deleted ID |
| Session folders, `tests/sessions.test.ts` | 40 | `npm test` | Through the proxy, in a temporary folder |
| Cuts in saved sessions, `tests/session-clips.test.ts` | 2 | `npm test` | Plain data, no files |
| Large-result storage, `tests/large-results.test.ts` | 13 | `npm test` | Through the proxy, switched on |
| Image shrinking, `tests/images.test.ts` | 10 | `npm test` | Through the proxy, switched on |
| Replay against billion-context, `tests/replay.test.ts` | 20 | `npm test` | Compares with recorded requests |
| The kernel's own tests, `vendor/acp-kernel/tests/` | 1706 | `npm run test:kernel` | About 5 s; not part of `npm test` |

The skills carry their own tests, which `npm test` does not run: `.claude/skills/bookkeep/test_audit.py` and
`.claude/skills/pi-review/scripts/pi-run.test.mjs`.

## Running one test

`node --test tests/cli.test.ts`, or by name: `node --test --test-name-pattern="version" tests/cli.test.ts`.

## Gated / slow suites

`npm run test:live` (`tests/live.ts`, about a minute): Sonnet sessions of the installed Claude Code: the daily path (`mc on`, start hook, project setting, `mc off`), streaming, a tool, a subagent, auto mode, a compression with its recorded cache use and token estimate, the web page during a session, and
one session across a proxy restart, `claude --resume` and a damaged state file. It
spends the user's quota, so it runs only when asked. Set `MC_LIVE_UPSTREAM_PROXY=http://127.0.0.1:10808` first; unset means direct.

In the daily path and web page tests Claude Code keeps the real home for its login; a `NODE_OPTIONS=--import` preload gives only our CLI and proxy a temporary one.

`npm run test:live-pi` (`tests/live-pi.ts`, about 4 minutes): the installed pi on GPT-6.3 Astra and GPT-6.2 Sol through our proxy: a fold, `search_context`, `decompress`, a restart of both processes, `--print` and `/compact`. It prints
the reasoning Codex removed, cached input and the error of our size estimates. It uses the login in the real pi agent directory in place (never copy `auth.json`: a token refreshed in a copy can end the user's login) and spends the user's quota, so it runs only when asked. A guard refuses every direct
connection to Codex, and the test checks that pi's settings file did not change. `MC_LIVE_UPSTREAM_PROXY`, `HTTPS_PROXY` or the user's config names the upstream proxy.

## Fixtures and golden files

`tests/fixtures/` holds a self-signed certificate and key for 127.0.0.1, test only. Recorded traffic contains private content and credentials: a fixture is written by hand or scrubbed, never
a raw capture.

`tests/fixtures/replay/` holds what billion-context 0.1.219 sends for the invented conversations in `tests/replay-cases.ts`. Never edit it by
hand: `node scripts/record-replay.ts` records it again (a few seconds, no network, needs billion-context 0.1.219 installed globally) and must
change nothing unless a case changed. Strings over 400 characters are shared through `strings.json`. An allowed difference
needs a row in [spec_differences.md](spec_differences.md) and a named entry in the test.

## Coverage gaps

1. Writing through a symbolic link (`mc config`, `mc on`) is not tested on the user's machine: Windows refuses to create file links there (`EPERM`).
2. The 10-second limit of `mc start` is not tested.
3. Under heavy load `the page lists agent activity and deletes only by full ID, with confirmation for recent use` in `tests/session-commands.test.ts` failed once (2026-12-26, five other test and Claude Code runs beside them); the full run after it passed. It got the project's folder name instead of its path. Cause not looked for.
