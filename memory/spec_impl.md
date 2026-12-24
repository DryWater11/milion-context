# milion-context — Implementation Status

**Status:** genesis; milestones M0 and M1 are shipped; M2 is planned as P3. Full narrative: [history/spec_impl_detail.md](history/spec_impl_detail.md). Design: [SPEC.md](SPEC.md).

**Rules:** `/bookkeep` holds the record rules (plans, the 10-entry History, the detail file).

## History

**2026-12-24 · P2 step 8 · Live acceptance, M1 complete**
- One real Claude Code session compresses, searches and decompresses through `mc serve`; after a proxy restart, `claude --resume` still sends the summary, not the file.
- Our own failure now answers 409 with `x-should-retry: false`: after a 400, Claude Code 2.1.354 sent 12 more variants of the request.
- The accepted differences moved from the plan to [spec_differences.md](spec_differences.md).
- All three live tests pass; tests 181/181, kernel tests 1706/1706, typecheck and lint clean.

**2026-12-24 · P2 step 7 · Image shrinking**
- Off by default. When on, PNG, JPEG and BMP images above 1600 px or 100 KB go upstream smaller, with a note; `acp_read_original_image` returns the original.
- `jimp` 1.6.1 is the first runtime dependency, loaded only when an image qualifies.
- New replay case `image`, recorded from a temporary copy of billion-context. One new accepted difference: images in protected messages stay as they are.
- Tests 181/181, kernel tests 1706/1706, typecheck and lint clean; the live compress test and a real session with shrinking on pass.

**2026-12-24 · P2 step 6 · Large-result storage**
- Off by default. When on, tool results of about 4000 tokens or more are replaced by a short placeholder, and `acp_retrieve` returns the original.
- Originals live in the session's `state.json`; retrieved large ones go to its `exports/`. `decompress` can restore part of a block.
- The last replay case passes, so no comparison is `todo`. Two new accepted differences: export location, range restore beside a harness tool.
- Tests 170/170, kernel tests 1706/1706, typecheck and lint clean; the live compress test and a real session with storage on pass.

**2026-12-24 · P2 step 5 · Session folders**
- Each session's state, info file, exports and subagents live in one folder under `~/.local/share/milion-context/sessions/`.
- Compression survives a proxy restart, resume and fork; `/compact` drops old blocks; a damaged state file stops only that session.
- Real sessions showed that every `/compact` failed with an API error over mixed cache marks; fixed. Five new accepted differences.
- Tests 156/156 plus 1 todo, kernel tests 1706/1706, typecheck and lint clean; the live compress test and a real `/compact` pass.

**2026-12-24 · P2 step 4 · Other tools and visible markers**
- `decompress`, `search_context` and `acp_status` run in the proxy; `[ACP]` lines show the user what happened and never go upstream.
- Eight more replay cases pass; 4 are `todo` for steps 5 and 6. Four new accepted differences: export location, status text,
  failed rounds, a stricter text filter.
- A real session showed that a failed call ended the turn with an API error, as billion-context's request would; fixed.
- billion-context's text filter could cut off a real answer; ours keeps the text when in doubt.
- Tests 115/115 plus 4 todo, kernel tests 1706/1706, typecheck and lint clean; the live compress test passes.

**2026-12-24 · P2 step 3 · Matching requests**
- Prompt, tool list, message references, nudges, token counts, cache marks and reasoning now match billion-context's requests.
- Six more replay cases pass; the remaining 12 are `todo` for steps 4–6. One new accepted difference: cache marks never exceed 4.
- `decompress`, `search_context` and `acp_status` are offered but answer "not available yet" until step 4.
- Tests 81/81 plus 12 todo, kernel tests 1706/1706, typecheck and lint clean; the live compress test passes.

**2026-12-24 · P2 step 2 · Replay test**
- `tests/replay.test.ts` compares our requests with those recorded from billion-context 0.1.219 for 17 invented conversations.
- All 18 comparisons still differ and are `todo` with the step that must fix each; re-recording changes nothing.
- It showed that large-result storage and image shrinking are off on the user's machine. The user decided: build both, off by default; no `acp_cache`.
- Tests 41/41 plus 18 todo, kernel tests 1706/1706, typecheck and lint clean.

