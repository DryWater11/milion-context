---
name: build-gate
description: "Sub-skill of /impl: build every target and run every test suite of milion-context on every machine and config before a step is recorded, and produce the results bullet for the step's record. Use when a step's code is finished, before /bookkeep close, or when asked to run the full build or test gate."
metadata:
  template: hg-init/build-gate
  template-version: 5
---

# build-gate

The proof a step works. A step is recorded (`/bookkeep close`) only after this gate passes, after the user
accepts a named gap, or, when called by `/impl`, with a check that cannot run marked **open** (below).

## Matrix

| Machine | How to reach it | Configs | Notes |
|---|---|---|---|
| Windows (local) | — | one | Node 24 runs the TypeScript directly, so there is no build output; the type check is the build |

Ask the user before starting any remote machine (ssh). A machine that is unreachable is reported as **not run**,
never skipped silently.

**When called by `/impl`** (the user is away): do not ask. Use only the remote machines `/impl`'s Policy lists. A
check that cannot run (machine unreachable, proxy down, host not listed) is reported **open** with the reason:
never waive it yourself; a waiver is the user's call. A sync that needs a push `/impl`'s Policy does not allow
makes those remote checks **open** too. A check that runs and fails is not a gap: report it as a failure.

## Steps

1. **Sync.** No remote machines. If `package-lock.json` changed, run `npm ci` first.
2. **Build every target**, every config, no target filter:
   ```
   npm run typecheck
   ```
   `tsc` has no warnings: every finding is an error. Done when it exits 0.
3. **Test**:
   ```
   npm test
   npm run test:kernel
   ```
   Record each suite's pass/fail counts as printed.
3a. **Lint** (local, once):
   ```
   npm run lint
   ```
   Done when each reports 0 findings at the configured rule set. A finding is fixed, or suppressed at its line with
   the reason next to it; the rule set is changed only with the user.
4. **Compare** the counts with the newest results in the detail file. A drop in the number of checks, or a new warning, is a
   finding to explain, not to ignore.

## Report

One bullet, ready for the step's record:

```
typecheck 0 errors; lint 0 findings; tests <passed>/<total>, 0 failures; kernel tests <passed>/<total>
```

Then a list of anything not run, with the reason. Failures stop here: hand over to debugging, do not record.
