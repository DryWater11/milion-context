# milion-context — Implementation Status

**Status:** genesis; milestones M0 and M1 are shipped; M2 is built (P3) and waits for the user's trial week; M3 is shipped (P4); M4 is built (P5) and waits for the user's switch. Full narrative: [history/spec_impl_detail.md](history/spec_impl_detail.md). Design: [SPEC.md](SPEC.md).

**Rules:** `/bookkeep` holds the record rules (plans, the 10-entry History, the detail file).

## History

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

**2026-12-26 · Fix · Fold receipt names what stays visible**
- The `[ACP]` line blamed "unrecoverable media" and cited billion-context issues; usually the message kept is the one in which Claude Code declares tools. It now says that.
- Found: after such a fold the kernel can drop those tool declarations from the request. Fixed in the entry above.
- Tests 371/373 with 2 skipped, kernel tests 1706/1706, typecheck and lint clean.

**2026-12-25 · Fix · Background proxy survives a closed stderr**
- A kernel warning written after `mc start` had closed the proxy's stderr ended the proxy, and with it all running sessions.
- In the background, console output now goes to the log. Tests 370/372 with 2 skipped, kernel tests 1706/1706, typecheck and lint clean.

**2026-12-25 · P4 · Web UI, M3 complete**
- `mc ui` opens a local page served by the proxy: sessions, what a session's context holds, settings and logs. Sessions can be deleted and settings changed there.
- What the model receives is unchanged: five invented conversations gave byte for byte the same requests as before.
- A live test follows a real Claude Code session in all four views; all 5 live tests pass. The user approved the page.
- Tests 370/372 with 2 skipped, kernel tests 1706/1706, typecheck and lint clean.

**2026-12-24 · P3 step 6 · Live acceptance**
- Real Claude Code works after a plain `mc on`: the start hook brings the proxy up before the first request, a project setting applies, and `mc off` restores the settings file byte for byte.
- All four live tests pass; tests 302/304 with 2 skipped, kernel tests 1706/1706, typecheck and lint clean.
- M2 is not shipped yet: step 7, the user's trial week, is open.

**2026-12-24 · P3 step 5 · Session list, delete and expiry**
- `mc sessions` lists saved sessions, `mc sessions delete` removes one, and unused sessions expire after 30 days (configurable). A session with a request in progress never expires.
- Every conversation request now counts as use; before, a session in use could look unused.
- After a delete the full session ID is nowhere in the data folder, logs included; for that, remembered `[ACP]` lines became fingerprints.
- Tests 302/304 with 2 skipped, kernel tests 1706/1706, typecheck and lint clean.

**2026-12-24 · P3 step 4 · mc status**
- Shows whether Claude Code in the current folder goes through the proxy, which settings file decides it, the proxy's state, the config files, and problems with advice.
- It only reads. On the user's real setup it reports, correctly, that billion-context is connected instead.
- Tests 291/293 with 2 skipped, kernel tests 1706/1706, typecheck and lint clean.

## Plans

### P3 — M2 Daily use

**Goal.** milion-context replaces billion-context in daily work: one command connects a project and the same tool disconnects it,
the proxy starts by itself, settings can differ per project and model, and sessions can be listed, deleted and expire.

**Scope.** Milestone M2 in [roadmap.md](roadmap.md), with its acceptance criteria. Out of scope: the web UI (M3), pi (M4), importing
billion-context's sessions, changing Claude Code's own `cleanupPeriodDays`.

**Decisions** (user, 2026-12-24)
- **Config files:** global `~/.config/milion-context/config.json`, project `.milion-context.json`. Strict JSON; an unknown key or an invalid
  value is an error.
- **Keys and defaults:**

  | Key | Default | Project | Per model |
  |---|---|---|---|
  | `port` | 17980 | no | no |
  | `upstreamProxy` | none: direct, whatever `HTTP_PROXY` says | no | no |
  | `sessionExpiryDays` | 30 | no | no |
  | `modelContextLimit` | 256000 | yes | yes |
  | `maxContextPercent` | 85 | yes | yes |
  | `emergencyPercent` | 97 | yes | yes |
  | `nudgeGrowthTokens` | 60000 | yes | yes |
  | `largeResults` | false | yes | no |
  | `images` | false | yes | no |
  | `models` | none: model key → the per-model keys | yes | — |

- **Precedence, key by key:** project model value, project value, global model value, global value, default. A model key matches every model ID
  that contains it; the longest match that sets the key wins.
- **Finding the project config,** for each request: from the working directory in the request, upward to the nearest `.milion-context.json`;
  in a git worktree without one, the main checkout's. A subagent request that names no directory uses its parent session's. No directory
  at all: the global config, with a warning. Requests of different projects never share a config.
