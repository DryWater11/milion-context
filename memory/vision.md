# Vision — milion-context

> **Temporary (genesis).** This file exists until the start-point milestone M2 ships. Then `/bookkeep close` offers
> graduation: what it says is distilled into `CLAUDE.md`, `SPEC.md`, `spec_nogoal.md` and `adr/`, and this file is
> deleted. Don't link to it from code or other docs. Source: the user's brief `vision_user.md` and the init interview
> of 2026-12-24.

## What it is

A local proxy for one person's coding agents. It sits between the harness and the model API, gives the model tools to
compress and restore parts of its own history, and sends the shortened history upstream. Compression behaves as it
does in billion-context, because the engine is the same. Everything around the engine is small enough to understand:
one command connects a project, the same command disconnects it, and each session's data is one folder.

## What it is not

- **A fork of billion-context.** Only its engine is taken over; the host around it is new.
- **A general LLM gateway.** It does not route between providers, manage keys or serve other people.
- **A launcher.** The user keeps typing `claude`; nothing wraps it.

## Success criteria

1. **Same compression.** For the same recorded conversation and settings, the requests sent upstream match
   billion-context 0.1.219, except for differences listed and accepted by the user. Checked by: a replay test.
2. **Clean undo.** `mc on` followed by `mc off` leaves the settings file byte-identical, and only keys the tool owns
   are ever written. A file changed in between loses only our entries. Checked by: a test over settings files with foreign keys,
   a later edit and no file at all; a file with comments, which Claude Code rejects too, is refused.
3. **Auto mode is untouched.** Auxiliary requests are forwarded unchanged, and the server-side safety review passes
   through on main requests. Checked by: a test on recorded requests, and a live session where `/status` shows
   **Auto mode server** as `Enabled`. Matters most from 2027-02-16, when Claude Code's own fallback ends.
4. **Scoped config.** A project value overrides the global one key by key, per model where set, and `mc config`
   prints each effective value with the file it came from. Checked by: tests.
5. **Findable, deletable sessions.** A session's data is one folder; deleting that folder removes every trace of it,
   and unused sessions expire. Checked by: a test that searches the data directory for the session ID after a delete.
6. **Own upstream proxy.** All upstream traffic goes through the configured proxy, and none does when it is unset.
   Checked by: a test with a recording proxy.

## Non-goals

- **Other harnesses**, and the Claude desktop app: supporting nearly everything is what made billion-context's
  wiring hard to follow. The user runs the Claude Code CLI and the pi CLI only.
- **A launcher** (`mc claude`): the user dislikes billion-context's.
- **HTTPS interception with a local certificate:** a base URL is enough for Claude Code.
- **MySQL, self-update, several instances, access from other machines:** one user on one machine.
- **A cache chart or dollar amounts in the web UI:** the session page shows the hit rate and fold payback as numbers; prices in dollars go out of date.

## Prior art

billion-context 0.1.219, as installed on the user's machine on 2026-12-24:

- **Works well:** the compression itself; the upstream proxy setting; the web UI's summaries.
- **Global by default.** Its Claude install writes `env.ANTHROPIC_BASE_URL` (port 18789) into
  `~/.claude/settings.json`, so every project goes through it. The user did not know why the port kept being used.
- **Many moving parts for one harness:** the URL, `DISABLE_AUTO_COMPACT`, a `SessionStart` hook that re-pins the URL,
  a `SubagentStart` hook, an MCP server entry in `~/.claude.json`, and `.bili-bak` backups.
- **Session data in one file:** `~/.local/share/billion-context/sessions/index.db` is 1.2 GB, so one session cannot
  be found or removed by hand.
- **Size:** `src/launcher.ts` and `src/plugin.ts` alone are over 800 KB of source on its default branch. It supports
  many harnesses; the user runs two.
- **The user's settings there**, the starting values for ours: model context limit 256000, maximum context 85%,
  emergency threshold 97%, nudge growth 60000 tokens, upstream proxy `http://127.0.0.1:10808`.

## Decisions argued here

Already recorded: [adr/](adr/) 0001–0004.
