# milion-context — Implementation Status

**Status:** genesis; milestone M0 is shipped; M1 is planned as P2. Full narrative: [history/spec_impl_detail.md](history/spec_impl_detail.md). Design: [SPEC.md](SPEC.md).

**Rules:** `/bookkeep` holds the record rules (plans, the 10-entry History, the detail file).

## History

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

**2026-12-24 · P1 step 2 · Forwarding core**
- `src/proxy.ts` and `src/upstream.ts` forward requests and replies unchanged, through the upstream proxy when set.
- Lint rules now hold the kernel and outbound seams.
- Tests 19/19, kernel tests 1706/1706, typecheck and lint clean. Trailers and 1xx replies other than 100 are not forwarded.

## Plans

### P2 — M1 Compression in Claude Code

**Goal.** The model compresses, restores and searches its own history in Claude Code through `mc serve`, sends upstream what
billion-context 0.1.219 would send, and keeps its state across `claude --resume`.

**Scope.** Milestone M1 in [roadmap.md](roadmap.md), with its acceptance criteria. Out of scope: `mc on`, config files, session
list, delete and expiry (M2); the web UI (M3); pi (M4). Until M2, test sessions get their settings by hand.

**Decisions** (user, 2026-12-24)
- **"The same"** means what billion-context 0.1.219 does for Claude Code in proxy mode with the user's settings. Every
  difference is on the list below; a new one needs the user's approval.
- **Host code** is our own and small. Logic is ported function by function where the output must match, with credit.
- **Settings** are built-in defaults in one module: context limit 256000, maximum 85%, emergency 97%, nudge growth 60000 tokens;
  everything else as billion-context's defaults.
- **Loop:** the proxy runs calls to its own tools. A reply with only such calls is continued upstream, at most 10 rounds; a reply
  that also calls a harness tool goes back to the harness. Wrong tool input is returned to the model as an error.
