# 0005 · Connect pi through the proxy, with a helper extension only for wiring (2026-12-26)

pi's Codex traffic goes through the same proxy as Claude Code's, so there is one architecture for both harnesses. pi has no start
hook in its settings and cannot switch off only its automatic compaction there, so a small extension does the wiring: it starts
the proxy, points Codex at it, labels requests and cancels automatic compaction. It never reads or changes the conversation.

**Rejected:** folding inside a pi extension, through its `context` hook. It needs less code, covers every provider and runs
without the proxy, but it would be a second way to fold, show and debug a session.
**Consequences:** the proxy needs a second reply loop for the Codex format, which is private and can change without notice. Only
Codex is covered; another provider format is new work. WebSocket is refused, so pi falls back to HTTP. Without the proxy, Codex
requests in pi fail instead of going out uncompressed.
