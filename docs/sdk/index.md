---
title: SDK
description: Create sandboxes from TypeScript, Python or Rust, then run commands, move files, clone repositories, open ports, snapshot and sleep them. Each area has its own page with every method.
---

# SDK

Create sandboxes from TypeScript, Python or Rust, then work in them from your code: run commands,
move files, clone repositories, open ports, snapshot and fork, sleep and wake. Each area below has
its own page, with every method, its options and an example in each language.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()

// Create a sandbox and run a command in it.
const box = await hb.sandbox()
const result = await box.run('echo hello')
console.log(result.stdout) // hello

await box.delete()
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()

# Create a sandbox and run a command in it.
box = hb.sandbox()
result = box.run('echo hello')
print(result.stdout)  # hello

box.delete()
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;

// Create a sandbox and run a command in it.
let sandbox = hb.sandbox().await?;
let result = sandbox.run("echo hello").await?;
println!("{}", result.stdout); // hello

sandbox.delete().await?;
```

On the machine where you installed Hermitbox, the client finds its credentials by itself. To
install a package and connect from anywhere else, see [TypeScript](../get-started/typescript.md),
[Python](../get-started/python.md) or [Rust](../get-started/rust.md).

## What you can do

| Area | What you can do there |
| --- | --- |
| [Client and config](client.md) | Connect, choose credentials, read your project's limits, handle errors |
| [Sandboxes](sandboxes.md) | Create a sandbox from an image, a template or a snapshot, find it again, list and delete |
| [Commands](commands.md) | Run a command, stream its output, start a background process, wait for a port, open a shell or a terminal |
| [Files](files.md) | Read and write files, list and search folders, upload and download, sync a folder, watch for changes |
| [Git](git.md) | Clone a repository, check its status and diff, branch, commit, push and pull |
| [Ports and previews](ports.md) | Give a port a public URL, wait for a template's preview, turn the internet off |
| [Snapshots and forks](snapshots.md) | Save a sandbox's files and start independent copies from them |
| [Sleep and wake](lifecycle.md) | Sleep, wake, stop, start and archive it, wait for a state, set its timers |
| [Logs and metrics](observe.md) | Read its logs and events, follow its CPU and memory, ask why it slept or woke |

The [code interpreter](../guides/code-interpreter.md), [browser and desktop](../guides/browser-and-desktop.md),
[templates](../guides/templates-from-code.md) and [webhooks](../guides/webhooks.md) have guides,
and each package's README lists the rest: [TypeScript](../../sdk/typescript/README.md),
[Python](../../sdk/python/README.md), [Rust](../../sdk/rust/README.md).

## Names in each language

The three SDKs have the same methods. The pages name each one as TypeScript spells it, and every
example shows all three. Each example starts with its import and the lines that make `hb` and the
sandbox, so you can copy any one on its own.

| | TypeScript | Python | Rust |
| --- | --- | --- | --- |
| Methods | `box.readBytes(path)` | `box.read_bytes(path)` | `sandbox.read_bytes(path)` |
| Options | an object: `{ timeout: 60 }` | keyword arguments: `timeout=60` | a builder: `RunOptions::new().timeout(60)` |
| Create options | `{ sparePorts: 1 }` | the API's names: `sparePorts=1` | snake case: `.spare_ports(1)` |
| A call with options | `box.run(command, options)` | `box.run(command, **options)` | `sandbox.run_with(command, options)` |
| Waiting | `await` | a plain call, or `await` on the async client | `.await?` |

In Python, `with Hermitbox() as hb:` closes the connection when the block ends, and
`async with Hermitbox() as hb:` gives the same methods as coroutines.

## Conventions

- Durations are seconds, or a string such as `'30s'`, `'5m'`, `'2h'` or `'1d'`. Rust also takes
  a `std::time::Duration`.
- Commands given as a string run with `sh -c`. An array, such as `['ls', '-la']`, runs that
  program directly, with no shell.
- Paths are relative to the sandbox's data directory, the folder that keeps its files through
  sleep, snapshots and forks.
- Nothing retries on its own. To retry a create or a command after a dropped connection, pass
  the same `idempotencyKey` (`key=` in Python) both times and it runs once.
- Errors are `HermitboxError`, with a `status`, a `code` you can match and `details`.
  [Client and config](client.md#handle-errors) lists the codes.
