---
title: Connect to your install
---

# Connect to your install

The installer prints the API URL and key and saves them privately. A server install also shows them
on its welcome page with its default tier. Keep the key in your caller's private environment. Each
guide has three steps and one block to copy.

- [TypeScript backend](typescript.md), including serverless callers
- [Python](python.md)
- [CLI](cli.md)
- [GitHub Actions](../integrations/github-actions.md)
- [Agents over MCP](../integrations/mcp.md): [Claude Code](../integrations/claude.md),
  [Cursor](../integrations/cursor.md), [Codex](../integrations/codex.md),
  [VS Code and Copilot](../integrations/vscode.md)
- [Webhooks](../guides/webhooks.md)
- [Plain HTTP](http.md)
- [Rivet harness](../integrations/rivet-harness.md)

## Tier boundaries

A container request needs an image and an engine. Process and Wasm refuse container images.

Process needs Landlock and seccomp, its shared UID needs mutually trusted workloads, and
internet-enabled processes share host networking. Wasm uses a virtual kernel and a shared sidecar,
with HTTP-only guest ingress. See [tiers](../reference/tiers.md) and [hosting boundaries](../hosting/index.md#tiers-and-guarantees).
