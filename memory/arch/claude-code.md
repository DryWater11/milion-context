# Claude Code — how it connects to the proxy

Part of the spec; index in [SPEC.md](../SPEC.md).

**Where.** Forwarding: [forwarding.md](forwarding.md). `mc on` and `mc off`: `src/connect.ts`; `mc status`: `src/status.ts`. For pi: [pi.md](pi.md). Facts are from the Claude Code docs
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
| `env.DISABLE_AUTO_COMPACT` = `1` | Keeps Claude Code's own compaction from competing with the model's |
| one `SessionStart` hook | Runs `mc start`. In exec form with full paths to Node and `src/cli.ts`, so it needs no shell; after moving either, run `mc on` again |

A plugin cannot do this alone: the documented plugin manifest has no field that sets Claude Code's own environment.

### Connecting and disconnecting

- The project file is the one Claude Code reads: at the git root, or the main checkout's for a linked worktree. `--global` follows `CLAUDE_CONFIG_DIR`. At the home folder plain
  `mc on` is refused, because `.claude` there holds the personal settings.
- `mc on` refuses a file that is not strict JSON and any of the three keys with another value, shown without URL paths or credentials. Entries that already had our value are not ours.
- **The record**, `~/.local/share/milion-context/connections/<hash of the settings path>.json`, holds the original bytes, what was written and which entries are ours. It is written before the settings
  file, marked pending with the hash of the file as it was, and finalized after. A pending record is resolved against the file as it is now.
- `mc off` restores the original bytes, or deletes a file `mc on` created, if nothing changed since; otherwise it removes only our unchanged entries and says which it left. It does not stop the proxy.
- Running `mc on` again updates the port and the hook and keeps the first original.

### Status

- `mc status` only reads: it never starts, stops, repairs or finalizes anything. Exit code 0 without problems, 1 with. Not being connected is not a problem.
- It merges the settings as Claude Code does: the user's file, `.claude/settings.json` in the current directory itself, then `.claude/settings.local.json` at the git root. Hooks of all files add up.
  Managed and command-line settings are not read. In the home folder the second file is the user's own and counts once.
- Its advice must work when followed: `mc on` refuses a key with another value, a broken hook is repaired in its own file, and a shared project file is never to be edited for us.
- Files and key names are shown; values are not, except protocol, host and port of a base URL.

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
- Settings change only through `mc on` and `mc off`, and `mc off` never undoes an edit made by someone else.
- Header and body fields are open lists: an unknown one is forwarded, never rejected.

## Traps

- **A custom base URL changes Claude Code itself:** Remote Control is off, and some defaults differ from a direct
  connection. No proxy code can undo that.
- **Auto mode's fallback ends on 2027-02-16.** Until then Claude Code falls back to its own classifier requests when
  the review does not get through, which can hide a broken pass-through.
- **Whether `DISABLE_AUTO_COMPACT` is needed is unverified.** billion-context sets it so that Claude Code's own
  compaction does not compete with the model's.
- **The start hook must finish before the first model request.** Claude Code 2.1.354 waits for it: in the live test the first request reached a proxy that the hook had just started, without a retry.
- **A hook's background process keeps the hook open** for up to 10 s longer unless its output is redirected (docs).
- **Claude Code keeps `settings.local.json` out of git only when it writes the file itself**, so `mc on` warns when git does not ignore it.
- **A changed `env` in a settings file is applied again in running sessions** according to the docs; not tested.
- **A write can fail between the record and the settings file, or right after it.** Then the record and the file disagree; dropping the record there once left the proxy's URL in the settings for good.
- **Large numbers and duplicate keys** in a settings file do not survive an edit, because the file goes through `JSON.parse`; only the exact restore keeps them.

## Tests

`tests/connect.test.ts`: the real CLI over settings files in a temporary home, with writes that fail on purpose. `tests/status.test.ts`: the report, and that following its advice leaves none.

`npm run test:live`: `mc on`, the start hook, a project setting and `mc off`; streaming, a tool, a subagent, auto mode, a compression, and a restart with `claude --resume`, with the installed Claude Code. It checks that the
`safeguard_results` for a tool call arrive on a joined reply.
