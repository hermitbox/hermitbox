// SPDX-License-Identifier: Apache-2.0
//! Observe an actual child-process side effect before awaiting `CommandStream::result()`,
//! verifying that `Sandbox::stream` starts eagerly on creation.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use hermitbox::{Hermitbox, SandboxOptions};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::net::TcpListener;
use tokio::process::Command as TokioCommand;
use tokio::sync::Mutex;

#[tokio::test]
async fn stream_starts_before_result_is_awaited() {
    let dir = TempDir::new().expect("tempdir");
    let marker = dir.path().join("started");
    let starts = Arc::new(AtomicUsize::new(0));
    let child_holder: Arc<Mutex<Option<tokio::process::Child>>> = Arc::new(Mutex::new(None));

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let origin = format!("http://{addr}");
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_secs() as i64;

    let app = Router::new()
        .route(
            "/v1/sandboxes",
            post({
                let origin = origin.clone();
                move || {
                    let origin = origin.clone();
                    async move {
                        Json(json!({
                            "id": "eager",
                            "project": "prj_1",
                            "isolation": "container",
                            "network": "internet",
                            "state": "running",
                            "node": "node_1",
                            "epoch": 1,
                            "agent": { "url": origin },
                            "files": true,
                            "endpoints": [],
                            "usage": {},
                            "issues": [],
                            "createdAt": "2026-01-01T00:00:00Z",
                            "updatedAt": "2026-01-01T00:00:00Z",
                            "expiresAt": null
                        }))
                    }
                }
            }),
        )
        .route(
            "/v1/sandboxes/{id}/token",
            post({
                let origin = origin.clone();
                move || {
                    let origin = origin.clone();
                    async move {
                        Json(json!({
                            "token": "owned-fixture",
                            "expiresAt": now + 60,
                            "epoch": 1,
                            "publicKey": "fixture",
                            "url": origin
                        }))
                    }
                }
            }),
        )
        .route(
            "/_hermitbox/processes",
            post({
                let dir_path = dir.path().to_path_buf();
                let starts = Arc::clone(&starts);
                let holder = Arc::clone(&child_holder);
                move |headers: HeaderMap, Json(body): Json<Value>| {
                    let dir_path = dir_path.clone();
                    let starts = Arc::clone(&starts);
                    let holder = Arc::clone(&holder);
                    async move {
                        if headers
                            .get(header::AUTHORIZATION)
                            .and_then(|v| v.to_str().ok())
                            != Some("Bearer owned-fixture")
                        {
                            return (StatusCode::UNAUTHORIZED, Json(json!({})));
                        }
                        starts.fetch_add(1, Ordering::SeqCst);
                        let cmd = body["command"].as_str().expect("shell command");
                        let child = TokioCommand::new("sh")
                            .arg("-c")
                            .arg(cmd)
                            .current_dir(&dir_path)
                            .stdout(std::process::Stdio::piped())
                            .stderr(std::process::Stdio::piped())
                            .spawn()
                            .expect("spawn");
                        let pid = child.id().unwrap_or(1);
                        *holder.lock().await = Some(child);
                        (
                            StatusCode::OK,
                            Json(json!({
                                "id": "process",
                                "pid": pid,
                                "running": true,
                                "result": null
                            })),
                        )
                    }
                }
            }),
        )
        .route(
            "/_hermitbox/processes/{id}/output",
            get(
                |State(holder): State<Arc<Mutex<Option<tokio::process::Child>>>>| async move {
                    let child = holder.lock().await.take().expect("child");
                    let out = child.wait_with_output().await.expect("wait");
                    let mut frames = Vec::new();
                    if !out.stdout.is_empty() {
                        frames.push(json!({
                            "type": "output",
                            "stream": "stdout",
                            "bytes": BASE64.encode(&out.stdout)
                        }));
                    }
                    if !out.stderr.is_empty() {
                        frames.push(json!({
                            "type": "output",
                            "stream": "stderr",
                            "bytes": BASE64.encode(&out.stderr)
                        }));
                    }
                    frames.push(json!({
                        "type": "exit",
                        "result": {
                            "code": out.status.code(),
                            "timedOut": false,
                            "killed": false,
                            "durationMs": 0,
                            "stdoutTruncated": false,
                            "stderrTruncated": false
                        }
                    }));
                    frames
                        .into_iter()
                        .map(|v| format!("{v}\n"))
                        .collect::<String>()
                },
            ),
        )
        .with_state(child_holder);

    tokio::spawn(async move { axum::serve(listener, app).await.expect("serve") });

    let sdk = Hermitbox::connect(origin, "project-fixture").expect("sdk");
    let sandbox = sdk
        .create_sandbox(SandboxOptions::new().image("owned-fixture"))
        .await
        .expect("sandbox");
    let mut stream = sandbox.stream("printf started > started");

    let deadline = Instant::now() + Duration::from_secs(5);
    while !marker.exists() && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(marker.exists(), "command must start before awaiting result");
    assert_eq!(starts.load(Ordering::SeqCst), 1);

    let completed = stream.result().await.expect("result");
    assert_eq!(completed.code, Some(0));
    assert_eq!(starts.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn stream_overflow_preserved_when_chunk_channel_fills() {
    use futures_util::StreamExt;

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let origin = format!("http://{addr}");
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_secs() as i64;

    let app = Router::new()
        .route(
            "/v1/sandboxes",
            post({
                let origin = origin.clone();
                move || {
                    let origin = origin.clone();
                    async move {
                        Json(json!({
                            "id": "overflow",
                            "project": "prj_1",
                            "isolation": "container",
                            "network": "internet",
                            "state": "running",
                            "node": "node_1",
                            "epoch": 1,
                            "agent": { "url": origin },
                            "files": true,
                            "endpoints": [],
                            "usage": {},
                            "issues": [],
                            "createdAt": "2026-01-01T00:00:00Z",
                            "updatedAt": "2026-01-01T00:00:00Z",
                            "expiresAt": null
                        }))
                    }
                }
            }),
        )
        .route(
            "/v1/sandboxes/{id}/token",
            post({
                let origin = origin.clone();
                move || {
                    let origin = origin.clone();
                    async move {
                        Json(json!({
                            "token": "owned-fixture",
                            "expiresAt": now + 60,
                            "epoch": 1,
                            "publicKey": "fixture",
                            "url": origin
                        }))
                    }
                }
            }),
        )
        .route(
            "/_hermitbox/processes",
            post(|| async {
                Json(json!({
                    "id": "burst",
                    "pid": 42,
                    "running": true,
                    "result": null
                }))
            }),
        )
        .route(
            "/_hermitbox/processes/{id}/output",
            get(|| async {
                let mut body = String::new();
                let encoded = BASE64.encode(b"x\n");
                for _ in 0..1200 {
                    body.push_str(&format!(
                        "{{\"type\":\"output\",\"stream\":\"stdout\",\"bytes\":\"{encoded}\"}}\n"
                    ));
                }
                body.push_str(
                    "{\"type\":\"exit\",\"result\":{\"code\":0,\"timedOut\":false,\"killed\":false,\"durationMs\":1,\"stdoutTruncated\":false,\"stderrTruncated\":false}}\n",
                );
                body
            }),
        );

    tokio::spawn(async move { axum::serve(listener, app).await.expect("serve") });

    let sdk = Hermitbox::connect(origin, "project-fixture").expect("sdk");
    let sandbox = sdk
        .create_sandbox(SandboxOptions::new().image("owned-fixture"))
        .await
        .expect("sandbox");

    // Let the producer finish before polling the chunk stream so all 1,024 slots fill up.
    let mut stream = sandbox.stream("burst");
    let result = stream.result().await.expect("result succeeds on overflow");
    assert_eq!(result.code, Some(0));

    let mut saw_overflow = false;
    while let Some(item) = stream.next().await {
        if let Err(err) = item {
            assert_eq!(err.code, "stream_overflow");
            saw_overflow = true;
            break;
        }
    }
    assert!(
        saw_overflow,
        "expected stream_overflow after draining full channel"
    );

    // Verify the same overflow surfaces through lines() too.
    let mut line_stream = sandbox.stream("burst");
    let line_result = line_stream
        .result()
        .await
        .expect("result succeeds on lines overflow");
    assert_eq!(line_result.code, Some(0));

    let mut lines = line_stream.lines().expect("lines");
    let mut saw_lines_overflow = false;
    while let Some(item) = lines.next().await {
        if let Err(err) = item {
            assert_eq!(err.code, "stream_overflow");
            saw_lines_overflow = true;
            break;
        }
    }
    assert!(
        saw_lines_overflow,
        "expected stream_overflow from lines() after draining full channel"
    );
}

#[tokio::test]
async fn terminal_error_after_1024_chunks_does_not_deadlock() {
    use futures_util::StreamExt;

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let origin = format!("http://{addr}");
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_secs() as i64;

    let app = Router::new()
        .route(
            "/v1/sandboxes",
            post({
                let origin = origin.clone();
                move || {
                    let origin = origin.clone();
                    async move {
                        Json(json!({
                            "id": "full-err",
                            "project": "prj_1",
                            "isolation": "container",
                            "network": "internet",
                            "state": "running",
                            "node": "node_1",
                            "epoch": 1,
                            "agent": { "url": origin },
                            "files": true,
                            "endpoints": [],
                            "usage": {},
                            "issues": [],
                            "createdAt": "2026-01-01T00:00:00Z",
                            "updatedAt": "2026-01-01T00:00:00Z",
                            "expiresAt": null
                        }))
                    }
                }
            }),
        )
        .route(
            "/v1/sandboxes/{id}/token",
            post({
                let origin = origin.clone();
                move || {
                    let origin = origin.clone();
                    async move {
                        Json(json!({
                            "token": "owned-fixture",
                            "expiresAt": now + 60,
                            "epoch": 1,
                            "publicKey": "fixture",
                            "url": origin
                        }))
                    }
                }
            }),
        )
        .route(
            "/_hermitbox/processes",
            post(|| async {
                Json(json!({
                    "id": "exact1024",
                    "pid": 43,
                    "running": true,
                    "result": null
                }))
            }),
        )
        .route(
            "/_hermitbox/processes/{id}/output",
            get(|| async {
                let mut body = String::new();
                let encoded = BASE64.encode(b"x\n");
                for _ in 0..1024 {
                    body.push_str(&format!(
                        "{{\"type\":\"output\",\"stream\":\"stdout\",\"bytes\":\"{encoded}\"}}\n"
                    ));
                }
                // Deliberately omit the exit event so observe_command returns exec_interrupted
                // while all 1,024 slots in the chunk channel are occupied.
                body
            }),
        );

    tokio::spawn(async move { axum::serve(listener, app).await.expect("serve") });

    let sdk = Hermitbox::connect(origin, "project-fixture").expect("sdk");
    let sandbox = sdk
        .create_sandbox(SandboxOptions::new().image("owned-fixture"))
        .await
        .expect("sandbox");

    let mut stream = sandbox.stream("exact1024");
    let err = tokio::time::timeout(Duration::from_secs(5), stream.result())
        .await
        .expect("result() must not deadlock when chunk channel is full")
        .expect_err("missing exit must error");
    assert_eq!(err.code, "exec_interrupted");

    let mut count = 0usize;
    let mut stream_err = None;
    while let Some(item) = stream.next().await {
        match item {
            Ok(_) => count += 1,
            Err(error) => {
                stream_err = Some(error);
                break;
            }
        }
    }
    assert_eq!(count, 1024);
    assert_eq!(
        stream_err.expect("terminal error on stream").code,
        "exec_interrupted"
    );
}

#[tokio::test]
async fn result_survives_cancelled_await() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let origin = format!("http://{addr}");
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_secs() as i64;

    let app = Router::new()
        .route(
            "/v1/sandboxes",
            post({
                let origin = origin.clone();
                move || {
                    let origin = origin.clone();
                    async move {
                        Json(json!({
                            "id": "cancel-safe",
                            "project": "prj_1",
                            "isolation": "container",
                            "network": "internet",
                            "state": "running",
                            "node": "node_1",
                            "epoch": 1,
                            "agent": { "url": origin },
                            "files": true,
                            "endpoints": [],
                            "usage": {},
                            "issues": [],
                            "createdAt": "2026-01-01T00:00:00Z",
                            "updatedAt": "2026-01-01T00:00:00Z",
                            "expiresAt": null
                        }))
                    }
                }
            }),
        )
        .route(
            "/v1/sandboxes/{id}/token",
            post({
                let origin = origin.clone();
                move || {
                    let origin = origin.clone();
                    async move {
                        Json(json!({
                            "token": "owned-fixture",
                            "expiresAt": now + 60,
                            "epoch": 1,
                            "publicKey": "fixture",
                            "url": origin
                        }))
                    }
                }
            }),
        )
        .route(
            "/_hermitbox/processes",
            post(|| async {
                Json(json!({
                    "id": "slow",
                    "pid": 44,
                    "running": true,
                    "result": null
                }))
            }),
        )
        .route(
            "/_hermitbox/processes/{id}/output",
            get(|| async {
                tokio::time::sleep(Duration::from_millis(80)).await;
                let encoded = BASE64.encode(b"done\n");
                format!(
                    "{{\"type\":\"output\",\"stream\":\"stdout\",\"bytes\":\"{encoded}\"}}\n\
                     {{\"type\":\"exit\",\"result\":{{\"code\":0,\"timedOut\":false,\"killed\":false,\"durationMs\":80,\"stdoutTruncated\":false,\"stderrTruncated\":false}}}}\n"
                )
            }),
        );

    tokio::spawn(async move { axum::serve(listener, app).await.expect("serve") });

    let sdk = Hermitbox::connect(origin, "project-fixture").expect("sdk");
    let sandbox = sdk
        .create_sandbox(SandboxOptions::new().image("owned-fixture"))
        .await
        .expect("sandbox");

    let mut stream = sandbox.stream("slow");
    assert!(
        tokio::time::timeout(Duration::from_millis(10), stream.result())
            .await
            .is_err(),
        "first wait should time out and cancel"
    );
    let completed = stream
        .result()
        .await
        .expect("result() must succeed after a cancelled await");
    assert_eq!(completed.code, Some(0));
    assert_eq!(completed.stdout, "done\n");
}

#[tokio::test]
async fn oneshot_run_deletes_sandbox_when_cancelled() {
    use axum::routing::delete;
    use hermitbox::RunOptions;

    let deleted = Arc::new(AtomicUsize::new(0));
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let origin = format!("http://{addr}");
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_secs() as i64;

    let app = Router::new()
        .route(
            "/v1/sandboxes",
            post({
                let origin = origin.clone();
                move || {
                    let origin = origin.clone();
                    async move {
                        Json(json!({
                            "id": "ephemeral-cancel",
                            "project": "prj_1",
                            "isolation": "container",
                            "network": "internet",
                            "state": "running",
                            "node": "node_1",
                            "epoch": 1,
                            "agent": { "url": origin },
                            "files": true,
                            "endpoints": [],
                            "usage": {},
                            "issues": [],
                            "createdAt": "2026-01-01T00:00:00Z",
                            "updatedAt": "2026-01-01T00:00:00Z",
                            "expiresAt": null
                        }))
                    }
                }
            }),
        )
        .route(
            "/v1/sandboxes/{id}",
            delete({
                let deleted = Arc::clone(&deleted);
                move || {
                    let deleted = Arc::clone(&deleted);
                    async move {
                        deleted.fetch_add(1, Ordering::SeqCst);
                        Json(json!({ "existed": true }))
                    }
                }
            }),
        )
        .route(
            "/v1/sandboxes/{id}/token",
            post({
                let origin = origin.clone();
                move || {
                    let origin = origin.clone();
                    async move {
                        Json(json!({
                            "token": "owned-fixture",
                            "expiresAt": now + 60,
                            "epoch": 1,
                            "publicKey": "fixture",
                            "url": origin
                        }))
                    }
                }
            }),
        )
        .route(
            "/_hermitbox/processes",
            post(|| async {
                Json(json!({
                    "id": "hang",
                    "pid": 45,
                    "running": true,
                    "result": null
                }))
            }),
        )
        .route(
            "/_hermitbox/processes/{id}/output",
            get(|| async {
                tokio::time::sleep(Duration::from_secs(30)).await;
                String::new()
            }),
        );

    tokio::spawn(async move { axum::serve(listener, app).await.expect("serve") });

    let sdk = Hermitbox::connect(origin, "project-fixture").expect("sdk");
    assert!(
        tokio::time::timeout(
            Duration::from_millis(80),
            sdk.run("owned-fixture", "sleep 30", RunOptions::new()),
        )
        .await
        .is_err(),
        "run() should be cancelled by timeout"
    );

    let deadline = Instant::now() + Duration::from_secs(3);
    while deleted.load(Ordering::SeqCst) == 0 && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(
        deleted.load(Ordering::SeqCst),
        1,
        "cancelled Hermitbox::run() must still delete its sandbox"
    );
}
