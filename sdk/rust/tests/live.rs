// SPDX-License-Identifier: Apache-2.0
//! Live end-to-end Rust SDK test against a real running Hermitbox control plane and daemon.
//! Ignored by default (`cargo test --test live -- --ignored`); missing credentials fail rather
//! than silently skipping.

use futures_util::StreamExt;
use hermitbox::{Hermitbox, RunOptions, SandboxFilters, SandboxOptions, SandboxState};

#[tokio::test]
#[ignore = "requires a running Hermitbox control plane (HERMITBOX_API_URL and HERMITBOX_API_KEY)"]
async fn live_files_streams_snapshot_fork_and_lifecycle() {
    let hb = Hermitbox::new().expect("Hermitbox credentials required for live test");
    let sandbox = hb
        .create_sandbox(
            SandboxOptions::new()
                .image("alpine:3.22")
                .idle("5m")
                .ttl("2h"),
        )
        .await
        .expect("create sandbox");

    let run_body = async {
        let mut command = sandbox.stream_with(
            "echo ready; while [ ! -f /data/rust-go ]; do sleep 0.1; done; echo done",
            RunOptions::new().timeout("15s"),
        );
        let mut lines = command.lines().expect("lines");
        assert_eq!(lines.next().await.expect("ready").expect("ok"), "ready");
        sandbox.write("rust-go", "go").await.expect("write marker");
        let mut rest = Vec::new();
        while let Some(line) = lines.next().await {
            rest.push(line.expect("ok"));
        }
        assert_eq!(rest, vec!["done"]);
        let result = command.result().await.expect("result");
        assert_eq!(result.code, Some(0));
        assert!(!result.timed_out);

        let payload: Vec<u8> = (0..180_000u32).map(|i| (i % 251) as u8).collect();
        sandbox
            .write("nested/data", payload.clone())
            .await
            .expect("write binary");
        assert_eq!(
            sandbox
                .read_bytes("nested/data")
                .await
                .expect("read binary"),
            payload
        );

        let snapshot = sandbox.snapshot().await.expect("snapshot");
        let fork = snapshot
            .fork_with(SandboxOptions::new().idle("5m"))
            .await
            .expect("fork");
        let fork_read = fork.read_bytes("nested/data").await;
        let _ = fork.delete().await;
        assert_eq!(fork_read.expect("fork read"), payload);

        sandbox.sleep().await.expect("sleep");
        sandbox.wake().await.expect("wake");
        sandbox.stop().await.expect("stop");
        sandbox.start().await.expect("start");
        sandbox.rest().await.expect("rest");
        sandbox.wake().await.expect("wake from rest");
        assert_eq!(
            sandbox.refresh().await.expect("refresh").state,
            SandboxState::Running
        );

        let listed = hb
            .sandboxes(SandboxFilters::default())
            .await
            .expect("sandboxes");
        assert!(listed.iter().any(|item| item.id() == sandbox.id()));
    };

    run_body.await;
    sandbox.delete().await.expect("delete sandbox");
}