- **Visible markers** (`[ACP] Compressed …`) are written into the reply and stripped from later requests.
- **Two extras, built but off by default** (user, 2026-12-24, after step 2 showed that the user's billion-context does neither): **large tool
  results** (about 4000 tokens or more) are stored and replaced by an excerpt, with `acp_retrieve`; **images** are shrunk to 1600 px, with
  `acp_read_original_image`, using `jimp` 1.6.1, the first runtime dependency. While one is off, its tool is not offered.
- **Request classes:** `main`, `subagent` and `workflow` are compressed; `auxiliary` is forwarded unchanged. Without a class label:
  forward unchanged and warn on stderr, never guess.
- **Session folder:** `~/.local/share/milion-context/sessions/<project>/<session-id>/` with `state.json`, `meta.json` (project, dates, model),
  the stored large results, and one subfolder per subagent, which has its own state. Deleting the folder removes everything.
- **Resume** loads the state. A fork (`--fork-session`) copies the original's state when its history matches; then they are independent.
- **Claude Code's compaction:** `DISABLE_AUTO_COMPACT=1` is set by hand in M1 and by `mc on` in M2. After a manual `/compact`, blocks
  whose messages are gone are dropped.
- **Our own failure stops the request:** an unreadable state file or a crash in compression returns an Anthropic-shaped error of a kind
  Claude Code does not retry (400; checked live). It names the failure, the session folder and the way out: retry, or delete the folder.
  Nothing goes upstream, the state file is not touched, and other sessions and auxiliary requests keep working. If the reply
  has already started, the error is sent as a stream error event.

**Accepted differences from billion-context**

| billion-context 0.1.219 | milion-context |
|---|---|
| Answers Claude Code's client-side auto mode checks itself with "allow" | Forwards them unchanged |
| Makes its own summary calls when a request exceeds the model's window | Forwards it; the user sees the API's error |
| Recognizes side requests by their text | Uses the request class label only |
| Forwards the request unchanged when compression fails | Stops it with an error |
| Other harnesses, API formats and the MCP/plugin mode | Not built |
| One database for all sessions | One folder per session |
| Optional features that are off with the user's settings | Not built, except large-result storage and image shrinking |
| Offers `acp_cache`, a report on prompt-cache hits | Not built |
| Offers `acp_read_original_image` even when `jimp` is missing and nothing can be shrunk | Offered only with image shrinking on |
| Its automatic cache marks ignore the client's `system` marks and can exceed the API's limit of 4 | Counts every mark and stays within 4 |
| `decompress` writes to any path the model names and overwrites files there | Always a new file in our own folder; the model's path only supplies the name |
| `acp_status` names billion-context, its SQLite storage and its cache routing | Names milion-context and leaves those lines out |
| After a round in which every call failed, the request ends with an assistant message, which the API rejects | The calls and their full results are sent as usual |
| The filter for imitated tags can delete real text, such as code comparing with a variable named like a tag | A tag's attributes must be `tokens`, `type` or `time`; when in doubt the text stays |
| Puts an old 1-hour cache mark back into a `/compact` request that uses 5-minute marks, which the API rejects | An added mark takes the lifetime of the mark before it |
| Counts the part of a long parent's history that it no longer stores as equal when it looks for a fork's parent | That part must match too |
| Tries only the closest session as the parent of a fork whose recent history changed | Tries every saved session and takes the longest match |
| After `/compact`, a block stays when any of its messages is still present | It stays only when all of them are |
| Overlapping requests: the reply that ends last sets the context size | Only the newest request's reply does |
| Exports a large result or an original image to a shared `retrieve/` folder | To the session's own `exports/` folder; a different file of that name is never overwritten |
| Shrinks an image in a protected message, whose note then names a reference that cannot be read | Sent unshrunk |
| A range restore called together with a harness tool is delivered late, in some later loop round | Not delivered, like the result of every other own tool in such a reply |

**Facts, 2026-12-24.** Source: tag v0.1.219 of `github.com/ranxianglei/billion-context`.
- Request side: `src/server/prepare-anthropic.ts`. Loop: `src/loop/core.ts`, `src/loop/adapter-anthropic.ts`. Tools: `applyRanges` in `src/stream.ts`,
  `src/decompress-shared.ts`, `src/acp-status.ts`. Images: `src/image-rescale.ts`.
- billion-context cannot compress Threads requests or a system prompt with `cache_control.scope: "global"`. A structure-only probe of
  Claude Code 2.1.354 (two `claude -p` Sonnet sessions, 10 requests, with a subagent and auto mode) saw neither. Interactive mode, Opus and long
  sessions were not probed. A request of either kind is forwarded unchanged with a warning.
- `compress.ccr` is off unless configured (`src/server/handle.ts`, "CCR is opt-in on every lane"); billion-context's `docs/configuration.md` says
  it is on, which is stale. `jimp` is an optional dependency and is missing from the user's install.
- Claude Code puts `system` messages inside `messages` and moves its `cache_control` marks each turn.

**Steps**
8. Live acceptance: in one real session the model compresses, decompresses and searches; the proxy restarts; after `claude --resume` the
   compressed history is still in effect; a damaged state file shows its error once, without retries · two-way · blocked by: none · verify:
   `MC_LIVE_UPSTREAM_PROXY=http://127.0.0.1:10808 npm run test:live`, `npm run typecheck`, `npm run lint`, `npm test` and `npm run test:kernel` all exit 0

**Done when.** M1's acceptance criteria hold, no replay case is `todo`, and every allowed difference is in the table above.

**Open questions.** None block step 1. Defaults chosen while writing the plan, for the user to check in review:
- `compaction` and `side_reply` requests carry the whole history, so they get the session's existing blocks too, as the replay test
  shows billion-context does; forwarded unchanged, `/compact` could exceed the model's window.
- No header names the project. `<project>` comes from the working directory Claude Code writes into its prompt, or is `unknown-project`. A
  session's folder never moves once created.

### Deferred

- **For the M2 grill:** a password in `--upstream-proxy` is visible in the process list; the config file should be the place for it.
- **Import billion-context's existing sessions.** Not asked for; its `index.db` is 1.2 GB. Old sessions would restart
  uncompressed when moved over.

## Lessons

Mistakes worth not repeating that no tool can check (added by `/retro`). Each: the rule, then **Why:** the incident.
