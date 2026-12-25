# milion-context — Implementation Status

**Status:** genesis; milestones M0 and M1 are shipped; M2 is built (P3) and waits for the user's trial week; M3 is shipped (P4). Full narrative: [history/spec_impl_detail.md](history/spec_impl_detail.md). Design: [SPEC.md](SPEC.md).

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

**2026-12-24 · P3 step 3 · Settings editor**
- `mc on` connects a project or, with `--global`, every project; `mc off` restores the settings file byte for byte, or removes only our entries if it was edited since.
- The start hook runs without a shell. An interrupted `mc on` can be undone.
- Not tested here: settings files that are symbolic links. `mc on` has not been run on real settings yet.
- Tests 253/255 with 2 skipped, kernel tests 1706/1706, typecheck and lint clean.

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

### Deferred

## Lessons

Mistakes worth not repeating that no tool can check (added by `/retro`). Each: the rule, then **Why:** the incident.
