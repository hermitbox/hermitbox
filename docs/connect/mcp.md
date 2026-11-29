---
title: Connect agents over MCP
---

# Connect agents over MCP

Connect agents to a remote Hermitbox install over stdio.
On the machine where you ran the installer, use the keyless setup in [Use with your agent](../agents.md).

1. Install the [Hermitbox CLI](cli.md) on the machine running your agent.
2. Launch the agent with `HERMITBOX_API_URL` and `HERMITBOX_API_KEY` in its private environment.
3. Merge this into project `.mcp.json`, restart, and ask for project defaults, a sandbox,
   hello and cleanup. Use an image only when the default tier is container.

```json
{
  "mcpServers": {
    "hermitbox": {
      "type": "stdio",
      "command": "hermitbox",
      "args": ["mcp"],
      "env": {
        "HERMITBOX_API_URL": "${HERMITBOX_API_URL}",
        "HERMITBOX_API_KEY": "${HERMITBOX_API_KEY}"
      }
    }
  }
}
```

Choose the file your agent reads: [Claude Code](mcp/claude.md), [Cursor](mcp/cursor.md),
[Codex](mcp/codex.md), or [VS Code and Copilot](mcp/copilot.md). Their variable syntax differs.
A named unavailable isolation or capability is refused.
[MCP tools and transports](../mcp.md), [tier boundaries](../tiers.md).
