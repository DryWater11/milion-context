# Mechanism catalogue — index

One file per mechanism: how the project does something every feature relies on, the decisions behind it, what must
stay true, the bugs that must not come back, and the tests.

**Adding a mechanism:** its rules go into its topic's file; a new topic gets a file with the same sections (a
**Where** head, then Design, Invariants, Traps, Tests) and a row here; when to read it is said only in that row.

| Topic | Read when the work touches | Covers |
|---|---|---|
| [claude-code.md](claude-code.md) | how Claude Code reaches the proxy, its settings keys, which requests are compressed, auto mode, subagents | `ANTHROPIC_BASE_URL`, hint headers, request classes, the start hook |

## The layers

**Planned, not built.** `/grill` settles the modules in P1; only the direction and the seams below are decided.

```
cli (mc)  ──► settings editor        web UI (M3) ──► admin API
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
  only the session store touches the data directory; only the upstream client opens outbound connections.
- **Enforced by:** nothing yet. P1 decides whether an ESLint import rule can hold the seams.
