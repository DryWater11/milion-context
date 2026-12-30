---
name: pi-review
description: "Sub-skill of /impl: have the pi coding agent review a diff of milion-context, read-only, as an independent second opinion. Use for a step's review rounds in /impl, or when the user asks for a pi review of changes."
metadata:
  source: hg-init misc/pi-agent (review half)
---

# pi-review

Pi does not see this conversation. Give it the exact scope and the criteria. Its report is evidence to check, not a
result to relay.

## Run

From the project root, in the background, or in the foreground with your command tool's timeout at 10 minutes or more
(a review can take minutes):

```
node .claude/skills/pi-review/scripts/pi-run.mjs --mode review --model openai-codex/gpt-6.3-astra --proxy http://127.0.0.1:10808 --path . --path ":(exclude)package-lock.json" --path ":(exclude)vendor" --task-file <criteria file> --context <spec file>
```

- **Model and proxy** are this project's choice (`.hourglass/workflow.md` § Policy `impl.review`): always pass both.
  Pi's own default model is not available on this machine.
- **Scope.** Without `--range`, pi gets the working-tree diff against `HEAD` plus the untracked files, which is a
  step's diff in `/impl` before its commit. For committed work add `--range A..B`.
- **`vendor/` is excluded** because it is an unmodified upstream copy. In a step that updates it, check the copy with
  its script, not with a review.
- **Criteria file:** written to the session's scratch directory, never the checkout. It holds the plan step with its
  `verify:` line, what matters for this step, and in later rounds the findings already rejected with the reason.
  Paths in `--task-file` and `--context` resolve from the repo root; use absolute paths for files outside it.
- **Context:** attach the spec files the step names. Never attach captured traffic, session data, credentials or
  anything from `~/.claude` or `~/.pi`: everything attached goes to the model's provider.

Each run is a fresh session, so a round never inherits the previous one's view. Pi gets only its `read`, `grep`,
`find` and `ls` tools, with extensions and MCP off. That is a tool restriction, not a sandbox.

**No reply.** Sometimes the model never answers Pi's first request. The launcher stops Pi after 2 minutes without a
reply (`--start-timeout`) and starts it again under a new session ID, three attempts in all. It also stops a run at
`--timeout` (30 minutes for a review, 120 to implement). Exit 124 means a timeout stopped it.

## Use the report

1. The launcher prints the report and the path of its artifacts (`prompt.md`, `scope.patch`, `output.md`,
   `stderr.log`). A non-zero exit or an empty report means the review **did not run**: say so, never count it as clean.
2. Check every finding against the code. Fix the confirmed ones; record the rejected ones with the reason.
3. Label what stays uncertain.

`--help` lists every option. The script is hg-init's `pi-agent` launcher plus the watchdog; after changing it run
`node --test .claude/skills/pi-review/scripts/pi-run.test.mjs`.
