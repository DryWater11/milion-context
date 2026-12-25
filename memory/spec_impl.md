# milion-context — Implementation Status

**Status:** genesis; milestones M0 and M1 are shipped; M2 is built (P3) and waits for the user's trial week; M3 is built (P4) and waits for the user's look at the page. Full narrative: [history/spec_impl_detail.md](history/spec_impl_detail.md). Design: [SPEC.md](SPEC.md).

**Rules:** `/bookkeep` holds the record rules (plans, the 10-entry History, the detail file).

## History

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

**2026-12-24 · P3 step 2 · Proxy lifetime**
- `mc start` brings up one hidden background proxy and does nothing when it is up; `mc stop` ends it, and refuses while requests run unless forced.
- The proxy says who it is under `/_mc/`, closed to web pages and never forwarded. The background proxy logs to daily files, kept 7 days, with shortened session IDs.
- Not tested: the 10-second limit of `mc start`.
- Tests 213/214 with 1 skipped, kernel tests 1706/1706, typecheck and lint clean.

**2026-12-24 · P3 step 1 · Scoped config**
- Settings come from a global and a project JSON file, also per model, resolved for every request; `mc config` shows and edits them.
- Two projects in one proxy keep their own settings while their requests overlap. A broken file stops only the requests it applies to.
- The working directory is read more strictly, because it now also selects the config.
- Tests 196/197 with 1 skipped (Windows refuses to create a file link), kernel tests 1706/1706, typecheck and lint clean.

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

### P4 — M3 Web UI

**Goal.** A page served by the running proxy shows every session, what a session's context holds, the effective config and the logs. It can delete a session
and edit settings.

**Scope.** Milestone M3 in [roadmap.md](roadmap.md). Out of scope: editing or restoring blocks, cache charts, connecting or disconnecting projects, a restart
button, access from other machines, languages other than English.

**Decisions** (user, 2026-12-25)
- **Where it is built.** The user's daily `mc` runs from the main checkout, so its code stays untouched until the user says those sessions are stopped. Instead of
  `/impl`'s branch in this checkout: a second worktree `../milion-context-m3` on branch `hg/P4-web-ui`, with its own `npm ci`. Tests and live checks use a
  temporary home and their own port, never port 17980 or the real data folder. The merge into `main` waits for the user's word; after it, `mc stop` and `mc start`.
- **Opening:** `http://127.0.0.1:<port>/_mc/ui`. `mc ui` starts the proxy when needed and opens the browser. A running proxy too old to have the page gets
  a message that names `mc stop` and `mc start`.
- **Access:** no login. Everything under `/_mc/` needs our own `Host`. The page's files load only when the browser says the visit is direct or from the
  page itself. Data calls also need the header `X-MC-Control`; calls that change something also need our own `Origin`. `/_mc/status` and `/_mc/stop` stay closed to browsers. Session
  text is always shown as text, never as HTML, and a content security policy allows only the page's own files.
- **Technology:** plain HTML, CSS and JavaScript in `src/ui/`; no framework, build step or new dependency. The JavaScript is type-checked through JSDoc. The proxy reads
  these files once, at start. The page asks for new data every few seconds, and stops while its tab is hidden.
- **Pages:** tabs **Sessions** (start page, filter by project), **Config** and **Logs**; a header with the proxy's state; light or dark following the system.
- **Session list:** label, project, model, last use, size. Subagents are listed inside their parent session, each with its own detail page.
- **Label:** the first 80 characters of the user's first message, without text Claude Code adds. A new optional `label` in `meta.json`, set by the next `main` request, kept after `/compact`,
  gone with the session, never logged. A subagent's label comes from its task. No label: the page shows the ID.
- **Session detail:** layout B of the prototype (branch `prototype/P4-session-detail`, `prototypes/session-detail.html`). From the top: the chart; the size bar by
  kind; then the sent context in order with blocks in place, and beside it the selected entry, the subagents and the inactive blocks.
- **Chart:** context size per request, like billion-context's "Context trajectory": the x axis is the request number, red lines are folds, and a click on one shows its block.
  It uses the saved size samples (the last 1200 requests) and fold times. No cache-hit line.
- **Blocks:** all of them, inactive ones marked: topic, summary, tokens before and after, time; originals on click.
- **Sent context:** taken from the body that went upstream, a nudge included; every upstream round replaces it. `side_reply` and `compaction` requests do not. System prompt and tool definitions are two collapsed entries; an image is
  a placeholder with its size. Sizes per entry are estimates and marked so. Only in memory, for the 20 most recently used sessions, a subagent counting as one; dropped when the session is deleted or
  expires. After a restart the page lists the active blocks and says that the rest appears with the next request.
