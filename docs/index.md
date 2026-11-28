---
title: Hermitbox
description: Sandboxes for your agents, on Linux machines you own.
template: splash
hero:
  title: Hermitbox
  tagline: Run commands, keep files, sleep when idle, and snapshot or fork, from one API.
  actions:
    - text: Install
      link: install/
    - text: Use with your agent
      link: agents/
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

## Your first sandbox

Set `HERMITBOX_API_URL` and `HERMITBOX_API_KEY` to the values the installer printed.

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

## Where to go next

- [Use with your agent](agents.md): Claude, Cursor, VS Code and Codex over MCP.
- [Connect your code](connect.md): TypeScript, Python, the CLI, GitHub Actions and HTTP.
- [Host Hermitbox](hosting.md): your own machine, a server, or a platform.
- [Isolation tiers](tiers.md): what each tier guarantees, and what it needs.
