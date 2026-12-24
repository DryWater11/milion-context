# 0002 · Serve the compression tools inside the proxy (2026-12-24)

The model needs tools such as `compress` and `decompress`. The proxy adds them to each conversation request and
answers the calls itself, so the harness needs no extra setup and there is one path to understand.

**Rejected:** an MCP server, as in billion-context's plugin mode (its proxy mode serves the tools itself, as we do),
because it is a second process and a second settings entry that must find the proxy's session state, and the user could
not tell which path was in use.
**Consequences:** the harness never sees these calls, so the proxy must continue the turn upstream and join the
replies into one stream. **Unverified** with streaming and auto mode's server-side review: plan P2
starts with this, and this decision is reopened if it fails.
