// SPDX-License-Identifier: Apache-2.0
//! Exercise agent processes, terminals, shells, files (including local upload/download/tar/sync
//! and stopped-node data routes), logs, events, metrics, Git, templates and webhooks.

use std::collections::BTreeMap;
use std::fs;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::body::Bytes;
use axum::extract::Query;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::http::StatusCode;
use axum::routing::{delete, get, post, put};
use axum::{Json, Router};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use futures_util::StreamExt;
use hermitbox::{
    EventsOptions, FileUrlMethod, GitCloneOptions, Hermitbox, LogRecord, LogsOptions, PortWaitMode,
    PortWaitOptions, SandboxEvent, ShellOptions, StartOptions, TemplateOptions, TerminalOptions,
    TopOptions, WebhookKind, WebhookRequest,
};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::net::TcpListener;
use tokio::sync::Mutex;

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_secs() as i64
}

fn sandbox_view(state: &str) -> Value {
    json!({
        "id": "sbx_a",
        "project": "prj_1",
        "isolation": "container",
        "network": "internet",
        "state": state,
        "node": "node_1",
        "epoch": 1,
        "endpoints": [{ "name": "http", "host": "127.0.0.1", "port": 3000 }],
        "usage": {},
        "issues": [],
        "createdAt": "2026-01-01T00:00:00Z",
        "updatedAt": "2026-01-01T00:00:00Z",
        "expiresAt": null
    })
}

#[derive(Clone, Default)]
struct Store {
    files: Arc<Mutex<BTreeMap<String, Vec<u8>>>>,
    last_process_body: Arc<Mutex<Option<Value>>>,
    stdin_chunks: Arc<Mutex<Vec<Vec<u8>>>>,
    stdin_closed: Arc<Mutex<bool>>,
    archive_bytes: Arc<Mutex<Vec<u8>>>,
}

async fn handle_terminal_ws(mut socket: WebSocket) {
    let hello = json!({
        "type": "output",
        "stream": "stdout",
        "bytes": BASE64.encode(b"term-ready\n")
    });
    let _ = socket.send(Message::Text(hello.to_string().into())).await;
    while let Some(Ok(Message::Text(text))) = socket.recv().await {
        let value: Value = serde_json::from_str(&text).unwrap_or_default();
        if value["type"] == "stdin" {
            let reply = json!({
                "type": "output",
                "stream": "stdout",
                "bytes": value["bytes"]
            });
            let _ = socket.send(Message::Text(reply.to_string().into())).await;
            let exit = json!({
                "type": "exit",
                "result": {
                    "code": 0,
                    "timedOut": false,
                    "killed": false,
                    "durationMs": 1,
                    "stdoutTruncated": false,
                    "stderrTruncated": false
                }
            });
            let _ = socket.send(Message::Text(exit.to_string().into())).await;
            break;
        }
    }
}

