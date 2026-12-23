# milion-context — Implementation Status

**Status:** genesis; milestone M0 is next. Full narrative: [history/spec_impl_detail.md](history/spec_impl_detail.md). Design: [SPEC.md](SPEC.md).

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

**Stub: run `/grill P1` before `/impl`.**

**Goal.** The vendored kernel, and a proxy that forwards Claude Code traffic unchanged through the upstream proxy.

**Scope.** Milestone M0 in [roadmap.md](roadmap.md), with its acceptance criteria. Out of scope: compression (M1) and
`mc on` (M2); until then a test session is pointed at the proxy by hand, in a throwaway project.

**Open questions.**
- How is the kernel copy built and type-checked, and is the built output committed?
- Which fixed port, and which HTTP server and client? Node's own `fetch` needs a way to use the upstream proxy.
- How are requests recorded for the replay test without storing credentials or private content in the repo?
- How much of billion-context's request-level behavior, outside the kernel, counts as "the same" for success criterion 1?
- Can an ESLint rule hold the seams in [arch/INDEX.md](arch/INDEX.md)?

### Deferred

- **Import billion-context's existing sessions.** Not asked for; its `index.db` is 1.2 GB. Old sessions would restart
  uncompressed when moved over.

## Lessons

Mistakes worth not repeating that no tool can check (added by `/retro`). Each: the rule, then **Why:** the incident.
