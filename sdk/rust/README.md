<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/hermitbox/hermitbox/main/.github/assets/header-dark.png">
    <img alt="Hermitbox: sandboxes on Linux hosts you own" src="https://raw.githubusercontent.com/hermitbox/hermitbox/main/.github/assets/header-light.png" width="100%">
  </picture>
</p>

# Rust SDK

<p>
  <a href="https://github.com/hermitbox/hermitbox#readme">Hermitbox</a> ·
  <a href="https://docs.hermitbox.dev/">Docs</a>
</p>

Give your agent, or your own code, a computer of its own. From async Rust on Tokio, create a
sandbox on a Linux machine you own, run commands in it, move files in and out, then put it to
sleep, snapshot it or fork it.

## Install

On Rust 1.99 or later (edition 2024):

```sh
cargo add hermitbox tokio --features tokio/macros,tokio/rt-multi-thread
```

The SDK talks to a Hermitbox install. On the machine where you installed Hermitbox,
`Hermitbox::new()` connects by itself; anywhere else, set `HERMITBOX_API_URL` and
`HERMITBOX_API_KEY`. Hermitbox installs on Linux (x86_64 or aarch64) with one command, as your own
user: `curl -fsSL https://hbx.sh | sh`.

## Quickstart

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

## What you get

- Sandboxes on your own Linux machines, with no hosted service in between.
- Sleep keeps state. It stops a sandbox's compute and keeps its files, and the next command wakes
  it and has its answer in
  [91 ms at p50](../../docs/reference/speed.md#waiting-for-a-sandbox).
- Five isolation tiers, from `process` to `vm`, a virtual machine with its own kernel. Name one and
  you get it, or a refusal that says what is missing.
- Python and JavaScript kernels, a headless browser, an X11 desktop and SSH on the same handle
  (`sandbox.python()`, `sandbox.browser()`, `sandbox.desktop()`, `sandbox.ssh()`).

## Sleep and wake

Put a sandbox to sleep to release its compute while it keeps its data directory, then wake it:

```rust
use hermitbox::Hermitbox;

#[tokio::main]
async fn main() -> hermitbox::Result<()> {
    let hb = Hermitbox::new()?;
    let sandbox = hb.sandbox().await?;
    let outcome = async {
        sandbox.write("notes.txt", "still here").await?;
        sandbox.sleep().await?;
        sandbox.wake().await?;
        println!("{}", sandbox.read("notes.txt").await?); // still here
        Ok::<(), hermitbox::HermitboxError>(())
    }
    .await;
    let _ = sandbox.delete().await;
    outcome
}
```

## Reference

These rules hold across every method.

Durations (`DurationSpec`) accept `std::time::Duration`, positive seconds, or `s`, `m`, `h`, `d`
strings. String commands (`Command::Shell` / `&str`) use `sh -c`, and `Vec<String>` / `&[&str]`
(`Command::Argv`) bypasses the shell. Commands run in persistent storage unless `cwd` overrides it.

Paths are relative to persistent storage (`/data`). Binary data streams through the agent while the
sandbox runs and through the node while it is stopped. File operations need no shell tools.

Each call carries one generated idempotency key, and no mutation retries automatically. Output
capture and observation queues are bounded: overflow is explicit, and the result stays available.

A missing exit is an unknown outcome, and a disconnect does not end the process. `HermitboxError`
keeps the status, code, details and trace ID. Credentials never enter `Debug` output or serialized
views.

Every handle is cheaply cloneable and safe to share across Tokio tasks. Methods taking options use
builder structs (`SandboxOptions::new()`, `RunOptions::new()`, `StartOptions::new()`, and so on)
so the common path needs no boilerplate.

Each area has its own page in the docs, with every method, its options and an example in
TypeScript, Python and Rust:

- [Client and config](../../docs/sdk/client.md): connect, choose credentials, read project limits, handle errors.
- [Sandboxes](../../docs/sdk/sandboxes.md): create, find, list and delete sandboxes.
- [Commands](../../docs/sdk/commands.md): run commands, stream output, background processes, shells and terminals.
- [Files](../../docs/sdk/files.md): read, write, search, upload, download, sync and watch.
- [Git](../../docs/sdk/git.md): clone, status, diff, branch, commit, push and pull.
- [Ports and previews](../../docs/sdk/ports.md): public URLs, template previews, the MCP URL, internet on or off.
- [Snapshots and forks](../../docs/sdk/snapshots.md): save a sandbox and start copies of it.
- [Sleep and wake](../../docs/sdk/lifecycle.md): sleep, wake, stop, start, rest, wait for a state, timers.
- [Logs and metrics](../../docs/sdk/observe.md): logs, events, metrics and why it slept or woke.

Templates, webhooks and code kernels have guides of their own ([templates](../../docs/guides/templates-from-code.md), [webhooks](../../docs/guides/webhooks.md), [code interpreter](../../docs/guides/code-interpreter.md)). Their methods:

| Method | Behavior |
| --- | --- |
| `sandbox.kernels()` | List active language kernels. |
| `hb.template(options)` | Build copy/run/ready on a node with `from`, publish a snapshot version. |
| `template.rebuild()` | Build a new immutable version from the same local context. |
| `hb.templates()` | List project template versions. |
| `hb.webhook(options)` | Register lifecycle delivery and show its secret once. |
| `hb.webhooks()` | List registrations without secrets. |
| `webhook.delete()` | Delete this registration. |
| `webhook.deadletters()` | Inspect exhausted deliveries. |

Handles expose `id()`, `state()`, `isolation()`, `network_mode()`, `units()`, `preview_url()` and
`files()`. Option and result models are exported at the crate root alongside the handles and
`HermitboxError`. Wire models come from the committed OpenAPI documents. See
[agent security](../../docs/reference/sandbox-agent.md) and [tiers](../../docs/reference/tiers.md).

Git works in `repo` by default, and a clone changes that handle's path. Tokens go through a
one-call credential helper, never a credential file. A public clone needs permitted internet access
and Git in the image or userland; the wasm tier stages its Git package on demand.

Git clone, push and pull default to five minutes, and other Git operations use the normal command
budget. Every method accepts a timeout override. Background maintenance and every Git trace
destination stay off during helper calls.

Wasm clones keep metadata in persistent guest storage and checkout files in data, and both survive
stop and snapshots.

Shells use serialized pipes with independent stdout and stderr markers. Search and tar budgets and
link refusals are in [agent security](../../docs/reference/sandbox-agent.md).

Container hostname egress needs the host firewall feature its node advertises. Process sandboxes
take it where their node announces kernel network policy ([bpf](../../docs/reference/bpf.md)), and
wasm refuses it, naming the tier. Webhook signatures and retry limits are in
[the API reference](../../docs/reference/api.md).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/hermitbox/hermitbox/main/.github/assets/divider-dark.png">
    <img alt="" src="https://raw.githubusercontent.com/hermitbox/hermitbox/main/.github/assets/divider-light.png" width="100%">
  </picture>
</p>

Part of [Hermitbox](https://github.com/hermitbox/hermitbox#readme), sandboxes on Linux hosts you own. [Apache-2.0](https://github.com/hermitbox/hermitbox/blob/main/LICENSES/Apache-2.0.txt).
