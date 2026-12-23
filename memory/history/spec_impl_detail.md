# milion-context — Implementation History (Detail)

The full record of every shipped or dropped entry in `../spec_impl.md`. Entries here are never deleted,
even after they drop out of the 10-entry summary there.

**Rules:** `/bookkeep` (same entries and order as `../spec_impl.md`; never deleted; sections Summary, Changes, Decisions, Results, Issues and follow-ups).

## Entries

## 2026-12-24 · setup · impl-pi variant added

- **Summary:** A variant of `/impl` for plans the user wants pi to build.
- **Changes:** `.claude/skills/impl-pi/SKILL.md`; its rows in `.hourglass/workflow.md`; one line in `CLAUDE.md`.
- **Decisions:** it refers to `/impl` for every shared rule instead of copying them, and uses the launcher in
  `.claude/skills/pi-review/scripts/`. Builder and reviewer both use `openai-codex/gpt-6.3-astra`, in separate sessions.
  If the builder cannot run, the run stops; the main thread does not take over.
- **Results:** in a scratch repo, one build and one follow-up in the same session exited 0 with the requested code,
  and `HEAD` did not move.
- **Issues and follow-ups:** not yet run on a real plan. One model in both roles can share a blind spot, so the
  orchestrator also reads each step's diff.

## 2026-12-24 · init · Project started (genesis)

- **Summary:** Project set up with hg-init from the user's brief `vision_user.md`, an interview, and a read-only look
  at the installed billion-context 0.1.219.
- **Changes:** `memory/`, `CLAUDE.md`, `.hourglass/workflow.md`, seven skills in `.claude/skills/`, `.gitignore`;
  the skeleton `package.json`, `tsconfig.json`, `eslint.config.js`, `src/cli.ts`, `tests/cli.test.ts`.
- **Decisions:** single-file history, since the project is unversioned. Traits `lint` and `prototype`. `/impl` works on
  a branch, the main thread builds, pi reviews, and it merges into `main` after approval. Start-point M2. Design
  decisions are in ADRs 0001–0004. The kernel is copied, not installed from npm: npm has 0.0.101, the installed
  billion-context 0.0.223. TypeScript stays at 6.0 because `typescript-eslint` does not accept 6.1 or later.
- **Results:** typecheck 0 errors; lint 0 findings; tests 2/2, 0 failures.
- **Issues and follow-ups:** `npm ci` not run. Three unverified points for prototypes: compression tools inside the
  proxy with streaming and auto mode; whether `DISABLE_AUTO_COMPACT` is needed; whether a `SessionStart` hook finishes
  before the first model request.
