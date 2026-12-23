# milion-context — Implementation Status

**Status:** genesis; milestone M0 is shipped; M1 is next and has no plan yet. Full narrative: [history/spec_impl_detail.md](history/spec_impl_detail.md). Design: [SPEC.md](SPEC.md).

**Rules:** `/bookkeep` holds the record rules (plans, the 10-entry History, the detail file).

## History

**2026-12-24 · P1 step 4 · Live acceptance, M0 complete**
- Real Claude Code sessions with streaming, a tool, a subagent and auto mode pass through `mc serve` (`npm run test:live`, 22 s).
- Auto mode's server-side review gets through: requested and answered in both `main` requests of a probe session.
- Tests 26/26, kernel tests 1706/1706, typecheck and lint clean. The user confirmed the interactive check.

**2026-12-24 · P1 step 3 · mc serve**
- `mc serve [--port] [--upstream] [--upstream-proxy]` runs the proxy on 127.0.0.1:17980, with one JSON line per request.
- A taken port exits 1; Ctrl+C exits within about a second, even with a stalled upstream proxy.
- Tests 26/26, kernel tests 1706/1706, typecheck and lint clean. A real Ctrl+C in a terminal is not tested.

**2026-12-24 · P1 step 2 · Forwarding core**
- `src/proxy.ts` and `src/upstream.ts` forward requests and replies unchanged, through the upstream proxy when set.
- Lint rules now hold the kernel and outbound seams.
- Tests 19/19, kernel tests 1706/1706, typecheck and lint clean. Trailers and 1xx replies other than 100 are not forwarded.

**2026-12-24 · P1 step 1 · Vendored kernel**
- billion-context's kernel 0.0.223 is copied unmodified into `vendor/acp-kernel` and compiled by `npm ci`;
  `scripts/update-kernel.ts` replaces it from a tag.
- Git tree hash equals upstream's; kernel tests 1706/1706, own tests 3/3, typecheck and lint clean.

**2026-12-24 · setup · impl-pi variant added**
- `/impl-pi` runs a plan with pi building and a separate pi session reviewing; the main thread orchestrates, checks,
  records and commits. `/impl` stays.
- Builder run and follow-up in the same session tested in a scratch repo: both correct, nothing committed by pi.

**2026-12-24 · init · Project started (genesis)**
- Spec tree, seven project skills and `CLAUDE.md` created from the user's brief and an interview; four ADRs recorded.
- A TypeScript skeleton with only `mc --version`: typecheck 0 errors, lint 0 findings, tests 2/2.

## Plans

### Deferred

- **For the M1 grill:** how much of billion-context's request-level behavior outside the kernel counts as "the same" for
  success criterion 1 (`src/server/prepare-anthropic.ts` alone is 72 KB), and how to record requests for the replay test
  without credentials or private content in the repo.
- **For the M2 grill:** a password in `--upstream-proxy` is visible in the process list; the config file should be the place for it.
- **Import billion-context's existing sessions.** Not asked for; its `index.db` is 1.2 GB. Old sessions would restart
  uncompressed when moved over.

## Lessons

Mistakes worth not repeating that no tool can check (added by `/retro`). Each: the rule, then **Why:** the incident.
