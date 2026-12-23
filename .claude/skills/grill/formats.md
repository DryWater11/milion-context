# Glossary and ADR formats

Both live inside the spec tree (`memory/GLOSSARY.md`, `memory/adr/`), seeded at init from
what the docs already say, grown here, checked by `/bookkeep audit`; each has a row in `SPEC.md`.

## GLOSSARY.md

```md
# milion-context glossary

## <cluster>

**Figure**:
One or two sentences on what it IS, not what it does. Other terms in **bold**.
_Avoid_: canvas, window
```

- Pick one word per concept and list the rejected synonyms under `_Avoid_`.
- Only terms specific to this project, never general programming concepts.
- No implementation detail: no file names, functions or plans. That belongs in the topic files.

## ADR

`adr/NNNN-slug.md`, numbered from the highest existing one. 10–20 lines:

```md
# NNNN · <decision title> (YYYY-MM-DD)

<1–3 sentences: the context, what was decided, why.>

**Rejected:** <alternative> because <reason>. (only when the rejection is not obvious)
**Consequences:** <non-obvious downstream effects>. (optional)
```

Write one only for a choice in the code, and only when all three hold: hard to reverse, surprising without
context, a real trade-off. Process and documentation rules are not ADRs. When a later
decision replaces it, write the new ADR, mention the old approach under **Rejected**, and delete the old file
(git keeps it).
