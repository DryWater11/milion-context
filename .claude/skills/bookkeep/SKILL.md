---
name: bookkeep
description: Record and check milion-context's spec bookkeeping. Use when a step, fix or release is built and verified and must be recorded (close), when a new version starts (new-version), or to check the spec tree for broken links, unindexed files and history drift (audit).
metadata:
  template: hg-init/bookkeep
  template-version: 9
---

# bookkeep

The single source of the record rules for milion-context. `CLAUDE.md`, `spec_impl.md` and the history detail
files point here instead of repeating them.

Argument: the mode (`close`, `new-version`, `audit`), then for a project with several spec trees, which tree.
No mode given: `close` if the conversation just verified a step, otherwise `audit`.

## Spec trees

| Tree | Doc root (paths inside are relative to) | History layout | Plan prefix |
|---|---|---|---|
| memory/ | the repo root | single: history/spec_impl_detail.md | P<n> |

Audit command (run from the project root):

```
C:/Users/pyram/miniconda3/envs/based/python.exe -I .claude/skills/bookkeep/audit.py memory
```

## Rules

**Verification first.** Nothing is recorded in a spec tree until it has been built and tested, or verified some
other way. Record what actually shipped, with the numbers, never the plan. The code is the ground
truth for what exists. Where a spec disagrees, say so: correct a stale spec in the same change; if the code misses
the intended design, report it as a possible bug and let the user decide.

**Where things go.** Design and measured findings go in topic files (`spec_<topic>.md`). Status, plans and history
go in `spec_impl.md`. Terms go in `GLOSSARY.md`, hard-to-reverse choices in the code in `adr/` (see `/grill`). `SPEC.md`
is the index: one row per file, no detail of its own, never flattened or deleted. A split file keeps its old
§ numbers or IDs and the index says where each now lives. A file added, removed or renamed in the code updates
`spec_layout.md`. Before writing a new topic file, restructuring one, or editing `CLAUDE.md`, read `/hg-for-agents` if
it is installed; a routine History entry does not need it.

**Catalogues** (`memory/features/`, `memory/arch/`). What a user can rely on lives in a feature family file; how
the project does something every feature relies on lives in a mechanism topic file. Signatures stay in the code:
a catalogue holds the contract, the why, the traps and the tests, never a declaration the code carries, and no
version or step tags (those are history). A landing feature goes into its family's file, a changed mechanism into
its topic's file; a new family or topic gets a file in the shape its `INDEX.md` names and a row there, and when to
read it is said only in that row. A file past ~400 lines is a sign it holds two topics: split it, with a row each.
The audit checks `SPEC.md` links each catalogue's `INDEX.md` (naming the directory is not enough), every
catalogue file has a row, a `**Where.**` head and the INDEX's sections in order.

**Plans** (in `spec_impl.md` under `## Plans`)
- Numbered with the tree's prefix (`P<n>`). Numbers only increase and are never reused.
- Each states goal, scope (and out of scope), steps with a door label (one-way / two-way), done criteria, open questions.
- While a plan is in progress it keeps every step with its full text and number. A recorded step is marked in place:
  `**done YYYY-MM-DD**` after its number, and a last line `→ <headline result with numbers; open: <check> (<reason>)>`.
  Its record is its detail entry; it gets no History entry.
- Shipped (every step done): delete it and add one History entry for the whole plan. Dropped, also midway: delete it, one
  History entry marked `dropped` with the reason and the steps that did ship.
- `### Deferred` holds ideas with no plan yet, each with the evidence behind it.

**History summary** (in `spec_impl.md` under `## History`)
- Newest first, **at most 10 entries**; when an 11th lands, delete the oldest (the detail file keeps it).
- Each finished plan, post-step, supporting work, fix or release is one entry. A step of a plan never is.
- A bold lead line, `**YYYY-MM-DD · P<n> · title**` or `**P<n> — title** (YYYY-MM-DD)` (keep the tree's
  existing style; a release may use `**Release — vX.Y.Z (YYYY-MM-DD)**`), then 1–4 compact bullets: what
  changed, why, the headline result with numbers. Any other bold line under `## History` is an audit error.
