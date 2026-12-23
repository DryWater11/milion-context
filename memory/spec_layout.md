# milion-context — Source Layout

Part of the spec; index in [SPEC.md](SPEC.md). One line per source file. Update it when a file is added, removed or
renamed.

## `src/`

| File | What it does | Main items | Spec |
|---|---|---|---|
| `src/cli.ts` | The `mc` command. Placeholder: prints the version, or usage with exit code 2 | — | — |

## `tests/`

| File | What it does | Main items | Spec |
|---|---|---|---|
| `tests/cli.test.ts` | Runs `src/cli.ts` as a process and checks output and exit code | — | [spec_test.md](spec_test.md) |

## Root configuration

| File | What it does | Main items | Spec |
|---|---|---|---|
| `package.json` | Scripts, the `mc` bin entry, dependency ranges | `typecheck`, `lint`, `test` | [spec_build.md](spec_build.md) |
| `tsconfig.json` | Strict type check without output; only syntax Node can strip | `erasableSyntaxOnly` | [spec_build.md](spec_build.md) |
| `eslint.config.js` | Lint rules; ignores `vendor/` and the skill scripts | `recommendedTypeChecked` | [spec_build.md](spec_build.md) |
