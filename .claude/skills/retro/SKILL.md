---
name: retro
description: Retrospective on a coding session — find what made the agent slow or wrong and propose fixes to the environment, deterministic checks first.
metadata:
  template: hg-init/retro
  template-version: 5
  credits: adapted from the retro skill of github.com/mattpocock/skills (MIT)
---

# retro

A recurring agent mistake is a bug in the environment, not only in the model. Fix the environment.

Argument: which session (default: the current one). For a past session, read its transcript instead of
relying on memory: under `~/.claude/projects/` (Claude Code) or `~/.pi/agent/sessions/` (Pi), in the folder named
after the project's path.

## 1. Collect

Read the session and list every **incident**: a wrong edit, a rule broken, a long search for a fact, a failed
command retried, an expensive tool call, a correction from the user. For each, quote the evidence (the message or
the command and its output).

## 2. Classify each incident

Ask first, for every incident: **could a check have caught it?** A compiler warning, a test, a linter rule, a CI
step, an audit check. Only when the answer is no does it become a written rule. Then classify:

| Category | Ask |
|---|---|
| Navigation | Did finding a file or fact take long? Would a pointer in `SPEC.md`, a topic file, or `CLAUDE.md` have helped? |
| Automated check | Could a compiler flag, linter rule, test, CI job or hook have caught it? Read the existing checks first (`/build-gate`, `eslint.config.js`, `tsconfig.json`, `.claude/settings.json` hooks; there is no CI): an existing check that is unwired or broken is the finding. |
| Standard | Is it a judgement call no tool can check? Then it is a rule for review. |
| Steering files | Is a `CLAUDE.md` or memory rule ignored, stale, duplicated, or long enough to be skipped? |
| Information access | Was a log, output or machine the agent needed out of reach? |
| Tool economy | Was a call slow or token-heavy where a script or narrower command would do? |

## 3. Pick the fix, cheapest deterministic place first

1. A compiler flag, type, or test.
2. A linter rule or CI job (no CI yet).
3. A Claude Code hook in `.claude/settings.json` (blocks or warns on the tool call itself; Pi does not run it, so a rule for both agents goes in a git hook or 1–2).
4. A check in `/bookkeep audit` or `/build-gate`.
5. A rule in the project's own workflow skill where the work happens (`/impl`, `/grill`, `/bookkeep`): a caveat about how this project is built, reviewed or released belongs in the skill that does it, not in a spec file.
6. A line in `memory/spec_impl.md` **Lessons**, or a gotcha in `memory/spec_build.md` with the exact error text.
7. A memory note.

Go down the list only when the level above cannot express it, and say why. A fix that removes or shortens a
steering line counts as a win.

## 4. Report

Present the incidents ordered by cost (time lost or risk), each with its evidence, category and proposed fix at the
level chosen. Done when every incident has a fix or an explicit "accept, because …". Apply nothing until the user
picks which ones.
