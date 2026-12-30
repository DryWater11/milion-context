# Interface, dependency and test-seam decisions

Read this when a grill decision sets a module's interface, where a dependency is cut, or where a test reaches in.
Adapted from the codebase-design skill of github.com/mattpocock/skills (MIT). These are design words only: the
project's `GLOSSARY.md`, ADR rules and approval gates win wherever they speak.

## Words

- **Module**: anything with an interface and an implementation (function, class, library, subsystem).
- **Interface**: everything a caller must know to use it correctly: signatures, but also invariants, ordering,
  error modes, required configuration, threading and performance.
- **Depth**: behaviour a caller or test can reach per unit of interface it must learn. Deep = small interface,
  much behind it; shallow = the interface is nearly as complex as what it hides.
- **Seam**: the place where behaviour can be altered without editing there; where the interface lives.
- **Adapter**: a concrete thing filling a seam (the real backend, the test stand-in).

## Questions to ask

1. **Deletion test.** Imagine removing the layer. If the complexity vanishes, it was a pass-through: cut it. If it
   reappears in every caller, it earns its keep. Say which in the question.
2. **The interface is the test surface.** Tests cross the same seam callers do. A test that has to reach past the
   interface says the module is the wrong shape.
3. **One adapter is a hypothetical seam; two make a real one.** Propose a seam only when something actually varies
   across it (production and a test stand-in count as two).
4. **Dependencies by kind.** In-process (merge and test directly), local stand-in available (test with it), owned
   but remote (a port with a real and an in-memory adapter), third-party (an injected port, mocked in tests).
5. **Accept dependencies, return results.** Prefer an interface that takes what it needs and returns a value over
   one that builds its own dependencies or mutates its arguments.

## Design it twice (costly choices)

For a one-way door, or an interface many callers will learn: sketch two genuinely different interfaces (for
example, the smallest possible one against one shaped for the most common caller) before recommending. For each:
the interface, a call site, what it hides, its dependencies, where it is thin. Compare them on depth, where change
will concentrate, and seam placement, then recommend one (or a hybrid) in the question. Parallel subagents for the
sketches only when the user asks for them and you have them.
