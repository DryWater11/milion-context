---
name: impl
description: Implement a committed plan of milion-context from start to finish without the user — every step implemented, checked, reviewed, gated, bookkept and recorded — then leave a review note. Use when the user names a plan to implement (/impl P12), or comes back to approve or request changes after reviewing one (/impl P12 finish, /impl P12 with change requests).
metadata:
  template: hg-init/impl
  template-version: 4
---

# impl

The user grilled the plan and committed it, then went away. Finish it so they come back to work that is done,
gated, recorded, and easy to review. Decide what you can; wake them only for the stop reasons below.

Argument: the plan (e.g. `P12`), then optionally `finish` or the user's change requests.
No plan named: ask which. A plan not committed yet: ask the user to commit it first.

## Before the first step

1. Read the plan in `memory/spec_impl.md`, the spec files it names, `CLAUDE.md`, and
   `memory/spec_build.md` (commands, environment, gotchas). Order the steps by their
   blocked-by edges (a step starts when every step it is blocked by is recorded).
   Steps the plan marks **done** are finished: go on from the first one that is not.
2. Set up the workspace (see Policy). Create the review note now (see Review note) and add to it as you go.

## Per step, in this order

1. **Implement** the step, by the implement method in Policy. Follow the spec; where code and spec disagree and the
   step does not say which wins, that is stop reason 2.
2. **Fast checks.** Run the step's `verify:` line exactly as written, plus the tests the change touches. Fix until
   they pass; still failing after **3 fix rounds** is stop reason 3. A check that cannot run here at all (needs
   hardware, a display, a missing tool) is marked **open**, like a gate check (see When sub-skills would ask).
3. **Review rounds**, by the review method in Policy, on the step's whole diff. Fix every finding you agree with;
   record each finding you reject, with the reason, in the review note. Repeat until a round finds nothing to fix.
   At most **3 rounds**: still finding things after the third is stop reason 3.
4. **`/build-gate` once**, on the final diff, after review is done. Not per round: on 2026-12-19 a project ran the
   gate 11 times in ~3 hours because it started while review findings were still open. A gate failure → fix →
   rerun the failed checks first, then the rest. Still failing after **2 fix rounds** is stop reason 3.
5. **`/bookkeep close`** for the step: a detail entry, and the step marked done in the plan. The plan gets its one
   History entry when its last step is closed.
6. **Record** the step as one reviewable unit (see Policy), then the next step.

## Stop reasons

Only these wake the user mid-run. Write the state into the review note, notify the user (see Notify), say what
you need, and stop.

1. A decision the plan did not settle that is a **one-way door** (hard to reverse: a public API, a file format, a
   data migration, deleting something).
2. The code contradicts the spec or plan, and fixing the code alone cannot resolve it.
3. Fast checks still failing after 3 fix rounds, review not converging after 3 rounds, or the gate still failing
   after 2 fix rounds.
4. Anything that would push beyond what Policy § Push allows, tag, publish, or touch a public remote or a public
   repo's history.

Everything else — a two-way-door choice, a name, a helper, a test shape — decide, write the decision and the
reason into the review note, and keep going.

## Never without the user

Commit to the integration branch, except as the Finish action in Policy. Push beyond Policy § Push, tag, publish. Edit the user-facing change log. Rewrite, reset or discard existing work. Waive a gate check.

## When sub-skills would ask

You are running unattended, so sub-skills do not stop to ask:

- `/build-gate` uses only the remote machines listed in Policy, without asking. A check that **cannot run**
  (machine unreachable, proxy down) is never waived by you: close the step with its gate marked **open** (which
  check, why) in the step's record and the review note, and continue. A sync that needs a push Policy does not
  allow makes those remote checks open. A check that runs and **fails** is not a gap:
  it goes through fix rounds and stop reason 3.
- `/bookkeep close` does not ask about the change log: put the proposed line in the review note. It is written only
  after the user approves it.

## Review note

`.hourglass/reviews/<YYYY-MM-DD>-<plan>.md` in the **main checkout**, the first entry of `git worktree list` (never
inside a worktree: the folder is gitignored and would vanish with it). For each step:

- the unit (the commit SHA in each repo touched, or the saved diff's path);
- the gate result line, and any check left **open** with its reason;
- every decision you made on your own, with the reason;
- review findings you rejected, and why;
- anything not run, and proposed change-log lines.

End with: what to review first, and what is still open. Then notify the user, and tell them in the session that the
run is done (or stopped) and where the note is.

## Notify

The user is away, so notify them when the run ends: every step is done, or a stop reason fired. Never per step. After the
review note is written and just before your final message, send one line both ways. Keep it under 200 characters, leading
with what they would act on:

- done: `P12 done: 5/5 steps, 1 gate check open. Ready to review.`
- stopped: `P12 stopped at step 3/5: needs a decision on the file format.`

1. **Desktop:** `C:/Users/pyram/miniconda3/envs/based/python.exe -I .claude/skills/impl/notify.py 'milion-context' '<line>'`.
   If it exits 1, give the reason in your final message.
2. **Phone:** the `PushNotification` tool (load it with ToolSearch if it is deferred). It reaches a phone only while Remote
   Control is connected. Its "Terminal notification sent" does not mean anything was shown: many terminals, Windows
   Terminal among them, show nothing, so it never replaces 1. No such tool, or "not sent": carry on.

## After the user reviews

The user re-invokes `/impl <plan>`, maybe days later. Start from the existing note `.hourglass/reviews/*-<plan>.md`
and the steps' detail entries: the plan itself is gone from `spec_impl.md` once its last step was closed.

- **With change requests:** each is a fix round through steps 2–6 above. Nothing is merged yet, so a fix **amends the
  step's own detail entry** (results, decisions, issues) instead of adding a new one; a fix that spans steps amends each.
  Where it changes what the plan's History entry says, or the step's done line in a plan still open, amend that too.
  Add the round to the review note.
- **`finish`** (approval): do the finish action in Policy, clean up the workspace, and delete the review note and
  any saved step diffs once the work is on the integration branch (with finish `user`: once the user says so).
- **An open gate check:** the user waives it (record the reason in the step's detail entry) or asks you to rerun it.

## Policy

Set when this skill was generated (`.hourglass/workflow.md` § Policy). Change both together.

**Workspace.** Create branch `hg/<plan>-<slug>` from `main` in this checkout. Stop first if the checkout has uncommitted changes.

**Unit.** One commit per step on the work branch, message `<plan> step <n>: <title>`, after `/bookkeep close` so the record travels with the code.

**Push.** never.

**Finish.** Fast-forward merge the work branch into `main` (rebase on it first if needed, rerunning the fast checks), then delete the branch.

**Implement method.** main thread: implement each step yourself.

**Review method.** `/pi-review`: the pi agent reviews the step's uncommitted diff against the plan step and the spec, read-only and with
no view of this session. Check every finding against the code before you act on it. If pi cannot run (not logged in,
proxy down, model gone), review the diff yourself, and mark the pi review **open** with the reason in the step's record
and the review note; never switch to another model or provider on your own.

**Remote machines.** none.
