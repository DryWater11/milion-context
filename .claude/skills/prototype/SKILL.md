---
name: prototype
description: "Sub-skill of /grill: build a throwaway prototype of milion-context to answer a design question that talking cannot settle — does this logic or state model feel right, or what should this screen look like. Use when /grill reaches such a question, or when the user asks for a prototype."
metadata:
  template: hg-init/prototype
  template-version: 2
  credits: adapted from the prototype skill of github.com/mattpocock/skills (MIT; see LICENSE)
---

<!-- Adapted from mattpocock/skills@61703f8 (skills/engineering/prototype), MIT; see LICENSE. LOGIC.md and UI.md are verbatim. -->

# prototype

A prototype is **throwaway code that answers a question**. The question decides the shape. `/grill` calls this
when a question goes round in circles: a state machine whose edge cases nobody can hold in their head, a screen
nobody can picture until they see three versions. Stop grilling, build it, look at it, answer in one line, and
grill on.

## Pick a branch

Identify which question is being answered, from the grilling so far, the surrounding code, or by asking the user:

- **"Does this logic / state model feel right?"** → read [LOGIC.md](LOGIC.md).
- **"What should this look like?"** → read [UI.md](UI.md).

The two branches produce very different artifacts, so getting this wrong wastes the whole prototype. If the
question is genuinely ambiguous, default to whichever branch better matches the surrounding code (a backend module →
logic; a page or component → UI) and state the assumption at the top of the prototype.

## In milion-context

- **UI stack:** not chosen yet; roadmap M3 (web UI) settles it. Until then a UI prototype is one self-contained HTML file with sample data.
- **Start a UI prototype with:** opening `prototypes/<name>.html?variant=A` in a browser. Update both lines when M3 picks a stack.
- **Protocol questions** (does Claude Code accept a proxy that does X?) are neither branch: write a small script in
  `prototypes/`, run a throwaway Claude Code session against it on a spare port, and record what was seen. Never point
  the user's real settings at it.
- **Logic demos** go in `prototypes/<name>.html` (gitignored) until captured.

## Rules that apply to both

1. **Throwaway from day one, and clearly marked as such.** Put the prototype next to where it will be used (the
   module or page it prototypes for) so context is obvious, but name it so a casual reader sees it is a prototype.
   For throwaway UI routes, follow the project's routing convention; do not invent a new top-level structure.
2. **Trivial to run.** A UI prototype starts with one command (above). A logic demo is a single HTML file the user
   double-clicks. Either way, no thinking required to start it.
3. **No persistence by default.** State lives in memory. Persistence is the thing a prototype checks, not something
   it depends on. If the question is about a database, use a scratch DB or a local file named "PROTOTYPE, wipe me".
4. **Skip the polish.** No tests, no error handling beyond what makes it run, no abstractions. Learn one thing fast.
5. **Surface the state.** After every action (logic) or on every variant switch (UI), show the full relevant state.
6. **The rest of the workflow does not apply.** No plan step, no `/impl`, no `/bookkeep close`, no History entry:
   a prototype is not shipped work.

## Capture it when done

A finished prototype leaves two things, and they go to different places:

1. **The answer** (the verdict and the question it settled) goes back into `/grill` as a settled decision: into the
   plan it is writing, and into an ADR or `GLOSSARY.md` if it qualifies there. Only decisions enter the plan; the
   plan's steps build the real thing from them. Validated logic (the pure module from [LOGIC.md](LOGIC.md)) may be
   named in a step as the starting point.
2. **The prototype** is the evidence, kept but never merged: commit it to a branch `prototype/<plan>-<name>` from
   `main`, then return to the branch you were on and leave nothing of it in the working tree.
   Name that branch where the answer was recorded ("prototype: branch `prototype/P12-swatches`"). Never push it
   unless the user asks.
