# milion-context — Implementation Status

**Status:** genesis closed on 2026-12-26: M0 to M4 are built, no plan is open. The trial week of M2 was not done; it is an observation under Deferred. Full narrative: [history/spec_impl_detail.md](history/spec_impl_detail.md). Design: [SPEC.md](SPEC.md).

**Rules:** `/bookkeep` holds the record rules (plans, the 10-entry History, the detail file).

## History

**2026-12-30 · Fix · Codex connections are reused**
- The proxy closed the connection after every pi reply, so each request paid for a new tunnel and TLS, usually about 1 s. It now reads the rest of the reply for up to 1 s and reuses the connection. pi does not wait for this.
- Successful Codex requests log `connection` (`reused`, `connectMs`). Tests 554/556, 0 failures, 2 skipped, typecheck and lint clean. Not yet run live.

**2026-12-29 · Fix · Lost replies no longer cut tool results**
- After a connection failure the size was only an estimate, often several times too high, and the kernel cut old tool results to their first and last 2,000 characters until the next fold. Now only a size the API reported can cut. Cuts in older saves are dropped when loaded.
- billion-context 0.1.219 has the same flaw in its code. Tests 552/554, 0 failures, 2 skipped, kernel tests 1706/1706, typecheck and lint clean. Not yet run in the live proxy.

**2026-12-29 · Fix · Codex retry estimates and upstream diagnostics**
- Retries use local token estimates instead of character bounds. Charts prefer reported input and label estimates. Codex network failures log phase, code, socket reuse and round duration.
- Tests 546/548 with 2 skipped, typecheck and lint clean. The source of the resets remains open.

**2026-12-26 · P3 · Daily use, M2 closed, end of genesis**
- `mc on`, `mc off`, `mc status`, `mc config`, `mc sessions` and the start hook are built, and the tests behind success criteria 2, 4 and 5 pass. Tests 544/546, 0 failures, 2 skipped, typecheck and lint clean.
- The user closed M2 without the trial week in its criteria. Claude Code and pi still use billion-context; the week is now an open-ended observation under Deferred.
- Graduation: the vision and the roadmap are deleted. Success criteria are in [SPEC.md](SPEC.md), non-goals in [spec_nogoal.md](spec_nogoal.md).

**2026-12-26 · P5 · pi on Codex, M4 complete**
- pi's Codex conversations are folded by the same proxy, engine and settings as Claude Code's. `mc on pi` and `mc off pi` connect and disconnect pi for all projects; `mc status` and the page show pi.
- Live on GPT-6.3 Astra and GPT-6.2 Sol: fold, search, restore, resume, `--print` and `/compact` work. The user connected their own pi, it worked, and they disconnected it again.
- The cost: after a fold Codex drops all encrypted reasoning from before it (2 of 2, 3 of 3 items).
- Tests 544/546, 0 failures, 2 skipped, kernel tests 1706/1706, typecheck and lint clean.

**2026-12-26 · Fix · Config tests that failed in full runs**
- A real network timer was cancelled through a mocked `clearTimeout` and fired later. The tests now close each connection after one request.
- With forced garbage collection the old file failed 3/3, the new one passed 5/5.

**2026-12-26 · Fix · Context size stays visible while a reply streams**
- Claude Code's status line fell to 0% during every reply, because the proxy reported 0 tokens at its start. It now reports the context size there.
- Checked with real Claude Code and a fake API: right during replies, and right after a fold. Tests 378/380, 0 failures, 2 skipped, kernel tests 1706/1706.

**2026-12-26 · Fix · Token estimates agree with the chart**
- "Tokens sent (estimated)" and the entry and block sizes were local counts, 1.6 to 1.7 times too low. They are now scaled by the ratio measured in each session.
- In a real session the estimate is 9% above what Claude reported; before it was 30% below. Tests 377/379, 0 failures, 2 skipped.

**2026-12-26 · Feature · Cache hit rate and fold payback on the session page**
- The session page shows how much input came from the cache, what caused the misses, and after how many requests each fold pays for itself. It covers requests sent from now on.
- Prices are ratios, not dollars. The cache read ratio depends on the model: folds take about twice as long to pay back on Opus 5.6 as on Opus 5.
- Checked with a real session: each of its 7 replies was recorded. Tests 377/379, 0 failures, 2 skipped, kernel tests 1706/1706, typecheck and lint clean.

**2026-12-26 · Fix · Tools declared mid-conversation survive a fold**
- A fold near the start of a session dropped the connector tools Claude Code declares in a system message. The message now moves to the next place the API accepts.
- Checked in a real session: 5 of 5 tool definitions stay through two folds (0 of 5 before). Tests 371/373, 0 failures, 2 skipped.

## Plans

(none)

### Deferred

- **Identify the cause of pi/Codex connection resets** (user, 2026-12-29). [Investigation](arch/pi.md#codex-connection-resets): 20 resets in 2,113 pi requests (0.95%), all on new connections just after TLS, before any reply. They no longer harm the context.
  After a restart with connection reuse, compare the reset rate of reused and new connections (`connection` and `network` in the log) with 0.95%. A reused connection that went stale would show as `reused: true` with a short `elapsedMs`.
  Which hop resets is unknown; sing-box logs with matching times would show it.

- **Observe daily use without billion-context** (user, moved here from P3 step 7 on 2026-12-26 17:48; no end date). M2 was closed without it, so replacing billion-context in daily work is not proven yet.
  To start: remove billion-context with its own command, then run `mc on` where wanted. `mc` is on the PATH and `upstreamProxy` is set.
  Confirmed when: the user works for a week without billion-context and without editing a settings file by hand, and `/status` in Claude Code shows **Auto mode server** as `Enabled`. That last check matters most from
  2027-02-16, when Claude Code's own fallback ends.
- **Our own delegate tools for pi** (user, 2026-12-26). Port a version of `acp_delegate`, `acp_delegate_wait` and `acp_delegate_cancel` into our helper extension, so that pi does not need `billion-context-pi-subagents`.
  Evidence: the user ran about 100 delegates in December, and removing billion-context removes its delegate tools. Version 0.1.1 of that package (MIT) works through our proxy without settings, because each delegate is its own
  pi process that loads our helper; its background mode is untried. See [arch/pi.md](arch/pi.md), Subagents.
- **Prompt experiment: fold everything finished when nudged** (user, 2026-12-26). Change the compression prompt so that a nudged model folds all the content it has finished with, then compare on Opus 5.6.
  Evidence, from billion-context's logs of 2026-11-02 to 2026-12-26: when nudged, Opus 5.6 saves about half of what it is offered (median, 48 folds), Opus 5.5 about all of it (139 folds). With the same limit (256K) and
  nudge interval (60K), a fold frees 28% of the context on 5.6 and 46% on 5.5. Suspected, not tested: 5.6 takes "do not compress mid-task" more literally. 42 of the 48 folds come from two long sessions, and the work differed.
  Folds are also more frequent on 5.6 (2.9 against 1.1 per 100 requests), but that comes from context growing about 3 times faster per request, which a prompt for folding does not change.
  Compare: saved against offered tokens per fold, context freed, and requests until the context is full again. The prompt text is in the kernel (`vendor/acp-kernel/src/packs.ts`, `surface-config.ts`), and changing it is
  a deliberate difference from billion-context, to be listed in [spec_differences.md](spec_differences.md).

## Lessons

Mistakes worth not repeating that no tool can check (added by `/retro`). Each: the rule, then **Why:** the incident.
