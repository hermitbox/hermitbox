---
title: All documentation
description: Every page of the Hermitbox documentation, grouped as in the sidebar, with a line on what each one covers.
---

# All documentation

Every page of the Hermitbox documentation, grouped as in the sidebar. New here? Start with the
[Quickstart](get-started/quickstart.md).

## Introduction

- [Hermitbox](index.md): what Hermitbox gives your agents and your code, who it is for and how
  these docs are organised.

## Get started

- [Quickstart](get-started/quickstart.md): install, then create a sandbox, run `echo hello` and
  delete it from the CLI, TypeScript, Python or Rust.
- [Install](get-started/install.md): the one-command installer, its presets for a user, a
  server, a container and a fleet node, and the release image for platforms that run images.
- [Connect your agent](get-started/agents.md): the agent prompt, and `hermitbox mcp` for Claude,
  Cursor, VS Code, Codex and any MCP client.
- [Choose a caller](get-started/connect.md): every way to call Hermitbox, and the guide for each.
- [TypeScript](get-started/typescript.md): create, run and delete from a Node or Bun backend.
- [Python](get-started/python.md): create, run and delete from a Python application.
- [Rust](get-started/rust.md): create, run and delete from a Rust program.
- [CLI](get-started/cli.md): run a command in a sandbox from your shell, or sleep and wake one with its
  files kept.
- [HTTP](get-started/http.md): call the API with `curl` and a project key.

## Concepts

- [Sandboxes](concepts/sandboxes.md): an isolated place to run commands, keep files and serve
  ports.
- [Lifecycle](concepts/lifecycle.md): how sandboxes start, sleep, wake, archive (`rest`), snapshot,
  fork and delete.
- [Isolation tiers](concepts/isolation.md): each tier, from a confined process to a virtual
  machine.
- [Templates](concepts/templates.md): starting every new sandbox in the same state.
- [Nodes and fleet](concepts/fleet.md): one machine on its own, or many machines as nodes.
- [Security model](concepts/security.md): what Hermitbox isolates, what it trusts, and what it
  never puts in a sandbox.

## Guides

- [Run code](guides/code-interpreter.md): persistent Python and JavaScript contexts in a sandbox.
- [Browser and desktop](guides/browser-and-desktop.md): headless browsers, X11 desktops, SSH and
  bucket mounts.
- [Virtual machines](guides/virtual-machines.md): the `vm` tier, with a Linux kernel per sandbox.
- [Templates from code](guides/templates-from-code.md): prepare a sandbox once and start others
  from it.
- [Webhooks](guides/webhooks.md): receive signed sandbox lifecycle events at your HTTPS endpoint.
- [Development databases](guides/databases.md): a Postgres `DATABASE_URL` in one command, forked per
  branch, asleep when unused.
- [Container engines (experiment)](guides/docker-clients.md): a patched engine on the public API, and a Docker socket experiment that is not shipped.
- [Add machines](guides/add-machines.md): machine providers that add and remove fleet hosts.
- [Operate a fleet](guides/operate.md): nodes, placement, upgrades and the operator API.

## Showcases

- [Showcases](showcases/index.md): things to build with Hermitbox, each a live demo and a page that
  rebuilds it in your own account.
- [Get your own agent](showcases/get-your-own-agent.md): a chat with an AI agent that has its own
  sandbox, runs commands and servers there, and gives you a link to what it serves.
- [Get your own Postgres](showcases/get-your-own-postgres.md): a real PostgreSQL server per visitor,
  reached with psql from anywhere, asleep while nobody is connected and copied with a fork.
- [Get your own Linux computer](showcases/get-your-own-linux.md): a Linux computer per visitor,
  kept across visits with its packages, files and served ports, asleep while they are away.
- [Get your own sandbox on a real server](showcases/get-your-own-sandbox.md): a real Hermitbox
  sandbox per visitor on a server you run, with a terminal in the browser.
- [Get your own MCP URL](showcases/get-your-own-mcp-url.md): an MCP URL for any AI agent, with a
  Hermitbox sandbox behind it that sleeps between calls.
