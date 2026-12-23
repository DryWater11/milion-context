# Workflow — milion-context

Hourglass: hg-init, initialized 2026-12-24. The concise note of how this project is worked on. `hg-init doctor`
checks the project against it; `hg-init upgrade` and `migrate` change it. Each section is one table; a section with
no rows holds the line `(none)`.

## Spec trees

| Tree | Doc root | Plan naming | History layout |
|---|---|---|---|
| memory/ | repo root | P<n> | single: history/spec_impl_detail.md |

## Traits

| Trait | Since |
|---|---|
| lint | 2026-12-24 |
| prototype | 2026-12-24 |

## Skills

Kinds: `workflow` (the user invokes it), `sub-skill` (called by its workflow skill; description starts
`Sub-skill of /<parent>:`), `variant` (replaces its workflow skill). Provenance is "template hg-init/<skill> v<N>"
(born from, never compared), "adapted from misc <source>", or "project-made".

| Skill | Kind | Belongs to | Provenance |
|---|---|---|---|
| grill | workflow | — | template hg-init/grill v9 |
| prototype | sub-skill | grill | template hg-init/prototype v2 |
| impl | workflow | — | template hg-init/impl v4 |
| impl-pi | variant | impl | adapted from misc pi-agent; `/impl` stays, both are usable |
| build-gate | sub-skill | impl | template hg-init/build-gate v5 |
| pi-review | sub-skill | impl | adapted from misc pi-agent |
| bookkeep | workflow | — | template hg-init/bookkeep v9 |
| retro | workflow | — | template hg-init/retro v5 |

## Policy

Answers given at init; `/impl` was filled from the `impl.*` rows, `/bookkeep` from `git.rule`.

| Key | Value |
|---|---|
| impl.workspace | branch |
| impl.unit | commit (one per step on the work branch) |
| impl.push | never |
| impl.finish | ff-merge into main, after the user approves |
| impl.method | main thread |
| impl.review | `/pi-review`: pi with `openai-codex/gpt-6.3-astra`, through the proxy at `http://127.0.0.1:10808` |
| impl-pi.method | pi builds (one session per step) and pi reviews (`impl.review`), same model and proxy; the main thread orchestrates. Every other `impl.*` row applies unchanged |
| impl.remote-hosts | none |
| impl.repo-pairing | none |
| impl.integration-branch | main |
| git.rule | outside `/impl`: no commit before the user has reviewed the change |
| lint.commands | npm run lint |

## Hooks

(none)

## Genesis

| Key | Value |
|---|---|
| start-point | M2 |
| vision | memory/vision.md |
| roadmap | memory/roadmap.md |
