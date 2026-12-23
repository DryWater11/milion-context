# Forwarding — how a request passes through unchanged

Part of the spec; index in [SPEC.md](../SPEC.md).

**Where.** `src/proxy.ts` (server side, one completion callback per request) and `src/upstream.ts` (the only module that
opens outbound connections).

## Design

- Bodies are piped, never buffered or decompressed. Headers are copied from `rawHeaders`, so order, case and repeats survive.
- Changed on purpose: `Host`, hop-by-hop headers, and the headers `Connection` names.
- `node:http`/`node:https`, not `fetch`, because `fetch` decompresses replies.
- The upstream proxy goes to the agent's `proxyEnv` explicitly. For an `http:` upstream the client writes the absolute target
  and `Proxy-Authorization` itself: Node 24's rewrite cannot do that with raw header arrays.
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

## Tests

`tests/proxy.test.ts`, against local servers only.
