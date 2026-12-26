# pi — how pi's Codex requests reach the proxy and are folded

Part of the spec; index in [SPEC.md](../SPEC.md).

**Where.** `src/pi-extension.ts` (the helper extension, runs inside pi), `src/pi.ts` (reads labels and bodies in the proxy), `forwardCodex` in `src/proxy.ts`, `src/engine/responses.ts` (the Codex format), `src/codex-loop.ts` (joins the rounds), `src/connect.ts` and `src/pi-entries.ts` (`mc on pi`, `mc off pi`).
Why pi uses the proxy: [ADR 0005](../adr/0005-pi-through-the-proxy.md).

## Design

- **The helper extension** runs `mc start`, asks the proxy whether it handles pi, sets pi's Codex address to it, and labels requests. pi waits for this before its first request.
- **Labels:** `x-mc-session` (pi's session ID), `x-mc-cwd` (the working directory, percent-encoded) and, in a fork, `x-mc-parent` (the parent's ID, read from the header line of its session file). The proxy removes them, and `x-mc-provider`, from every request it forwards.
- **Only Codex requests are labelled.** The extension registers a random marker header on the `openai-codex` provider; the header hook labels only requests that carry it, then removes it.
  The current model cannot decide this: a summary can go to another provider.
- **Only the path `/codex/responses`** goes to the Codex upstream (`https://chatgpt.com/backend-api`, or `mc serve --codex-upstream`). Everything else goes where it went before.
- **WebSocket** is refused with 426, and pi falls back to HTTP.
- **Conversations** have a `prompt_cache_key`; they are decoded from zstd and sent as plain JSON. **Summary requests** have neither that nor `session-id`, and keep their bytes.

## Connecting

- **`mc on pi`** adds one string, the full path of `src/pi-extension.ts`, to `extensions` in `settings.json` of pi's agent directory (`PI_CODING_AGENT_DIR` or `~/.pi/agent`), for all projects. **`mc off pi`** removes only that string.
  The record is the one of [claude-code.md](claude-code.md), in the same folder; its name is the hash of `pi`, a zero byte and the settings path, so it is never taken for a project.
- pi rewrites its settings file often, so an exact restore is rare and removing our entry is the usual case. Both sides take pi's lock, the directory `settings.json.lock`. A lock that stays is reported, never broken.
- **Open pi sessions** load the extension with `/reload`, but need a restart after `mc off pi`: cached model addresses keep pointing to the proxy.
- **billion-context enabled in pi** makes `mc on pi` refuse before it writes, and `mc status` report a problem. The rule is: when in doubt, refuse. We do not copy pi's resolver.
  - Personal settings are judged alone, because the connection is for all projects. The current project's settings can add a problem, never remove one.
  - Every `packages` entry counts, duplicates too, because a project entry with `autoload: false` can make pi keep both. Local packages and extension folders are searched for a contained copy.
- Messages name the file and the index of an entry, never its value: an address can contain a password.

## Folding

The engine, prompt, tools and limits are those of [compression.md](compression.md). Different for Codex:

- **Our prompt** goes into the leading developer item, our tools into the leading `additional_tools` item, or else into top-level `tools`. Later declarations never change them, because that would lose the prompt cache.
- **Rendering an item.** It goes out in its original form only when all its parts are visible and unchanged apart from the kernel's tag. In every other case it is built from the kernel's view alone, and loses ids,
  annotations and part structure.
- **Untracked items** (tool declarations, `configuration_update`) keep their place; those inside a folded range follow its summary.
- **Rounds.** After 10 rounds the reply ends as `completed`: `incomplete` makes pi compact and send the request again. Everything visible after a harness call is held until our `[ACP]` lines are out, so pi gets items in Codex's order.
- **The terminal event ends a reply**, not the end of the connection. A last event without its blank line counts, incomplete JSON does not.
- **Encrypted reasoning** is counted at a quarter token per character until usage arrives; then the unexplained input is shared among the reasoning items of that request. The shares are kept in memory for 20 sessions,
  so after a restart the estimate is used until the next reply. Requests with encrypted reasoning do not train the image rate or the text ratio.
