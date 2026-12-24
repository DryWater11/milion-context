# milion-context — Design Specification (Master Index)

**Status:** genesis, M0 and M1 shipped | **Language:** TypeScript, run directly by Node 24 | **Target:** Windows 11, local only

**Paths:** every file path in this spec and its sub-files is relative to the repo root unless stated otherwise.

## Overview

A local proxy between a coding agent and its model API. The model gets tools to compress and restore its own history;
the proxy applies them with billion-context's engine and sends the shortened history upstream. For one user, on the
Claude Code CLI first and pi later.

## Sub-documents

| File | Contents |
|---|---|
| [vision.md](vision.md) | **Temporary, until M2.** What this is and is not, success criteria, non-goals, what billion-context taught |
| [roadmap.md](roadmap.md) | **Temporary, until M2.** Milestones M0–M4 with acceptance criteria and status |
| [arch/INDEX.md](arch/INDEX.md) | Mechanism catalogue, one file per mechanism, and the layers: design, invariants, traps, tests. Read its row before changing how the project does something every feature relies on |
| [spec_differences.md](spec_differences.md) | What "the same compression" means, and every accepted difference from billion-context |
| [spec_layout.md](spec_layout.md) | Every source file with its role: an index into the code |
| [spec_build.md](spec_build.md) | Environment, dependencies and their pins, every command, gotchas |
| [spec_test.md](spec_test.md) | Test inventory, how to run one test, gaps |
| [spec_impl.md](spec_impl.md) | Status, plans, and a summary of the 10 newest history entries |
| [history/spec_impl_detail.md](history/spec_impl_detail.md) | Full history, never trimmed |
| [GLOSSARY.md](GLOSSARY.md) | Project terms, one word per concept |
| [adr/](adr/) | Decision records for hard-to-reverse choices, NNNN-slug.md |
