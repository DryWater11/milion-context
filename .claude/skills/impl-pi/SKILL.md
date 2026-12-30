---
name: impl-pi
description: "Variant of /impl: implement a committed plan of milion-context unattended, with one pi agent building each step and a separate pi agent reviewing it, while the main thread orchestrates, checks and records. Use when the user names a plan for pi to implement (/impl-pi P12), or comes back to approve or request changes after reviewing one (/impl-pi P12 finish, /impl-pi P12 with change requests)."
metadata:
  source: variant of impl, using hg-init misc/pi-agent
---

# impl-pi

Read [/impl](../impl/SKILL.md) first and follow all of it: the setup, the order per step, the stop reasons, the review
note, the notification, what happens after the user reviews, and its Policy. This file replaces only two things:
who implements, and who fixes. Where `/impl` says "fix", the builder fixes.

## Roles

| Role | Who | Does |
|---|---|---|
| Orchestrator | the main thread | Writes briefs, runs every check itself, judges findings, runs `/build-gate` and `/bookkeep close`, commits. Does not write the step's code |
| Builder | pi, `--mode implement`, one session per step | Writes the code and tests of the step, and every fix to them |
| Reviewer | pi through `/pi-review`, a fresh session per round | Reads the diff. Never shares the builder's session |

Builder and reviewer use the same model, so they can share a blind spot: read the step's whole diff yourself too.

## Implement (step 1 of `/impl`)

1. Check that `git status` is clean, and note `git rev-parse HEAD`.
2. Write the brief to the session's scratch directory. Pi does not see this conversation, so it holds: the goal; the
   plan step and its `verify:` line, verbatim; what is out of scope; the decisions already made; the commands
   `npm run typecheck`, `npm run lint` and `npm test`; and these limits: don't commit, push or switch branches, don't
   edit `memory/`, `.claude/`, `.hourglass/` or `vendor/` (unless the step is about `vendor/`), don't stop processes
   it did not start, and don't touch port 18789, `~/.claude` or `~/.pi`.
3. Run the builder from the project root, in the background (a step can outlast a 10-minute limit). If your agent
   cannot run commands in the background, run it in the foreground with your command tool's timeout above `--timeout`:
   ```
   node .claude/skills/pi-review/scripts/pi-run.mjs --mode implement --model openai-codex/gpt-6.3-astra --proxy http://127.0.0.1:10808 --session-id <plan>-s<n> --task-file <brief> --context CLAUDE.md --context memory/spec_build.md --context <spec file the step names>
   ```
   Never run two builders at once, and don't edit the checkout while one runs.
4. When it ends, check what it did, not what it reports: `HEAD` and the branch have not moved, `git status` shows only
   files the step should touch, and you have read the diff, new files included. Anything outside the step goes back
   as a fix.

## Fixes (steps 2–4 of `/impl`)

Send the exact failing output, or the review findings you confirmed against the code, to the same builder session:

```
node .claude/skills/pi-review/scripts/pi-run.mjs --mode implement --model openai-codex/gpt-6.3-astra --proxy http://127.0.0.1:10808 --session-id <plan>-s<n> --follow-up --task-file <fix brief>
```

If the launcher printed `the session ID changed`, use the ID it gives from then on: a run that got no reply is restarted
under a new one (see [/pi-review](../pi-review/SKILL.md)), and the history is only in that session.

Then rerun the checks yourself. `/impl`'s limits on rounds count these follow-ups. For the user's change requests
days later, reuse the session if pi still has it; otherwise use a new session ID and a full brief.

The orchestrator writes the records: `memory/`, the review note and commit messages are never delegated.

## When pi cannot run

A non-zero exit, an empty report, or no change where one was due means the builder **did not finish**. Read
`stderr.log` in the artifact directory the launcher printed, look at any partial change, and retry once. After exit 124
with no reply (the launcher already tried three times), start a first run under a new session ID, but keep the ID for a
follow-up: its history is there. If it fails again, stop and wake the user as for a stop reason: don't build the step
yourself, and don't switch model or provider. When only the reviewer cannot run, do as `/impl`'s Review method says.

In the review note, add per step: the builder's session ID and the number of follow-ups.