- **Delete:** always confirmed, with a stronger warning when the session was used in the last hour; refused while a request of the session is running.
- **Config:** global, and every project with a saved session or an `mc on` record. Each value with its source and the value it would inherit; a model
  field for per-model values. Everything `mc config set` and `unset` can change is editable, except `port`: connected projects have the old one in their settings.
  `upstreamProxy` carries a note that it needs a restart; its password never reaches the page, so the value is only replaced as a whole.
- **Config conflicts:** a save names the version of the file the page showed; if the file changed since, it is refused and the new values are shown. A broken file shows its
  error and cannot be edited. For a project without a file, the path is shown before it is created.
- **Logs:** the 7 kept days, updating live, filtered by session and by problems. Conversation request lines get `session`, the first 8 characters of the ID, and link to the session.

**Facts, 2026-12-25**
- `state.json` holds summaries and the originals of folded messages, but no text of unfolded ones.
- The proxy has one thread and session reads are synchronous today, so a page that reads many or large sessions could stall streaming replies.
- `metadata` in `src/store.ts` accepts unknown fields, so the older `mc` can read a `meta.json` with a label; it drops the label when it saves.

**Steps**
1. **done 2026-12-25** The page's frame: static files, access rules, header with the proxy's state, tabs, `mc ui`; type check and lint for `src/ui/` · two-way · blocked by: none · verify:
   `node --test tests/ui-access.test.ts` (own page allowed; foreign `Host`, `Origin` and `Sec-Fetch-Site`, and a missing header refused; `/_mc/stop` still closed to browsers; nothing forwarded)
   and `node --test tests/ui.test.ts`, which drives the installed Chrome or Edge without a new dependency and skips when there is none
   → page served at `/_mc/ui`, tests 306/308; open: `mc ui` with the real default browser
2. **done 2026-12-25** Sessions: one reader shared with `mc sessions`, which yields between folders; the label; list, project filter, delete · one-way (`label` in `meta.json`) · blocked by: 1 · verify:
   `node --test tests/session-commands.test.ts tests/sessions.test.ts tests/ui.test.ts`, with cases for a label after `/compact`, a delete during a request, and a trace search that includes the label
   → list, filter and delete in the page, tests 319/321; open: one `mc status` test failed once under load
3. **done 2026-12-25** Session detail from saved state: chart, blocks, originals, subagents · two-way · blocked by: 2 · verify: `node --test tests/ui-detail.test.ts tests/ui.test.ts`, with
   cases for a merged block, a damaged session, summary text that contains HTML, and a reply that keeps streaming while a 50 MB session is opened
   → chart, blocks, originals and subagents in the page, tests 334/336; open: not tried with a screen reader
4. **done 2026-12-25** Sent context: captured in memory, shown in order with blocks in place, and the size bar · two-way · blocked by: 3 · verify: `node --test tests/ui-detail.test.ts tests/ui.test.ts`; the
   entries match the body the fake model received, the 21st session drops the oldest, and nothing of it is written to disk
   → sent context and size bar in the page, tests 347/349; open: none
5. **done 2026-12-25** Config: view and edit · two-way · blocked by: 1 · verify: `node --test tests/config.test.ts tests/ui.test.ts`, with cases for a changed file, a broken file, a new project file, a model
   value, and a proxy password that appears in no response
   → view, save and reset per scope and model, tests 360/362; open: symbolic links not tested on Windows
6. **done 2026-12-25** Logs: `session` in request lines, the log page with filters and links · two-way · blocked by: 2 · verify: `node --test tests/lifetime.test.ts tests/ui.test.ts`; no full session ID in any log line
   → live log page with session and problem filters, tests 369/371; open: none
7. **done 2026-12-25** Live acceptance: a real Claude Code session in a temporary home, watched in the page · two-way · blocked by: 1–6 · verify: `npm run test:live` with a new case in which each of the four views
   shows that session's data while it runs, one setting is changed in the page and applies to the next request, and the session is then deleted from the overview
   → all 5 live tests pass; open: the user's look at the page

**Done when.** M3's acceptance criteria hold, `/build-gate` passes, and the user has looked at the page. P3 step 7, the trial week, goes on independently.

**Open questions.** None.

### Deferred

## Lessons

Mistakes worth not repeating that no tool can check (added by `/retro`). Each: the rule, then **Why:** the incident.
