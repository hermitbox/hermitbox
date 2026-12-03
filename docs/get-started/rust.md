---
title: Connect Rust
agent: >-
  Connect a Rust program to Hermitbox. Add the `hermitbox` crate from crates.io and `tokio`
  (`macros` and `rt-multi-thread` features) to the project with `cargo add`. On this machine
  `Hermitbox::new()` reads the saved credentials automatically; on another machine, set
  `HERMITBOX_API_URL` and `HERMITBOX_API_KEY` in the process's private environment, never in a file
  or this chat. Run the page's quickstart and snapshot-and-fork examples with `cargo run` and show
  me their output.
---

# Connect Rust

Create a sandbox, run a command, and delete it from Rust with the Hermitbox SDK.

Add the crate from crates.io and Tokio, on Rust 1.99 or later:

```sh
cargo add hermitbox tokio --features tokio/macros,tokio/rt-multi-thread
```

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

On the machine where you installed Hermitbox, `Hermitbox::new()` connects automatically. From
another machine, set `HERMITBOX_API_URL` and `HERMITBOX_API_KEY` in the process's private
environment.

## Snapshot and fork

Save a sandbox at a clean checkpoint, fork an independent copy to try a risky change, and discard
the fork without touching the original:

```rust
use hermitbox::Hermitbox;

#[tokio::main]
async fn main() -> hermitbox::Result<()> {
    let hb = Hermitbox::new()?;
    let sandbox = hb.sandbox().await?;
    let outcome = async {
        sandbox.write("config.json", r#"{"mode":"safe"}"#).await?;
        let snapshot = sandbox.snapshot().await?;
        let fork = snapshot.fork().await?;
        let forked = async {
            fork.write("config.json", r#"{"mode":"experimental"}"#).await?;
            println!("original: {}", sandbox.read("config.json").await?);
            println!("fork: {}", fork.read("config.json").await?);
            Ok::<(), hermitbox::HermitboxError>(())
        }
        .await;
        let _ = fork.delete().await;
        forked
    }
    .await;
    let _ = sandbox.delete().await;
    outcome
}
```

Output:

```txt
original: {"mode":"safe"}
fork: {"mode":"experimental"}
```

Handles are cloneable across Tokio tasks, and credentials stay out of `Debug` output and serialized
views. The host tier still controls [capabilities and isolation](../reference/tiers.md).
[SDK reference](../../sdk/rust/README.md).
