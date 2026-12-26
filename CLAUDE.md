# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

milion-context is a local proxy that keeps long coding-agent sessions small by letting the model compress its own
history. It is a personal replacement for billion-context: the same compression engine (`acp-kernel`), with wiring
its one user can understand and undo. It serves the Claude Code CLI and the pi CLI (its Codex models), and no other harness.

## Specs

The code is the ground truth. `memory/` holds the design and a quick reference to the state of the codebase.
Read `memory/SPEC.md` (the index) and the topic file it points to before you touch the related code. Where a spec
disagrees with the code, trust the code for what exists today and report the mismatch.

- Status and plans: `memory/spec_impl.md`
- Build, commands, environment, gotchas: `memory/spec_build.md`
- Use the terms in `memory/GLOSSARY.md`.

## Workflow

1. `/grill` an idea until the design is settled; the plan goes in `memory/spec_impl.md`, and the user commits it.
2. `/impl <plan>` builds, checks and records it step by step; the user reviews the result.
   `/impl-pi <plan>` does the same with pi agents building and reviewing.
3. `/bookkeep` closes work done outside `/impl`.

The other skills and the policy they follow: `.hourglass/workflow.md`.
