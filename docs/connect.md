---
title: Connect to your install
---

# Connect to your install

The installer prints the API URL and key and saves them privately. A server install also shows them
on its welcome page with its default tier. Keep the key in your caller's private environment. Each
guide has three steps and one block to copy.

- [TypeScript backend](connect/typescript.md), including serverless callers
- [Python](connect/python.md)
- [CLI](connect/cli.md)
- [GitHub Actions](connect/action.md)
- [Agents over MCP](connect/mcp.md): [Claude Code](connect/mcp/claude.md),
  [Cursor](connect/mcp/cursor.md), [Codex](connect/mcp/codex.md),
  [VS Code and Copilot](connect/mcp/copilot.md)
- [Webhooks](connect/webhooks.md)
- [Plain HTTP](connect/http.md)
- [Rivet harness](connect/rivet.md)

## Tier boundaries

A container request needs an image and an engine. Process and Wasm refuse container images.

Process needs Landlock and seccomp, its shared UID needs mutually trusted workloads, and
internet-enabled processes share host networking. Wasm uses a virtual kernel and a shared sidecar,
with HTTP-only guest ingress. See [tiers](tiers.md) and [hosting boundaries](hosting.md#tiers-and-guarantees).
