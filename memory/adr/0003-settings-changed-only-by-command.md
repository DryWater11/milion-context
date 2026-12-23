# 0003 · Change harness settings only by an explicit command (2026-12-24)

Claude Code needs a base URL before it starts. `mc on` writes it, for the current project unless `--global` is given,
and `mc off` removes exactly what was written. Nothing else ever edits harness settings, the running proxy included.

**Rejected:** a launcher, because the user dislikes billion-context's. A plugin alone, because it cannot set Claude
Code's environment. An installer that also repairs settings later, because that is how billion-context's changes became
impossible to follow.
**Consequences:** the port is fixed. If it is taken, the proxy reports it and does not move to another one.