- [Get your own browser](showcases/get-your-own-browser.md): Chromium of your own in a sandbox,
  live in the page, that sleeps when you leave and wakes with every tab as you left it.
- [Rewind and fork a Linux machine](showcases/rewind-and-fork-a-linux-machine.md): a Linux machine
  in the browser to snapshot, rewind, fork beside itself and put to sleep until the next key.

## Integrations

### Agents

- [Claude](integrations/claude.md): connect Claude Code to a remote install.
- [Cursor](integrations/cursor.md): connect Cursor to a remote install.
- [VS Code](integrations/vscode.md): connect VS Code and Copilot to a remote install.
- [Codex](integrations/codex.md): connect Codex to a remote install.
- [ChatGPT](integrations/chatgpt.md): what ChatGPT needs from an MCP server.
- [Any MCP client](integrations/mcp.md): the stdio configuration for any agent.

### Frameworks

- [GitHub Actions](integrations/github-actions.md): run a command in a sandbox from a workflow
  step.
- [Rivet](integrations/rivet.md): the Rivet sandbox provider and OpenOrange.
- [Rivet agent harness](integrations/rivet-harness.md): Hermitbox as a Rivet runner's sandbox
  provider.
- [agentOS](integrations/agentos.md): how the `wasm` tier runs agentOS.
- [Sandbox Router](https://github.com/hermitbox/sandbox-router): our fork with a `hermitbox`
  provider, so the router puts sandboxes on your own machines first.

## Hosting

- [Choose where](hosting/index.md): every place to host Hermitbox, and what each keeps.
- [Railway](hosting/railway.md): one service with one state volume.
- [Render](hosting/render.md): the repository Dockerfile, a state disk and managed Postgres.
- [Fly.io](hosting/fly.md): one Machine with a persistent state volume.
- [Koyeb](hosting/koyeb.md): one web service with a persistent volume.
- [Coolify](hosting/coolify.md): a Docker Compose service on your Coolify host.
- [DigitalOcean](hosting/digitalocean.md): a Droplet set up by cloud-init.
- [Your own machine](hosting/own-machine.md): a Linux machine with a persistent disk, set up by
  cloud-init.
- [Server with root](hosting/server.md): the server preset on a Linux systemd server.
- [Release image](hosting/container.md): the all-in-one image on Docker or any container host.

## Reference

- [TypeScript SDK](../sdk/typescript/README.md): every TypeScript method.
- [Python SDK](../sdk/python/README.md): every Python method, sync and async.
- [Rust SDK](../sdk/rust/README.md): every Rust method, on Tokio.
- [CLI](reference/cli.md): the `hermitbox` command and its subcommands.
- [HTTP API](reference/api.md): the public API under `/v1`.
- [MCP tools](reference/mcp.md): the MCP server's tools, resources and transports.
- [Built-in templates](reference/templates.md): every runtime, tool and starter template Hermitbox
  ships.
- [Tiers in depth](reference/tiers.md): each tier's guarantees, needs and measurements.
- [Capabilities](reference/capabilities.md): every capability and where it is implemented.
- [Host capabilities](reference/host-capabilities.md): the guarantees a host enforces, and how to
  require them.

### Internals

- [Architecture](reference/architecture.md): `hermitboxd`, control and the edge, and what each
  owns.
- [Threat model](reference/threat-model.md): adversaries, trust boundaries and invariants.
- [Node protocol](reference/protocol.md): how control talks to `hermitboxd` on each host.
- [Sandbox agent](reference/sandbox-agent.md): `hermitbox-agent`, PID 1 in each sandbox.
- [Process tier](reference/process-tier.md): how process sandboxes are confined.
- [Network policy](reference/bpf.md): eBPF network policy for process sandboxes.
- [Store leases](reference/store-lease.md): the object-store execution lease.
- [Speed](reference/speed.md): interpreter and tool measurements.
- [Edge](reference/edge.md): how long clients wait while the edge wakes a sandbox.
- [Decisions](decisions.md): each choice Hermitbox has made, and why.
- [Upstream patches](upstream/open-orange/README.md): the OpenOrange provider registration.
