---
title: ChatGPT support
description: ChatGPT on the web can't add Hermitbox yet. It needs an MCP server at a public HTTPS address, and Hermitbox's runs only on your machine.
---

# ChatGPT support

ChatGPT on the web can't add Hermitbox yet. It connects to MCP servers at a public HTTPS address,
and Hermitbox's project-wide MCP server runs only on your machine. To give Hermitbox to an agent
today, [use one that runs locally](#use-a-local-agent-instead).

## What Hermitbox offers

| Surface | Where it listens | Reachable from ChatGPT |
| --- | --- | --- |
| `hermitbox mcp` | Standard input and output of a local process | No |
| `hermitbox mcp --http <port>` | `http://127.0.0.1:<port>/mcp`, bound to loopback, with Host and Origin checked | No |
| A sandbox's own MCP endpoint | Your install's address, with an expiring capability for that one sandbox | Not tested |

`hermitbox sandbox mcp-url <sandbox-id>` gives a sandbox its own endpoint. Its tools act on that
sandbox alone, and the URL expires on the agent token schedule. It can't create or list sandboxes,
so it doesn't stand in for a project-wide server. [MCP](../reference/mcp.md) describes both
surfaces.

## Use a local agent instead

Give the prompt in [Connect your agent](../get-started/agents.md#ask-your-agent) to an agent that
runs on your machine, or connect [Codex](codex.md).
