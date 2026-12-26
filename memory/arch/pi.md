# pi — how pi's Codex requests reach the proxy

Part of the spec; index in [SPEC.md](../SPEC.md).

**Where.** `src/pi-extension.ts` (the helper extension, runs inside pi), `src/pi.ts` (reads labels and bodies in the proxy), `forwardCodex` in `src/proxy.ts`.
Why pi uses the proxy: [ADR 0005](../adr/0005-pi-through-the-proxy.md). Facts about pi and Codex: plan P5 in [spec_impl.md](../spec_impl.md).

**Built so far:** forwarding only. Nothing from pi is folded yet, and there is no `mc on pi`.

## Design

- **The helper extension** runs `mc start`, asks the proxy whether it handles pi, sets pi's Codex address to it, and labels requests. pi waits for this before its first request.
- **Labels:** `x-mc-session` (pi's session ID) and `x-mc-cwd` (the working directory, percent-encoded). The proxy removes them, and `x-mc-provider`, from every request it forwards.
- **Only Codex requests are labelled.** The extension registers a random marker header on the `openai-codex` provider; the header hook labels only requests that carry it, then removes it.
  The current model cannot decide this: a summary can go to another provider.
- **Only the path `/codex/responses`** goes to the Codex upstream (`https://chatgpt.com/backend-api`, or `mc serve --codex-upstream`). Everything else goes where it went before.
- **WebSocket** is refused with 426, and pi falls back to HTTP.
- **Conversations** have a `prompt_cache_key`; they are decoded from zstd and sent as plain JSON. **Summary requests** have neither that nor `session-id`, and keep their bytes.

## Invariants

- Codex credentials go only to a proxy that has just confirmed that it handles pi. Until then the address is port 0, where nothing can listen, so requests fail and never go to Codex directly.
- A Codex request without valid labels, or with a body that cannot be read, is refused with 409 and never forwarded.
- Our error texts avoid `500`, `502`, `timeout` and `prompt is too long`: pi reads them as a reason to retry or to compact.
- Other providers never receive our labels.

## Traps

- **Another program on our port** once got the Codex token, because the address was set before the proxy was confirmed.
- **A proxy from before M4** sends `/codex/responses` to Anthropic, token included. That is why `/_mc/status` says `pi`.
- **pi sends requests to 127.0.0.1 through `HTTP_PROXY`** unless `NO_PROXY` covers it, so the extension adds it. pi's child processes inherit that.
- **After `/reload`, models from `--models` keep the old address**: pi refreshes only the selected one. `session_start` updates the others.

## Tests

`tests/pi.test.ts` runs the installed pi with a temporary agent directory, an invented login, a fake Codex server and a guard that blocks every other connection. It is skipped when
pi is not installed. `tests/proxy.test.ts` covers the refusals.
