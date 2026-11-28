---
title: Connect the CLI
---

1. Install the CLI with the [one-command installer](../index.md#one-command-to-install-the-cli).
2. Export `HERMITBOX_API_URL` and `HERMITBOX_API_KEY` privately. If welcome reports `container`, also
   export `HERMITBOX_IMAGE=alpine:3.22`; leave `HERMITBOX_IMAGE` unset for process or Wasm.
3. Run this block. It prints hello and removes its sandbox.

```sh
set -eu
set --
if [ -n "${HERMITBOX_IMAGE:-}" ]; then set -- --image "$HERMITBOX_IMAGE"; fi
hermitbox run "$@" -- echo hello
```

Images require the container tier and its engine. Process and Wasm refuse them; the block
keeps that refusal. Welcome supplies an exact block for its configured tier.
See [host boundaries](../hosting.md#tiers-and-guarantees).