#[tokio::test]
async fn agent_processes_terminal_shell_files_logs_metrics_git_template_and_webhooks() {
    let store = Store::default();
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let origin = format!("http://{addr}");

    let app = Router::new()
        .route("/v1/sandboxes", post(|| async { Json(sandbox_view("running")) }))
        .route("/v1/sandboxes/{id}", get(|| async { Json(sandbox_view("running")) }).delete(|| async { Json(json!({ "existed": true })) }))
        .route("/v1/sandboxes/{id}/stop", post(|| async { Json(json!({ "sandbox": sandbox_view("stopped") })) }))
        .route("/v1/sandboxes/{id}/snapshots", post(|| async { Json(json!({ "id": "00000000-0000-4000-8000-000000000009" })) }))
        .route("/v1/sandboxes/{id}/endpoints", get(|| async { Json(json!({ "endpoints": [{ "name": "http", "host": "127.0.0.1", "port": 3000 }] })) }))
        .route(
            "/v1/sandboxes/{id}/token",
            post({
                let origin = origin.clone();
                move || {
                    let origin = origin.clone();
                    async move {
                        Json(json!({
                            "token": "tok",
                            "expiresAt": now_secs() + 600,
                            "epoch": 1,
                            "url": origin,
                            "publicKey": "pub",
                            "maxExecSeconds": 120
                        }))
                    }
                }
            }),
        )
        .route(
            "/v1/sandboxes/{id}/data/content",
            put({
                let store = store.clone();
                move |Query(q): Query<BTreeMap<String, String>>, body: Bytes| {
                    let store = store.clone();
                    async move {
                        let path = q.get("path").cloned().unwrap_or_default();
                        store.files.lock().await.insert(path, body.to_vec());
                        StatusCode::NO_CONTENT
                    }
                }
            })
            .get({
                let store = store.clone();
                move |Query(q): Query<BTreeMap<String, String>>| {
                    let store = store.clone();
                    async move {
                        let path = q.get("path").cloned().unwrap_or_default();
                        match store.files.lock().await.get(&path).cloned() {
                            Some(data) => (StatusCode::OK, data),
                            None => (StatusCode::NOT_FOUND, Vec::new()),
                        }
                    }
                }
            }),
        )
        .route(
            "/v1/sandboxes/{id}/logs",
            get(|| async {
                format!(
                    "{}\n{}\n",
                    json!({ "process": "entrypoint", "ts": "2026-01-01T00:00:00Z", "stream": "stdout", "line": "booted" }),
                    json!({ "event": "gap", "reason": "truncated" })
                )
            }),
        )
        .route(
            "/v1/sandboxes/{id}/events",
            get(|| async {
                format!(
                    "{}\n{}\n",
                    json!({
                        "id": 1,
                        "at": "2026-01-01T00:00:00Z",
                        "kind": "sandbox.woken",
                        "data": { "source": "request", "tier": "resumed", "durationMs": 12 }
                    }),
                    json!({
                        "id": "evt_2",
                        "at": "2026-01-01T00:00:01Z",
                        "kind": "sandbox.running",
                        "data": { "ok": true }
                    })
                )
            }),
        )
        .route(
            "/v1/sandboxes/{id}/metrics",
            get(|Query(q): Query<BTreeMap<String, String>>| async move {
                let metrics = json!({
                    "at": "2026-01-01T00:00:00Z",
                    "cpuCores": 0.5,
                    "cpuLimitMillis": 1000,
                    "cpuSecondsTotal": 1.2,
                    "cpuThrottledPeriods": 0,
                    "dataUsedBytes": 1024,
                    "memoryBytes": 4096,
                    "memoryLimitBytes": 536870912,
                    "memoryWorkingSetBytes": 2048,
                    "networkRxBytes": 10,
                    "networkTxBytes": 20,
                    "pids": 3,
                    "pidsLimit": 4096
                });
                if q.contains_key("since") {
                    Json(json!({ "samples": [{ "at": "2026-01-01T00:00:00Z", "metrics": metrics }] }))
                } else {
                    Json(json!({ "at": "2026-01-01T00:00:00Z", "metrics": metrics }))
                }
            }),
        )
        .route(
            "/v1/sandboxes/{id}/metrics/stream",
            get(|| async { format!("{}\n", json!({ "at": null, "metrics": null })) }),
        )
        .route(
            "/v1/sandboxes/{id}/why",
            get(|| async {
                Json(json!({
                    "network": { "coverage": "unavailable", "truncated": false, "destinations": [] },
                    "decisions": [{ "at": "2026-01-01T00:00:00Z", "reason": "placed", "message": "ok" }]
                }))
            }),
        )
        .route(
            "/v1/templates/{name}/versions",
            post(|| async {
                Json(json!({
                    "id": "tpl_1",
                    "name": "my-api",
                    "version": 1,
                    "snapshot": "00000000-0000-4000-8000-000000000009",
                    "start": "npm start"
                }))
            }),
        )
        .route("/v1/templates", get(|| async { Json(json!({ "templates": [{ "name": "my-api" }] })) }))
        .route(
            "/v1/webhooks",
            post(|Json(body): Json<Value>| async move {
                Json(json!({
                    "id": "00000000-0000-4000-8000-000000000002",
                    "url": body["url"],
                    "kinds": body["kinds"],
                    "secret": "whsec_secret_value"
                }))
            })
            .get(|| async {
                Json(json!({
                    "webhooks": [{
                        "id": "00000000-0000-4000-8000-000000000002",
                        "url": "https://hooks.example.test/cb",
                        "kinds": ["created"]
                    }]
                }))
            }),
        )
        .route("/v1/webhooks/{id}", delete(|| async { Json(json!({ "existed": true })) }))
        .route(
            "/v1/webhooks/{id}/deadletters",
            get(|| async { Json(json!({ "deliveries": [{ "id": "dl_1" }] })) }),
        )
        .route("/_hermitbox/health", get(|| async { Json(json!({ "apiVersion": 2 })) }))
        .route(
            "/_hermitbox/processes",
            post({
                let store = store.clone();
                move |Json(body): Json<Value>| {
                    let store = store.clone();
                    async move {
                        *store.last_process_body.lock().await = Some(body);
                        Json(json!({ "id": "proc_1", "pid": 55, "running": true, "result": null }))
                    }
                }
            })
            .get(|| async {
                Json(json!({ "processes": [{ "id": "proc_1", "pid": 55, "running": true, "result": null }] }))
            }),
        )
        .route(
            "/_hermitbox/processes/kill-all",
            post(|| async { Json(json!({ "killed": ["proc_1"] })) }),
        )
        .route(
            "/_hermitbox/processes/{id}/stdin",
            post({
                let store = store.clone();
                move |body: Bytes| {
                    let store = store.clone();
                    async move {
                        store.stdin_chunks.lock().await.push(body.to_vec());
                        StatusCode::NO_CONTENT
                    }
                }
            })
            .delete({
                let store = store.clone();
                move || {
                    let store = store.clone();
                    async move {
                        *store.stdin_closed.lock().await = true;
                        StatusCode::NO_CONTENT
                    }
                }
            }),
        )
        .route(
            "/_hermitbox/processes/{id}/ready",
            post(|Json(body): Json<Value>| async move {
                match body["kind"].as_str() {
                    Some("port") => Json(json!({ "ready": true })),
                    Some("log") => Json(json!({ "matched": true })),
                    _ => Json(json!({
                        "code": 0,
                        "timedOut": false,
                        "killed": false,
                        "durationMs": 5,
                        "stdoutTruncated": false,
                        "stderrTruncated": false
                    })),
                }
            }),
        )
        .route(
            "/_hermitbox/processes/{id}/wait",
            get(|| async {
                Json(json!({
                    "code": 0,
                    "timedOut": false,
                    "killed": false,
                    "durationMs": 3,
                    "stdoutTruncated": false,
                    "stderrTruncated": false
                }))
            }),
        )
        .route("/_hermitbox/processes/{id}/signal", post(|| async { StatusCode::NO_CONTENT }))
        .route("/_hermitbox/processes/{id}/resize", post(|| async { StatusCode::NO_CONTENT }))
        .route(
            "/_hermitbox/processes/{id}/output",
            get({
                let store = store.clone();
                move || {
                    let store = store.clone();
                    async move {
                        let body = store.last_process_body.lock().await.clone().unwrap_or_default();
                        let argv = body["command"].as_array().cloned().unwrap_or_default();
                        let joined = argv
                            .iter()
                            .filter_map(Value::as_str)
                            .collect::<Vec<_>>()
                            .join(" ");
                        let stdout = if joined.contains("status --porcelain=v1") {
                            " M README.md\0".to_owned()
                        } else if joined.contains("config --local") {
                            "core.bare\nremote.origin.url\n".to_owned()
                        } else if joined.contains("rev-parse HEAD") {
                            "deadbeef\n".to_owned()
                        } else if joined.contains("clone") {
                            "cloning with tok_secret_git\n".to_owned()
                        } else {
                            "ok\n".to_owned()
                        };
                        format!(
                            "{}\n{}\n",
                            json!({ "type": "output", "stream": "stdout", "bytes": BASE64.encode(stdout.as_bytes()) }),
                            json!({
                                "type": "exit",
                                "result": {
                                    "code": 0,
                                    "timedOut": false,
                                    "killed": false,
                                    "durationMs": 1,
                                    "stdoutTruncated": false,
                                    "stderrTruncated": false
                                }
                            })
                        )
                    }
                }
            }),
        )
        .route(
            "/_hermitbox/terminal",
            get(|ws: WebSocketUpgrade| async move {
                ws.protocols(["hermitbox"]).on_upgrade(handle_terminal_ws)
            }),
        )
        .route("/_hermitbox/ports", post(|| async { Json(json!({ "port": 3000, "slot": 0, "url": "https://port.test" })) }))
        .route("/_hermitbox/ports/{port}", delete(|| async { StatusCode::NO_CONTENT }))
        .route("/_hermitbox/shells", post(|| async { Json(json!({ "id": "sh_1" })) }))
        .route(
            "/_hermitbox/shells/{id}/run",
            post(|| async {
                Json(json!({
                    "stdout": "42\n",
                    "stderr": "",
                    "code": 0,
                    "timedOut": false,
                    "killed": false,
                    "durationMs": 1,
                    "stdoutTruncated": false,
                    "stderrTruncated": false
                }))
            }),
        )
        .route("/_hermitbox/shells/{id}", delete(|| async { StatusCode::NO_CONTENT }))
        .route(
            "/_hermitbox/files/content",
            put({
                let store = store.clone();
                move |Query(q): Query<BTreeMap<String, String>>, body: Bytes| {
                    let store = store.clone();
                    async move {
                        store
                            .files
                            .lock()
                            .await
                            .insert(q.get("path").cloned().unwrap_or_default(), body.to_vec());
                        StatusCode::NO_CONTENT
                    }
                }
            })
            .get({
                let store = store.clone();
                move |Query(q): Query<BTreeMap<String, String>>| {
                    let store = store.clone();
                    async move {
                        let path = q.get("path").cloned().unwrap_or_default();
                        match store.files.lock().await.get(&path).cloned() {
                            Some(data) => (StatusCode::OK, data),
                            None => (StatusCode::NOT_FOUND, Vec::new()),
                        }
                    }
                }
            })
            .delete({
                let store = store.clone();
                move |Query(q): Query<BTreeMap<String, String>>| {
                    let store = store.clone();
                    async move {
                        store
                            .files
                            .lock()
                            .await
                            .remove(&q.get("path").cloned().unwrap_or_default());
                        StatusCode::NO_CONTENT
                    }
                }
            }),
        )
        .route(
            "/_hermitbox/files/stat",
            get({
                let store = store.clone();
                move |Query(q): Query<BTreeMap<String, String>>| {
                    let store = store.clone();
                    async move {
                        let path = q.get("path").cloned().unwrap_or_default();
                        match store.files.lock().await.get(&path) {
                            Some(data) => (
                                StatusCode::OK,
                                Json(json!({ "name": path, "kind": "file", "size": data.len(), "modified": 1 })),
                            ),
                            None => (
                                StatusCode::NOT_FOUND,
                                Json(json!({ "error": { "code": "not_found", "message": "missing" } })),
                            ),
                        }
                    }
                }
            }),
        )
        .route(
            "/_hermitbox/files/list",
            get(|| async { Json(json!({ "files": [{ "name": "a.txt", "kind": "file", "size": 2, "modified": 1 }] })) }),
        )
        .route("/_hermitbox/files/mkdir", post(|| async { StatusCode::NO_CONTENT }))
        .route("/_hermitbox/files/move", post(|| async { StatusCode::NO_CONTENT }))
        .route("/_hermitbox/files/chmod", post(|| async { StatusCode::NO_CONTENT }))
        .route("/_hermitbox/files/find", post(|| async { Json(json!({ "paths": ["src/a.rs"] })) }))
        .route(
            "/_hermitbox/files/grep",
            post(|| async { Json(json!({ "matches": [{ "path": "src/a.rs", "line": 1, "text": "fn main" }] })) }),
        )
        .route("/_hermitbox/files/replace", post(|| async { Json(json!({ "replacements": 2 })) }))
        .route(
            "/_hermitbox/files/token",
            post(|| async { Json(json!({ "url": "/_hermitbox/files/dl?t=1", "expiresAt": 9999 })) }),
        )
        .route(
            "/_hermitbox/files/archive",
            put({
                let store = store.clone();
                move |body: Bytes| {
                    let store = store.clone();
                    async move {
                        *store.archive_bytes.lock().await = body.to_vec();
                        StatusCode::NO_CONTENT
                    }
                }
            })
            .get({
                let store = store.clone();
                move || {
                    let store = store.clone();
                    async move { store.archive_bytes.lock().await.clone() }
                }
            }),
        )
        .with_state(store.clone());

    tokio::spawn(async move { axum::serve(listener, app).await.expect("serve") });

    let hb = Hermitbox::connect(origin.clone(), "secret").expect("hb");
    let sandbox = hb.get_sandbox("sbx_a").await.expect("sandbox");

    // Process spawn with one-shot stdin + readiness helpers.
    let proc = sandbox
        .spawn_with("cat", StartOptions::new().stdin("hello stdin"))
        .await
        .expect("spawn");
    assert_eq!(proc.id(), "proc_1");
    assert_eq!(
        store.stdin_chunks.lock().await.as_slice(),
        &[b"hello stdin".to_vec()]
    );
    assert!(*store.stdin_closed.lock().await);
    assert!(
        proc.wait_for_port(3000, PortWaitOptions::new().mode(PortWaitMode::Tcp))
            .await
            .expect("wait port")
    );
    assert!(proc.wait_for_log("ready", None).await.expect("wait log"));
    assert_eq!(
        proc.wait_for_exit(None).await.expect("wait exit").code,
        Some(0)
    );
    assert_eq!(proc.wait().await.expect("wait").code, Some(0));
    proc.signal("TERM").await.expect("signal");
    proc.kill().await.expect("kill");
    proc.resize(120, 40).await.expect("resize");
    assert_eq!(sandbox.processes().await.expect("processes").len(), 1);
    assert_eq!(sandbox.kill_all().await.expect("kill_all"), vec!["proc_1"]);

    // Terminal WebSocket round-trip.
    let term = sandbox
        .terminal(TerminalOptions::new().cols(100).rows(30))
        .await
        .expect("terminal");
    let mut term_stream = term.stream().await.expect("term stream");
    let first = term_stream.next().await.expect("ready").expect("ok");
    assert_eq!(first.data, "term-ready\n");
    term.stdin().write("ping\n").await.expect("term write");
    let echo = term_stream.next().await.expect("echo").expect("ok");
    assert_eq!(echo.data, "ping\n");
    term.close().await.expect("close");

    // Persistent shell + ports + MCP URL.
    let shell = sandbox
        .shell(ShellOptions::new().cwd("/data"))
        .await
        .expect("shell");
    assert_eq!(
        shell.run("echo 42").await.expect("shell run").stdout,
        "42\n"
    );
    shell.close().await.expect("shell close");
    assert_eq!(
        sandbox.expose(3000).await.expect("expose"),
        "https://port.test"
    );
    sandbox.unexpose(3000).await.expect("unexpose");
    assert_eq!(sandbox.endpoints().await.expect("endpoints").len(), 1);
    assert!(
        sandbox
            .mcp_url()
            .await
            .expect("mcp")
            .contains("/_hermitbox/mcp?token=tok")
    );

    // Files + local upload/download/upload_dir/download_dir/sync.
    let files = sandbox.files();
    files.mkdir("dir").await.expect("mkdir");
    files.write("dir/a.txt", "hi").await.expect("write");
    assert_eq!(files.read("dir/a.txt").await.expect("read"), "hi");
    assert!(files.exists("dir/a.txt").await.expect("exists"));
    assert!(!files.exists("dir/missing.txt").await.expect("missing"));
    assert_eq!(files.list(".").await.expect("list").len(), 1);
    files
        .move_entry("dir/a.txt", "dir/b.txt")
        .await
        .expect("move");
    files.chmod("dir/b.txt", 0o644).await.expect("chmod");
    assert_eq!(files.find("*.rs").await.expect("find"), vec!["src/a.rs"]);
    assert_eq!(files.grep("main", &["src"]).await.expect("grep").len(), 1);
    assert_eq!(files.replace("a", "b", &["src"]).await.expect("replace"), 2);
    let grant = files
        .url("dir/b.txt", FileUrlMethod::Get)
        .await
        .expect("url");
    assert!(grant.url.starts_with(&origin));

    let src_dir = TempDir::new().expect("src dir");
    fs::write(src_dir.path().join("hello.txt"), "world").expect("write local");
    files
        .upload(src_dir.path().join("hello.txt"), "uploaded.txt", None)
        .await
        .expect("upload");
    let dst_dir = TempDir::new().expect("dst dir");
    files
        .download("uploaded.txt", dst_dir.path().join("down.txt"), None)
        .await
        .expect("download");
    assert_eq!(
        fs::read_to_string(dst_dir.path().join("down.txt")).expect("read"),
        "world"
    );

    files
        .upload_dir(src_dir.path(), "bundle", None)
        .await
        .expect("upload_dir");
    let extract_dir = TempDir::new().expect("extract dir");
    files
        .download_dir("bundle", extract_dir.path(), None)
        .await
        .expect("download_dir");
    assert_eq!(
        fs::read_to_string(extract_dir.path().join("hello.txt")).expect("extracted"),
        "world"
    );

    let first_sync = sandbox
        .sync(src_dir.path(), "synced")
        .await
        .expect("sync 1");
    assert_eq!(first_sync.uploaded, vec!["hello.txt"]);
    let second_sync = sandbox
        .sync(src_dir.path(), "synced")
        .await
        .expect("sync 2");
    assert_eq!(second_sync.unchanged, vec!["hello.txt"]);

    // Logs, events, metrics, top, why.
    let mut logs = sandbox
        .logs(LogsOptions::new().tail(10))
        .await
        .expect("logs");
    assert!(matches!(
        logs.next().await,
        Some(Ok(LogRecord::Line { .. }))
    ));
    assert!(matches!(logs.next().await, Some(Ok(LogRecord::Gap { .. }))));

    let mut events = sandbox.events(EventsOptions::new()).await.expect("events");
    assert!(matches!(
        events.next().await,
        Some(Ok(SandboxEvent::Woken(_)))
    ));
    assert!(matches!(
        events.next().await,
        Some(Ok(SandboxEvent::Other(_)))
    ));

    assert!(sandbox.metrics().await.expect("metrics").metrics.is_some());
    assert_eq!(
        sandbox
            .metrics_since("2026-01-01T00:00:00Z")
            .await
            .expect("history")
            .samples
            .len(),
        1
    );
    let mut top = sandbox
        .top(TopOptions::new().follow(false))
        .await
        .expect("top");
    assert!(top.next().await.expect("sample").is_ok());
    assert_eq!(sandbox.why().await.expect("why").decisions.len(), 1);

    // Git: refuses authenticated push without caller-approved remote, redacts token, and pins clone origin.
    let untrusted = sandbox
        .git()
        .push(hermitbox::GitPushOptions::new().token("tok_secret_git"))
        .await
        .expect_err("authenticated push before clone must require remote_url");
    assert_eq!(untrusted.code, "untrusted_git_remote");

    let cloned = sandbox
        .git()
        .clone_repo(
            "https://github.com/hermitbox/example.git",
            GitCloneOptions::new().token("tok_secret_git"),
        )
        .await
        .expect("clone");
    assert!(!cloned.raw.stdout.contains("tok_secret_git"));
    assert!(cloned.raw.stdout.contains("[redacted]"));
    sandbox
        .git()
        .push(hermitbox::GitPushOptions::new().token("tok_secret_git"))
        .await
        .expect("push to pinned clone origin");
    let pushed_body = store
        .last_process_body
        .lock()
        .await
        .clone()
        .expect("push body");
    let pushed_argv = pushed_body["command"]
        .as_array()
        .expect("argv")
        .iter()
        .filter_map(Value::as_str)
        .collect::<Vec<_>>();
    assert!(pushed_argv.contains(&"https://github.com/hermitbox/example.git"));
    assert_eq!(pushed_body["env"]["HERMITBOX_GIT_HOST"], "github.com");

    let status = sandbox.git().status(None).await.expect("status");
    assert!(!status.value.clean);
    assert_eq!(status.value.entries[0].path, "README.md");
    assert!(
        sandbox
            .git()
            .clone_repo(
                "https://user:pass@github.com/a/b.git",
                GitCloneOptions::new()
            )
            .await
            .is_err()
    );

    // Template & Webhook.
    let tpl = hb
        .template(
            TemplateOptions::new("my-api")
                .from_image("node:22")
                .file("app/index.js", "console.log(1)")
                .run_step("echo build")
                .start("npm start"),
        )
        .await
        .expect("template");
    assert_eq!(tpl.version(), 1);
    assert_eq!(hb.templates().await.expect("templates").len(), 1);

    let hook = hb
        .webhook(WebhookRequest {
            url: "https://hooks.example.test/cb".to_owned(),
            kinds: vec![WebhookKind::Created],
        })
        .await
        .expect("webhook");
    assert_eq!(hook.secret(), "whsec_secret_value");
    assert!(!format!("{hook:?}").contains("whsec_secret_value"));
    assert_eq!(hb.webhooks().await.expect("webhooks").len(), 1);
    assert_eq!(hook.deadletters().await.expect("deadletters").len(), 1);
    assert!(hook.delete().await.expect("delete hook"));

    // Stopped sandbox routes files through /v1/sandboxes/{id}/data/*.
    sandbox.stop().await.expect("stop");
    sandbox
        .write("offline.txt", "kept")
        .await
        .expect("offline write");
    assert_eq!(
        sandbox.read("offline.txt").await.expect("offline read"),
        "kept"
    );
}

