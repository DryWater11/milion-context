# milion-context — Build and Environment

Part of the spec; index in [SPEC.md](SPEC.md).

## Environment

- **Windows 11, Node 24.11.1** (from nvm). Node runs the TypeScript sources directly, so there is no build step.
- **Python** is needed only for the skill scripts: `C:/Users/pyram/miniconda3/envs/based/python.exe`. Never the
  Python on `PATH`, and never conda's `base` environment.
- **Upstream proxy** at `http://127.0.0.1:10808`. Claude Code's settings already export it as `HTTP_PROXY` and
  `HTTPS_PROXY`.
- **Port 18789 belongs to billion-context**, which the user's Claude Code sessions run through, possibly including the
  one doing the work. Never stop that process, reuse its port, or edit `~/.claude/settings.json` or `~/.pi`.

## Dependencies

No runtime dependencies. Development only, pinned by `package-lock.json`:

| Package | Installed | Constraint |
|---|---|---|
| `typescript` | 6.0.3 | Stay below 6.1: `typescript-eslint` 8.77.0 declares `typescript >=4.8.4 <6.1.0`, and npm's latest is 7.1.2 |
| `eslint`, `@eslint/js` | 10.17.0, 10.0.1 | — |
| `typescript-eslint` | 8.77.0 | Decides the TypeScript range above |
| `@types/node` | 24.19.5 | Same major version as Node |

**Planned:** `vendor/acp-kernel` ([ADR 0001](adr/0001-unmodified-kernel-copy.md)), with its attribution.

## Commands

| Command | Does | Checked 2026-12-24 |
|---|---|---|
| `npm install` | Installs the development packages | yes, took 3 minutes |
| `npm ci` | The same, exactly from the lock file | not run |
| `npm run typecheck` | `tsc --noEmit`: the build check | yes |
| `npm run lint` | ESLint with the type-checked recommended rules; any warning fails | yes |
| `npm test` | All tests in `tests/` | yes |
| `node src/cli.ts --version` | Runs the CLI | yes, through its test |

The full gate is `/build-gate`. The spec audit command is in `/bookkeep`.

## Gotchas

- **Only strippable TypeScript.** Node removes types without compiling, so `enum`, `namespace` and constructor
  parameter properties fail at run time. `erasableSyntaxOnly` makes the type check reject them. Relative imports name
  the `.ts` file.
- **The kernel's sources import `./x.js`** for files that are `x.ts`, so Node cannot run them directly. It has its own
  `tsup` build. P1 decides how the copy is built.
- **`npm install` can outlast a 2-minute tool timeout.** Run it in the background.

## Debugging

Nothing project-specific yet.

## Release checklist

None: a private, unversioned tool.
