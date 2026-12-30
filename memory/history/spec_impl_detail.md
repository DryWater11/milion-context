# milion-context — Implementation History (Detail)

The full record of every shipped or dropped entry in `../spec_impl.md`. Entries here are never deleted,
even after they drop out of the 10-entry summary there.

**Rules:** `/bookkeep` (every entry of `../spec_impl.md` in the same order, plus one per plan step; never deleted; sections Summary, Changes, Decisions, Results, Issues and follow-ups).

## Entries

## 2026-12-30 · Fix · Codex connections are reused

**Summary.** All 20 resets logged since the restart of 2026-12-29 hit new connections. The reason they were all new: leaving the stream iterator at the terminal event destroyed the socket. Evidence: [pi.md](../arch/pi.md#codex-connection-resets).

**Changes.** `src/loop.ts`: for Codex, `sse()` no longer destroys the reply when left; `drain()` reads the rest and closes it after 1 s. `src/proxy.ts` and `src/logs.ts`: `connection` on successful Codex requests. Two tests in `tests/pi-compress.test.ts`.

**Decisions.** No retry and no idle limit of our own: a stale connection would show in the log first. The Claude path is unchanged, because it reads each reply to its end.

**Results.** Both tests fail on the old code. `npm test`: 554 passed, 2 skipped, 0 failed. `npm run typecheck` and `npm run lint` clean. No live run.

**Issues and follow-ups.** When our own tool makes another round at once, that round can still open a new connection if the previous reply has not ended. Whether reuse lowers the reset rate is open, see Deferred.

## 2026-12-29 · Fix · Lost replies no longer cut tool results

**Summary.** A request without a reported size (connection failure, probably also a stopped reply) leaves an estimate. At 95% of `modelContextLimit` the kernel's `emergency-truncate` acts on it and keeps the cuts until the next fold. Found because the chart fell after resets without a fold; the chart was right. Evidence: [pi.md](../arch/pi.md#codex-connection-resets).

**Changes.** `src/engine/host.ts`: `fold()` keeps an estimate just below the kernel's threshold. `src/engine/session.ts`: saves carry `measuredCuts`; a save without it loses its cuts when loaded. `src/proxy.ts`: `network` also records `closed` and `connectMs`. Tests in `tests/compress.test.ts`, `tests/pi-compress.test.ts` and `tests/session-clips.test.ts`.

**Decisions.** The user approved the difference from billion-context. The fix is in the host, because the kernel copy stays unmodified. Cuts on a reported size stay. All cuts in older saves are dropped, because a save does not say what caused them.

**Results.** The three behavior tests for estimates and old saves failed before the fix and pass after it. `npm test`: 552 passed, 2 skipped, 0 failed. `npm run test:kernel`: 1706 passed. `npm run typecheck` and `npm run lint` clean. That billion-context 0.1.219 has the flaw comes from reading its installed code, not from a run.

**Issues and follow-ups.** A context that really is full right after a failure is sent whole. If the API rejects it, no size is reported and nothing is cut on the next try either; `/compact` or a fold helps. Loading an old save with cuts costs one cache miss. The running proxy needs a restart to get the fix. The cause of the resets is still open.

## 2026-12-29 · Fix · Codex retry estimates and upstream diagnostics

**Summary.** A failed send could put the character bound on the chart and into compression pressure. Across 97 saved pi sessions, 23 samples exceeded 256,000; no recorded input exceeded 177,626.

**Changes.** `src/engine/budget.ts` and `src/engine/host.ts` use a folded token estimate for unreported Codex sends. `src/engine/detail.ts` and `src/ui/chart.js` match the first reported input by sample ID and label unmatched readings. `src/proxy.ts` and `src/logs.ts` record Codex network failure details. Tests in `tests/pi-compress.test.ts` and `tests/ui-detail.test.ts`.

**Decisions.** Keep conservative bounds for sanity checks, not as a retry token count. Read historical replies without rewriting saves. No changes to connection reuse or retries.

**Results.** `npm test`: 546 passed, 2 skipped, 0 failed. `npm run typecheck` and `npm run lint` passed. Local reset tests distinguish waiting for headers from an interrupted stream.

**Issues and follow-ups.** 38 resets in 2,243 regular pi requests. Existing logs cannot identify which hop reset the connection. Check new network fields after proxy restart and further pi traffic; no live traffic generated for this change.

## 2026-12-26 · P3 · Daily use, M2 closed, end of genesis

- **Summary:** milion-context can be connected, configured, checked and disconnected with one tool, and starts by itself. The user closed M2 and the project's start phase (genesis) on 2026-12-26 17:48, without the trial week.
- **Changes:** the code is in the entries of P3 steps 1 to 6 below. Graduation: `memory/vision.md` and `memory/roadmap.md` deleted; new [spec_nogoal.md](../spec_nogoal.md); success criteria with their checks in [SPEC.md](../SPEC.md);
  `CLAUDE.md`, `.hourglass/workflow.md` (`## Genesis` removed), [spec_differences.md](../spec_differences.md), [INDEX.md](../arch/INDEX.md), [claude-code.md](../arch/claude-code.md) (three facts from the plan).
- **Decisions:** the user closed M2 although one of its criteria, a week without billion-context, is not met; step 7 became an open-ended observation under Deferred. No new ADR: every decision the vision argued is in ADRs 0001 to 0004.
  No principles file, because the vision had none.
- **Results:** milestones: M0 (P1), M1 (P2), M2 (P3, trial open), M3 (P4), M4 (P5). typecheck 0 errors; lint 0 findings; tests 544/546, 0 failures, 2 skipped. The live tests and the kernel's own tests were not run again; no code changed.
- **Issues and follow-ups:** when this was closed, `mc status` showed neither Claude Code nor pi connected, and Claude Code went through billion-context on port 18789. That `/status` shows **Auto mode server** as `Enabled` is unconfirmed, and
  whether `DISABLE_AUTO_COMPACT` is needed is still unverified.

## 2026-12-26 · P5 · pi on Codex, M4 complete

- **Summary:** pi's Codex conversations go through the same proxy as Claude Code's and are folded by the same engine. One command connects pi and one disconnects it.
- **Changes:** see the entries of steps 1 to 7 below; design and facts in [pi.md](../arch/pi.md), the choice of the proxy in [ADR 0005](../adr/0005-pi-through-the-proxy.md). Outside the plan: the config test fix below and the refusal of `billion-context-pi`.
- **Decisions:** the same compression means the same engine, prompt, tools, limits and nudges, not equal bytes. WebSocket is refused. Only pi's automatic compaction is cancelled. Different from the plan: `/compact` puts folds to sleep instead of dropping them, because `/tree` can return to before a compaction. No subagent tools were built; the user now wants our own (Deferred).
- **Results:** M4's acceptance criterion holds in the live test, on both models. Step 8, the switch: the user connected their own pi, reported that it works, and removed it again; `mc status` said `pi: no` when the plan was closed, and pi had billion-context back. The user closed the plan without the planned full day of use. typecheck 0 errors; lint 0 findings; tests 544/546, 0 failures, 2 skipped; kernel tests 1706/1706.
- **Issues and follow-ups:**
  - A fold costs the encrypted reasoning before it; the effect on answers is not measured.
  - Two assertions of the live test were made stricter after its last run and have not run live. It looks for three parts of the original, not every line.
  - A sleeping fold of plain text only could wake in a fork when all its texts were repeated word for word. Rated high by the reviewer and minor by us, not reproduced.
  - The payback estimate counts replies sent while a fold sleeps.
  - Accepted risk: when our proxy stops while pi is open, a program that takes its port gets pi's next request, Codex token included.
  - Older bug, not part of this plan, not fixed: a large tool result of Claude Code that contains an image is always sent in full, never as `[acp-stored]`. Two images in one tool result share one ref, so only the first original can be read back.

## 2026-12-26 · P5 step 7 · Live acceptance of pi on Codex

- **Summary:** pi folds, searches, restores and resumes on the real Codex through the proxy, on both models the user has.
- **Changes:** new `tests/live-pi.ts`; `tests/pi-helper.ts`, `package.json`; separate commit `84ddf91` for `src/pi-entries.ts` and its test; [pi.md](../arch/pi.md), [INDEX.md](../arch/INDEX.md), [spec_test.md](../spec_test.md), [spec_layout.md](../spec_layout.md), [spec_build.md](../spec_build.md), [spec_differences.md](../spec_differences.md).
- **Decisions:** the test uses pi's login in place and gives pi a guard as its network proxy, so a request that bypasses our proxy fails the test. `billion-context-pi`, a second compressor for pi, is refused like `billion-context`; `billion-context-pi-subagents` is not.
- **Results:** live run 6 passed in 226 s. A fold removed all encrypted reasoning before it (2 of 2, 3 of 3), a vanished nudge 1 of 2. Cached input fell once by about 9,600 tokens. Size estimates are in [pi.md](../arch/pi.md). typecheck 0 errors; lint 0 findings; tests 544/546, 0 failures, 2 skipped; kernel tests 1706/1706.
- **Issues and follow-ups:** live runs 1–4 failed, mostly because of the test; the causes of run 1 and of one part of run 3 were not isolated. After run 6 a review made two assertions stricter (a nudge anywhere in the history, every part of the original); they were checked offline, not live. pi says "Auto-compaction cancelled" each time it is over its own limit (50 times in the test, which forced it).

## 2026-12-26 · P5 step 6 · mc on pi

- **Summary:** `mc on pi` and `mc off pi` connect and disconnect pi for all projects, and `mc status` reports pi.
- **Changes:** `src/connect.ts`, `src/status.ts`, `src/cli.ts`, `tests/status.test.ts`; new `src/pi-entries.ts`, `tests/connect-pi.test.ts`; [pi.md](../arch/pi.md), [claude-code.md](../arch/claude-code.md), [INDEX.md](../arch/INDEX.md), [spec_layout.md](../spec_layout.md), [spec_test.md](../spec_test.md).
- **Decisions:** the entry is the full path of the helper extension. Personal settings are judged without the project's, because the connection is for all projects. When it is unclear whether billion-context is enabled, `mc on pi` refuses instead of copying pi's resolver.
- **Results:** the step's tests 108/109, 1 skipped. typecheck 0 errors; lint 0 findings; tests 542/544, 0 failures, 2 skipped; kernel tests 1706/1706.
- **Issues and follow-ups:** three review rounds found nine accepted defects, six of them ways to miss an enabled billion-context. The last two (a trailing space, a broken manifest list) were fixed after the review limit with the user's agreement and checked by reproduction, without a fourth round. Known limits are in [pi.md](../arch/pi.md). The user's pi settings were not touched.

## 2026-12-26 · Fix · Config tests that failed in full runs

- **Summary:** `tests/config.test.ts` no longer fails with `Cannot destructure property 'socket' of 'parser.deref(...)'`.
- **Changes:** `tests/config.test.ts`; [spec_test.md](../spec_test.md).
- **Cause:** Node's fetch starts a real four-second timer on an idle connection. Reusing the connection while a test mocks `setTimeout` cancels it through the mocked `clearTimeout`, which does nothing, so it fires after the parser was collected.
- **Decisions:** the three tests that mock the timer let the test proxy close each connection after one request. No assertion or limit changed.
- **Results:** with forced garbage collection the old file failed 3/3 and the new one passed 5/5 (builder's runs); three full runs in a row passed.

## 2026-12-26 · P5 step 5 · pi sessions

- **Summary:** pi's folds survive a restart, `/fork`, `/tree`, `/compact` and a model switch, pi's automatic compaction is off while our proxy handles the session, and session lists show the harness.
- **Changes:** `src/engine/` (`adoption.ts`, `budget.ts`, `host.ts`, `responses.ts`, `restore.ts`, `session.ts`), `src/pi-extension.ts`, `src/pi.ts`, `src/proxy.ts`, `src/sessions.ts`, `src/store.ts`, `src/upstream.ts`, `src/ui/`; new `tests/pi-sessions.test.ts`, `tests/pi-helper.ts`, `tests/pi-installed.ts`; [pi.md](../arch/pi.md), [compression.md](../arch/compression.md), [web-ui.md](../arch/web-ui.md), [INDEX.md](../arch/INDEX.md), [spec_layout.md](../spec_layout.md), [spec_test.md](../spec_test.md).
- **Decisions:** for pi, a compaction puts folds to sleep instead of deleting them, because `/tree` can return to before it. Tool calls and results are identified by content and call ID (approved by the user after content alone lost a new result). New label `x-mc-parent`; saved fields `harness` in `meta.json` and `reasoningIds` in `state.json`, both for pi only.
- **Results:** the step's tests 127/127. typecheck 0 errors; lint 0 findings; tests 512/514, 0 failures, 2 skipped; kernel tests 1706/1706.
- **Issues and follow-ups:** Three whole-diff review rounds and one of the call ID change; its last small fix (IDs of repeated text in hidden rounds) was checked without another round. Known limit: a sleeping fold of plain text only can wake in a fork when all its texts were repeated word for word. The first full run failed in `tests/config.test.ts` (known, under load); three runs of that file and the next full run passed. Not run live. pi shows "Auto-compaction cancelled" when we cancel; whether that repeats every turn is for step 7. The payback estimate counts replies sent while a fold sleeps.

## 2026-12-26 · P5 step 4 · Folding for Codex

- **Summary:** pi's Codex conversations are folded like Claude Code's: the model gets our tools, compresses its history, and pi sees one normal reply.
- **Changes:** new `src/engine/responses.ts`, `src/codex-loop.ts`, `tests/pi-compress.test.ts`, `tests/pi-codex.ts`; the helpers in `src/engine/`, `src/loop.ts`, `src/pi.ts`, `src/proxy.ts`, `src/store.ts`, `tests/pi.test.ts`, `tests/proxy.test.ts`; [pi.md](../arch/pi.md), [compression.md](../arch/compression.md), [INDEX.md](../arch/INDEX.md), [spec_layout.md](../spec_layout.md), [spec_test.md](../spec_test.md).
- **Decisions:** a changed item is built only from the kernel's view, never from its original (approved by the user after two defects that sent removed text). The round limit ends a reply as `completed`. Reasoning sizes are kept in memory, so the saved format is unchanged.
- **Results:** the step's tests 118/118. typecheck 0 errors; lint 0 findings; tests 479/481, 0 failures, 2 skipped; kernel tests 1706/1706.
- **Issues and follow-ups:** 13 review rounds. The last full round had one finding; the user then ended the rounds, and the review of that fix alone is clean. Not run live. Requests with encrypted reasoning do not calibrate the token estimates, so step 7 must measure how accurate per-message sizes are for pi. From GPT-6.2 on Codex may drop the reasoning after a fold; step 7 measures that too. Two images in one tool result share one ref, and only the first original can be read back (also for Claude Code). Found on the way, not fixed: Claude Code's large tool results that contain an image are never replaced by the `[acp-stored]` placeholder.

## 2026-12-26 · P5 step 3 · Splitting the format out of the engine host

- **Summary:** the engine host no longer knows the Anthropic format. Claude Code's requests are unchanged.
- **Changes:** new `src/engine/anthropic.ts`; `src/engine/host.ts`, `src/engine/inject.ts`, `src/engine/status.ts`; [compression.md](../arch/compression.md), [web-ui.md](../arch/web-ui.md), [spec_layout.md](../spec_layout.md).
- **Decisions:** one `Format` object per request, passed to `beginWith`; `begin` stays as the Anthropic shortcut, so no caller or test changed. Cache marks stay inside the Anthropic format.
- **Results:** the step's tests 111/111 with unchanged tests and fixtures. typecheck 0 errors; lint 0 findings; tests 385/387, 0 failures, 2 skipped; kernel tests 1706/1706.
- **Issues and follow-ups:** budget measurement, image preparation and the sent-context capture still read Anthropic messages; step 4 gives them a Codex equivalent. The review had no findings.

## 2026-12-26 · P5 step 2 · Forwarding Codex requests

- **Summary:** pi's Codex requests can go through the proxy with the helper extension. Nothing is folded yet.
- **Changes:** new `src/pi.ts`, `src/pi-extension.ts`, `tests/pi.test.ts`; `src/proxy.ts`, `src/upstream.ts`, `src/cli.ts`, `src/control.ts`, `src/lifetime.ts`, `tests/proxy.test.ts`; new [pi.md](../arch/pi.md); [INDEX.md](../arch/INDEX.md), [lifetime.md](../arch/lifetime.md), [forwarding.md](../arch/forwarding.md), [spec_layout.md](../spec_layout.md), [spec_test.md](../spec_test.md).
- **Decisions:** the labels are `x-mc-session` and `x-mc-cwd`. Only `/codex/responses` goes to Codex. A request without labels is refused. The Codex address is a `mc serve` option, not a setting. Until the proxy confirms pi support, the address is port 0, so a failed start never sends the token anywhere.
- **Results:** the installed pi 1.11.0 completes a turn with `read` against a fake Codex server. typecheck 0 errors; lint 0 findings; tests 385/387, 0 failures, 2 skipped; kernel tests 1706/1706.
- **Issues and follow-ups:** review found four ways for the Codex token to reach a wrong listener: an address set before the proxy was confirmed, an older proxy, `HTTP_PROXY` without `NO_PROXY`, and old addresses after `/reload`. All are fixed and tested. Rejected: the body is read into memory before the 128 MiB check, as for Claude Code. Not run live.

## 2026-12-26 · P5 step 1 · Live probe of pi and Codex

- **Summary:** A throwaway proxy between pi and Codex confirmed the two facts ADR 0005 depends on: Codex accepts hidden rounds, and pi falls back to HTTP when WebSocket is refused.
- **Changes:** the facts, now in [pi.md](../arch/pi.md). No code: the probe (a pi extension, a proxy, a fake Codex server and a runner) stayed in the session's scratch folder.
- **Decisions:** the proxy answers its own errors to pi with 409, as for Claude Code, and avoids texts that pi reads as retryable. A reply with one of our calls and one of pi's ends the loop. A hidden round's reasoning needs no removal.
- **Results:** pi 1.11.0, live on gpt-6.3-astra and gpt-6.2-sol. WebSocket refused with 426 or a closed socket: one attempt, then HTTP, nothing shown. A hidden round with 1 (astra) and 2 (sol) encrypted reasoning items: the next request, with those items and without the call, completed. Our call beside `read`: the next request completed. Summary requests carry our labels but no session header or cache key. Against the fake server, 400, 409, 422, 500 and 502 each gave one request and one message. `~/.pi` settings and models files unchanged. typecheck 0 errors; lint 0 findings; tests 379/381, 0 failures, 2 skipped; kernel tests 1706/1706.
- **Issues and follow-ups:** the first live run left the reasoning question open, because the model did not reason, and the probe wrongly sent a hidden round while pi's own call had no output. Both were fixed and rerun. Cache warming was read in the source only: no Codex model schedules it. The error cases ran only against the fake server.

## 2026-12-26 · Fix · Context size stays visible while a reply streams

- **Summary:** Claude Code's context size no longer falls to 0 while a reply streams (feedback 5 in `vision_user.md`).
- **Changes:** `src/loop.ts`, `tests/compress.test.ts`; [compression.md](../arch/compression.md), [spec_differences.md](../spec_differences.md), [spec_test.md](../spec_test.md). Built on `worktree-fix-tool-additions`. Outside the repository, the user's status line script now shows context tokens, cache hit rate and session quota.
- **Decisions:** the start carries the whole size as `input_tokens`. Passing on the real start counts was tried and is wrong: after a fold Claude Code kept the start's cache reads and showed 14% instead of 4%. The end's `input_tokens` is at least 1, because Claude Code ignores a 0 there. The status line script reads the hit rate of a running reply from the transcript, because Claude Code does not call the script after every reply.
- **Results:** real Claude Code against a fake API: 0%, 0%, 4% before; 8%, 10%, then 4% after a fold now. typecheck 0 errors; lint 0 findings; tests 378/380, 0 failures, 2 skipped; kernel tests 1706/1706; the live test `live compress in auto mode` passes.
- **Issues and follow-ups:** a reply stopped midway probably keeps the start's count, so Claude Code's own cost estimate for it can be too high. An earlier full run under heavy load had two failures, see the coverage gaps in [spec_test.md](../spec_test.md). The other live tests were not run.

## 2026-12-26 · Fix · Token estimates agree with the chart

- **Summary:** The token sizes on the session page now roughly agree with the chart (feedback 4 in `vision_user.md`).
- **Changes:** `src/engine/detail.ts`, `src/ui/detail.js`, `tests/ui.test.ts`, `tests/live.ts`; [web-ui.md](../arch/web-ui.md), [spec_test.md](../spec_test.md). Built on `worktree-fix-tool-additions`.
- **Decisions:** the page scales with `budget.factor`, which the session already measures and saves, so old sessions are corrected too. The parts are rounded first and then added, so the legend matches the total. What the model reads (`acp_status`, receipts) stays unscaled, as in billion-context.
- **Results:** cause: the chart shows Claude's reported tokens, the rest the kernel's `defaultCountTokens`. Measured ratios in four saved sessions: 1.60, 1.62, 1.63, 1.70. Real session: estimate 31,583, reported 29,028, unscaled 20,236; the live test now allows 15%. typecheck 0 errors; lint 0 findings; tests 377/379, 0 failures, 2 skipped; kernel tests 1706/1706; the live test `live compress in auto mode` passes.
- **Issues and follow-ups:** one ratio serves all kinds of content, so single entries can be further off than the total. Images count as their short placeholder. The ratio is 1 until two replies are measured. The other live tests were not run.

## 2026-12-26 · Feature · Cache hit rate and fold payback on the session page

- **Summary:** The session page shows the cache hit rate, the causes of misses and when folds pay back (feedback 3 in `vision_user.md`).
- **Changes:** new `src/engine/cache.ts`, `tests/cache.test.ts`; `src/loop.ts`, `src/engine/host.ts`, `src/engine/status.ts`, `src/engine/budget.ts`, `src/engine/detail.ts`, `src/ui/detail.js`, `src/ui/chart.js`, `src/ui/style.css`, `tests/ui-detail.test.ts`, `tests/ui.test.ts`, `tests/live.ts`; new `docs/how-it-works.md` (feedback 2); [web-ui.md](../arch/web-ui.md), `vision.md` (since deleted), [spec_differences.md](../spec_differences.md), [spec_layout.md](../spec_layout.md), [spec_test.md](../spec_test.md). Built on `worktree-fix-tool-additions`.
- **Decisions:** the kernel's `buildCacheReport` does the arithmetic. No dollar amounts, chart or table of all folds. Its default prices do not fit Claude: the write price comes from the replies, the read price from a small table of models (Anthropic's price list, 2026-12-26), output is 5×. Fold sizes are scaled to real tokens, because local counts are 1.6 to 1.7 times too low. A fold no reply has used counts as open; the kernel would call it paid back.
- **Results:** a real Claude Code session with one fold recorded all 7 of its replies with cache reads and one-hour cache writes. typecheck 0 errors; lint 0 findings; tests 377/379, 0 failures, 2 skipped; kernel tests 1706/1706; the live test `live compress in auto mode` passes. Screenshots checked at 1200 and 400 px.
- **Issues and follow-ups:** the other live tests were not run. Saved sessions have no cache data for past requests. If the cache expires within four requests after a fold and before a mostly cached reply, the kernel counts that miss as the fold's. The read price table needs a check for each new model. One of two full test runs on the finished code failed in `tests/config.test.ts`, which this change does not touch; see the last item of the coverage gaps in [spec_test.md](../spec_test.md).

## 2026-12-26 · Fix · Tools declared mid-conversation survive a fold

- **Summary:** After a fold near the start of a session the model lost the connector tools (Claude Docs, Context7). They now stay.
- **Changes:** `placeTools` in `src/engine/marks.ts`, called in `src/engine/host.ts`; `tests/requests.test.ts`; [compression.md](../arch/compression.md), [spec_differences.md](../spec_differences.md), [spec_test.md](../spec_test.md). Built on `worktree-fix-tool-additions`.
- **Decisions:** the message moves to the next valid place instead of being copied into `tools`, which would change the cached start of the request. Only messages that declare or remove tools move; plain system text still becomes a user message, as in billion-context. The kernel stays unchanged.
- **Results:** cause: Claude Code declares connector tools in a system message after the first prompt; a fold of the reply behind it put the summary there, and the kernel's `healIllegalSystemPositions` then removed the definitions. Seen in a real Claude Code session: 5 definitions before the fold, 0 after. With the fix all 5 stay through two folds, and every request got a 200. The model called a connector tool named in the prompt after the fold both with and without the fix, so that call proves nothing. The new test tries 39 fold ranges in 4 layouts. typecheck 0 errors; lint 0 findings; tests 371/373, 0 failures, 2 skipped; kernel tests 1706/1706; the live test `live compress in auto mode` passes.
- **Issues and follow-ups:** the real sessions ran from a temporary script, so no live test covers connector tools. The other live tests were not run.

## 2026-12-26 · Fix · Fold receipt names what stays visible

- **Summary:** A fold that leaves out a message it cannot fold now says so plainly, instead of "unrecoverable media" with billion-context issue numbers.
- **Changes:** `src/engine/receipt.ts` (`plainWarnings`), `src/engine/host.ts`, `tests/receipts.test.ts`; [spec_differences.md](../spec_differences.md), [spec_test.md](../spec_test.md).
- **Decisions:** the host rewords the warning and the kernel stays unmodified. The user approved the new wording for the visible line and for the model.
- **Results:** cause: Claude Code sends a system message with hook text and `tool_addition` blocks near the start of a session, and the kernel gives it the same warning as lost media. In 2 of 6 saved sessions the blocked message's hash matches that message; 2 more have one blocked message that was not identified. typecheck 0 errors; lint 0 findings; tests 371/373, 0 failures, 2 skipped; kernel tests 1706/1706.
- **Issues and follow-ups:** when a fold covers the assistant reply after such a system message, the kernel's `healIllegalSystemPositions` sends it as a user message without its `tool_addition` blocks. Reproduced with invented messages, not yet checked in a real session; fixed in the entry above this one. The live tests were not run.

## 2026-12-25 · Fix · Background proxy survives a closed stderr

- **Summary:** The background proxy no longer ends when something writes to its stderr after `mc start` has returned.
- **Changes:** `src/cli.ts`, `tests/lifetime.test.ts`; [lifetime.md](../arch/lifetime.md). Built on `fix/background-stderr` and merged together with P4.
- **Decisions:** in the background, all `console` output goes to the daily log, and errors of stderr itself are ignored. The kernel stays unchanged.
- **Results:** cause: `mc start` closes the proxy's stderr, and a kernel warning then ended the proxy with `EPIPE` in the middle of all sessions (2026-12-25, 16:59). A test writes after `mc start` has returned and finds the text in the log and the same proxy running. After the merge: typecheck 0 errors; lint 0 findings; tests 370/372, 0 failures, 2 skipped; kernel tests 1706/1706.
- **Issues and follow-ups:** the fix had no separate review.

## 2026-12-25 · P4 · Web UI, M3 complete

- **Summary:** The proxy serves a local page (`mc ui`) with four views: sessions, session detail, config and logs. A session can be deleted there and settings changed.
- **Changes:** see the entries of steps 1 to 7 below; design in [web-ui.md](../arch/web-ui.md).
- **Decisions:** plain HTML, CSS and JavaScript without a build step or a new dependency; no login, but strict checks of who asks; what a model received is kept in memory only.
- **Results:** M3's acceptance criteria hold: a live test follows a real Claude Code session in all four views, changes a setting that applies to its next request, and deletes the session. All 5 live tests passed before the merge with the crash fix. The user looked at the page and approved it. After the merge: typecheck 0 errors; lint 0 findings; tests 370/372, 0 failures, 2 skipped; kernel tests 1706/1706.
- **Issues and follow-ups:** `mc sessions` can fail with an error if a session is deleted while it lists. Not tried: a screen reader, writing config through symbolic links on Windows.

## 2026-12-25 · P4 step 7 · Live acceptance

- **Summary:** A real Claude Code session is followed in all four views while it runs, a setting changed in the page applies to its next request, and the session is deleted in the page.
- **Changes:** `tests/live.ts` (new test; setup shared with the `mc on` test); [spec_test.md](../spec_test.md). Built by pi.
- **Decisions:** two Bash commands wait for the test, so the checks do not depend on the model's speed. The proof that the setting applies is the tool `acp_retrieve` in the next request's tool definitions: only `largeResults` adds it.
- **Results:** all 5 live tests pass (84 s; the two tests touched by the last fix ran again after it). typecheck 0 errors; lint 0 findings; tests 369/371, 0 failures, 2 skipped; kernel tests 1706/1706. Three review rounds; the two small findings of the last were fixed and checked without a fourth.
- **Issues and follow-ups:** the "active now" mark is not checked live, because the session waits between requests. The user has not looked at the page yet. The crash fix on `fix/background-stderr` is to be merged together with P4.

## 2026-12-25 · P4 step 6 · Logs

- **Summary:** The page shows the background proxy's log, newest first and live, for one session or only the problems, with links to the sessions.
- **Changes:** new `src/ui/logs.js`; `src/logs.ts` (`readLogs`; a record after a cut-off line starts on a new line), `src/proxy.ts` (`session` in request lines), `src/control.ts`, `src/sessions.ts` (`sessionIds`), `src/ui/app.js`, `src/ui/detail.js`, `src/ui/index.html`, `src/ui/style.css`, `tests/lifetime.test.ts`,
  `tests/ui.test.ts`; [web-ui.md](../arch/web-ui.md), [lifetime.md](../arch/lifetime.md). Built by pi.
- **Decisions:** `session` is the first 8 characters of a valid session ID, the same rule as for warnings. A client that went away is not a problem. A refresh fetches at most 5 pages; beyond that, or after 1,000 live lines, the page starts again from the newest or, if the user is reading, offers it.
- **Results:** typecheck 0 errors; lint 0 findings; tests 369/371, 0 failures, 2 skipped; kernel tests 1706/1706. Three review rounds; the two small findings of the last were fixed and checked without a fourth. With 90 MB of invented logs the newest page takes 18 ms and a full search 0.3 s; the proxy was never blocked for more than 7.3 ms. Looked at in light, dark and at 400 px.
- **Issues and follow-ups:** each refresh lists the session folders synchronously, about 9 ms for 1,000 sessions. The live tests were not run in this step.

## 2026-12-25 · P4 step 5 · Config

- **Summary:** The page shows every setting with its source and changes it for all projects, one project or one model.
- **Changes:** new `src/ui/config.js`; `src/config.ts` (`page`: read and save for the page), `src/connect.ts` (`connectedProjects`; a connection through a link records `settingsPath`), `src/sessions.ts` (`configProjects`), `src/control.ts`, `src/detail.ts`, `src/ui/app.js`, `src/ui/style.css`, `tests/config.test.ts`,
  `tests/ui.test.ts`; [web-ui.md](../arch/web-ui.md), [config.md](../arch/config.md). Built by pi.
- **Decisions:** the page can only write to a scope from the server's own list, never to a path it sends. A save carries the version of the file it saw, checked again right before the rename. The time limit for a slow drive covers only finding and reading the file, so a save that timed out is never written later. A user name without a password in `upstreamProxy` is masked too, also in `mc config`.
- **Results:** typecheck 0 errors; lint 0 findings; tests 360/362, 0 failures, 2 skipped; kernel tests 1706/1706. Three review rounds; the two small findings of the last were fixed and checked without a fourth. Nine forms of `upstreamProxy` tried against the page's replies; looked at in light, dark and at 400 px.
- **Issues and follow-ups:** a save writes in the proxy's thread and waits up to 150 ms if the file is locked. Writing through a symbolic link is not tested on Windows. The live tests were not run.

## 2026-12-25 · P4 step 4 · Sent context

- **Summary:** A session's page shows what the model last received, in order, with the blocks in place and a size bar per kind.
- **Changes:** new `src/engine/sent.ts`; `src/proxy.ts` (captures each round), `src/engine/host.ts` (names the block of each summary and the reference of each stored result), `src/store.ts` (`folderCheck`), `src/sessions.ts`, `src/control.ts`, `src/ui/detail.js`, `src/ui/style.css`, `tests/ui-detail.test.ts`, `tests/ui.test.ts`, `tests/status.test.ts` (allows the deliberate second probe of `mc status`, which failed the test under load); [web-ui.md](../arch/web-ui.md). Built by pi.
- **Decisions:** the capture keeps references to the sent body, without copying text; entries are made and counted only when a page asks. Binary data becomes a placeholder with type and size. Tool results have no message reference, because the model sees none on them, except stored ones. Blocks that the last body did not hold yet are listed apart.
- **Results:** typecheck 0 errors; lint 0 findings; tests 347/349, 0 failures, 2 skipped; kernel tests 1706/1706. Three review rounds; the third found three display bugs, whose fixes were checked by the orchestrator only, as the user allowed. Bodies of five invented conversations (folds, a merge, a restart) are byte for byte those of `main` at c2c2985. Capturing 1,000 messages, 150 tools and a 10 MB PDF takes 1 to 4 ms.
- **Issues and follow-ups:** indexing one 5 MB tool result of Chinese text blocks the proxy for 80 ms (1 MB: 12 ms), once per captured body and only while a page is open. The live tests were not run.

## 2026-12-25 · P4 step 3 · Session detail

- **Summary:** A session's page shows its context size per request, its folds and blocks, the original messages and its subagents.
- **Changes:** new `src/detail.ts`, `src/detail-worker.ts`, `src/engine/detail.ts`, `src/ui/detail.js`, `src/ui/chart.js`, `src/ui/chart.css`, `tests/ui-detail.test.ts`, `tests/ui-fixture.ts`; `src/engine/host.ts` and `src/engine/status.ts` (a fold saves
  its block IDs and its request), `src/config.ts` (limits without blocking), `src/sessions.ts`, `src/store.ts`, `src/control.ts`, `src/ui/app.js`, `tests/lifetime.test.ts` (ports outside the dynamic range); [web-ui.md](../arch/web-ui.md). Built by pi.
- **Decisions:** saved state is read in a worker thread, one at a time in the whole proxy. `blockIds` and `sampleId` on a saved fold are optional: the version on `main` loads and keeps them, and folds without them are matched by time. The chart has one red line per request, even when it had several folds.
- **Results:** typecheck 0 errors; lint 0 findings; tests 334/336, 0 failures, 2 skipped; kernel tests 1706/1706. Three review rounds; the third found three display bugs, whose fixes were checked by the orchestrator only, as the user allowed. Looked at with invented data in light, dark and at 400 px.
- **Issues and follow-ups:** `mc ui`'s start test failed once with a busy port; the race between two tests was reproduced and closed, but not proven to be that failure. Not tried with a screen reader. The live tests were not run.

## 2026-12-25 · P4 step 2 · Sessions

- **Summary:** The page lists the saved sessions with a readable label, filters them by project and deletes them.
- **Changes:** `src/sessions.ts` (one reader for `mc sessions` and the page, delete from the page), `src/claude-code.ts` (`sessionLabel`), `src/store.ts` (`label` in `meta.json`), `src/config.ts` (project lookup without blocking), `src/control.ts`,
  `src/proxy.ts`, `src/ui/`, `tests/session-commands.test.ts`, `tests/sessions.test.ts`, `tests/ui.test.ts`, `tests/browser.ts`; `tests/lifetime.test.ts` (closes its listeners first); [web-ui.md](../arch/web-ui.md), [compression.md](../arch/compression.md). Built by pi.
- **Decisions:** the page skips sessions it cannot read, `mc sessions` still fails with the file error. The server tells the page whether paths ignore case. At most two project lookups run at once and a list waits 500 ms for them, so a disconnected share
  can leave folder names in place of paths for a while.
- **Results:** typecheck 0 errors; lint 0 findings; tests 319/321, 0 failures, 2 skipped; kernel tests 1706/1706. Four review rounds; the user allowed the fourth, and the fixes for its findings without a fifth. Listing 1,000 session folders takes about 9 ms.
- **Issues and follow-ups:** `tests/status.test.ts` "foreign program on the configured port gets only a status probe" failed once on an overloaded machine, cause unknown. `mc sessions` can fail with an error if a session is deleted while it lists. The live tests were not run.

## 2026-12-25 · P4 step 1 · The page's frame

- **Summary:** The proxy serves a local page with tabs and its own state, and `mc ui` opens it.
- **Changes:** new `src/ui/`, `tests/ui-access.test.ts`, `tests/ui.test.ts`, `tests/browser.ts`; `src/control.ts` (page, data address, access rules), `src/lifetime.ts` (`openUI`), `src/cli.ts` (`ui`), `src/proxy.ts`, `eslint.config.js`,
  `package.json` (type check of the page); [web-ui.md](../arch/web-ui.md). Built by pi.
- **Decisions:** the page's files are read once when the proxy starts. `mc ui` recognises an older proxy by a field in the status reply, not by its version, because the version is always 0.0.0.
- **Results:** typecheck 0 errors; lint 0 findings; tests 306/308, 0 failures, 2 skipped; kernel tests 1706/1706. Three review rounds; the last found no defect, and its two test ideas were rejected or left to step 2.
- **Issues and follow-ups:** the browser that `mc ui` opens was only tested through `BROWSER`, not with the real default browser. The live tests were not run.

## 2026-12-24 · P3 step 6 · Live acceptance

- **Summary:** The daily path works with real Claude Code.
- **Changes:** one new test in `tests/live.ts`; no change in `src/`. Built by pi, run by the orchestrator.
- **Decisions:** Claude Code keeps the real home, because it needs the login; a preload through `NODE_OPTIONS` gives only our CLI and proxy a temporary home and port.
- **Results:** live tests 4/4 in 70 s; typecheck 0 errors; lint 0 findings; tests 302/304, 0 failures, 2 skipped; kernel tests 1706/1706. The user's real settings were unchanged and port 17980 stayed free. One review round; its one finding was rejected.
- **Issues and follow-ups:** the user's trial week (step 7) is open. Whether `DISABLE_AUTO_COMPACT` is needed is still unverified.

## 2026-12-24 · P3 step 5 · Session list, delete and expiry

- **Summary:** Saved sessions can be listed and deleted, and expire when unused.
- **Changes:** new `src/sessions.ts`, `tests/session-commands.test.ts`; `src/store.ts` (last use, shared folder checks), `src/proxy.ts` (expiry, requests in progress per session),
  `src/engine/markers.ts` (fingerprints), `src/cli.ts` (`sessions`); [compression.md](../arch/compression.md). Built by pi.
- **Decisions:** a resumed session whose folder was deleted may adopt a surviving fork's compression, because that is the ordinary fork path and harmless. Valid metadata decides the last use even beside a damaged state.
- **Results:** typecheck 0 errors; lint 0 findings; tests 302/304, 0 failures, 2 skipped; kernel tests 1706/1706. Two review rounds; both findings of the last were rejected.
- **Issues and follow-ups:** a forced delete while images are being shrunk can bring the session back as a new one. The live tests were not run.

## 2026-12-24 · P3 step 4 · mc status

- **Summary:** One command tells whether Claude Code here goes through the proxy, and what to do if not.
- **Changes:** new `src/status.ts`, `tests/status.test.ts`; `src/connect.ts` (`connectionStatus`), `src/config.ts` (`inspect`), `src/lifetime.ts` (a foreign port is its own error), `src/cli.ts`
  (`status`); [claude-code.md](../arch/claude-code.md). Built by pi.
- **Decisions:** a broken global config leaves the port unknown instead of guessing the default. Error messages name file and key, never the value. A start hook to which someone added a matcher by hand counts as ours.
- **Results:** typecheck 0 errors; lint 0 findings; tests 291/293, 0 failures, 2 skipped; kernel tests 1706/1706. Three review rounds; both findings of the last were rejected.
- **Issues and follow-ups:** `mc status` does not notice Claude Code's `disableAllHooks`, with which the proxy does not start by itself. The live tests were not run.

## 2026-12-24 · P3 step 3 · Settings editor

- **Summary:** One command connects Claude Code to the proxy, and the same tool disconnects it without a trace in the settings file.
- **Changes:** new `src/connect.ts`, `tests/connect.test.ts`; `src/cli.ts` (`on`, `off`), `src/config.ts` and `src/store.ts` (shared helpers), `eslint.config.js` (only the settings editor may name
  Claude Code's settings files); [claude-code.md](../arch/claude-code.md). Built by pi.
- **Decisions:** the hook uses Claude Code's exec form, because it needs no quoting and no shell. Plain `mc on` is refused at the home folder. A pending record belongs to the new connection if the file
  holds its base URL, or its hook if the preceding record did not already claim that hook. Not handled: numbers beyond double precision and duplicate keys, and a temporary file left when the process is killed between write and rename.
- **Results:** typecheck 0 errors; lint 0 findings; tests 253/255, 0 failures, 2 skipped; kernel tests 1706/1706. Three review rounds; the fix from the last was checked by the orchestrator only, and the user accepted it.
- **Issues and follow-ups:** open: both symbolic link tests are skipped on this machine (`EPERM`). The live tests were not run.

## 2026-12-24 · P3 step 2 · Proxy lifetime

- **Summary:** One command starts the proxy in the background, another stops it, and it keeps its own log.
- **Changes:** new `src/lifetime.ts`, `src/control.ts`, `src/logs.ts`, `tests/lifetime.test.ts`; `src/cli.ts` (`start`, `stop`, logging of the background proxy),
  `src/proxy.ts` (control address, count of requests in progress, `shutdown`), `eslint.config.js`; new [lifetime.md](../arch/lifetime.md). Built by pi.
- **Decisions:** a stop request carries the process ID and start time it is meant for, and the proxy compares them. Timeouts and resets are tried again before the port counts as
  taken. Every failure of `mc start` exits 2, because Claude Code shows a hook's error only then. Log lines keep unexpected error messages, folder paths included; a
  review proposed known categories only, which would hide real errors.
- **Results:** typecheck 0 errors; lint 0 findings; tests 213/214, 0 failures, 1 skipped; kernel tests 1706/1706. Three review rounds, the last without findings.
- **Issues and follow-ups:** open: the 10-second limit of `mc start` is untested. The live tests were not run.

## 2026-12-24 · P3 step 1 · Scoped config

- **Summary:** Settings can be set globally and per project, also per model, and take effect on the next request.
- **Changes:** new `src/config.ts`, `tests/config.test.ts`; `src/settings.ts` (defaults only), `src/cli.ts` (`mc config`; `mc serve` reads the global file), `src/proxy.ts`
  and `src/engine/host.ts` (settings per request), `src/store.ts` (`requestDirectory`, stricter `projectOf`), `eslint.config.js`, `tests/serve.test.ts`; new
  [config.md](../arch/config.md). Built by pi.
- **Decisions:** in a linked worktree the search continues from the main checkout, not from the folder above the worktree. A new project file goes to the git root, or the
  current directory outside git. `mc config` usage errors exit 2, other failures 1. No lock for edits at the same moment: one user, by hand, and a lost edit is
  visible. A session's saved directory now follows the request's.
- **Results:** typecheck 0 errors; lint 0 findings; tests 196/197, 0 failures, 1 skipped; kernel tests 1706/1706. Four review rounds, the fourth approved by the user; its
  one finding (worktrees of a bare repository) is fixed and was checked by the main thread only.
- **Issues and follow-ups:** open: writing through a symbolic link is untested here (Windows refuses to create file links, `EPERM`). The live tests were not run.

## 2026-12-24 · P2 step 8 · Live acceptance, M1 complete

- **Summary:** Compression works in a real Claude Code session and survives a proxy restart and `claude --resume`. Plan P2 and milestone M1 are done.
- **Changes:** `tests/live.ts` (new test "live session across a proxy restart"; `workspace`, `claude` and `serve` split out; `DISABLE_AUTO_COMPACT=1`);
  `src/proxy.ts` (status of our own failure); statuses in `tests/compress.test.ts` and `tests/sessions.test.ts`; new `memory/spec_differences.md`.
- **Decisions:** our own failure answers 409 `invalid_request_error` with `x-should-retry: false`, not 400 as the plan said. The plan asked for an error that is
  not retried. Main requests sent per error reply, Claude Code 2.1.354 on a resumed session: 400 and 422, 12 (the header does not help); 404, 6, with a
  misleading message about the model; 403, 3; 409 or 500 with the header, 1, with our message shown.
- **Results:** `npm run test:live`'s three tests pass; typecheck 0 errors; lint 0 findings; tests 181/181; kernel tests 1706/1706. Compressed, found and restored in
  one session; the exported file holds the original text; the resumed request holds the summary block and not the file; a damaged `state.json` gives one
  request, a visible error, nothing upstream, and stays as it is.
- **Issues and follow-ups:** after an error event inside a started stream, Claude Code asks once more without streaming. The user must set
  `DISABLE_AUTO_COMPACT=1` and the proxy URL by hand until `mc on` (M2). Nothing deletes old session folders yet (M2). The live tests use Sonnet with
  `claude -p`; interactive mode was not tested.

## 2026-12-24 · P2 step 7 · Image shrinking

- **Summary:** With the switch on, large images are sent smaller, and the model can read the original when it needs the detail.
- **Changes:** new `src/engine/images.ts`, `tests/images.test.ts`, `tests/fixtures/replay/image.json`; `src/settings.ts` (`images`, false), `src/proxy.ts`,
  `src/store.ts` (`writeImage`), `src/engine/host.ts`, `inject.ts`, `markers.ts`, `restore.ts`, `session.ts`, `status.ts`; `scripts/record-replay.ts`,
  `tests/replay-cases.ts`, `tests/replay.test.ts`; `jimp` 1.6.1 in `package.json`. Built by pi.
- **Decisions:** originals come from the history Claude Code resends, so nothing new is stored in the state; a read writes a local copy to the session's
  `exports/`. Images are encoded before the session's state is touched, and requests of one session keep their order meanwhile. An image that could not be
  read back is not shrunk. The recorder lends `jimp` to a temporary copy of billion-context; the user's install is not changed.
- **Results:** typecheck 0 errors; lint 0 findings; tests 181/181; kernel tests 1706/1706; live compress test passes; a real session with shrinking on
  (image read by Claude Code, original read back, `/compact`) works. A screenshot takes about 0.3 s, a 4K image 0.5 s, once.
- **Issues and follow-ups:** encoding blocks the proxy's only thread. A message with several images has one reference, and a read returns the first image, like
  the reference. `npm audit` reports 29 high findings, all from one `zod` advisory (GHSA-mrhx-c7xc-m3w5) below `jimp`; it needs large untrusted option
  lists, which we never pass; `jimp` 1.7.0 fixes it.

## 2026-12-24 · P2 step 6 · Large-result storage

- **Summary:** With the switch on, large tool results are sent as a placeholder and the model fetches the original when it needs it.
- **Changes:** `src/settings.ts` (`largeResults`, false), `src/proxy.ts`, `src/loop.ts`, `src/store.ts`, `src/engine/host.ts`, `session.ts`, `adoption.ts`,
  `restore.ts`, `inject.ts`, `markers.ts`, `receipt.ts`, `status.ts`; new `tests/large-results.test.ts`; the `todo` mechanism removed from
  `tests/replay.test.ts` and `tests/replay-driver.ts`. Built by pi. The storage itself is the kernel's.
- **Decisions:** exports go to the session's own folder, because the reference names them only by message reference. With storage switched off again, the
  originals from Claude Code's history are sent and `decompress` puts them back into archived blocks; the saved originals are kept.
  Two accepted differences, in the plan's table.
- **Results:** typecheck 0 errors; lint 0 findings; tests 170/170, no `todo`; kernel tests 1706/1706; live compress test passes; a real session with
  storage on (placeholder, `acp_retrieve` with export, compress, `/compact`) works.
- **Issues and follow-ups:** after a rewind, a different command with identical large output keeps the old command in its placeholder (kernel behavior;
  the text is right). Exported files stay until the session folder is deleted. `search_context` does not find text that is only in a stored large
  result of a folded block. After switching off, `decompress` can replace a quoted exact placeholder of a small result by its original.

## 2026-12-24 · P2 step 5 · Session folders

- **Summary:** Compression state is saved in one folder per session and survives a restart, a resume, a fork and a killed proxy.
- **Changes:** new `src/store.ts` (replaces `src/export.ts`), `src/engine/session.ts`, `src/engine/adoption.ts`, `tests/sessions.test.ts`, `tests/temp.ts`;
  save and restore in `src/engine/budget.ts`, `inject.ts`, `marks.ts`, `receipt.ts`, `status.ts`; `src/engine/host.ts`, `src/claude-code.ts`,
  `src/proxy.ts`; a lint rule for file access in `eslint.config.js`; three `todo` removed from `tests/replay.test.ts`. Built by pi.
- **Decisions:** a project folder is the directory's name plus a hash of its path, so equal names do not collide. State is written before a compress is
  reported to the user. Requests of one session share live state instead of waiting for each other. `/compact` starts a new generation of that
  state; a request from before it can still read and reply, but no longer changes or saves anything. Five accepted differences, in the plan's
  table: cache mark lifetimes, two about finding a fork's parent, blocks after `/compact`, late usage reports.
- **Results:** typecheck 0 errors; lint 0 findings; tests 156/156 and 1 `todo`; kernel tests 1706/1706; live compress test passes; a real session with a
  compress and `/compact` works. Saving a 3 MB state takes about 18 ms; a simulated session of 1500 tool calls adds about 0.1 s per request.
- **Issues and follow-ups:** `/compact` is recognized by the opening sentence of Claude Code's summary, or by most earlier messages being gone; if a
  later version changes the sentence, a short session may keep old blocks. Two proxies on the same session are not coordinated. A fork whose
  history is not longer than its parent's inherits nothing. Nothing deletes old folders yet (M2). After a rewind to under a quarter of the old
  size, context size is estimated until the conversation has grown again.

## 2026-12-24 · P2 step 4 · Other tools and visible markers

- **Summary:** The model can restore, search and inspect its compressed history, and the user sees each call as an `[ACP]` line.
- **Changes:** `src/engine/host.ts`, `src/engine/budget.ts`, `src/engine/receipt.ts`, `src/engine/marks.ts`, `src/loop.ts`, `src/proxy.ts`; new
  `src/engine/restore.ts`, `src/engine/status.ts`, `src/engine/markers.ts`, `src/export.ts`, `src/filter.ts`, `tests/tools.test.ts`,
  `tests/filter.test.ts`; more cases in `tests/compress.test.ts`; eight `todo` removed from `tests/replay.test.ts` and two named allowances added;
  `tests/live.ts` checks that Claude Code sends our marker back and that none goes upstream. Built by pi, except the live test.
- **Decisions:** ours, each a new accepted difference: exports go to a new file in our own folder, because the model's path bypasses Claude
  Code's permission checks; the status report leaves out lines that are false here; a round whose calls all failed replays as calls and
  results; the text filter accepts only our own attribute names and keeps text when unsure (user's decision). Markers are recognized by their
  exact text, not by position.
- **Results:** typecheck 0 errors; lint 0 findings; tests 115/115 and 4 `todo`; kernel tests 1706/1706; live compress test passes; a failed
  `decompress` in real Sonnet and Opus sessions continues normally.
- **Issues and follow-ups:** the replay test could not show the failed-call error, because its fake model accepts any request. Reviews found
  empty text blocks sent upstream, exported images without an extension, and a text filter whose result depended on how the text was split;
  fixed. The filter took two reviews beyond the limit of three, both approved by the user. Two independent random checks (8.5 million split
  comparisons; 10 million inputs) find no lost text. Left open, cosmetic: a tool-typed tag nested in an unclosed tag leaks its text at the end of a
  reply; a closing tag padded with 30 spaces can leave a reference visible. Matching is quadratic in message references within one delta (1000: 15 ms). Rejected: a pre-existing link at the export folder, and pruning the stored
  markers. For step 5: exports move into the session's folder; until then nothing deletes them. Search and status know only sessions in memory.
  Restorable images are found in the current request only, without billion-context's saved index.

## 2026-12-24 · P2 step 3 · Matching requests

- **Summary:** Requests carry billion-context's prompt, tools, message references, nudges, cache marks and reasoning handling.
- **Changes:** `src/engine/host.ts`; new `src/engine/budget.ts`, `src/engine/inject.ts`, `src/engine/marks.ts`, `src/engine/receipt.ts`; `src/proxy.ts`
  reports the first reply's status to the engine; new `tests/budget.test.ts`, `tests/marks.test.ts`, `tests/receipts.test.ts`,
  `tests/requests.test.ts`; more cases in `tests/compress.test.ts`; six `todo` removed from `tests/replay.test.ts`. Built by pi.
- **Decisions:** ours: automatic cache marks count the marks on `system`, tools and raw blocks, which billion-context does not; unknown
  block and message fields are kept through a fold. Left out because Claude Code cannot reach them here: anonymous
  sessions, rebuild anchors, overflow arming, native-compaction escalation, external summaries.
- **Results:** typecheck 0 errors; lint 0 findings; tests 81/81 and 12 `todo`; kernel tests 1706/1706; live compress test in auto mode passes.
- **Issues and follow-ups:** three pi review rounds found 6, 4 and 2 problems the replay cases do not cover, all fixed: more than 4 cache marks,
  folds that do not shrink, stale token counts, no-ops counted as failures, dead ranges offered again, thin failure receipts, in-place refolds not
  seen as progress, an estimate without the injected text, and nudges marked as shown but never received. The run stopped at the
  review limit; the user approved the last fixes and one extra review of them. Removing failed rounds comes in step 4.

## 2026-12-24 · P2 step 2 · Replay test

- **Summary:** What billion-context 0.1.219 sends for invented conversations is recorded, and our requests are compared with it.
- **Changes:** `scripts/record-replay.ts`, `scripts/replay-isolation.ts`, `tests/replay.test.ts`, `tests/replay-driver.ts`, `tests/replay-cases.ts`,
  `tests/fixtures/replay/` (17 conversations, 952 KB). In plan P2: steps 6 and 7 are off by default, two more accepted differences.
- **Decisions:** the user, on the finding below: build large-result storage and image shrinking, off by default; leave out `acp_cache`.
  Ours: `acp_read_original_image` is offered only with shrinking on, listed as an accepted difference for the user to check. The real
  image case moves to step 7, because the reference needs `jimp` for it.
- **Results:** typecheck 0 errors; lint 0 findings; tests 41/41 and 18 `todo`; kernel tests 1706/1706. Recording again leaves the
  fixtures byte-identical. The user's billion-context config was not modified.
- **Issues and follow-ups:** the plan had assumed that both extras are on in billion-context, from its docs, which are stale. Also seen: forks
  and subagents inherit the parent's folds and are independent afterwards; `compaction` and `side_reply` requests are folded; a
  retrieved result of 4000 tokens or more is written to a file. Two pi review rounds; fixed: unused scripted replies hidden by `todo`, branches that
  never changed their state, an image too small to shrink, results sent for calls never received, block indexes not checked.

## 2026-12-24 · P2 step 1 · Compress, end to end

- **Summary:** The model can compress its history in Claude Code through `mc serve`; the rounds are joined into one reply. State is in memory.
- **Changes:** `src/engine/host.ts`, `src/loop.ts`, `src/claude-code.ts`, `src/settings.ts`; `converse` in `src/proxy.ts`; own bodies in
  `src/upstream.ts`; `tests/compress.test.ts`; a compress session in `tests/live.ts`; new mechanism file `memory/arch/compression.md`.
- **Decisions:** ADR 0002 stands. The request log gained `rounds` and `blocks`. A fold is kept when its request fails afterwards, because
  it stays valid for the history the harness sends again. Our calls run only when the stop reason is `tool_use`.
- **Results:** typecheck 0 errors; lint 0 findings; tests 40/40; kernel tests 1706/1706. Live (Claude Code 2.1.354, Sonnet, auto mode): one
  compress call, two rounds joined, `safeguard_results` for the following Bash call received under its own ID; the three older live
  sessions pass too.
- **Issues and follow-ups:** the first live run failed: leaving the reply loop at `message_stop` destroyed the open reply; the fake
  servers now close late, as the real API does. Three pi review rounds; fixed: an error event that cut off the harness, request and reply
  headers lost, calls run from a truncated reply, unfinished blocks passed as complete, a refused empty tool result. Rejected: rolling folds
  back on failure, merging `safeguard_results` of joined-away rounds, checking for a missing `message_start`.

## 2026-12-24 · P1 step 4 · Live acceptance, M0 complete

- **Summary:** Real Claude Code sessions work through `mc serve` and the upstream proxy, auto mode's server review included.
- **Changes:** `tests/live.ts`, `npm run test:live`; plan P1 removed, milestone M0 marked shipped.
- **Decisions:** the live test uses the user's login but none of their settings, on Sonnet, and is not part of `npm test`.
- **Results:** `npm run test:live` passed in all 4 runs (Claude Code 2.1.354, about 20 s each): streaming with a Read call, a subagent, a Bash command in
  auto mode; every `main` and `subagent` request 200 and complete. typecheck 0 errors; lint 0 findings; tests 26/26; kernel tests
  1706/1706. A one-off probe of one auto mode session: both `main` requests carried `dangerous-tool-use` and `safeguards`,
  both replies had `safeguard_results`, and the tool-use IDs came back unchanged.
- **Issues and follow-ups:** the user ran the interactive check (`/status` with **Auto mode server**, a shell command,
  Ctrl+C on `mc serve`) and reported that it works. Four pi review rounds, the fourth approved by the user. Fixed: log checks pooled
  over sessions, tool calls counted without a successful result, a timeout that left processes behind or could kill an
  unrelated one. Rejected in round 4: requiring a successful Agent result as well (every subagent request must already
  succeed), and the upstream proxy's password being visible on the command line (kept for M2, see Deferred).

## 2026-12-24 · P1 step 3 · mc serve

- **Summary:** `mc serve` runs the proxy in the foreground with a one-line-per-request log.
- **Changes:** `src/cli.ts`, `tests/serve.test.ts`.
- **Decisions:** the startup line goes to stderr, so stdout holds only JSON lines. Ctrl+C closes open streams at once instead of
  waiting for them; a one-second fallback ends the process when a socket survives.
- **Results:** typecheck 0 errors; lint 0 findings; tests 26/26 (7 for `mc serve`); kernel tests 1706/1706.
- **Issues and follow-ups:** three pi review rounds. Fixed: the process stayed alive after Ctrl+C while the upstream proxy had not
  answered CONNECT (reproduced: still alive after 4 s; now 1.0 s); two weak log checks; usage text without `serve`; the last round
  found nothing. The tests raise the signal inside the process, because Windows cannot deliver SIGINT to a child: a real
  Ctrl+C in a terminal is not tested. A client that leaves while CONNECT is pending still leaves that socket to the proxy to close.

## 2026-12-24 · P1 step 2 · Forwarding core

- **Summary:** A proxy server module and an upstream client that pass requests and replies through unchanged.
- **Changes:** `src/proxy.ts`, `src/upstream.ts`, `tests/proxy.test.ts`, a test-only certificate and key in `tests/fixtures/`,
  import rules in `eslint.config.js`; new mechanism file `memory/arch/forwarding.md`.
- **Decisions:** ESLint's built-in rules hold the kernel and outbound seams; dynamic imports are banned in `src/` because they
  would bypass them. Narrower than the plan's "unchanged": trailers and 1xx replies other than 100 are not forwarded, and
  header blocks over 1 MiB are refused.
- **Results:** typecheck 0 errors; lint 0 findings; tests 19/19 (16 for the proxy, also passing five times in a row); kernel
  tests 1706/1706. A scratch file importing `#acp-kernel` and `node:https` made lint fail with 3 errors.
- **Issues and follow-ups:** three pi review rounds. Fixed: two upstream socket leaks, `Expect` handling, header limits, the idle
  timeout, a test needing `openssl` (missing in PowerShell). Rejected in round 3: an allowlist for the logged request class,
  because it would hide classes Claude Code adds later.

## 2026-12-24 · P1 step 1 · Vendored kernel

- **Summary:** billion-context's kernel is in the repo, unmodified, and builds and tests with the repo's own tools.
- **Changes:** `vendor/acp-kernel/` (upstream `kernel/` at tag v0.1.219, kernel 0.0.223), `vendor/acp-kernel.json` (its origin),
  `scripts/update-kernel.ts`, `scripts/kernel-resolver.ts`, `tsconfig.kernel.json`, `.gitattributes`, `README.md` (attribution),
  `tests/kernel.test.ts`; `prepare`, `test:kernel` and four `#acp-kernel` imports in `package.json`; Node 24.5 or later.
- **Decisions:** the compiled `dist/` is not committed; `npm ci` rebuilds it. The update script takes the proxy through
  git's environment and hides git's own messages, because both can contain proxy credentials.
- **Results:** git tree `cc343a7df20a7f08ab8d61c8bbf141274cabe4d0`, identical to upstream; `npm ci` clean; typecheck 0 errors; lint 0
  findings; tests 3/3; kernel tests 1706/1706. The update script was run for real twice.
- **Issues and follow-ups:** pi review round 1 found two defects in the update script (a cleanup failure reported as a
  failed update; proxy credentials in errors), both fixed; round 2 found none.

## 2026-12-24 · setup · impl-pi variant added

- **Summary:** A variant of `/impl` for plans the user wants pi to build.
- **Changes:** `.claude/skills/impl-pi/SKILL.md`; its rows in `.hourglass/workflow.md`; one line in `CLAUDE.md`.
- **Decisions:** it refers to `/impl` for every shared rule instead of copying them, and uses the launcher in
  `.claude/skills/pi-review/scripts/`. Builder and reviewer both use `openai-codex/gpt-6.3-astra`, in separate sessions.
  If the builder cannot run, the run stops; the main thread does not take over.
- **Results:** in a scratch repo, one build and one follow-up in the same session exited 0 with the requested code,
  and `HEAD` did not move.
- **Issues and follow-ups:** not yet run on a real plan. One model in both roles can share a blind spot, so the
  orchestrator also reads each step's diff.

## 2026-12-24 · init · Project started (genesis)

- **Summary:** Project set up with hg-init from the user's brief `vision_user.md`, an interview, and a read-only look
  at the installed billion-context 0.1.219.
- **Changes:** `memory/`, `CLAUDE.md`, `.hourglass/workflow.md`, seven skills in `.claude/skills/`, `.gitignore`;
  the skeleton `package.json`, `tsconfig.json`, `eslint.config.js`, `src/cli.ts`, `tests/cli.test.ts`.
- **Decisions:** single-file history, since the project is unversioned. Traits `lint` and `prototype`. `/impl` works on
  a branch, the main thread builds, pi reviews, and it merges into `main` after approval. Start-point M2. Design
  decisions are in ADRs 0001–0004. The kernel is copied, not installed from npm: npm has 0.0.101, the installed
  billion-context 0.0.223. TypeScript stays at 6.0 because `typescript-eslint` does not accept 6.1 or later.
- **Results:** typecheck 0 errors; lint 0 findings; tests 2/2, 0 failures.
- **Issues and follow-ups:** `npm ci` not run. Three unverified points for prototypes: compression tools inside the
  proxy with streaming and auto mode; whether `DISABLE_AUTO_COMPACT` is needed; whether a `SessionStart` hook finishes
  before the first model request.
