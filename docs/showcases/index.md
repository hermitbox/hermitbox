---
title: Showcases
description: Things you can build with Hermitbox, each one a live demo you can try and then rebuild in your own account, step by step.
agent: >-
  Read the Hermitbox showcases at https://docs.hermitbox.dev/showcases/, tell me in a few lines what
  each one gives a user and why someone would build it, and ask me which one to build on my own
  machines before changing anything.
---

# Showcases

Each showcase is something you get with one click on a live demo, and a page that rebuilds it from
nothing in your own account. Each names who needs it and why, then gives the real code, the limits
and what it costs to run.

The code of each is an example the CLI writes for you, as a project of its own, with the commands
that run it:

```sh
hermitbox examples          # every example, with what it gives you
hermitbox example play      # the sandbox showcase's code, in ./play
```

| Showcase | What you get | Live demo | Code |
| --- | --- | --- | --- |
| [Get a preview from git push](get-a-preview-from-git-push.md) | A Git remote that answers each push with a link to the app running, every version at its own address, asleep when nobody visits | [push.hermitbox.dev](https://push.hermitbox.dev) | `hermitbox example push` |
| [Get your own agent](get-your-own-agent.md) | A chat with an AI agent that has its own sandbox: it runs commands, writes files and starts servers there, gives you a link to what it serves, and sleeps between messages | [agent.hermitbox.dev](https://agent.hermitbox.dev) | `hermitbox example agent` |
| [Get your own AI app builder](get-your-own-app-builder.md) | A page where someone says what app they want and an agent builds it in a sandbox with a live preview, a snapshot per request and its own Postgres, on your own server | [build.hermitbox.dev](https://build.hermitbox.dev) | `hermitbox example app-builder` |
| [Get your own Linux computer](get-your-own-linux.md) | A Linux computer per visitor that they keep across visits: packages, files and served ports as they left them, a URL for each port, asleep while they are away | [box.hermitbox.dev](https://box.hermitbox.dev) | `hermitbox example box` |
| [Get your own browser](get-your-own-browser.md) | Chromium of your own in a Hermitbox sandbox, live in the page: scroll, click, type and open tabs, on a desktop or a phone; it sleeps when you leave and wakes with every tab as you left it | [browser.hermitbox.dev](https://browser.hermitbox.dev) | `hermitbox example browser` |
| [Get your own Postgres](get-your-own-postgres.md) | A real PostgreSQL server per visitor that you reach with psql from your own terminal, asleep while nobody is connected, woken by the next connection, and copied with a fork | [postgres.hermitbox.dev](https://postgres.hermitbox.dev) | `hermitbox example postgres` |
| [Get your own MCP URL](get-your-own-mcp-url.md) | An MCP URL to paste into any AI agent, with a Hermitbox sandbox behind it that runs its commands, keeps its files and sleeps between calls | [mcp.hermitbox.dev](https://mcp.hermitbox.dev) | `hermitbox example mcp` |
| [Get your own sandbox on a real server](get-your-own-sandbox.md) | A real Hermitbox sandbox per visitor on a server you run, with a terminal in the browser, no internet and a fifteen-minute life | [play.hermitbox.dev](https://play.hermitbox.dev) | `hermitbox example play` |
| [Rewind and fork a Linux machine](rewind-and-fork-a-linux-machine.md) | A Linux machine in the browser to snapshot, rewind to any snapshot, fork into a second machine beside it, and put to sleep until the next key | [linux.hermitbox.dev](https://linux.hermitbox.dev) | `hermitbox example linux` |

Every showcase runs on Hermitbox: what the visitor gets is a sandbox on a Hermitbox host, made,
put to sleep, woken and copied through Hermitbox's API. The page in front of it may run on
Cloudflare, as push's Git remote and preview addresses do.
