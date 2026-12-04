---
title: Connect agents over MCP
description: Let any MCP client create sandboxes and run commands in them on a remote Hermitbox install, through hermitbox mcp over stdio.
agent: >-
  Connect my MCP client to my remote Hermitbox install through `hermitbox mcp`. Install the
  Hermitbox CLI on the machine running the agent, launch the agent with `HERMITBOX_API_URL` and
  `HERMITBOX_API_KEY` in its private environment, and merge the page's server entry into the
  client's settings file in its own variable syntax, naming the variables and never their values.
  After a restart, ask for the project's defaults, create a sandbox, run `echo hello` in it and
  delete it. Never copy the key into the file or this chat.
---

# Connect agents over MCP

Any MCP client can create sandboxes, run commands in them, and snapshot, fork, sleep and delete
them, on a Hermitbox install on another machine, through `hermitbox mcp` over stdio.

On the machine where you ran the installer, skip this page: [Connect your
agent](../get-started/agents.md) sets your agent up without a key.

1. Install the [Hermitbox CLI](../get-started/cli.md) on the machine running your agent.
2. Launch the agent with `HERMITBOX_API_URL` and `HERMITBOX_API_KEY` in its private environment.
3. Merge this into the project's `.mcp.json` and restart the agent. Ask it for the project's
   defaults, a sandbox, `echo hello` in it and cleanup. Use an image only when the default tier is
   container.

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
[Cursor](cursor.md), [Codex](codex.md) or [VS Code and Copilot](vscode.md). A named isolation or
capability the host lacks is refused. See [MCP tools and transports](../reference/mcp.md) and
[tier boundaries](../reference/tiers.md).
