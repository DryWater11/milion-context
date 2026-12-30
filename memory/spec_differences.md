# milion-context — Differences from billion-context

Part of the spec; index in [SPEC.md](SPEC.md).

**The same compression** (success criterion 1 in [SPEC.md](SPEC.md)) means what billion-context 0.1.219 does for Claude Code in proxy mode with the
user's settings. `tests/replay.test.ts` checks it ([spec_test.md](spec_test.md)). Every known difference is in one of the two lists below; a new
one needs the user's approval.

pi is not covered by that check: billion-context runs inside pi there, so the requests are not compared byte for byte. The engine, prompt, tools, limits and nudges are the same ([pi.md](arch/pi.md)).

## By design

Scope, safety and storage choices.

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
| The page shows fold payback in dollars, a hit rate chart and a table of all folds | Payback in requests, the hit rate as a number and per request, one fold's cost with its block |
| Offers `acp_read_original_image` even when `jimp` is missing and nothing can be shrunk | Offered only with image shrinking on |
| `decompress` writes to any path the model names and overwrites files there | Always a new file in our own folder; the model's path only supplies the name |
| `acp_status` names billion-context, its SQLite storage and its cache routing | Names milion-context and leaves those lines out |
| A fold receipt calls every message that cannot be folded "unrecoverable media" and cites upstream issue numbers | Says it stays visible because folding would lose tool definitions or an attachment |
| A fold can turn the system message that declares tools into a user message and drop the tool definitions | The message moves to the next place the API accepts, with its tools |
| Exports a large result or an original image to a shared `retrieve/` folder | To the session's own `exports/` folder; a different file of that name is never overwritten |
| A range restore called together with a harness tool is delivered late, in some later loop round | Not delivered, like the result of every other own tool in such a reply |

## Bug fixes

billion-context gets these wrong; copying it would copy the bug. When a newer version is ported, check whether it still does.

| Bug in billion-context 0.1.219 | milion-context |
|---|---|
| Its automatic cache marks ignore the client's `system` marks and can exceed the API's limit of 4 | Counts every mark and stays within 4 |
| After a round in which every call failed, the request ends with an assistant message, which the API rejects | The calls and their full results are sent as usual |
| The filter for imitated tags can delete real text, such as code comparing with a variable named like a tag | A tag's attributes must be `tokens`, `type` or `time`; when in doubt the text stays |
| Puts an old 1-hour cache mark back into a `/compact` request that uses 5-minute marks, which the API rejects | An added mark takes the lifetime of the mark before it |
| Counts the part of a long parent's history that it no longer stores as equal when it looks for a fork's parent | That part must match too |
| Tries only the closest session as the parent of a fork whose recent history changed | Tries every saved session and takes the longest match |
| After `/compact`, a block stays when any of its messages is still present | It stays only when all of them are |
| Overlapping requests: the reply that ends last sets the context size | Only the newest request's reply does |
| Shrinks an image in a protected message, whose note then names a reference that cannot be read | Sent unshrunk |
| Reports 0 tokens at the start of each reply, so Claude Code's context size drops to 0% until the reply ends | The start carries the whole context size as `input_tokens`, which the end replaces |
| After a request without a reported size, such as a connection failure, cuts large tool results because of an estimate that can be several times too high | Cuts only on a size the API reported |

## About the reference

Source: tag v0.1.219 of `github.com/ranxianglei/billion-context`.

- Request side: `src/server/prepare-anthropic.ts`. Loop: `src/loop/core.ts`, `src/loop/adapter-anthropic.ts`. Tools: `applyRanges` in `src/stream.ts`,
  `src/decompress-shared.ts`, `src/acp-status.ts`. Images: `src/image-rescale.ts`.
- Its large-result storage (`compress.ccr`) is off unless configured; its `docs/configuration.md` says it is on, which is stale. `jimp` is an optional
  dependency and is missing from the user's install, so it shrinks no images there. That is why both are off by default here.
- Neither can compress Threads requests or a system prompt with `cache_control.scope: "global"`. A probe of Claude Code 2.1.354 (two `claude -p` Sonnet
  sessions, 10 requests) saw neither. Interactive mode, Opus and long sessions were not probed.
