# milion-context — Design Specification (Master Index)

**Status:** [spec_impl.md](spec_impl.md) | **Language:** TypeScript, run directly by Node 24 | **Target:** Windows 11, local only

**Paths:** every file path in this spec and its sub-files is relative to the repo root unless stated otherwise.

## Overview

A local proxy between a coding agent and its model API. The model gets tools to compress and restore its own history;
the proxy applies them with billion-context's engine and sends the shortened history upstream. For one user, on the
Claude Code CLI and, for its Codex models, the pi CLI.

## Success criteria

What must stay true, and what checks it. "Live" is `npm run test:live`; commands in [spec_test.md](spec_test.md).

1. **Same compression.** For the same conversation and settings, the requests sent for Claude Code match billion-context 0.1.219, except for differences the user accepted
   ([spec_differences.md](spec_differences.md)). Checked by `tests/replay.test.ts`.
2. **Clean undo.** `mc on` then `mc off` leaves the settings file byte-identical, and only our keys are written. A file changed in between loses only our entries; a file that is not strict JSON is refused.
   Checked by `tests/connect.test.ts` and live.
3. **Auto mode is untouched.** Auxiliary requests are forwarded unchanged, and the server-side safety review passes through on conversations. Checked by `tests/compress.test.ts` and live. That `/status` shows
   **Auto mode server** as `Enabled` is not confirmed yet (Deferred in [spec_impl.md](spec_impl.md)).
4. **Scoped config.** A project value overrides the global one key by key, per model where set, and `mc config` prints each effective value with its file. Checked by `tests/config.test.ts`.
5. **Findable, deletable sessions.** A session's data is one folder; deleting it removes every trace of the session ID, and unused sessions expire. Checked by `tests/session-commands.test.ts`.
6. **Own upstream proxy.** All upstream traffic goes through the configured proxy, and none does when it is unset. Checked by `tests/proxy.test.ts`.

## Sub-documents

| File | Contents |
|---|---|
| [spec_nogoal.md](spec_nogoal.md) | What this project deliberately does not do, with the reasons. Read before proposing a feature |
| [arch/INDEX.md](arch/INDEX.md) | Mechanism catalogue, one file per mechanism, and the layers: design, invariants, traps, tests. Read its row before changing how the project does something every feature relies on |
| [spec_differences.md](spec_differences.md) | What "the same compression" means, and every accepted difference from billion-context |
| [spec_layout.md](spec_layout.md) | Every source file with its role: an index into the code |
| [spec_build.md](spec_build.md) | Environment, dependencies and their pins, every command, gotchas |
| [spec_test.md](spec_test.md) | Test inventory, how to run one test, gaps |
| [spec_impl.md](spec_impl.md) | Status, plans, and a summary of the 10 newest history entries |
| [history/spec_impl_detail.md](history/spec_impl_detail.md) | Full history, never trimmed |
| [GLOSSARY.md](GLOSSARY.md) | Project terms, one word per concept |
| [adr/](adr/) | Decision records for hard-to-reverse choices, NNNN-slug.md |