- The title matches the detail heading's exactly (backticks, case and spacing aside).
- It holds only the current version's entries, plus at most the release entry that closed the previous version,
  which stays last until the cap pushes it out.

**Detail file** (`history/…`)
- Newest first, no retention limit, never deleted. It holds every History entry, in the same order and written with it,
  and one entry per plan step, written when the step is closed.
- Heading matches the summary: `## YYYY-MM-DD · P<n> · title` or `## P<n> — title (YYYY-MM-DD)`. A step's names the step:
  `P<n> step <k>`.
- A finished plan's own entry says what the plan delivered as a whole, the final results and what stayed open, and points
  to its steps' entries instead of repeating them.
- Each entry: **Summary**, **Changes** (files, modules, scripts, data), **Decisions** (and where they differ
  from the plan), **Results** (commands, test counts, metrics), **Issues and follow-ups**.
- Links inside a detail file are relative to `history/`. Fix them when copying text in from `spec_impl.md`.

**Gotchas.** Something that cost time to rediscover goes in `spec_build.md`'s Gotchas with the exact error text.

**Git.** Outside `/impl`: don't commit before the user has reviewed the change. `/impl` follows its own Policy.

## close

After a step has been verified (`/build-gate` passed, or the stated verification ran; when called by `/impl`, a
check that could not run may be left **open**: the step's results name it as `open: <check> (<reason>)`):

1. Write the detail entry first, from the conversation and the diff: every section filled, numbers copied from
   the actual output.
2. **A plan step, with other steps not done yet:** mark it done in the plan (Rules, Plans) and go on to 4. The History
   summary does not change.
3. **The plan's last step, or work outside a plan:** for a plan, write the plan's own detail entry above its steps' entries
   and delete the plan. Then write the summary entry on top of `## History`. Trim to 10.
4. List the files the change touches (`spec_layout.md` for any added/removed file; the feature family file for a
   changed contract, the mechanism topic file for a changed mechanism) and update them, keeping each catalogue's
   shape. Update `SPEC.md` rows for any file added to the tree.
5. Ask the user whether the change log gets a line, and propose it. When called by `/impl`, do not ask: put the
   proposed line in `/impl`'s review note.
6. Run the audit. Done when it reports 0 errors.
7. **Genesis only** (`.hourglass/workflow.md` has a `## Genesis` section): when the entry ships a milestone, set
   its roadmap status to `shipped: History <date> "<entry title>"` (a pointer, never a list of what was delivered).
   If it is the start-point milestone, offer graduation to the user; never graduate silently. Graduation: the
   roadmap's open milestones move to `### Deferred` with their acceptance criteria; the vision is distilled into
   `CLAUDE.md` "What this is", `SPEC.md`'s overview (success criteria, each with where it is now checked),
   `spec_nogoal.md` (non-goals), `spec_principles.md` (principles, if any) and one ADR per decision it argues (format:
   `adr/0000-template.md`);
   `vision.md` and `roadmap.md` are deleted with their `SPEC.md` rows; the `## Genesis` section is removed. The
   History entry for the step names the graduation. `doctor` then reports no genesis file left.

## new-version

A patch cycle on the same major.minor starts no new file: the release entry goes on top of the current
file and the summary is not cleared.

1. Create the new detail file `history/spec_impl_details_v{X_Y}.md` with the header of the previous one.
2. Copy into the previous version's detail file, verbatim, any summary entry it does not hold (fix its links).
3. Repoint `spec_impl.md`'s header and the `SPEC.md` row; the previous file stays listed as an archive.
4. Clear the History summary, keeping only the release entry that closed the previous version.
5. Run the audit. Done when it reports 0 errors.

## audit

Run the audit command. Report every error with its `file:line`, and propose a fix for each. The one allowed
warning is "entry lives in previous file" (the release entry that closed the previous version, last in the
summary); a second carried-over entry, one that is not last or not a release, or one found in any older file is
an error. After changing `audit.py`, run its fixtures: `test_audit.py` next to it.
