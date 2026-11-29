---
title: Hermitbox
description: Sandboxes for your agents, on Linux machines you own.
template: splash
hero:
  title: Hermitbox
  tagline: Run commands, keep files, sleep when idle, and snapshot or fork, from one API.
  actions:
    - text: Install
      link: get-started/quickstart/
    - text: Use with your agent
      link: get-started/agents/
      variant: secondary
---

## Install

On Linux (x86_64 or aarch64), as your own user. No root, no Docker.

```sh
curl -fsSL https://hbx.sh | sh
```

Then run your first command:

```sh
~/.local/bin/hermitbox run -- echo hello
```

## Connect your agent

Paste this into any agent that can run commands on your machine:

```text
Install Hermitbox on this machine and connect yourself to it.
Run `curl -fsSL https://hbx.sh | sh` as my ordinary user, never with sudo.
Then add `hermitbox mcp` to your MCP settings by its absolute path (~/.local/bin/hermitbox).
It reads the credentials the installer saved, so never copy a key into a config file or this chat.
For anything else, follow https://docs.hermitbox.dev/llms.txt.
Prove it works: create a sandbox, run `echo hello` in it, show me the output, then delete it.
```

Or set it up by hand: [Claude](get-started/agents.md#claude) · [Cursor](get-started/agents.md#cursor) ·
[VS Code](get-started/agents.md#vs-code) · [Codex](get-started/agents.md#codex)

## Quickstart

Install the TypeScript SDK from the release:

```sh
npm install https://github.com/hermitbox/hermitbox/releases/download/v0.2.0/hermitbox-0.2.0.tgz
```

Set `HERMITBOX_API_URL` and `HERMITBOX_API_KEY` to the values the installer printed. Then:

```ts
import { Hermitbox } from 'hermitbox'

// Connect with the URL and key the installer printed.
const hb = new Hermitbox({
  url: process.env.HERMITBOX_API_URL!,
  key: process.env.HERMITBOX_API_KEY!,
})

// Create a sandbox on the host's default tier.
const box = await hb.sandbox()

// Run a command in it.
const result = await box.run('echo hello')
console.log(result.stdout) // hello

// Delete it when you're done.
await box.delete()
```

## Next steps

- [Use with your agent](get-started/agents.md): Claude, Cursor, VS Code and Codex over MCP.
- [Connect your code](get-started/connect.md): TypeScript, Python, the CLI, GitHub Actions and HTTP.
- [Host Hermitbox](hosting/index.md): your own machine, a server, or a platform.
- [Isolation tiers](reference/tiers.md): what each tier guarantees, and what it needs.