- **Removed reasoning.** Codex reports reasoning it left out in `input_transformations`. Those items count as 0 tokens and give a fold no saving. From GPT-6.2 on it removes reasoning that follows an edit of
  earlier input (`prefix_mismatch`, from pi's source), and a fold is such an edit.
  Measured live on 2026-12-26 with GPT-6.3 Astra and GPT-6.2 Sol, small sessions: right after a fold all encrypted reasoning in the request was removed (2 of 2, 3 of 3), and it stayed removed; a nudge that left the
  history cost 1 of 2 items without any fold.
- **Accuracy of sizes**, same runs, on ordinary TypeScript: the sum per message is 14–27% too high before the first usage arrives, mostly within 6% after it, 19% too high once right after a fold, and 15–44% too high in the
  first request after a restart, when the reasoning shares are gone. The estimate of a whole request counts characters and is 2–3.5 times too high on purpose; it is used only when there is no usable report.

## Subagents

Not built here; pi has plugins for them. A subagent that runs as its own pi process, or loads the user's extensions, is an ordinary pi session for us, with its own folds.
`pi-subagents` runs foreground subagents inside the parent process: they inherit our provider address but not our header hook, so their requests carry no labels and get 409. Its setting
`subagents.defaultSubagentOnlyExtensions` in pi's `settings.json`, with the path of our helper, fixes that. Tried offline with `pi-subagents` 0.91.0 and `billion-context-pi-subagents` 0.1.1; the second needs no setting.

## Sessions

- **Message identity.** A tool call or result is known by its content plus its call ID, which pi keeps across Codex models, restarts and forks (`responseWire` in `src/engine/budget.ts`). Plain text and reasoning have
  no call ID and are known by content, as for Claude Code.
- **Sleeping folds.** `/tree` can return to any earlier point, also to before a compaction, so nothing is deleted. A fold whose messages are not all in the history goes dormant: it is neither sent nor shown to the model, and its
  originals stay on disk until the session is deleted or expires. It wakes only when the history was switched, never while it just continues (`branch` in `src/engine/adoption.ts`).
- **Missing reasoning does not count**, because pi drops the reasoning of another model after a switch. `reasoningIds` in `state.json` (pi only, optional) remembers which folded messages were reasoning.
- **Overlapping folds** from different branches: the one that covers more messages is active, the newer one on a tie.
- **A fork** can start from an earlier message, so it is shorter than its parent and history matching would miss it. The label names the parent; without it, the usual matching decides, among pi sessions only.
- **Compaction.** The extension cancels only pi's automatic one (`threshold`), and only while our proxy handles a Codex model. `/compact` and the recovery after a too long prompt run as usual.
- **`meta.json`** holds `harness: "pi"`. A session without the field is Claude Code's. A session ID saved by the other harness is refused.

## Facts about pi and Codex

Found on 2026-12-26 with pi 1.11.0. "Live" means tested against Codex on GPT-6.3 Astra and GPT-6.2 Sol, "fake" against an invented Codex server, "source" read in pi's installed code.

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

## Invariants

- `acp_retrieve`, `decompress` and `search_context` see only the current history and its active folds, never another branch.
- Text the kernel removed never goes to Codex, and text it kept goes out exactly once, in the kernel's order. A test folds every single part of a sample history, and many ranges, to check this.
- Codex credentials go only to a proxy that has just confirmed that it handles pi. Until then the address is port 0, where nothing can listen, so requests fail and never go to Codex directly.
- A Codex request without valid labels, or with a body that cannot be read, is refused with 409 and never forwarded.
- Our error texts avoid `500`, `502`, `timeout` and `prompt is too long`: pi reads them as a reason to retry or to compact.
- Other providers never receive our labels.
- When our code fails, the request stops: 409 before the reply starts, a `response.failed` after. It is never sent unfolded.

## Traps

- **Another program on our port** once got the Codex token, because the address was set before the proxy was confirmed.
- **A proxy from before M4** sends `/codex/responses` to Anthropic, token included. That is why `/_mc/status` says `pi`.
- **pi sends requests to 127.0.0.1 through `HTTP_PROXY`** unless `NO_PROXY` covers it, so the extension adds it. pi's child processes inherit that.
- **After `/reload`, models from `--models` keep the old address**: pi refreshes only the selected one. `session_start` updates the others.
- **Rebuilding a changed item from its original** sent removed text again, twice: a partly folded opening message, and a clipped answer with inline `<think>` text. Hence the rendering rule above.
- **The kernel protects every part that shares the opening message's `wireIndex`**, so only its first part keeps one.
- **Recognising messages by content alone** let a sleeping fold of `read(A) → X` wake on a branch that held `read(B) → X` and `read(A) → Y`; the new result never reached Codex. Hence the call IDs.
- **Known limits of the check:** a copy that pi skips because of `.gitignore`, or whose filter excludes every extension, is still refused. `mc status` can miss that another package switched our helper off, and can
  report a false override when a project names our helper in other letter case.
- **pi decides retries from the error text.** A lost connection to Codex names its error code, so pi may retry that one, as it would without the proxy.

## Tests

`tests/pi.test.ts` runs the installed pi with a temporary agent directory, an invented login, a fake Codex server and a guard that blocks every other connection. It is skipped when
pi is not installed. `tests/proxy.test.ts` covers the refusals, `tests/pi-compress.test.ts` the folding, `tests/pi-sessions.test.ts` the sessions, `tests/connect-pi.test.ts` connecting. `tests/live-pi.ts` runs live, see [spec_test.md](../spec_test.md).