**2026-12-24 · P2 step 1 · Compress, end to end**
- The model's `compress` calls run inside the proxy, and the rounds are joined into one reply; state is in memory.
- Works live in auto mode with `safeguard_results` intact, so ADR 0002 stands.
- Tests 40/40, kernel tests 1706/1706, typecheck and lint clean. Prompt, nudges and markers do not match billion-context yet (steps 2–4).

**2026-12-24 · P1 step 4 · Live acceptance, M0 complete**
- Real Claude Code sessions with streaming, a tool, a subagent and auto mode pass through `mc serve` (`npm run test:live`, 22 s).
- Auto mode's server-side review gets through: requested and answered in both `main` requests of a probe session.
- Tests 26/26, kernel tests 1706/1706, typecheck and lint clean. The user confirmed the interactive check.

**2026-12-24 · P1 step 3 · mc serve**
- `mc serve [--port] [--upstream] [--upstream-proxy]` runs the proxy on 127.0.0.1:17980, with one JSON line per request.
- A taken port exits 1; Ctrl+C exits within about a second, even with a stalled upstream proxy.
- Tests 26/26, kernel tests 1706/1706, typecheck and lint clean. A real Ctrl+C in a terminal is not tested.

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
- Settings files are strict JSON. Project local settings override user settings. Edits to them reload in running sessions; whether a changed
  `env.ANTHROPIC_BASE_URL` does is not checked.
- The first prompt is sent after the synchronous `SessionStart` hooks finish. A background process must have its output redirected, or the hook takes up to 10 s
  longer. Exit code 2 shows stderr to the user, and the session goes on.
- Claude Code excludes `settings.local.json` from git only when it writes the file itself. `mc on` warns when git does not ignore the file.
- Today `createEngine` in `src/engine/host.ts` builds one config for the whole proxy, and `eslint.config.js` allows file access only in `src/store.ts`.

**Steps**
1. Scoped config: a config module, `mc config` with `set` and `unset`, and the engine taking its settings per request, tested with two projects at the same time;
   `mc serve` reads `port` and `upstreamProxy`, and its options override them · one-way · blocked by: none ·
   verify: `node --test tests/config.test.ts tests/serve.test.ts tests/replay.test.ts` exits 0
2. Proxy lifetime: `/_mc/`, `mc start`, `mc stop` and the log files · two-way · blocked by: 1 · verify: `node --test tests/lifetime.test.ts tests/proxy.test.ts` exits 0
3. Settings editor: `mc on` and `mc off` with the record and the start hook, tested over settings files with foreign keys, unusual formatting, a later edit, an existing base URL,
   comments (refused) and no file; a lint rule keeps settings writes in this module · one-way · blocked by: 2 · verify: `node --test tests/connect.test.ts` and `npm run lint` exit 0
4. `mc status` · two-way · blocked by: 3 · verify: `node --test tests/status.test.ts` exits 0
5. Session list, delete and expiry; a test searches the whole data folder, logs included, for the full session ID after a delete · two-way · blocked by: 2 ·
   verify: `node --test tests/session-commands.test.ts tests/sessions.test.ts` exits 0
6. Live acceptance in a temporary project: `mc on`, the start hook brings the proxy up before the first model request, a project value is in effect, `mc off`
   leaves the settings file byte-identical · two-way · blocked by: 4, 5 · verify: `MC_LIVE_UPSTREAM_PROXY=http://127.0.0.1:10808 npm run test:live`,
   `npm run typecheck`, `npm run lint`, `npm test` and `npm run test:kernel` all exit 0
7. One-week trial, by the user, after `/impl` has finished steps 1–6: put `mc` on the PATH (`npm link`), set `upstreamProxy`, remove billion-context
   with its own command, run `mc on` where wanted · two-way · blocked by: 6 · verify: the user confirms a week without billion-context and without
   editing a settings file by hand, and `/status` shows **Auto mode server** as `Enabled`

**Done when.** M2's acceptance criteria hold: success criteria 2, 4 and 5 in [vision.md](vision.md) pass as tests, and the user confirms the trial week. `/impl` leaves step 7
open; M2 is not shipped before it.

**Open questions.** None block step 1.

### Deferred

- **Import billion-context's existing sessions.** Not asked for; its `index.db` is 1.2 GB. Old sessions would restart
  uncompressed when moved over.

## Lessons

Mistakes worth not repeating that no tool can check (added by `/retro`). Each: the rule, then **Why:** the incident.
