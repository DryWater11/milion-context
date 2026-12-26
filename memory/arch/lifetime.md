# Lifetime — starting, stopping and logging the background proxy

Part of the spec; index in [SPEC.md](../SPEC.md).

**Where.** `src/lifetime.ts` (`mc start`, `mc stop`, the client of the control address), `src/control.ts` (the control address, inside the proxy),
`src/logs.ts` (the background proxy's log files), `shutdown` in `src/proxy.ts`.

## Design

- **`mc start`** returns at once when our proxy answers on the configured port. Otherwise it starts `mc serve` hidden and detached, with `MC_BACKGROUND=1`, and
  waits up to 10 s until it answers. It prints nothing on success, because Claude Code adds a hook's output to the model's context, and exits 2 with one line on
  every failure, because only then does Claude Code show it to the user.
- **The control address:** `GET /_mc/status` (name, version, whether it has the page and handles [pi](pi.md), process ID, start time, uptime, requests in progress) and `POST /_mc/stop`. A stop names the process ID and start
  time of the proxy it is meant for; another one answers 412 and goes on. With requests in progress it answers 409, unless forced.
- A timeout or a reset is undecided and is tried again for about 4 s. Only an answer that is not ours means another program holds the port.
- **Logs:** `~/.local/share/milion-context/logs/<local date>.log`, written only by the background proxy: requests, warnings and a crash. Files older than 7 days are deleted at start
  and at each local midnight. Foreground `mc serve` prints instead.

## Invariants

- No process ID file, and nothing is killed by process ID except a child that `mc start` started itself and that did not come up.
- Two starts at once leave one proxy, and both succeed.
- Nothing under `/_mc/`, however it is spelled, is forwarded. `status` and `stop` need the header `X-MC-Control`, our own `Host`, and no `Origin` or `Sec-Fetch-Site`, so a web
  page cannot call them. The page and its data have their own rules: [web-ui.md](web-ui.md).
- A session or agent ID is in a log only as its first 8 characters. No request content, credentials or quoted JSON.
- A log that cannot be written never breaks a request.
- The first record a process adds to an existing file starts on a new line: a crash can leave the last one cut off. Readers skip lines that are not valid JSON.

## Traps

- **"No answer" is not "another program".** Image encoding blocks the proxy's only thread, and a stopping proxy resets connections; both once gave a false error.
- **Between two control calls the proxy can be replaced** by another `mc start`, so checking first and stopping second is not enough.
- **The background proxy must not keep the caller's directory** as its working directory: Windows would lock it.
- **An unasked `101` reply** ends a Node request without `response` or `error`; without a handler, `mc start` ended with no message.
- **`mc start` closes the proxy's stderr** once it answers. The first later write there, a kernel warning through `console.warn`, ended the proxy with `EPIPE`
  in the middle of all sessions. In the background, `console` now writes to the log, and errors of stderr itself are ignored.
- **Dropping unknown warnings from the log** hid the reasons for real errors. They are kept, and only IDs, credentials and quoted content are removed.

## Tests

`tests/lifetime.test.ts`: real background proxies in a temporary home on free ports. No test triggers the 10-second limit of `mc start`.
