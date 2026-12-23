# 0001 · Use an unmodified copy of billion-context's kernel (2026-12-24)

Compression must behave as it does in billion-context. Its engine, `acp-kernel`, does no I/O and is a separate
package, so we copy `kernel/` from the billion-context tag v0.1.219 (kernel 0.0.223) into `vendor/acp-kernel`, never
edit it, and replace it as a whole with a script when the user wants a newer one.

**Rejected:** the npm package `acp-kernel`, because it stopped at 0.0.101 in October 2026 while the installed
billion-context carries the unpublished 0.0.223. A rewrite, because "the same behavior" would be large and hard to prove.
**Consequences:** the project is TypeScript on Node. The license is MIT plus an attribution term: documentation must
say that milion-context uses acp-kernel and billion-context, with links to both. The copy is not the whole behavior:
billion-context's `src/` also holds request-level logic (tool handling, limits before sending), which our host rebuilds.
