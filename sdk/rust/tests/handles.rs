// SPDX-License-Identifier: Apache-2.0
//! Handle contracts over the current agent protocol: durations, idempotency keys, live lines,
//! bounded results, binary writes, lifecycle invalidation, snapshots, forks and one-shot cleanup.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::routing::{delete, get, post, put};
use axum::{Json, Router};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use futures_util::StreamExt;
use hermitbox::{
    Hermitbox, Isolation, NetworkMode, RunOptions, SandboxEngine, SandboxOptions, SandboxState,
    seconds,
};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::{Mutex, Notify};

type RecordedCall = (String, Value, Option<String>);

#[derive(Clone, Default)]
struct Recorder {
    calls: Arc<Mutex<Vec<RecordedCall>>>,
    writes: Arc<Mutex<Vec<Vec<u8>>>>,
    deletes: Arc<AtomicUsize>,
    execs: Arc<AtomicUsize>,
}

fn sandbox_json(state: &str) -> Value {
    json!({
        "id": "sbx_one",
        "project": "prj_one",
        "isolation": "container",
        "network": "internet",
        "backend": { "engine": "podman", "rootless": true },
        "state": state,
        "node": "node_one",
        "epoch": 1,
        "endpoints": [],
        "usage": {},
        "issues": [],
        "createdAt": "2026-01-01T00:00:00Z",
        "updatedAt": "2026-01-01T00:00:00Z",
        "expiresAt": null
    })
}

fn result_json(stderr_truncated: bool) -> Value {
    json!({
        "code": 0,
        "timedOut": false,
        "killed": false,
        "durationMs": 2,
        "stdoutTruncated": false,
        "stderrTruncated": stderr_truncated
    })
}

fn output_frame(stream: &str, data: &str) -> Value {
    json!({
        "type": "output",
        "stream": stream,
        "bytes": BASE64.encode(data.as_bytes())
    })
}

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_secs() as i64
}

async fn start_fixture(output_body: String) -> (String, Recorder) {
    let rec = Recorder::default();
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let origin = format!("http://{addr}");
    let origin_for_token = origin.clone();

    let app = Router::new()
        .route(
            "/v1/sandboxes",
            post({
                let rec = rec.clone();
                move |headers: HeaderMap, Json(body): Json<Value>| {
                    let rec = rec.clone();
                    async move {
                        let key = headers
                            .get("idempotency-key")
                            .and_then(|v| v.to_str().ok())
                            .map(str::to_owned);
                        rec.calls
                            .lock()
                            .await
                            .push(("/v1/sandboxes".to_owned(), body, key));
                        Json(sandbox_json("running"))
                    }
                }
            })
            .get(|| async { Json(json!({ "sandboxes": [sandbox_json("sleeping")] })) }),
        )
        .route(
            "/v1/sandboxes/{id}",
            get(|| async { Json(sandbox_json("running")) }).delete({
                let rec = rec.clone();
                move || {
                    let rec = rec.clone();
                    async move {
                        rec.deletes.fetch_add(1, Ordering::SeqCst);
                        Json(json!({ "existed": true }))
                    }
                }
            }),
        )
        .route(
            "/v1/sandboxes/{id}/token",
            post(move || {
                let url = origin_for_token.clone();
                async move {
                    Json(json!({
                        "token": "scoped",
                        "expiresAt": now_secs() + 600,
                        "url": url,
                        "epoch": 1,
                        "publicKey": "public"
                    }))
                }
            }),
        )
        .route(
            "/v1/sandboxes/{id}/sleep",
            post(|| async { Json(json!({ "sandbox": sandbox_json("sleeping") })) }),
        )
        .route(
            "/v1/sandboxes/{id}/wake",
            post(|| async { Json(json!({ "sandbox": sandbox_json("running") })) }),
        )
        .route(
            "/v1/sandboxes/{id}/network",
            post(|Json(body): Json<Value>| async move {
                assert_eq!(body["network"], "none");
                let mut view = sandbox_json("running");
                view["network"] = json!("none");
                Json(view)
            }),
        )
        .route(
            "/v1/sandboxes/{id}/lifetime",
            post(|Json(body): Json<Value>| async move {
                assert!(body.is_object());
                Json(sandbox_json("running"))
            }),
        )
        .route(
            "/v1/sandboxes/{id}/snapshots",
            post(|| async { Json(json!({ "id": "snap_one" })) }),
        )
        .route(
            "/v1/sandboxes/{id}/snapshots/{snap}",
            delete(|| async { Json(json!({ "existed": true })) }),
        )
        .route(
            "/v1/snapshots/{id}/sandboxes",
            post({
                let rec = rec.clone();
                move |headers: HeaderMap, Json(body): Json<Value>| {
                    let rec = rec.clone();
                    async move {
                        let key = headers
                            .get("idempotency-key")
                            .and_then(|v| v.to_str().ok())
                            .map(str::to_owned);
                        rec.calls.lock().await.push((
                            "/v1/snapshots/snap_one/sandboxes".to_owned(),
                            body,
                            key,
                        ));
                        Json(sandbox_json("running"))
                    }
                }
            }),
        )
        .route(
            "/_hermitbox/processes",
            post({
                let rec = rec.clone();
                move |headers: HeaderMap, Json(body): Json<Value>| {
                    let rec = rec.clone();
                    async move {
                        let key = headers
                            .get("idempotency-key")
                            .and_then(|v| v.to_str().ok())
                            .map(str::to_owned);
                        rec.calls.lock().await.push((
                            "/_hermitbox/processes".to_owned(),
                            body,
                            key,
                        ));
                        Json(json!({ "id": "proc_1", "pid": 123, "running": true, "result": null }))
                    }
                }
            }),
        )
        .route(
            "/_hermitbox/processes/{id}/output",
            get({
                let rec = rec.clone();
                move || {
                    let rec = rec.clone();
                    let body = output_body.clone();
                    async move {
                        rec.execs.fetch_add(1, Ordering::SeqCst);
                        body
                    }
                }
            }),
        )
        .route(
            "/_hermitbox/files/content",
            put({
                let rec = rec.clone();
                move |Query(_q): Query<std::collections::HashMap<String, String>>, body: Bytes| {
                    let rec = rec.clone();
                    async move {
                        rec.writes.lock().await.push(body.to_vec());
                        StatusCode::NO_CONTENT
                    }
                }
            }),
        );

    tokio::spawn(async move { axum::serve(listener, app).await.expect("serve") });
    (origin, rec)
}

