# Config — where a setting's value comes from

Part of the spec; index in [SPEC.md](../SPEC.md).

**Where.** `src/config.ts` (reading, validating, resolving and editing both files), `src/settings.ts` (the defaults), `requestDirectory` in
`src/store.ts` (a request's working directory). `src/proxy.ts` resolves per request; `mc config` in `src/cli.ts` and the page (`page` in `createConfig`, see [web-ui.md](web-ui.md)) show and edit.

## Design

- Two strict JSON files: global `~/.config/milion-context/config.json` and project `.milion-context.json`. `port`, `upstreamProxy` and
  `sessionExpiryDays` are global only; `largeResults` and `images` cannot be set per model.
- **Precedence, key by key:** project model value, project value, global model value, global value, default. A model key matches every model ID that
  contains it; the longest match that sets the key wins.
- **The working directory** is the one the request's prompt names, else the one saved for the session, else for a subagent its parent session's. None: the
  global config, with one warning. Only a line that consists of the field and an absolute path counts, and `Primary working directory:` beats the other forms.
- **The project file** is the nearest one upward. At the root of a linked worktree the search continues from the main checkout, not from the folder above the
  worktree. A new file goes to the git root (the main checkout's for a worktree), or to the current directory outside git.
- The files are read again for each conversation request; that request keeps its settings for all its rounds. `mc serve` reads `port` and `upstreamProxy`
  once, and its options override them.
- `mc config set` and `unset` validate the whole file before an atomic write, keep the other keys, and write through a symbolic link. No lock: of two
  edits at the same moment, one can be lost. The page's saves also compare the file with the version shown, right before the rename.

## Invariants

- A broken file stops the conversation requests it applies to with a 409 that names the file and key, before anything goes upstream or a
  session changes. Other projects and auxiliary requests go on.
- Requests of different projects never share settings, also when they overlap.
- No output shows the password in `upstreamProxy`, a user name without a password, or a query, including errors about an invalid file.
- With no config files, requests are exactly those of the defaults.

## Traps

- **Prose can name a directory.** The first "working directory:" anywhere in a prompt once decided the session's folder; for a config that would pick another project's file.
- **A bare repository has no main checkout**: only a common git directory named `.git` has one beside it.
- **`JSON.parse` errors quote the file**, credentials included, so they are never passed on.
- **Decoding as UTF-8 replaces damaged bytes silently**, and an edit would save the replacement; the decoder is strict. A byte order mark is
  accepted, because Windows PowerShell writes one.

## Tests

`tests/config.test.ts` and `tests/serve.test.ts`; `tests/replay.test.ts` for the defaults. The config tests refuse to run when a folder above the temporary one
holds a config file or a git checkout, because the upward search would find it.
