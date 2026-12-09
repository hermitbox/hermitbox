---
title: Client and config
description: Connect the SDK to Hermitbox with the credentials the installer saved, an environment variable or explicit options, read your project's limits and handle errors.
---

# Client and config

Connect to Hermitbox from your code, with the credentials the installer saved or ones you pass,
read your project's limits and usage, and handle errors by their code.

```ts
import { Hermitbox } from 'hermitbox'

// Reads HERMITBOX_API_URL and HERMITBOX_API_KEY, then the installer's saved file.
const hb = new Hermitbox()

const project = await hb.project()
console.log(project.usage.running) // 0
```

```python
from hermitbox import Hermitbox

# Reads HERMITBOX_API_URL and HERMITBOX_API_KEY, then the installer's saved file.
hb = Hermitbox()

project = hb.project()
print(project['usage']['running'])  # 0
```

```rust
use hermitbox::Hermitbox;

// Reads HERMITBOX_API_URL and HERMITBOX_API_KEY, then the installer's saved file.
let hb = Hermitbox::new()?;

let project = hb.project().await?;
println!("{}", project.usage.running); // 0
```

| Method | What it does |
| --- | --- |
| [`new Hermitbox(options)`](#connect) | Connects with saved credentials, environment variables or the ones you pass |
| [`hb.project()`](#read-your-project) | Reads your project's limits, usage and defaults |
| [`HermitboxError`](#handle-errors) | The error every call throws, with a code you can match |
| [`clientConfigPath()`](#find-the-saved-credentials) | Says where the installer saved the credentials |

## Connect

`new Hermitbox(options)` makes a client. With no options it uses `HERMITBOX_API_URL` and
`HERMITBOX_API_KEY` when both are set, and otherwise the file the installer saved for your user.

```ts
import { Hermitbox } from 'hermitbox'

// Connect to a Hermitbox on another machine.
const hb = new Hermitbox({
  url: 'https://sandboxes.example.com',
  key: process.env.HERMITBOX_API_KEY,
})
```

```python
import os

from hermitbox import Hermitbox

# Connect to a Hermitbox on another machine.
hb = Hermitbox(
    url='https://sandboxes.example.com',
    key=os.environ['HERMITBOX_API_KEY'],
)
```

```rust
use hermitbox::Hermitbox;

// Connect to a Hermitbox on another machine.
let hb = Hermitbox::connect(
    "https://sandboxes.example.com",
    std::env::var("HERMITBOX_API_KEY")?,
)?;
```

| Option | Type | Default | What it does |
| --- | --- | --- | --- |
| `url` | string | `HERMITBOX_API_URL`, then the saved file | The address of the Hermitbox API |
| `key` | string | `HERMITBOX_API_KEY`, then the saved file | The API key, which also chooses the project |
| `fetch` | function | the global `fetch` | TypeScript only: the `fetch` to send requests with |
| `timeout` | number | the HTTP library's | Python and Rust only: how long one request may take |

A saved key is used only with the saved URL, so passing another `url` never sends your local key
elsewhere. With neither a key nor a saved file, the constructor fails and says how to fix it.

In Python, use the client as a context manager to close its connections when you're done, or
`async with` for the async client, whose methods you `await`:

```python
import asyncio

from hermitbox import Hermitbox


async def main():
    async with Hermitbox() as hb:
        box = await hb.sandbox()
        result = await box.run('echo hello')
        print(result.stdout)  # hello
        await box.delete()


asyncio.run(main())
```

Rust takes every option through `HermitboxOptions`, including your own `reqwest::Client`:

```rust
use std::time::Duration;

use hermitbox::{Hermitbox, HermitboxOptions};

let hb = Hermitbox::with_options(
    HermitboxOptions::new()
        .url("https://sandboxes.example.com")
        .key(std::env::var("HERMITBOX_API_KEY")?)
        .timeout(Duration::from_secs(30)),
)?;
```

## Read your project

`hb.project()` returns the project your key belongs to: its limits, what it uses now, and the
defaults a new sandbox gets.

```ts
import { Hermitbox } from 'hermitbox'

const hb = new Hermitbox()

const project = await hb.project()
console.log(project.limits.maxUnits, project.usage.units) // 10 2
```

```python
from hermitbox import Hermitbox

hb = Hermitbox()

project = hb.project()
print(project['limits']['maxUnits'], project['usage']['units'])  # 10 2
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;

let project = hb.project().await?;
println!("{:?} {}", project.limits.max_units, project.usage.units); // Some(10) 2
```

Returns `id`, `name`, `state`, `limits` (such as `maxUnits`, `maxRunning`, `maxTtl` and
`allowedImages`, each `null` when unlimited), `usage` (`units`, `sandboxes`, `running`,
`snapshots`, `snapshotBytes`) and `defaults` (the default `isolation`). A request over a limit
fails with `limit_exceeded`, naming the limit.

## Handle errors

Every call throws `HermitboxError` when Hermitbox refuses it or it can't finish. Match on its
`code`; `status` is the HTTP status, or `0` (`None` in Rust) when the SDK itself raised it.

```ts
import { Hermitbox, HermitboxError } from 'hermitbox'

const hb = new Hermitbox()

try {
  await hb.sandbox('<sandbox-id>')
} catch (error) {
  if (error instanceof HermitboxError && error.code === 'not_found')
    console.log('No such sandbox')
  else throw error
}
```

```python
from hermitbox import Hermitbox, HermitboxError

hb = Hermitbox()

try:
    hb.sandbox('<sandbox-id>')
except HermitboxError as error:
    if error.code != 'not_found':
        raise
    print('No such sandbox')
```

```rust
use hermitbox::Hermitbox;

let hb = Hermitbox::new()?;

match hb.get_sandbox("<sandbox-id>").await {
    Err(error) if error.code == "not_found" => println!("No such sandbox"),
    other => {
        other?;
    }
}
```

| Field | What it holds |
| --- | --- |
| `code` | A stable name for what went wrong, such as `not_found` |
| `message` | A sentence that says what happened (`str(error)` in Python) |
| `status` | The HTTP status, or `0` when the SDK raised it |
| `details` | More about the failure: the limit that was hit, the sandbox that was kept |
| `traceId` | The trace of the request, when tracing is on (`trace_id` in Python and Rust) |

The codes you meet most:

| Code | When |
| --- | --- |
| `not_found` | No sandbox, snapshot or file by that ID or path in your project |
| `invalid_request` | A field is wrong; the message names it |
| `limit_exceeded` | Over a project limit; `details` names the limit, its value and current use |
| `no_room` | No machine has room or offers what you asked for; the message says what is missing |
| `unsupported` | This host can't give what you asked for; the message names the capability |
| `not_running` | The call needs the sandbox running |
| `wait_timeout` | A wait ran out of time |
| `exec_interrupted` | A command's connection ended before its exit; its outcome is unknown |

Methods with their own codes, such as Git's `git_failed`, list them in their entries.

## Find the saved credentials

`clientConfigPath()` returns where the installer saved the URL and key for this user:
`HERMITBOX_CONFIG` when it is set, otherwise `hermitbox/client.json` under `XDG_CONFIG_HOME`, or
under `~/.config`.

```ts
import { clientConfigPath, readClientConfig } from 'hermitbox'

console.log(clientConfigPath()) // /home/you/.config/hermitbox/client.json

// The URL and key in it, or undefined when there is no file.
const saved = readClientConfig()
console.log(saved?.url) // http://127.0.0.1:7331
```

```python
from hermitbox.client_config import read_client_config

# The URL and key in it, or None when there is no file.
saved = read_client_config()
print(saved['url'])  # http://127.0.0.1:7331
```

```rust
use hermitbox::{client_config_path, read_client_config};

println!("{}", client_config_path().display()); // /home/you/.config/hermitbox/client.json

// The URL and key in it, or None when there is no file.
let saved = read_client_config(None)?;
println!("{:?}", saved.map(|config| config.url)); // Some("http://127.0.0.1:7331")
```

Never copy the key into code or a config file you commit; the SDKs read it where it is.

## Next steps

- [Sandboxes](sandboxes.md): create your first one.
- [Install](../get-started/install.md): where the installer saves the credentials.
- [HTTP API](../reference/api.md): the same calls over HTTP.
