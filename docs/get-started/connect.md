---
title: Choose a caller
description: Pick how you call Hermitbox, from TypeScript, Python, Rust, the CLI, HTTP, MCP, GitHub Actions or webhooks, and find the guide for each.
---

# Choose a caller

Your code, your shell, your agent and your CI all call the same API. Pick the caller that
fits where your code runs; each has a guide.

| Caller | Use it for | Guide |
| --- | --- | --- |
| TypeScript | A Node or Bun backend, including serverless functions | [TypeScript](typescript.md) |
| Python | A Python application, sync or async | [Python](python.md) |
| Rust | A Rust application or service with Tokio | [Rust](rust.md) |
| CLI | Your shell and scripts | [CLI](cli.md) |
| HTTP | Any language, with `curl` or your HTTP client | [HTTP](http.md) |
| MCP | An AI agent, through `hermitbox mcp` | [Any MCP client](../integrations/mcp.md) |
| GitHub Actions | A command in a sandbox from a workflow step | [GitHub Actions](../integrations/github-actions.md) |
| Webhooks | Sandbox lifecycle events sent to your HTTPS endpoint | [Webhooks](../guides/webhooks.md) |

On the machine where you installed Hermitbox, the CLI, the SDKs and `hermitbox mcp` read the saved
credentials and need no variables. To connect an agent there, see
[Connect your agent](agents.md). Anywhere else, a caller needs your API URL and key in its private
environment as `HERMITBOX_API_URL` and `HERMITBOX_API_KEY`.

## Find the URL and key

The installer prints the API URL and saves it and the key privately. `hermitbox config key` prints
the saved key. A server or platform install also serves a welcome page with an example for
each caller and its default tier.

Keep the key on the server side. A browser bundle must never contain a project key.

## Default tier

A request that names no tier runs on the host's default tier. A container request needs an image
and an engine; `process` and `wasm` refuse container images. See
[Isolation tiers](../concepts/isolation.md) and [Tiers in depth](../reference/tiers.md).
