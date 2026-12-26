# milion-context — Build and Environment

Part of the spec; index in [SPEC.md](SPEC.md).

## Environment

- **Windows 11, Node 24.11.1** (from nvm). Node runs the TypeScript sources directly, so there is no build step, except for the vendored kernel. Node 24.5
  is the minimum (`proxyEnv`).
- **Python** is needed only for the skill scripts: `C:/Users/pyram/miniconda3/envs/based/python.exe`. Never the
  Python on `PATH`, and never conda's `base` environment.
- **Upstream proxy** at `http://127.0.0.1:10808`. Claude Code's settings already export it as `HTTP_PROXY` and
  `HTTPS_PROXY`.
- **Port 18789 belongs to billion-context**, which the user's Claude Code sessions run through, possibly including the
  one doing the work. Never stop that process, reuse its port, or edit `~/.claude/settings.json` or `~/.pi`.

## Dependencies

One runtime dependency: `jimp` 1.6.1 (image shrinking, loaded only when used). Development only, pinned by `package-lock.json`:

| Package | Installed | Constraint |
|---|---|---|
| `typescript` | 6.0.3 | Stay below 6.1: `typescript-eslint` 8.77.0 declares `typescript >=4.8.4 <6.1.0`, and npm's latest is 7.1.2 |
| `eslint`, `@eslint/js` | 10.17.0, 10.0.1 | — |
| `typescript-eslint` | 8.77.0 | Decides the TypeScript range above |
| `@types/node` | 24.19.5 | Same major version as Node |

**Vendored:** `vendor/acp-kernel` ([ADR 0001](adr/0001-unmodified-kernel-copy.md)), never edited by hand. Its origin is in
`vendor/acp-kernel.json`; its attribution is in `README.md`. Code imports it as `#acp-kernel`, `#acp-kernel/wire`,
`#acp-kernel/panel` or `#acp-kernel/persist`.

## Commands

| Command | Does | Checked 2026-12-24 |
|---|---|---|
| `npm install` | Installs the development packages | yes, took 3 minutes |
| `npm ci` | The same, exactly from the lock file; also compiles the kernel (`prepare`) | yes |
| `node src/cli.ts serve --upstream-proxy http://127.0.0.1:10808` | Runs the proxy on 127.0.0.1:17980 | yes, by `test:live` on another port |
| `node src/cli.ts config` | Shows the settings for the current directory; `set` and `unset` edit them | yes, through its tests |
| `node src/cli.ts start`, `node src/cli.ts stop [--force]` | Starts or stops the background proxy | yes, through its tests |
| `node src/cli.ts on [--global]`, `node src/cli.ts off [--global]` | Connects or disconnects Claude Code; edits its settings file | yes, through its tests |
| `node src/cli.ts ui` | Opens the page of the running proxy, starting it if needed | yes, through its tests |
| `node src/cli.ts status` | Shows whether Claude Code here goes through the proxy, and what is wrong; only reads | yes |
| `node src/cli.ts sessions [--all]`, `node src/cli.ts sessions delete <id> [--force]` | Lists or deletes saved sessions | yes, in a temporary home |
| `npm run test:live` | Live test, see [spec_test.md](spec_test.md) | yes |
| `npm run test:live-pi` | Live test of pi on Codex, see [spec_test.md](spec_test.md) | yes |
| `npm run prepare` | Compiles the kernel alone, after an update | yes |
| `npm run test:kernel` | The vendored kernel's own tests | yes |
| `node scripts/update-kernel.ts --tag vX.Y.Z --proxy http://127.0.0.1:10808` | Replaces the kernel copy; about a minute | yes |
| `npm run typecheck` | `tsc --noEmit`, and the same for `src/ui/`: the build check | yes |
| `npm run lint` | ESLint with the type-checked recommended rules; any warning fails | yes |
| `npm test` | All tests in `tests/` | yes |
| `node src/cli.ts --version` | Runs the CLI | yes, through its test |

The full gate is `/build-gate`. The spec audit command is in `/bookkeep`.

## Gotchas

- **Only strippable TypeScript.** Node removes types without compiling, so `enum`, `namespace` and constructor
  parameter properties fail at run time. `erasableSyntaxOnly` makes the type check reject them. Relative imports name
  the `.ts` file.
- **The kernel's sources import `./x.js`** for files that are `x.ts`, so Node cannot run them directly. The app uses the
  compiled `dist/`; the kernel's tests use `scripts/kernel-resolver.ts`.
- **Is the kernel copy unmodified?** `git ls-tree HEAD vendor/acp-kernel` must show the `tree` in `vendor/acp-kernel.json`. Windows
  git does not see executable bits: a new upstream script needs `git update-index --chmod=+x <file>` to match.
- **`npm install` can outlast a 2-minute tool timeout.** Run it in the background.

## Debugging

Nothing project-specific yet.

## Release checklist

None: a private, unversioned tool.
