# Forwarding — how a request passes through unchanged

Part of the spec; index in [SPEC.md](../SPEC.md).

**Where.** `src/proxy.ts` (server side, one completion callback per request) and `src/upstream.ts` (the only module that
opens outbound connections). `mc serve` in `src/cli.ts` runs them.

## Design

This describes requests that are not compressed; for conversations see [compression.md](compression.md), for pi's Codex requests [pi.md](pi.md).

- Bodies are piped, never buffered or decompressed. Headers are copied from `rawHeaders`, so order, case and repeats survive.
- Changed on purpose: `Host`, hop-by-hop headers, and the headers `Connection` names.
- `node:http`/`node:https`, not `fetch`, because `fetch` decompresses replies.
- `mc serve` listens on 127.0.0.1 only, on port 17980 unless [configured](config.md). A taken port is an error, never a fallback: Claude Code's settings hold the port.
- Paths under `/_mc/` are answered by the proxy itself, see [lifetime.md](lifetime.md).
- stdout carries one JSON line per request (a log file for the [background proxy](lifetime.md)), the `Completion` fields and nothing else; everything else goes to stderr.
- The upstream proxy goes to the agent's `proxyEnv` explicitly. For an `http:` upstream the client writes the absolute target
  and `Proxy-Authorization` itself: Node 24's rewrite cannot do that with raw header arrays.
- A Codex conversation connection failure adds `network` to the completion: error code, socket reuse, elapsed milliseconds in that round and phase (`connect`, `upload`, `waiting` for headers after local flush, or `response`), whether the socket reported an error or just ended (`closed`), and the time until the tunnel and TLS were ready (`connectMs`, missing if they never were).
  `waiting` can also be a reset during the upload: Node counts a body as sent once the local proxy or the kernel has taken it. These are local observations, not proof of which hop failed.
  A successful one adds `connection` for its last round: `reused` and `connectMs`.
- Not forwarded: trailers, and 1xx replies other than `100 Continue`. Header blocks over 1 MiB are refused.

## Invariants

- The request target never changes the upstream host (`//host/x` and `http://host/x` included).
- No timeout, retry or body size limit of our own; Node's server defaults for these are switched off.
- A client that leaves cancels its upstream request. An upstream failure after the headers aborts the client's
  connection; it never ends the reply as if complete.
- Exactly one completion callback per request. It carries no query, body or header value except the request class.
- The environment's proxy variables are never used.
- Error messages name the host and the error code, never a URL with credentials.

## Traps

- **An upload can outlive its reply.** After an early 413, the reply has finished but the upload has not; cancelling only on the
  reply's `close` leaked the upstream socket.
- **A pipelined second reply may never emit `close`** when the client leaves, so the socket's `close` is watched as well.
- **Node answers `Expect` by itself** (100 or 417) unless `checkContinue` and `checkExpectation` are handled.
- **Node silently drops headers beyond 2000** unless `maxHeadersCount` is 0.
- **`NODE_USE_ENV_PROXY` works only when set before Node starts**, so its test runs in a child process.
- **The agent does not track a socket still waiting for CONNECT**, so `agent.destroy()` leaves it open. `mc serve` ends the process
  a second after the signal regardless. A client that leaves at that moment leaves the socket to the proxy to close.
- **Windows cannot send SIGINT to a child process**: `kill` skips the handlers, so the tests raise the signal inside it.

## Tests

`tests/proxy.test.ts` and `tests/serve.test.ts`, against local servers only; `npm run test:live` with real Claude Code.
