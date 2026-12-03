---
title: Quickstart
description: Install Hermitbox, run a sandbox from the CLI, TypeScript, Python or Rust, and put it to sleep with its state kept.
agent: >-
  Install Hermitbox on this machine and run a first sandbox. Run `curl -fsSL https://hbx.sh | sh`
  as my ordinary user, never with sudo, then run `~/.local/bin/hermitbox run -- echo hello`. If I
  want TypeScript, Python or Rust, install that SDK as shown on the page and run its example; the
  SDK finds this machine's installation on its own. Never copy a key into a file or this chat. Show
  me each output.
---

# Quickstart

Install Hermitbox, run a sandbox, and see state survive sleep.

## Install

On Linux (`x86_64` or `aarch64`), as your own user. No root, no Docker.

```sh
curl -fsSL https://hbx.sh | sh
```

The installer starts Hermitbox and saves credentials privately for the CLI, `hermitbox mcp` and the
SDKs. New shells find `hermitbox` on `PATH`; in the current shell, call `~/.local/bin/hermitbox`.

## Your first sandbox

### Shell

```sh
~/.local/bin/hermitbox run -- echo hello
```

`hermitbox run` creates a sandbox, runs the command, prints `hello` and deletes the sandbox.

### TypeScript

Install the TypeScript SDK from the release:

```sh
npm install https://github.com/hermitbox/hermitbox/releases/download/v0.2.10/hermitbox-0.2.10.tgz
```

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox()
console.log((await box.run('echo hello')).stdout.trim())
await box.delete()
```

### Python

Install the Python SDK from the release, on Python 3.12 or later:

```sh
pip install https://github.com/hermitbox/hermitbox/releases/download/v0.2.10/hermitbox-0.2.10-py3-none-any.whl
```

```python
from hermitbox import Hermitbox

with Hermitbox() as hb:
    box = hb.sandbox()
    print(box.run('echo hello').stdout.strip())
    box.delete()
```

### Rust

Add the `hermitbox` crate and Tokio, on Rust 1.99 or later:

```sh
cargo add hermitbox tokio --features tokio/macros,tokio/rt-multi-thread
```

```rust
use hermitbox::Hermitbox;

#[tokio::main]
async fn main() -> hermitbox::Result<()> {
    let hb = Hermitbox::new()?;
    let sandbox = hb.sandbox().await?;
    println!("{}", sandbox.run("echo hello").await?.stdout.trim());
    sandbox.delete().await?;
    Ok(())
}
```

## Sleep and wake, keeping your files

Put a sandbox to sleep to release compute while keeping its data directory, then wake it and
pick up where you left off:

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()
const box = await hb.sandbox()

try {
  await box.write('notes.txt', 'still here after sleep')
  await box.sleep()
  await box.wake()
  console.log(await box.read('notes.txt'))
} finally {
  await box.delete()
}
```

Output:

```txt
still here after sleep
```

On the machine you installed on, the CLI and SDKs connect automatically with no environment
variables. From another machine, set `HERMITBOX_API_URL` and `HERMITBOX_API_KEY` (`hermitbox config
key` prints the saved key).

## Next steps

- [Connect your agent](agents.md): paste one prompt into your agent, or add `hermitbox mcp` to it
  yourself.
- [TypeScript](typescript.md), [Python](python.md), [Rust](rust.md) and [CLI](cli.md): snapshots,
  forks, running generated code and shell workflows.
- [Concepts](../concepts/sandboxes.md): sandboxes, their lifecycle, isolation tiers and templates.
- [Hosting](../hosting/index.md): run Hermitbox on a server, a platform that runs images, or a
  fleet of machines.