- **Taking effect:** compression settings on the next request, also in the middle of a session; `port` and `upstreamProxy` after a proxy
  restart. A broken file stops the requests it applies to, with an error that names the file and key; auxiliary requests keep working.
- **`mc config [--model <id>]`** prints each effective value and its file. `mc config set <key> <value>` and `mc config unset <key>` change the
  project file, or the global one with `--global`; `--model` targets one model. A password in `upstreamProxy` is hidden in all output.
- **`mc on [--global]`, `mc off [--global]`** write the keys in [claude-code.md](arch/claude-code.md). The project file is the one Claude Code reads: at the
  repo root, or in the main checkout for a worktree. A record in our data folder keeps the original bytes and what was written. If the file is
  unchanged since, `mc off` restores the exact bytes, or deletes a file we created; otherwise it removes only our entries. Files that are not strict JSON are
  refused.
- **Existing values:** another `ANTHROPIC_BASE_URL` in the target file: refuse, change nothing, show the value. A key that already has our value
  is left alone and is not ours to remove. Per-project `mc on` works beside a globally installed billion-context.
- **Proxy lifetime:** the start hook runs `mc start`, which does nothing when our proxy is up; otherwise it starts one hidden and waits until it answers. The proxy
  outlives sessions. A port held by another program is an error shown to the user, never a move to another port. The hook prints nothing on
  success, because Claude Code adds a hook's output to the model's context. `mc serve` stays as the foreground form.
- **Control address:** paths under `/_mc/` on the proxy itself say who it is and stop it. They are never forwarded and are refused for calls from web
  pages. `mc stop` refuses while replies are running, unless given `--force`. No process ID file.
- **`mc status`** shows whether this project is connected and through which settings file, the proxy's state, port and uptime, the config files that apply,
  and problems, such as a base URL that points to another program.
- **`mc sessions [--all]`** lists last use, model and size. `mc sessions delete <id>` takes a unique prefix and refuses a session used in the last hour,
  unless given `--force`. Expiry runs at proxy start and once a day.
- **Logs:** one file per day in our data folder, kept 7 days. A session ID appears there only as its first 8 characters.
- **Tests never touch the user's files:** every test uses a temporary home folder and its own port.

**Facts, 2026-12-24** (Claude Code docs; 2.1.354 installed)
- Settings files are strict JSON. Project local settings override user settings. Edits to them reload in running sessions, and a changed `env`
  is applied again (docs, settings reference; not tested).
- The first prompt is sent after the synchronous `SessionStart` hooks finish. A background process must have its output redirected, or the hook takes up to 10 s
  longer. Exit code 2 shows stderr to the user, and the session goes on.
- Claude Code excludes `settings.local.json` from git only when it writes the file itself. `mc on` warns when git does not ignore the file.

**Steps**
7. One-week trial, by the user, after `/impl` has finished steps 1–6: put `mc` on the PATH (`npm link`), set `upstreamProxy`, remove billion-context
   with its own command, run `mc on` where wanted · two-way · blocked by: none · verify: the user confirms a week without billion-context and without
   editing a settings file by hand, and `/status` shows **Auto mode server** as `Enabled`

**Done when.** M2's acceptance criteria hold: success criteria 2, 4 and 5 in [vision.md](vision.md) pass as tests, and the user confirms the trial week. `/impl` leaves step 7
open; M2 is not shipped before it.

**Open questions.** None.

### P5 — M4 pi on Codex

**Goal.** pi's Codex conversations are compressed by the same proxy, kernel, settings and session folders as Claude Code's, and one command
connects and disconnects pi.

**Scope.** Milestone M4 in [roadmap.md](roadmap.md), decided in [ADR 0005](adr/0005-pi-through-the-proxy.md). Out of scope: other pi providers, which bypass the proxy; WebSocket;
subagent tools; importing billion-context's sessions; new web UI views.

**Decisions** (user, 2026-12-26)
- **The same compression for pi** means the same kernel, prompt, tool descriptions, limits and nudges, checked by our own tests. Requests are not compared byte for byte
  with billion-context's pi requests; [spec_differences.md](spec_differences.md) says so once this ships.
- **The helper extension** is one file in this repo. It starts the proxy, sets the Codex address, labels each request with the session and working directory, and cancels compaction only when its
  reason is `threshold`. `/compact` and the recovery after a "context too long" error stay. All folding is in the proxy.
- **`mc on pi`, `mc off pi`** work for all projects: pi's project settings file is not private, so an entry there could reach git. They add and remove only our entry in `settings.json` of pi's
  agent directory (`~/.pi/agent`, or `PI_CODING_AGENT_DIR`). `mc status` reports pi too. Compression settings still differ per project and model.
