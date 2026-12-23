# milion-context — Implementation Status

**Status:** genesis; milestone M0 is planned as P1. Full narrative: [history/spec_impl_detail.md](history/spec_impl_detail.md). Design: [SPEC.md](SPEC.md).

**Rules:** `/bookkeep` holds the record rules (plans, the 10-entry History, the detail file).

## History

**2026-12-24 · setup · impl-pi variant added**
- `/impl-pi` runs a plan with pi building and a separate pi session reviewing; the main thread orchestrates, checks,
  records and commits. `/impl` stays.
- Builder run and follow-up in the same session tested in a scratch repo: both correct, nothing committed by pi.

**2026-12-24 · init · Project started (genesis)**
- Spec tree, seven project skills and `CLAUDE.md` created from the user's brief and an interview; four ADRs recorded.
- A TypeScript skeleton with only `mc --version`: typecheck 0 errors, lint 0 findings, tests 2/2.

## Plans

### P1 — M0 Foundation

**Goal.** The vendored kernel, and a proxy that forwards Claude Code traffic unchanged through the upstream proxy.

**Scope.** Milestone M0 in [roadmap.md](roadmap.md), with its acceptance criteria. Out of scope: compression, engine
host, recording and the definition of "the same compression" (all M1); config files and `mc on` (M2).

**Decisions** (user, 2026-12-24)
- **Kernel build:** commit only the untouched upstream `kernel/` folder (source, tests, license). npm's `prepare` script
  compiles it with the repo's own TypeScript into the git-ignored `vendor/acp-kernel/dist`. No new packages. Code imports
  it through `package.json` `imports` (`#acp-kernel`, `#acp-kernel/wire`, `#acp-kernel/panel`, `#acp-kernel/persist`).
- **Port:** 17980 on 127.0.0.1 only. Taken: report it and exit non-zero, never move to another port.
- **Command:** `mc serve [--port n] [--upstream url] [--upstream-proxy url]`, foreground; upstream defaults to
  `https://api.anthropic.com`. No `--upstream-proxy`: connect directly and ignore `HTTP_PROXY`/`HTTPS_PROXY`.
- **Unchanged:** any method and path; request and response bodies byte for byte, still compressed, streamed as they
  arrive; status and headers kept, repeated ones included. Only `Host` and hop-by-hop headers (RFC 9110 § 7.6.1, plus
  those `Connection` names) change. A client that disconnects cancels the upstream request. No timeout, retry or size limit
  of our own. Upstream unreachable: 502 with an Anthropic-shaped error body that says why, without credentials.
- **Log:** one JSON line per request on stdout: time, method, path without query, request class, status, duration, bytes in
  and out. Never bodies, other header values or credentials.
- **HTTP:** `node:http` and `node:https`, the upstream proxy through `https.Agent`'s `proxyEnv` (Node 24.5 or later,
  stability 1.1, so it stays behind the upstream client). `fetch` is not used: it decompresses replies.

**Facts measured 2026-12-24** (scratch copy): the kernel compiles with TypeScript 6.0.3 once `paths` maps its self-imports
`acp-kernel` and `acp-kernel/*` to `src/`; its tests pass 1706/1706 in 5 s on plain Node with a `registerHooks` resolver that
retries a relative `.js` import as `.ts`. `proxyEnv` reached api.anthropic.com through the upstream proxy; a direct
connection got a 403.

**Steps**
1. Vendored kernel: `vendor/acp-kernel` from tag v0.1.219 with line endings kept (`.gitattributes`), its origin in
   `vendor/acp-kernel.json` (tag, commit, version, tree hash), `scripts/update-kernel.ts` (`--tag`, `--proxy`) that replaces the
   whole copy, the `prepare` build, `npm run test:kernel`, attribution links in `README.md`, a test that imports the four entry
   points · two-way · blocked by: none · verify: `npm ci && npm run typecheck && npm run test:kernel && npm test` exits 0,
   and after staging, `git ls-tree $(git write-tree) vendor/acp-kernel` shows tree `cc343a7df20a7f08ab8d61c8bbf141274cabe4d0`
2. Forwarding core: the upstream client and the proxy server as separate modules, tested against a local fake upstream and a
   recording CONNECT proxy (byte equality with gzip and binary bodies, SSE chunks arriving before the reply ends, repeated and
   unknown headers, error replies, cancel, 502, proxy used when set and unused when unset despite `HTTPS_PROXY`); ESLint
   import rules for the seams that exist (kernel, outbound connections) · two-way · blocked by: none · verify:
   `node --test tests/proxy.test.ts && npm run lint` exits 0, and a scratch `src/` file importing `#acp-kernel` or `node:https`
   makes `npm run lint` fail
3. `mc serve` with its options, the request log, the port-taken error and a clean stop on Ctrl+C · port one-way, rest two-way ·
   blocked by: 2 · verify: `node --test tests/serve.test.ts` exits 0, covering a taken port and a log free of a planted
   credential, query string and body text
4. Live acceptance: `npm run test:live`, not part of `npm test`, runs short `claude -p` sessions in a temporary project through
   `mc serve` on a free port, without the user's settings (`--setting-sources project`, `--settings` for the environment), so
   billion-context is not involved. It covers streaming, a tool call, a subagent and auto mode, and checks from the log that
   `main` and `subagent` requests came through with status 200 · two-way · blocked by: 1, 3 · verify: `npm run test:live`,
   `npm run typecheck`, `npm run lint`, `npm test` and `npm run test:kernel` all exit 0

**Done when.** M0's acceptance criteria hold, and the user has seen **Auto mode server** as `Enabled` in `/status` in one
interactive session through the proxy, before the merge into `main`.

**Open questions.** None for M0.

### Deferred

- **For the M1 grill:** how much of billion-context's request-level behavior outside the kernel counts as "the same" for
  success criterion 1 (`src/server/prepare-anthropic.ts` alone is 72 KB), and how to record requests for the replay test
  without credentials or private content in the repo.
- **Import billion-context's existing sessions.** Not asked for; its `index.db` is 1.2 GB. Old sessions would restart
  uncompressed when moved over.

## Lessons

Mistakes worth not repeating that no tool can check (added by `/retro`). Each: the rule, then **Why:** the incident.
