# Roadmap — milion-context

> **Temporary (genesis).** Milestones until the start-point milestone M2 ships; then `/bookkeep close` offers
> graduation: the milestones still open move to `spec_impl.md` `### Deferred` with their acceptance criteria, and
> this file is deleted.
>
> **Rules.** A row holds the milestone, its acceptance criteria and a pointer: the plan while it is worked on, then
> the History entry that shipped it. **Never write here what shipped**: that is the History entry's job. A milestone
> is grilled into a plan only when it is next.

Ordering principle: each milestone is useful on its own and can turn out wrong without taking the earlier ones down.

| Milestone | Goal | Acceptance criteria | Status |
|---|---|---|---|
| M0 | Foundation: the vendored kernel, the checks, and a proxy that forwards Claude Code traffic unchanged, through the upstream proxy | `npm run typecheck`, `npm run lint` and `npm test` pass; the vendored kernel's own tests pass; a live Claude Code session with streaming, tools, a subagent and auto mode works through the proxy | shipped: History 2026-12-24 "P1 step 4 · Live acceptance, M0 complete" |
| M1 | Compression in Claude Code: tools served inside the proxy, nudges, state saved per session | The replay test of success criterion 1 passes; in a live session the model compresses, decompresses and searches, and after `claude --resume` the compressed history is still in effect | shipped: History 2026-12-24 "P2 step 8 · Live acceptance, M1 complete" |
| M2 | Daily use, replacing billion-context: `mc on`, `mc off`, `mc status`, `mc config`, the start hook, scoped config, session list, delete and expiry | Success criteria 2, 4 and 5 pass as tests; the user works for a week without billion-context and without editing a settings file by hand | plan P3 |
| M3 | Web UI: session overview, session detail (blocks, summaries, what is in context), effective config per project with editing, logs | Each of the four views shows live data from a running proxy; a session can be deleted from the overview; a setting can be changed in the config view | shipped: History 2026-12-25 "P4 · Web UI, M3 complete" |
| M4 | pi, through the same proxy, for its Codex models | A live pi session on Codex compresses and restores history, and the folds are still in effect after the session is resumed | shipped: History 2026-12-26 "P5 · pi on Codex, M4 complete" |