#[tokio::test]
async fn handles_normalize_durations_and_assign_one_command_identity() {
    let frames = [
        output_frame("stdout", "hi\n"),
        output_frame("stderr", "warn"),
        json!({ "type": "exit", "result": result_json(true) }),
    ]
    .into_iter()
    .map(|v| format!("{v}\n"))
    .collect::<String>();

    let (origin, rec) = start_fixture(frames).await;
    let client = Hermitbox::connect(origin, "secret").expect("client");
    let sandbox = client
        .create_sandbox(SandboxOptions::new().image("node:22").idle("10m").ttl("2h"))
        .await
        .expect("sandbox");
    assert_eq!(sandbox.isolation().await, Isolation::Container);
    let backend = sandbox.backend().await.expect("backend");
    assert_eq!(backend.engine, SandboxEngine::Podman);
    assert!(backend.rootless);

    {
        let calls = rec.calls.lock().await;
        assert_eq!(calls[0].1["idle"], 600.0);
        assert_eq!(calls[0].1["ttl"], 7200.0);
        assert!(calls[0].2.is_some());
    }

    let result = sandbox
        .run_with(
            "printf hi",
            RunOptions::new().timeout("30s").env_var("CI", "1"),
        )
        .await
        .expect("run");
    assert_eq!(result.stdout, "hi\n");
    assert_eq!(result.stderr, "warn");
    assert_eq!(result.code, Some(0));
    assert!(result.stderr_truncated);

    {
        let calls = rec.calls.lock().await;
        let starts: Vec<_> = calls
            .iter()
            .filter(|(path, _, _)| path == "/_hermitbox/processes")
            .collect();
        assert_eq!(starts.len(), 1);
        assert_eq!(starts[0].1["command"], "printf hi");
        assert_eq!(starts[0].1["timeout"], 30);
        assert_eq!(starts[0].1["env"]["CI"], "1");
        assert!(starts[0].2.is_some());
    }

    sandbox.sleep().await.expect("sleep");
    assert_eq!(sandbox.state().await, SandboxState::Sleeping);
    sandbox.wake().await.expect("wake");
    assert_eq!(sandbox.state().await, SandboxState::Running);
    assert_eq!(sandbox.network_mode().await, NetworkMode::Internet);
    let changed = sandbox.network(NetworkMode::None).await.expect("network");
    assert_eq!(changed.network, NetworkMode::None);
    assert_eq!(sandbox.network_mode().await, NetworkMode::None);
    sandbox.keep_alive("5m").await.expect("keep_alive");
    sandbox.set_ttl("1h").await.expect("set_ttl");
    sandbox.set_idle("15m").await.expect("set_idle");

    let snap = sandbox.snapshot().await.expect("snapshot");
    let serialized = serde_json::to_value(&snap).expect("serialize snap");
    assert_eq!(serialized["id"], "snap_one");
    let fork = snap
        .fork_with(SandboxOptions::new().idle("5m"))
        .await
        .expect("fork");
    assert_eq!(fork.id(), "sbx_one");
    assert!(snap.delete().await.expect("delete snap"));

    let calls = rec.calls.lock().await;
    let last = calls.last().expect("fork call");
    assert_eq!(last.1["idle"], 300.0);
    assert!(last.2.is_some());
}

