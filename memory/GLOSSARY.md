# milion-context glossary

The project's words, one per concept. Format: `.claude/skills/grill/formats.md`. `/grill` adds terms as they settle.

## Parts

**Harness**:
The coding agent program whose traffic is served: the Claude Code CLI or the pi CLI.
_Avoid_: client, host, agent

**Proxy**:
The local server between a **harness** and the model API.
_Avoid_: gateway, daemon

**Upstream proxy**:
The user's own network proxy that the **proxy** sends its outbound traffic through.
_Avoid_: outer proxy, VPN

**Kernel**:
billion-context's compression engine, `acp-kernel`, as copied into this repo.
_Avoid_: core, ACP

**Helper extension**:
The small pi extension that wires pi to the **proxy**. It never folds anything.
_Avoid_: plugin, adapter, client

## Compression

**Session**:
One **harness** conversation and the compression state that belongs to it.
_Avoid_: conversation, thread

**Block**:
A range of messages replaced by a summary the model wrote. It can be restored.
_Avoid_: fold, chunk

**Nudge**:
A note added to a request that asks the model to compress.
_Avoid_: reminder, hint

**Marker**:
A line the **proxy** writes into a reply to show the user what was compressed or restored.
_Avoid_: receipt, notice

**Large result**:
A tool result stored beside its **session** and replaced in requests by an excerpt.
_Avoid_: CCR, spill

**Sent context**:
The messages of a **session**'s latest request as they went upstream, after folding.
_Avoid_: view, current context, prompt

## Requests and settings

**Project**:
A git repository, all its worktrees included, or a plain folder outside git. It can have its own config file.
_Avoid_: workspace, repo

**Connected**:
Said of a **project** whose **harness** settings send its traffic to the **proxy**.
_Avoid_: enabled, installed, active

**Start hook**:
The **harness** hook that starts the **proxy** when a **session** begins and the proxy is down.
_Avoid_: bootstrap, launcher

**Auxiliary request**:
A request the **harness** makes for itself, such as a session title or a safety check, that belongs to no turn.
_Avoid_: side request, background call

**Scope**:
Where a setting applies: global (every project) or project. A project value wins.
_Avoid_: level, layer
