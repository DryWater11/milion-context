# Claude Code — how it connects to the proxy

Part of the spec; index in [SPEC.md](../SPEC.md).

**Where.** Forwarding: [forwarding.md](forwarding.md). `mc on` and `mc off` are **planned** for M2. Facts are from the Claude Code docs
(`llm-gateway-protocol`, `env-vars`, `permission-modes`, `plugins-reference`), read on 2026-12-24 with 2.1.354 installed,
unless marked **unverified**.

## Design

### Settings, written by a command

`mc on` writes to the project's `.claude/settings.local.json`; `mc on --global` writes to `~/.claude/settings.json`
([ADR 0003](../adr/0003-settings-changed-only-by-command.md)). The keys:

| Key | Why |
|---|---|
| `env.ANTHROPIC_BASE_URL` | Routes the traffic. Alone, it keeps the user's claude.ai login as the active credential |
| `env.CLAUDE_CODE_GATEWAY_HINT_HEADERS` = `1` | Makes Claude Code label each request; off by default on a custom URL |
| `env.DISABLE_AUTO_COMPACT` = `1` | Keeps Claude Code's own compaction from competing with the model's; set by hand until M2 |
| one `SessionStart` hook | Starts the proxy when it is down. The port is fixed, so the URL never needs rewriting |

A plugin cannot do this alone: the documented plugin manifest has no field that sets Claude Code's own environment.

### Which requests are compressed

By the `x-claude-code-request-class` header: `main`, `subagent` and `workflow` are conversations; `auxiliary` (titles,
classifiers, summaries) is forwarded unchanged; `compaction` is Claude Code's own summary request and `side_reply` a side question, and both
carry the whole history, so they are folded too. No class label: forwarded unchanged with a warning. So are Threads requests and a
system prompt with a global cache scope. Conversations are
keyed by `x-claude-code-session-id`, plus `x-claude-code-agent-id` when present.

### Compression tools

Served inside the proxy, not through MCP ([ADR 0002](../adr/0002-compression-tools-inside-the-proxy.md)).

## Invariants

- The server-side auto mode review passes through: the `anthropic-beta` value (currently
  `dangerous-tool-use-2026-09-03`), the `safeguards` body field, the reply's `safeguard_results`, and tool-use IDs
  are never dropped or rewritten.
- `Authorization` and the rest of `anthropic-beta` are forwarded, or the subscription login stops working.
- Header and body fields are open lists: an unknown one is forwarded, never rejected.

## Traps

- **A custom base URL changes Claude Code itself:** Remote Control is off, and some defaults differ from a direct
  connection. No proxy code can undo that.
- **Auto mode's fallback ends on 2027-02-16.** Until then Claude Code falls back to its own classifier requests when
  the review does not get through, which can hide a broken pass-through.
- **Whether `DISABLE_AUTO_COMPACT` is needed is unverified.** billion-context sets it so that Claude Code's own
  compaction does not compete with the model's.
- **That a `SessionStart` hook finishes before the first model request is unverified.** billion-context relies on it.

## Tests

`npm run test:live`: streaming, a tool, a subagent, auto mode, a compression, and a restart with `claude --resume`, with the installed Claude Code. It checks that the
`safeguard_results` for a tool call arrive on a joined reply.
