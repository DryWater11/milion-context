# Mechanism catalogue — index

One file per mechanism: how the project does something every feature relies on, the decisions behind it, what must
stay true, the bugs that must not come back, and the tests.

**Adding a mechanism:** its rules go into its topic's file; a new topic gets a file with the same sections (a
**Where** head, then Design, Invariants, Traps, Tests) and a row here; when to read it is said only in that row.

| Topic | Read when the work touches | Covers |
|---|---|---|
| [claude-code.md](claude-code.md) | how Claude Code reaches the proxy, its settings keys, which requests are compressed, auto mode, subagents | `ANTHROPIC_BASE_URL`, hint headers, request classes, `mc on`, `mc off` and `mc status`, the start hook |
| [pi.md](pi.md) | how pi reaches the proxy, the helper extension, the request labels, Codex requests | the Codex address, labels, which Codex requests are refused, failures |
| [forwarding.md](forwarding.md) | the proxy server, the upstream client, headers, streaming, cancelling, the upstream proxy | what is forwarded unchanged and what is not, error replies, socket leaks |
| [compression.md](compression.md) | the engine host, the kernel, our tools and prompt, the loop that joins rounds, session state | folding per request, rounds, the joined stream, what survives |
| [config.md](config.md) | settings and their defaults, the config files, `mc config`, how a request finds its project | precedence, the project search, broken files |
| [web-ui.md](web-ui.md) | the page, its data addresses `/_mc/api/`, `mc ui` | who may ask, how a view refreshes, browser tests |
| [lifetime.md](lifetime.md) | `mc start`, `mc stop`, the control address `/_mc/`, the log files | one background proxy, who may stop it, what a log may hold |

## The layers

**Built:** the proxy server, the upstream client, the Claude Code adapter, the engine host, the session store, the settings editor and the web UI. The pi adapter (M4) is **partly built**: it forwards and folds Codex requests and keeps pi's sessions ([pi.md](pi.md)); `mc on pi` is planned in P5 in [spec_impl.md](../spec_impl.md).

```
cli (mc)  ──► settings editor        web UI ──► /_mc/api/
   │                                                    │
   └────────────► proxy server ◄────────────────────────┘
                     │
          harness adapter (Claude Code; pi in M4)
                     │
          session store ◄── engine host ──► vendor/acp-kernel
                     │
               upstream client ──► upstream proxy ──► model API
```

- **Data flow:** the harness sends its full history → the adapter classifies the request → an auxiliary request is
  forwarded unchanged; a conversation request goes through the engine with the session's state → the shortened
  request goes upstream → the reply streams back, except calls to the compression tools, which the proxy answers.
- **Seams:** only the engine host imports `vendor/acp-kernel`; only the settings editor writes Claude Code settings;
  only the session store touches the session folders, only the config module the config files, only the log module the logs, only the settings editor its records; only the upstream client
  opens outbound connections, and only `src/lifetime.ts` calls the proxy itself.
- **Enforced by:** import rules in `eslint.config.js` for the kernel (only `src/engine/`) and outbound connections (only
  `src/upstream.ts`, and plain `http` in `src/lifetime.ts`), and file access (only `src/store.ts`, `src/sessions.ts`, `src/config.ts`, `src/connect.ts` and `src/logs.ts`, and `src/control.ts` for the page's files).
  Only `src/connect.ts` may name a Claude Code settings file.
