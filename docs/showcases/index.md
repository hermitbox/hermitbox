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

The code of each is an example the CLI writes for you, as a project of its own, with the commands
that run it:

```sh
hermitbox examples          # every example, with what it gives you
hermitbox example box       # the Linux showcase's code, in ./box
```

| Showcase | What you get | Live demo | Code |
| --- | --- | --- | --- |
| [Get a preview from git push](get-a-preview-from-git-push.md) | A Git remote that answers each push with a link to the app running, every version at its own address, asleep when nobody visits | [push.hermitbox.dev](https://push.hermitbox.dev) | `hermitbox example push` |
| [Get your own AI app builder](get-your-own-app-builder.md) | A page where someone says what app they want and an agent builds it in a sandbox with a live preview, a snapshot per request and its own Postgres, on your own server | [build.hermitbox.dev](https://build.hermitbox.dev) | `hermitbox example app-builder` |
| [Get your own AI agent with a Linux on Cloudflare](get-your-own-agent.md) | An AI agent per user, with a Linux machine of its own that sleeps between turns and keeps its files and processes | [agent demo](https://agent.hermitbox.dev) | `hermitbox example agent` |
| [Get your own MCP URL with a Linux behind it](get-your-own-mcp-url.md) | An MCP URL per user, backed by a Linux machine their own agent drives, that sleeps when unused | [MCP demo](https://mcp.hermitbox.dev) | `hermitbox example mcp` |
| [Get your own Linux on Cloudflare](get-your-own-linux.md) | A Linux machine in a Durable Object, made for one visitor, that sleeps into its own database and wakes on the next key | [box.hermitbox.dev](https://box.hermitbox.dev) | `hermitbox example box` |
| [Get your own browser on Cloudflare](get-your-own-browser.md) | A web browser in a Durable Object, made for one visitor, that loads pages in an engine running in Workers and keeps their screenshots | [browser.hermitbox.dev](https://browser.hermitbox.dev) | `hermitbox example browser` |
| [Get your own sandbox on a real server](get-your-own-sandbox.md) | A real Hermitbox sandbox per visitor on a server you run, with a terminal in the browser, no internet and a fifteen-minute life | [play.hermitbox.dev](https://play.hermitbox.dev) | `hermitbox example play` |
| [Get your own Postgres on Cloudflare](get-your-own-postgres.md) | A Postgres database in a Durable Object, made for one visitor, asleep when idle and reachable from your own machine | [postgres.hermitbox.dev](https://postgres.hermitbox.dev) | `hermitbox example postgres` |
| [Run Linux in your visitor's browser tab](run-linux-in-a-browser-tab.md) | A real Linux kernel in each visitor's own tab, with no server running it, that they can snapshot, rewind, fork and share as a link | [linux.hermitbox.dev](https://linux.hermitbox.dev) | `hermitbox example linux` |

The demos run on Cloudflare: each visitor's machine is a Durable Object, one small server with its
own database, and the Linux inside it is a WebAssembly kernel. On a Linux machine you own, a
Hermitbox sandbox gives the same verbs (sleep, wake, snapshot, fork) with real isolation tiers;
each page shows those lines too.

The push demo is the other way round: its Git remote and preview addresses run on Cloudflare, and
each preview runs in a sandbox on a Hermitbox host.
