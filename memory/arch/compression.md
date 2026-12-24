# Compression — the engine and the reply loop

Part of the spec; index in [SPEC.md](../SPEC.md).

**Where.** `src/engine/host.ts` (the only module that imports the kernel), `src/loop.ts` (joins upstream rounds into one reply),
`src/claude-code.ts` (which requests take part), `converse` in `src/proxy.ts`. Defaults: `src/settings.ts`. Which requests are
compressed: [claude-code.md](claude-code.md). Beside the host in `src/engine/`: `inject.ts` (prompt, tools, nudges), `budget.ts` (context size), `marks.ts`
(cache marks), `receipt.ts` (what the model reads after a `compress`, and the breaker).

## Design

- The harness always sends its full history. Each request is folded again from that history and the session's state; the harness never
  sees a fold.
- State is kept per key: the session ID, plus the agent ID for a subagent. In memory only, until plan P2 step 5.
- Our tools are added to the request, and our prompt is appended to `system`. A harness tool with one of our names is dropped.
- **Rounds.** A reply that calls only our tools is not finished: the calls run, and the request goes upstream again with the new fold plus
  the rounds so far. A reply that also calls a harness tool goes back to the harness. After 10 rounds the reply ends with `max_tokens`,
  which Claude Code resumes from.
- **The joined stream** has one `message_start` (usage 0, because the last round's is not known yet), renumbered blocks without our calls, and the last
  round's `message_delta` with the merged usage.
- The context size given to the kernel is the last reply's input tokens, cached ones included. When the last request got no usage report,
  it is an estimate of the body sent. A committed compress lowers it until the shorter request is sent.
- **Committing a compress.** Only a fold that shrinks the context is committed. A kernel rejection still commits the returned state, because it
  holds the dead references later nudges must avoid. Repeated failures arm the breaker, which tells the model to stop.
- **Nudges** are a trailing user message in the request only. A nudged request answered with a 4xx takes back the "shown" stamps and holds nudges
  until a request succeeds.
- A fold stays when its request fails later: it is still valid for the history the harness sends again.

## Invariants

- System, tools and unknown body fields are the same in every round of a request.
- Tool-use IDs, thinking signatures and the `message_delta` fields (`safeguard_results` sits in its `delta`) pass unchanged.
- A request carries at most 4 cache marks, counting `system`, tools and blocks the converter passes through raw.
- After a failed compress the current fold is reused: folding again could mark a nudge as shown that is never sent.
- Our calls run only when the stop reason is `tool_use`: a reply cut off by a limit may hold half a call.
- A failure of our own code ends the request with an `invalid_request_error`; it never goes on uncompressed.

## Traps

- **Leaving the `for await` loop over a reply destroys it.** At `message_stop` the HTTP reply is still open, so returning there looked
  like an upstream failure and cut off Claude Code. The loop reads to the end. Local fake servers that end at once hide this.
- **The kernel's converter throws on a `tool_result` without `content`**, which the API allows; the host fills in an empty string.
- **The kernel never folds the first user message.** A fold that includes it reports success and leaves that text in place.
- **`safeguard_results` is keyed by tool-use ID**, so a joined-away round has none the harness could use.

## Tests

`tests/compress.test.ts` with a scripted fake model; `tests/requests.test.ts`, `tests/budget.test.ts`, `tests/marks.test.ts` and
`tests/receipts.test.ts` for the parts; `tests/replay.test.ts` against billion-context; `live compress in auto mode` in `tests/live.ts` with real Claude Code.