#[tokio::test]
async fn line_iteration_is_live_and_keeps_channel_boundaries() {
    let gate = Arc::new(Notify::new());
    let gate_server = Arc::clone(&gate);
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let origin = format!("http://{addr}");
    let origin_token = origin.clone();

    let app = Router::new()
        .route(
            "/v1/sandboxes/{id}",
            get(|| async { Json(sandbox_json("running")) }),
        )
        .route(
            "/v1/sandboxes/{id}/token",
            post(move || {
                let url = origin_token.clone();
                async move {
                    Json(json!({
                        "token": "scoped",
                        "expiresAt": now_secs() + 600,
                        "url": url,
                        "epoch": 1,
                        "publicKey": "public"
                    }))
                }
            }),
        )
        .route(
            "/_hermitbox/processes",
            post(|| async {
                Json(json!({ "id": "proc_1", "pid": 1, "running": true, "result": null }))
            }),
        )
        .route(
            "/_hermitbox/processes/{id}/output",
            get(move |State(gate): State<Arc<Notify>>| async move {
                let (tx, rx) = tokio::sync::mpsc::channel::<Result<Bytes, std::io::Error>>(8);
                tokio::spawn(async move {
                    let _ = tx
                        .send(Ok(Bytes::from(format!(
                            "{}\n",
                            output_frame("stdout", "first\npar")
                        ))))
                        .await;
                    gate.notified().await;
                    let _ = tx
                        .send(Ok(Bytes::from(format!(
                            "{}\n{}\n{}\n",
                            output_frame("stderr", "warning\n"),
                            output_frame("stdout", "tial\r\n"),
                            json!({ "type": "exit", "result": result_json(false) })
                        ))))
                        .await;
                });
                let stream = futures_util::stream::unfold(rx, |mut rx| async move {
                    rx.recv().await.map(|item| (item, rx))
                });
                axum::body::Body::from_stream(stream).into_response()
            }),
        )
        .with_state(gate_server);

    tokio::spawn(async move { axum::serve(listener, app).await.expect("serve") });

    let client = Hermitbox::connect(origin, "secret").expect("client");
    let sandbox = client.get_sandbox("sbx_one").await.expect("sandbox");
    let mut cmd = sandbox.stream(["echo", "first"]);
    let mut lines = cmd.lines().expect("lines");
    assert_eq!(
        lines.next().await.expect("first line").expect("ok"),
        "first"
    );
    gate.notify_one();
    let mut rest = Vec::new();
    while let Some(line) = lines.next().await {
        rest.push(line.expect("ok"));
    }
    assert_eq!(rest, vec!["warning", "partial"]);
    let result = cmd.result().await.expect("result");
    assert_eq!(result.stdout, "first\npartial\r\n");
    // Awaiting result() again returns the cached result without re-running.
    assert_eq!(cmd.result().await.expect("cached result").code, Some(0));
}

