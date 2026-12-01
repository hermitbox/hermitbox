---
title: Connect the CLI
agent: >-
  Run a sandbox from the shell with the Hermitbox CLI. Install it with the one-command installer as
  my ordinary user, never with sudo, if it isn't installed. The CLI reads the saved credentials
  automatically on this machine; on another machine, set `HERMITBOX_API_URL` and
  `HERMITBOX_API_KEY` in the shell's private environment, never in a file or this chat. Run the
  page's quickstart and sleep-and-wake blocks and show me their output.
---

# Connect the CLI

Run commands in sandboxes from your shell with the Hermitbox CLI. If it isn't installed yet, run
the [one-command installer](install.md).

## Quickstart

```sh
hermitbox run -- echo hello
```

`hermitbox run` creates a sandbox, runs the command, prints `hello` and deletes the sandbox. On the
machine where you installed Hermitbox, the CLI uses the saved credentials automatically; from
another machine, set `HERMITBOX_API_URL` and `HERMITBOX_API_KEY`.

## Sleep and wake with state kept

Create a sandbox, write a file in `/data`, put the sandbox to sleep, wake it again and read the
file back:

```sh
id=$(hermitbox sandbox create | jq -r .id)
hermitbox sandbox exec "$id" -- sh -c 'echo "saved before sleep" > /data/notes.txt'
hermitbox sandbox sleep "$id"
hermitbox sandbox wake "$id"
hermitbox sandbox exec "$id" -- cat /data/notes.txt
hermitbox sandbox rm "$id"
```

Output includes:

```txt
saved before sleep
```

See the [CLI reference](../reference/cli.md) and
[host boundaries](../hosting/index.md#tiers-and-guarantees).