- **billion-context in pi:** `mc on pi` is refused while it is enabled in pi's settings, and says how to remove it. We never remove it.
- **WebSocket is refused**, and pi falls back to HTTP.
- **Failures:** as for Claude Code. A request stops with a clear error and never goes on uncompressed; when the proxy cannot start, Codex requests in pi fail.
- **Compressed:** Codex conversations, `--print` and `--no-session` runs included. pi's own summary requests pass through unchanged. Runs with `--no-extensions` bypass the proxy.
- **Session changes:** `/fork` inherits the folds. `/tree` keeps them, so they are back when the user returns to that branch. `/compact` puts the folds whose messages are gone to sleep (changed in step 5 from "drops": `/tree` can return to before a compaction).
- **Web UI:** pi sessions are in the same list with a harness label, and the session page works for them.
- **Subagents:** not built. Removing billion-context also removes its `acp_delegate` tools (about 100 runs in December), so the user chooses a separate plugin before the switch.

**Facts, 2026-12-26** (pi 1.11.0; "live" means tested against Codex on gpt-6.3-astra and gpt-6.2-sol, "fake" against an invented Codex server, "source" read in pi's installed code)
- **Address** (live): `registerProvider('openai-codex', { baseUrl })` changes only the address. pi appends `/codex/responses`; the default base is `https://chatgpt.com/backend-api`.
- **WebSocket** (live): does pi fall back to HTTP after a refusal? Yes. After a 426 or a closed socket it makes one attempt, then uses HTTP for the rest of the session, and shows nothing. Each summary request tries
  WebSocket again.
- **Requests** (live): over HTTP the body is the full history, compressed with zstd. `session-id`, `prompt_cache_key` and our session label all hold pi's session ID. `before_provider_headers` adds the labels.
- **System prompt** (live, source): a `developer` item, but not always the first one: an `additional_tools` developer item can come before it. The prompt goes into the first developer item that has content; our
  tools go into the `additional_tools` item when there is one, else into `tools`.
- **Hidden rounds** (live): does Codex accept our tools and prompt, a hidden round, and later its reasoning without its call? Yes, all of them: the next request was answered normally with 1 or 2 such encrypted reasoning
  items in it, and Codex reported none as removed.
- **Our call beside a harness call** (live): the loop ends there. Every `function_call` in a request needs its `function_call_output`, so a hidden round is refused while pi's own call has no output. When the loop ends
  and our call is left out, pi's next request is accepted.
- **Codex errors** (live): a refused request can be HTTP 200 with an SSE `error` event and no `response.created`, so the status alone does not show success.
- **Our errors** (fake, source): which status makes pi show an error once, without retries? 400, 409, 422, 500 and 502 all do with pi's default retry settings: one request, one message. Use 409, as for Claude Code.
  Not 429: pi replaces its text with a usage-limit message. The text matters too: `500`, `502` or `timeout` in it causes retries, and `prompt is too long` starts overflow recovery. An SSE `error` event is shown with the prefix `Codex error: `, a `response.failed` without it.
- **Summary requests** (live), for a branch and for `/compact`: our labels, but no `session-id`, `x-client-request-id`, `prompt_cache_key` or tools.
- **Cache warming** (source): none of pi's 11 Codex models declares a cache lifetime, so pi sends no such request. One would keep `prompt_cache_key` and set `max_output_tokens` to 16.
- `session_before_compact` names the reason: `manual`, `threshold` or `overflow` (docs).
- If an extension fails to load or a handler throws, pi reports it and goes on without it (docs).
- pi rewrites its own `settings.json`, so an exact restore by `mc off pi` will be rare; removing only our entry is the usual case.
- The kernel converts this format: `responsesToCore` and `coreToResponses` in `vendor/acp-kernel/src/wire/responses.ts`.

**Rules for every step**
- The user's pi works on this repo through billion-context. Never edit `~/.pi`, and never copy its `auth.json`: a token refreshed in a copy can end the user's login. Unattended tests use a temporary agent
  directory with an invented login and a fake Codex server. Live tests run the user's pi with `-ne -e <helper extension>`, which loads nothing else, and a proxy on its own port and data folder.
- Our own request labels are removed before a request goes upstream.
- Claude Code's requests stay byte for byte the same: `tests/replay.test.ts` passes unchanged.

**Steps**
1. **done 2026-12-26** Live probe, before anything is built on the facts above: a throwaway extension and local server between pi and Codex. It answers: does pi fall back to HTTP after a refused WebSocket; does Codex accept our
   tools and prompt, a hidden round, and in the next request the reasoning items of that round without its call; which status makes pi show an error once, without retries; do summary and cache-warming
   requests differ as described · two-way · blocked by: none · verify: the Facts above are corrected and each question has its answer there, with the pi version; no probe file is left in the repo
   → Codex accepts hidden rounds and later their reasoning without the call, on both models tested; pi falls back to HTTP after one refused WebSocket. ADR 0005 holds; open: none
2. **done 2026-12-26** Forwarding: the proxy sends Codex requests to the Codex address and everything else where it goes today, refuses WebSocket, reads zstd bodies and removes our labels. The helper extension starts the proxy,
   sets the address and labels requests. Nothing is folded yet · one-way (the label names) · blocked by: 1 · verify: `node --test tests/pi.test.ts tests/proxy.test.ts`, where the installed pi completes a turn with a tool call against the fake server
   → pi 1.11.0 completes a turn with `read` through the proxy; its token goes only to a proxy that confirmed pi support; open: no live run, step 7 has it
3. **done 2026-12-26** Split the format-specific parts out of the engine host (conversion, prompt and tool injection, cache marks, result records), with Claude Code as the only format · two-way · blocked by: none · verify: `node --test tests/replay.test.ts tests/compress.test.ts tests/requests.test.ts tests/marks.test.ts tests/tools.test.ts tests/sessions.test.ts`, with no change to those files or the fixtures
   → the host uses a `Format` interface, `src/engine/anthropic.ts` implements it; 111/111 with unchanged tests and fixtures; open: none
4. **done 2026-12-26** Folding for Codex: the second format in the engine and a reply loop for its stream. Covers joined rounds, a harness call beside ours, the round limit, usage, `[ACP]` lines, the text filter, nudges, failures, images and large results
   · two-way · blocked by: 2, 3 · verify: `node --test tests/pi-compress.test.ts tests/pi.test.ts tests/replay.test.ts`
   → Codex conversations are folded, 118/118 against a fake Codex server; Claude Code's recorded requests are unchanged; open: no live run, and how accurate the per-message sizes are, both for step 7
5. **done 2026-12-26** Sessions: the project and settings from the labelled directory, resume, `/fork`, `/tree`, `/compact`, `--no-session`, summary requests unchanged, and only the automatic compaction cancelled. The harness is
   stored with the session and shown by `mc sessions` and the page; older sessions count as Claude Code · one-way (`meta.json`) · blocked by: 4 · verify: `node --test tests/pi-sessions.test.ts tests/sessions.test.ts tests/session-commands.test.ts tests/ui.test.ts tests/ui-detail.test.ts`
   → 127/127; folds survive a restart, `/fork`, `/tree` and a model switch; open: no live run, step 7 has it
6. **done 2026-12-26** `mc on pi`, `mc off pi` and pi in `mc status`: the record, the refusal while billion-context is enabled (user or current project settings), a file pi has rewritten since, a missing helper extension · one-way
   · blocked by: 2 · verify: `node --test tests/connect-pi.test.ts tests/connect.test.ts tests/status.test.ts`
   → connects a temporary agent directory of the installed pi and undoes it; refuses every form of billion-context we know; open: the user's own pi, step 8
7. **done 2026-12-26** Live acceptance on Codex with the user's login: a fold, a `decompress`, a `search_context`, a resumed session with the folds still in effect, and a `--print` run. It also measures which reasoning Codex reports as removed after a fold and after a nudge, and how accurate the per-message sizes are · two-way · blocked by: 5, 6 · verify: `node --test tests/live-pi.ts`
   → passes on GPT-6.3 Astra and GPT-6.2 Sol; a fold costs the reasoning before it, numbers in [arch/pi.md](arch/pi.md); open: two assertions made stricter after the last live run have not run live
8. The switch, by the user, after `/impl` has finished steps 1–7 and listed the subagent plugins that work without billion-context, with how each is installed: choose and try one, remove billion-context from pi, run `mc on pi`
   · two-way · blocked by: 7 · verify: the user confirms a day of pi work with compression and subagents, and `mc status` shows pi connected without problems

**Done when.** M4's acceptance criterion passes in step 7, `npm test`, `npm run typecheck` and `npm run lint` pass, and the user confirms step 8. `/impl` leaves step 8 open.

**Open questions.** None for the user. If step 1 shows that Codex rejects hidden rounds or that pi does not fall back to HTTP, stop and return to `/grill`: ADR 0005 depends on both.

### Deferred

## Lessons

Mistakes worth not repeating that no tool can check (added by `/retro`). Each: the rule, then **Why:** the incident.
