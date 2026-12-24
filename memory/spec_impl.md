# milion-context — Implementation Status

**Status:** genesis; milestones M0 and M1 are shipped; M2 is next and has no plan yet. Full narrative: [history/spec_impl_detail.md](history/spec_impl_detail.md). Design: [SPEC.md](SPEC.md).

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

### Deferred

- **For the M2 grill:** a password in `--upstream-proxy` is visible in the process list; the config file should be the place for it.
- **Import billion-context's existing sessions.** Not asked for; its `index.db` is 1.2 GB. Old sessions would restart
  uncompressed when moved over.

## Lessons

Mistakes worth not repeating that no tool can check (added by `/retro`). Each: the rule, then **Why:** the incident.