#[tokio::test]
async fn oneshot_cleanup_follows_errors_and_durations_validate() {
    let (origin, rec) = start_fixture(String::new()).await;
    let client = Hermitbox::connect(origin, "secret").expect("client");
    let error = client
        .run("alpine", "true", RunOptions::default())
        .await
        .expect_err("missing exit must fail");
    assert_eq!(error.code, "exec_interrupted");
    assert_eq!(rec.execs.load(Ordering::SeqCst), 1);
    assert_eq!(rec.deletes.load(Ordering::SeqCst), 1);

    for invalid in ["1ms", "bad", "0s", "-1m", ""] {
        assert!(seconds(invalid).is_err(), "{invalid} should fail");
    }
    assert_eq!(seconds("1.5m").expect("1.5m"), 90.0);
    assert_eq!(
        seconds("1d").expect("1d"),
        std::time::Duration::from_hours(24).as_secs_f64()
    );
}

#[tokio::test]
async fn binary_writes_preserve_utf8_and_truncate_to_empty() {
    let (origin, rec) = start_fixture(String::new()).await;
    let client = Hermitbox::connect(origin, "secret").expect("client");
    let sandbox = client.get_sandbox("sbx_one").await.expect("sandbox");
    let data = "é".repeat(70_000);
    sandbox
        .write("src/app.rs", data.as_str())
        .await
        .expect("write");
    sandbox.write("src/app.rs", "").await.expect("truncate");

    let writes = rec.writes.lock().await;
    assert_eq!(String::from_utf8(writes[0].clone()).expect("utf8"), data);
    assert!(writes[1].is_empty());

    // Name-only lookup wakes a sleeping sandbox.
    let found = client
        .create_sandbox(SandboxOptions::new().name("worker"))
        .await
        .expect("name lookup");
    assert_eq!(found.state().await, SandboxState::Running);
}

#[tokio::test]
async fn path_segments_are_percent_encoded() {
    let seen = Arc::new(Mutex::new(Vec::<String>::new()));
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let app = Router::new()
        .route(
            "/v1/sandboxes/{id}",
            get(
                |Path(id): Path<String>, State(seen): State<Arc<Mutex<Vec<String>>>>| async move {
                    seen.lock().await.push(id);
                    Json(sandbox_json("running"))
                },
            ),
        )
        .with_state(Arc::clone(&seen));
    tokio::spawn(async move { axum::serve(listener, app).await.expect("serve") });
    let client = Hermitbox::connect(format!("http://{addr}"), "secret").expect("client");
    let _ = client.get_sandbox("sbx/a b").await.expect("get");
    assert_eq!(seen.lock().await.as_slice(), &["sbx/a b"]);
}

