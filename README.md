# milion-context

A local proxy that lets Claude Code and pi's Codex models manage their own context in long coding sessions. The model chooses which older messages to replace with summaries. It can search the original history or retrieve details later without expanding the whole conversation again.

milion-context uses [acp-kernel](https://github.com/ranxianglei/acp-kernel) and code adapted from [billion-context](https://github.com/ranxianglei/billion-context), both by ranxianglei. The compression engine is vendored unchanged from billion-context `v0.1.219`. See [how compression works](docs/how-it-works.md).

## Use at your own risk

This is an experimental proxy. It changes client settings, rewrites the conversation history sent to the model, and stores original conversation content locally. Summaries can omit important details. Try it on a non-critical project first, and use the disconnect commands below to switch back.

## Getting started

Tested on Windows 11. You need Node.js 24.5 or newer and a working Claude Code or pi installation. For pi, sign in to Codex and use an `openai-codex` model; other pi providers are unaffected. Disconnect billion-context for the client you want to switch before enabling milion-context.

From the repository checkout in PowerShell:

```powershell
npm ci
$mc = (Resolve-Path .\src\cli.ts).Path
node $mc --version
```

`npm ci` builds the vendored kernel. Keep the checkout in place while connected: the Claude Code startup hook and the pi extension point to it.

| Client | Connect | Disconnect |
| --- | --- | --- |
| Claude Code, one project | `node $mc on` from the project directory | `node $mc off` from that directory |
| Claude Code, all projects | `node $mc on --global` | `node $mc off --global` |
| pi, all projects (Codex only) | `node $mc on pi` | `node $mc off pi` |

Start a new client session after connecting. Restart existing sessions after disconnecting. The proxy starts on demand and listens on `127.0.0.1:17980` by default.

## Inspecting and configuring the proxy

```powershell
node $mc status        # Check client connections
node $mc ui            # Open the local dashboard: sessions, context, settings, logs
node $mc config        # Show effective settings and where they came from
node $mc sessions      # List saved sessions for the current project
```

If your network requires an upstream HTTP proxy, set `upstreamProxy` explicitly with `node $mc config set upstreamProxy <url> --global` (replace `<url>` with your proxy URL).

The proxy stores session data, including original content retained for retrieval, under `~/.local/share/milion-context`. Treat that directory as sensitive. Use `node $mc sessions delete <id>` to remove a saved session.

Folding can invalidate part of the upstream prompt cache, so the savings depend on how long the session continues. Codex can also discard earlier reasoning after a fold. See the [design notes](memory/SPEC.md) for scope and known limitations.

## License

Original milion-context code and documentation are under the [MIT License](LICENSE). Upstream material retains its own terms, including the attribution requirements in the [billion-context license](LICENSE.billion-context) and the [vendored acp-kernel license](vendor/acp-kernel/LICENSE).