/// `Process::expose` waits on the process, then exposes the port; a process that exits before
/// its port answers fails at once with the agent's `process_exited`, and nothing is exposed.
#[tokio::test]
async fn process_expose_waits_on_the_process_then_gives_the_port_a_url() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let origin = format!("http://{}", listener.local_addr().expect("addr"));
    let calls = Arc::new(Mutex::new(Vec::<String>::new()));
    let exited = Arc::new(Mutex::new(false));
    let record = |path: &'static str, calls: &Arc<Mutex<Vec<String>>>| {
        let calls = calls.clone();
        async move { calls.lock().await.push(path.to_owned()) }
    };
    let app = Router::new()
        .route("/v1/sandboxes/{id}", get(|| async { Json(sandbox_view("running")) }))
        .route(
            "/v1/sandboxes/{id}/token",
            post({
                let origin = origin.clone();
                move || {
                    let origin = origin.clone();
                    async move {
                        Json(json!({
                            "token": "tok",
                            "expiresAt": now_secs() + 600,
                            "epoch": 1,
                            "url": origin,
                            "publicKey": "pub",
                            "maxExecSeconds": 120
                        }))
                    }
                }
            }),
        )
        .route("/_hermitbox/health", get(|| async { Json(json!({ "apiVersion": 2 })) }))
        .route(
            "/_hermitbox/processes",
            post(|| async {
                Json(json!({ "id": "proc_1", "pid": 55, "running": true, "result": null }))
            }),
        )
        .route(
            "/_hermitbox/processes/{id}/ready",
            post({
                let (calls, exited) = (calls.clone(), exited.clone());
                move |Json(body): Json<Value>| {
                    let (calls, exited) = (calls.clone(), exited.clone());
                    async move {
                        record("ready", &calls).await;
                        assert_eq!(body["kind"], "port");
                        assert_eq!(body["port"], 3000);
                        if *exited.lock().await {
                            return (
                                StatusCode::CONFLICT,
                                Json(json!({ "error": {
                                    "code": "process_exited",
                                    "message": "Process exited before it became ready"
                                } })),
                            );
                        }
                        (StatusCode::OK, Json(json!({ "ready": true })))
                    }
                }
            }),
        )
        .route(
            "/_hermitbox/ports",
            post({
                let calls = calls.clone();
                move |Json(body): Json<Value>| {
                    let calls = calls.clone();
                    async move {
                        record("ports", &calls).await;
                        let port = body["port"].as_u64().expect("port");
                        Json(json!({ "port": port, "slot": 0, "url": format!("https://port-{port}.test") }))
                    }
                }
            }),
        );
    tokio::spawn(async move { axum::serve(listener, app).await.expect("serve") });

    let hb = Hermitbox::connect(origin, "secret").expect("hb");
    let sandbox = hb.get_sandbox("sbx_a").await.expect("sandbox");
    let server = sandbox
        .spawn("python3 -m http.server 3000")
        .await
        .expect("spawn");

    let url = server
        .expose(
            3000,
            PortWaitOptions::new().mode(PortWaitMode::Http).timeout(2),
        )
        .await
        .expect("expose");
    assert_eq!(url, "https://port-3000.test");
    assert_eq!(*calls.lock().await, ["ready", "ports"]);

    calls.lock().await.clear();
    *exited.lock().await = true;
    let error = server
        .expose(3000, PortWaitOptions::new())
        .await
        .expect_err("the process exited");
    assert_eq!(error.code, "process_exited");
    assert_eq!(*calls.lock().await, ["ready"]);
}
