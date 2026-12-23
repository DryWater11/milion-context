# milion-context — Tests

Part of the spec; index in [SPEC.md](SPEC.md).

## Inventory

| Suite | Count | Run with | Notes |
|---|---|---|---|
| CLI version and usage, `tests/cli.test.ts` | 2 | `npm test` | Node's built-in runner; no framework dependency |
| Kernel smoke test, `tests/kernel.test.ts` | 1 | `npm test` | Needs the built `dist/` |
| Forwarding, `tests/proxy.test.ts` | 16 | `npm test` | Local servers only |
| `mc serve`, `tests/serve.test.ts` | 7 | `npm test` | Real CLI process, local servers |
| The kernel's own tests, `vendor/acp-kernel/tests/` | 1706 | `npm run test:kernel` | About 5 s; not part of `npm test` |

The skills carry their own tests, which `npm test` does not run: `.claude/skills/bookkeep/test_audit.py` and
`.claude/skills/pi-review/scripts/pi-run.test.mjs`.

## Running one test

`node --test tests/cli.test.ts`, or by name: `node --test --test-name-pattern="version" tests/cli.test.ts`.

## Gated / slow suites

None yet. Tests against the real Anthropic API will need their own switch, because they spend the user's quota.

## Fixtures and golden files

`tests/fixtures/` holds a self-signed certificate and key for 127.0.0.1, test only. Recorded traffic contains private content and credentials: a fixture is written by hand or scrubbed, never
a raw capture.

## Coverage gaps

1. Everything the project is for: no proxy, engine or settings code exists yet.
