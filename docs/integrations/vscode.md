---
title: Connect VS Code and Copilot
---

# Connect VS Code and Copilot

Connect VS Code and Copilot to a remote Hermitbox install over stdio.
On the machine where you ran the installer, use the keyless setup in [Use with your agent](../get-started/agents.md).

1. Install the [Hermitbox CLI](../get-started/cli.md) where the Copilot MCP process runs.
2. Start VS Code with `HERMITBOX_API_URL` and `HERMITBOX_API_KEY` in its private environment.
3. Merge this into `~/.copilot/mcp-config.json`, restart the native agent harness, and ask for
   project defaults, a sandbox, hello and cleanup. Use an image only for containers.

```json
{
  "mcpServers": {
    "hermitbox": {
      "type": "stdio",
      "command": "hermitbox",
      "args": ["mcp"],
      "tools": ["*"],
      "env": {
        "HERMITBOX_API_URL": "${HERMITBOX_API_URL}",
        "HERMITBOX_API_KEY": "${HERMITBOX_API_KEY}"
      }
    }
  }
}
```

The current [VS Code reference](https://code.visualstudio.com/docs/agents/reference/mcp-configuration)
defines this native-harness file; `COPILOT_HOME` can relocate its directory. It also describes
shared project configurations. Host [tier boundaries](../reference/tiers.md) still apply.
