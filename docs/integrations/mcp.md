---
title: Connect agents over MCP
description: Give any MCP client the Hermitbox tools for a remote install through hermitbox mcp over stdio.
agent: >-
  Connect my MCP client to my remote Hermitbox install through `hermitbox mcp`. Install the
  Hermitbox CLI on the machine running the agent, launch the agent with `HERMITBOX_API_URL` and
  `HERMITBOX_API_KEY` in its private environment, and merge the page's server entry into the
  client's settings file in its own variable syntax, naming the variables and never their values.
  After a restart, ask for the project's defaults, create a sandbox, run `echo hello` in it and
  delete it. Never copy the key into the file or this chat.
---

# Connect agents over MCP

Give any MCP client the Hermitbox tools for a remote install through `hermitbox mcp` over
stdio. On the machine where you ran the installer, use the keyless setup in
[Use Hermitbox with your agent](../get-started/agents.md) instead.

1. Install the [Hermitbox CLI](../get-started/cli.md) on the machine running your agent.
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

Each agent reads its own file, with its own variable syntax: see [Claude Code](claude.md),
[Cursor](cursor.md), [Codex](codex.md), or [VS Code and Copilot](vscode.md). A named isolation or
capability the host lacks is refused. See [MCP tools and transports](../reference/mcp.md) and
[tier boundaries](../reference/tiers.md).
