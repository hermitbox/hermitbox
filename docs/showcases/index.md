---
title: Showcases
description: Things you can build with Hermitbox, each one a live demo you can try and then rebuild in your own account, step by step.
agent: >-
  Read the Hermitbox showcases at https://docs.hermitbox.dev/showcases/, tell me in a few lines what
  each one gives a user and why someone would build it, and ask me which one to build in my own
  Cloudflare account before changing anything.
---

# Showcases

Each showcase is something you get with one click on a live demo, and a page that rebuilds it from
nothing in your own account. Each names who needs it and why, then gives the real code, the limits
and what it costs to run.

| Showcase | What you get | Live demo |
| --- | --- | --- |
| [Get a preview from git push](get-a-preview-from-git-push.md) | A Git remote that answers each push with a link to the app running, every version at its own address, asleep when nobody visits | [push.hermitbox.dev](https://push.hermitbox.dev) |
| [Get your own AI agent with a Linux on Cloudflare](get-your-own-agent.md) | An AI agent per user, with a Linux machine of its own that sleeps between turns and keeps its files and processes | [agent demo](https://agent.hermitbox.dev) |
| [Get your own MCP URL with a Linux behind it](get-your-own-mcp-url.md) | An MCP URL per user, backed by a Linux machine their own agent drives, that sleeps when unused | [MCP demo](https://mcp.hermitbox.dev) |
| [Get your own Linux on Cloudflare](get-your-own-linux.md) | A Linux machine in a Durable Object, made for one visitor, that sleeps into its own database and wakes on the next key | [box.hermitbox.dev](https://box.hermitbox.dev) |
| [Get your own Postgres on Cloudflare](get-your-own-postgres.md) | A Postgres database in a Durable Object, made for one visitor, asleep when idle and reachable from your own machine | [postgres.hermitbox.dev](https://postgres.hermitbox.dev) |

The demos run on Cloudflare: each visitor's machine is a Durable Object, one small server with its
own database, and the Linux inside it is a WebAssembly kernel. On a Linux machine you own, a
Hermitbox sandbox gives the same verbs (sleep, wake, snapshot, fork) with real isolation tiers;
each page shows those lines too.

The push demo is the other way round: its Git remote and preview addresses run on Cloudflare, and
each preview runs in a sandbox on a Hermitbox host.
