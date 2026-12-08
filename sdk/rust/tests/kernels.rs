// SPDX-License-Identifier: Apache-2.0
//! Exercise persistent Python and JavaScript kernel handles: MIME collection, streaming events,
//! PNG decoding, errors, complete, interrupt, restart, close and protocol violation refusals.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::routing::{delete, get, post};
use axum::{Json, Router};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use futures_util::StreamExt;
use hermitbox::{Hermitbox, KernelEvent, KernelOptions};
use serde_json::{Value, json};
use tokio::net::TcpListener;

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_secs() as i64
}

fn sandbox_view() -> Value {
    json!({
        "id": "sbx_k",
        "project": "prj_1",
        "isolation": "container",
        "network": "internet",
        "state": "running",
        "node": "node_1",
        "epoch": 1,
        "endpoints": [],
        "usage": {},
        "issues": [],
        "createdAt": "2026-01-01T00:00:00Z",
        "updatedAt": "2026-01-01T00:00:00Z",
        "expiresAt": null
    })
}

#[tokio::test]
async fn kernel_collects_mime_streams_and_controls_lifecycle() {
    let interrupted = Arc::new(AtomicBool::new(false));
    let closed = Arc::new(AtomicBool::new(false));
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let origin = format!("http://{addr}");
    let png_bytes = b"\x89PNG\r\n\x1a\nfake";
    let png_b64 = BASE64.encode(png_bytes);

    let app = Router::new()
        .route("/v1/sandboxes/{id}", get(|| async { Json(sandbox_view()) }))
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
                            "publicKey": "pub"
                        }))
                    }
                }
            }),
        )
        .route(
            "/_hermitbox/health",
            get(|| async { Json(json!({ "apiVersion": 2, "kernelsVersion": 1 })) }),
        )
        .route(
            "/_hermitbox/kernels",
            post(|Json(body): Json<Value>| async move {
                Json(json!({
                    "id": "krn_1",
                    "language": body["language"],
                    "context": body["context"],
                    "processId": "proc_k",
                    "pid": 42,
                    "state": "running"
                }))
            })
            .get(|| async {
                Json(json!({
                    "kernels": [{
                        "id": "krn_1",
                        "language": "python",
                        "context": "analysis",
                        "processId": "proc_k",
                        "pid": 42,
                        "state": "running"
                    }]
                }))
            }),
        )
        .route(
            "/_hermitbox/kernels/{id}/execute",
            post({
                let png_b64 = png_b64.clone();
                move |Json(body): Json<Value>| {
                    let png_b64 = png_b64.clone();
                    async move {
                        let code = body["code"].as_str().unwrap_or("");
                        let events = if code == "raise" {
                            vec![
                                json!({ "type": "error", "name": "ValueError", "value": "bad", "traceback": ["line 1"] }),
                                json!({ "type": "done", "status": "error", "executionCount": 2 }),
                            ]
                        } else if code == "truncated" {
                            vec![json!({ "type": "stream", "stream": "stdout", "text": "half" })]
                        } else if code == "after_done" {
                            vec![
                                json!({ "type": "done", "status": "ok", "executionCount": 1 }),
                                json!({ "type": "stream", "stream": "stdout", "text": "extra" }),
                            ]
                        } else {
                            vec![
                                json!({ "type": "stream", "stream": "stdout", "text": "hello\n" }),
                                json!({ "type": "stream", "stream": "stderr", "text": "warn\n" }),
                                json!({
                                    "type": "result",
                                    "executionCount": 1,
                                    "data": { "text/plain": "42", "text/html": "<b>42</b>", "application/json": { "answer": 42 } },
                                    "metadata": {}
                                }),
                                json!({
                                    "type": "display",
                                    "displayId": null,
                                    "update": false,
                                    "data": { "image/png": png_b64, "image/svg+xml": "<svg/>" },
                                    "metadata": {}
                                }),
                                json!({ "type": "done", "status": "ok", "executionCount": 1 }),
                            ]
                        };
                        events
                            .into_iter()
                            .map(|event| format!("{event}\n"))
                            .collect::<String>()
                    }
                }
            }),
        )
        .route(
            "/_hermitbox/kernels/{id}/complete",
            post(|| async { Json(json!({ "status": "complete", "indent": "" })) }),
        )
        .route(
            "/_hermitbox/kernels/{id}/interrupt",
            post({
                let interrupted = Arc::clone(&interrupted);
                move || {
                    let interrupted = Arc::clone(&interrupted);
                    async move {
                        interrupted.store(true, Ordering::SeqCst);
                        axum::http::StatusCode::NO_CONTENT
                    }
                }
            }),
        )
        .route(
            "/_hermitbox/kernels/{id}/restart",
            post(|| async {
                Json(json!({
                    "id": "krn_1",
                    "language": "python",
                    "context": "analysis",
                    "processId": "proc_k2",
                    "pid": 99,
                    "state": "running"
                }))
            }),
        )
        .route(
            "/_hermitbox/kernels/{id}",
            delete({
                let closed = Arc::clone(&closed);
                move || {
                    let closed = Arc::clone(&closed);
                    async move {
                        closed.store(true, Ordering::SeqCst);
                        axum::http::StatusCode::NO_CONTENT
                    }
                }
            }),
        );

    tokio::spawn(async move { axum::serve(listener, app).await.expect("serve") });

    let hb = Hermitbox::connect(origin, "secret").expect("hb");
    let sandbox = hb.get_sandbox("sbx_k").await.expect("sandbox");
    let py = sandbox
        .python(KernelOptions::new().context("analysis"))
        .await
        .expect("python");
    assert_eq!(py.id().await, "krn_1");
    assert_eq!(py.context().await, "analysis");
    assert_eq!(py.pid().await, Some(42));

    let res = py.run("6 * 7").await.expect("run");
    assert_eq!(res.stdout, "hello\n");
    assert_eq!(res.stderr, "warn\n");
    assert_eq!(res.text(), Some("42"));
    assert_eq!(res.html(), Some("<b>42</b>"));
    assert_eq!(res.json(), Some(&json!({ "answer": 42 })));
    assert_eq!(res.svg(), Some("<svg/>"));
    assert_eq!(res.png().expect("png"), Some(png_bytes.to_vec()));
    assert_eq!(res.execution_count, Some(1));
    assert_eq!(res.status, "ok");

    let raised = py.run("raise").await.expect("error result");
    let err = raised.error.expect("kernel error");
    assert_eq!(err.name, "ValueError");
    assert_eq!(err.value, "bad");

    let missing_done = py.run("truncated").await.expect_err("interrupted");
    assert_eq!(missing_done.code, "kernel_interrupted");

    let mut events = py.stream("after_done").await.expect("stream");
    assert!(matches!(
        events.next().await,
        Some(Ok(KernelEvent::Done { .. }))
    ));
    let trailing = events.next().await.expect("err").expect_err("after done");
    assert_eq!(trailing.code, "agent_protocol");

    let comp = py.complete("x = 1").await.expect("complete");
    assert_eq!(comp.status, "complete");

    py.interrupt().await.expect("interrupt");
    assert!(interrupted.load(Ordering::SeqCst));

    let restarted = py.restart().await.expect("restart");
    assert_eq!(restarted.pid, Some(99));
    assert_eq!(py.pid().await, Some(99));

    let kernels = sandbox.kernels().await.expect("kernels");
    assert_eq!(kernels.len(), 1);

    py.close().await.expect("close");
    assert!(closed.load(Ordering::SeqCst));
}