#[tokio::test]
async fn prepare_preview_reuses_idempotency_key_across_restarts() {
    let keys = Arc::new(Mutex::new(Vec::<String>::new()));
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let origin = format!("http://{addr}");
    let app = Router::new()
        .route(
            "/v1/sandboxes/{id}",
            get(|| async {
                let mut view = sandbox_json("running");
                view["templatePreview"] = json!({
                    "port": 3000,
                    "check": ["echo", "ready"]
                });
                Json(view)
            }),
        )
        .route(
            "/v1/project",
            get(|| async {
                Json(json!({
                    "id": "prj_1",
                    "name": "demo",
                    "state": "active",
                    "createdAt": "2026-01-01T00:00:00Z",
                    "limits": {
                        "maxExecTimeout": 300,
                        "maxSandboxes": 10
                    },
                    "usage": {
                        "units": 1,
                        "sandboxes": 1,
                        "running": 1,
                        "snapshots": 0,
                        "snapshotBytes": 0,
                        "egressPorts": 0
                    }
                }))
            }),
        )
        .route(
            "/v1/sandboxes/{id}/token",
            post({
                let origin = origin.clone();
                move || {
                    let origin = origin.clone();
                    async move {
                        let now = std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .expect("clock")
                            .as_secs() as i64;
                        Json(json!({
                            "token": "cap_preview",
                            "expiresAt": now + 60,
                            "epoch": 1,
                            "publicKey": "pub",
                            "url": origin
                        }))
                    }
                }
            }),
        )
        .route(
            "/_hermitbox/health",
            get(|| async { Json(json!({ "ok": true, "apiVersion": 2 })) }),
        )
        .route(
            "/_hermitbox/processes",
            post({
                let keys = Arc::clone(&keys);
                move |headers: HeaderMap, Json(body): Json<Value>| {
                    let keys = Arc::clone(&keys);
                    async move {
                        let key = headers
                            .get("idempotency-key")
                            .and_then(|value| value.to_str().ok())
                            .unwrap_or("")
                            .to_owned();
                        let mut seen = keys.lock().await;
                        seen.push(format!("{key}:{}", body["timeout"]));
                        if seen.len() == 1 {
                            tokio::time::sleep(std::time::Duration::from_millis(1100)).await;
                            return (
                                StatusCode::SERVICE_UNAVAILABLE,
                                Json(json!({ "error": { "code": "not_running", "message": "restarting" } })),
                            );
                        }
                        (
                            StatusCode::OK,
                            Json(json!({ "id": "proc_ready", "pid": 10, "running": true, "result": null })),
                        )
                    }
                }
            }),
        )
        .route(
            "/_hermitbox/processes/{id}/output",
            get(|| async {
                format!(
                    "{}\n",
                    json!({ "type": "exit", "result": result_json(false) })
                )
            }),
        )
        .route(
            "/_hermitbox/ports",
            post(|| async {
                Json(json!({ "port": 3000, "slot": 1, "url": "https://preview.example.com" }))
            }),
        );

    tokio::spawn(async move { axum::serve(listener, app).await.expect("serve") });
    let client = Hermitbox::connect(origin, "secret").expect("client");
    let sandbox = client.get_sandbox("sbx_preview").await.expect("sandbox");
    sandbox.prepare_preview(None).await.expect("preview ready");

    let recorded = keys.lock().await;
    assert_eq!(recorded.len(), 2);
    assert!(!recorded[0].starts_with(':'));
    assert_eq!(recorded[0], recorded[1]);
    assert_eq!(
        sandbox.preview_url().await.as_deref(),
        Some("https://preview.example.com")
    );
}

#[tokio::test]
async fn wait_until_times_out_when_refresh_stalls() {
    let calls = Arc::new(AtomicUsize::new(0));
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let app = Router::new().route(
        "/v1/sandboxes/{id}",
        get({
            let calls = Arc::clone(&calls);
            move || {
                let calls = Arc::clone(&calls);
                async move {
                    if calls.fetch_add(1, Ordering::SeqCst) > 0 {
                        tokio::time::sleep(std::time::Duration::from_secs(30)).await;
                    }
                    Json(sandbox_json("sleeping"))
                }
            }
        }),
    );
    tokio::spawn(async move { axum::serve(listener, app).await.expect("serve") });

    let client = Hermitbox::connect(format!("http://{addr}"), "secret").expect("client");
    let sandbox = client
        .get_sandbox_with("sbx_stall", false)
        .await
        .expect("get");
    let err = tokio::time::timeout(
        std::time::Duration::from_secs(3),
        sandbox.wait_until(SandboxState::Running, Some(0.05.into())),
    )
    .await
    .expect("wait_until must return within deadline")
    .expect_err("stalled refresh must time out");
    assert_eq!(err.code, "wait_timeout");
}

#[tokio::test]
async fn prepare_preview_times_out_when_token_acquisition_stalls() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let mut preview_sandbox = sandbox_json("running");
    preview_sandbox["templatePreview"] = json!({ "port": 3000, "check": ["true"] });

    let app = Router::new()
        .route(
            "/v1/sandboxes/{id}",
            get(move || {
                let body = preview_sandbox.clone();
                async move { Json(body) }
            }),
        )
        .route(
            "/v1/sandboxes/{id}/token",
            post(|| async {
                tokio::time::sleep(std::time::Duration::from_secs(30)).await;
                StatusCode::SERVICE_UNAVAILABLE
            }),
        );
    tokio::spawn(async move { axum::serve(listener, app).await.expect("serve") });

    let client = Hermitbox::connect(format!("http://{addr}"), "secret").expect("client");
    let sandbox = client.get_sandbox("sbx_token_stall").await.expect("get");
    let err = tokio::time::timeout(
        std::time::Duration::from_secs(3),
        sandbox.prepare_preview(Some(0.1.into())),
    )
    .await
    .expect("prepare_preview must return within deadline")
    .expect_err("stalled token acquisition must time out");
    assert_eq!(err.code, "template_not_ready");
}
