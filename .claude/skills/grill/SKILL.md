---
name: grill
description: Interview the user in rounds to settle a feature or design before any code, then write the result as a numbered plan in spec_impl.md, with glossary terms and ADRs recorded as decisions settle.
metadata:
  template: hg-init/grill
  template-version: 9
  credits: adapted from the grilling, domain-modeling, codebase-design and to-tickets skills of github.com/mattpocock/skills (MIT)
---

# grill

Close the gap between what the user means and what an agent would build. No code is written in this skill.

## 1. Read first

`memory/SPEC.md`, the topic files the idea touches, `GLOSSARY.md` and `adr/` in that tree if they exist,
and the Plans and Deferred sections of `spec_impl.md`. Facts are your job: look them up in the code and docs
(a read-only subagent for wide searches, if you have one), never ask the user for something you can find.

## 2. Grill in rounds

Map the idea as a **design tree**: each decision branches into the decisions that depend on it. The **frontier**
is every decision whose prerequisites are settled. Ask the whole frontier in one round, numbered, each with your
recommended answer, worded so "yes" accepts it:

```
**Q1 · <title>**: <question, options, the trade-off>
→ <recommended answer>
```

Wait for the answers, recompute the frontier, ask the next round. While grilling:

- **Terms.** A term that conflicts with `GLOSSARY.md`, or a fuzzy one ("the data", "the panel"): name the conflict
  and propose the canonical word. Once settled, write it into `GLOSSARY.md` right away ([formats.md](formats.md)).
- **Scenarios.** Probe boundaries with concrete edge cases.
- **Code check.** When the user states how something works, check the code; surface any contradiction.
- **Doors.** Label each decision **one-way** (public API, file format, published package, data migration,
  anything users or other repos depend on) or **two-way** (internal, easily reverted). One-way doors get the
  hardest questions.
- **Not a question: how the plan gets built.** Grilling settles what to build. Which implement skill or variant runs the plan,
  and who writes or reviews the code, is settled by `.hourglass/workflow.md` and the command the user types. Never ask about it,
  compare the options or recommend one, in a round or in the closing message.
- **Interfaces.** When a decision sets an interface, a dependency or a test seam, read [design.md](design.md): ask
  whether removing a layer would eliminate complexity or just move it into the callers, and for a one-way door
  compare two genuinely different interfaces before recommending one.
- **ADRs.** Offer one only for a choice in the code (architecture, dependencies, formats, interfaces) that is hard
  to reverse, surprising without context, and the result of a real trade-off. Process and documentation rules go
  in `/bookkeep` or `CLAUDE.md`, not in an ADR. Format in [formats.md](formats.md).
- **Prototype.** A question talking cannot settle (a state model whose edge cases
  nobody can hold in their head, a screen nobody can picture): offer `/prototype` instead of another round. Only its
  answer comes back into the plan, as a settled decision; the prototype itself stays on its own branch.

Done when the frontier is empty: every branch visited, nothing silently assumed. Then ask the user to confirm the
shared understanding.

## 3. Write the plan

Add it to `spec_impl.md` under `## Plans` as the next unused number (`P<n>`, never reused).
While `.hourglass/workflow.md` has `## Genesis`: a milestone is grilled when it is next; the vision
and the roadmap row's acceptance criteria are the starting facts, and the plan's last step's `verify:` runs them.
Set the roadmap row's status to `plan P<n>`.

```
### P<n> — <title>

**Goal.** … **Scope.** … Out of scope: …
**Steps**
1. <step> · <one-way | two-way> · blocked by: <steps, or none> · verify: <a command or check /impl can run as written>
**Done when.** <measurable criteria>
**Open questions.** …
```

Each `verify:` is what `/impl` runs as the step's fast check, unattended: an exact command (`node --test tests/config.test.ts`) or a check a reader can perform without asking ("`node src/cli.ts --version` exits 0"), never "works" or "tests pass".

Size each step to fit one fresh session. When the work spans sessions, make each step a vertical slice: a narrow
path through every layer it touches that can be verified on its own, with prefactoring first. A wide mechanical
change (a rename across the codebase) goes expand, migrate in batches, contract instead. The plan is the only
tracker: no ticket files or second backlog. For a newly created `GLOSSARY.md` or `adr/`: add its row to `SPEC.md`,
and for the glossary a line in `CLAUDE.md`'s Specs section: "Use the terms in `memory/GLOSSARY.md`."
Do not implement: the user reviews and commits the plan first, then runs `/impl P<n>`. Asked to commit the plan and
start it too, run the implement skill the user named, or `/impl` if they named none.
