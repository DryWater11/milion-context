# milion-context — Non-goals

Part of the spec; index in [SPEC.md](SPEC.md). Decided by the user on 2026-12-24. Building one of these needs the user's decision first.

- **Being a fork of billion-context.** Only its engine is taken over ([ADR 0001](adr/0001-unmodified-kernel-copy.md)); the host around it is ours.
- **Being a general LLM gateway.** It does not route between providers, manage keys or serve other people.
- **Other harnesses, and the Claude desktop app.** The user runs the Claude Code CLI and the pi CLI only. Supporting nearly everything is what made billion-context's wiring hard to follow.
- **A launcher** (`mc claude`). The user keeps typing `claude` ([ADR 0003](adr/0003-settings-changed-only-by-command.md)).
- **HTTPS interception with a local certificate.** A base URL is enough.
- **MySQL, self-update, several instances, access from other machines.** One user on one machine.
- **A cache chart or dollar amounts in the web UI.** The session page shows the hit rate and fold payback as numbers; prices in dollars go out of date.
