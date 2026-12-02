// SPDX-License-Identifier: Apache-2.0
//! Exercise NDJSON UTF-8 boundaries, error envelopes, single-shot mutations, redirect refusal and
//! W3C traceparent propagation without a real node.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use bytes::Bytes;
use futures_util::StreamExt;
use hermitbox::{Hermitbox, SandboxOptions, ndjson_from_bytes};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::Mutex;

#[tokio::test]
async fn ndjson_carries_split_utf8_and_final_line() {
    let raw = "{\"data\":\"é\"}\n{\"last\":true}".as_bytes().to_vec();
    let chunks = raw
        .into_iter()
        .map(|byte| Ok(Bytes::from(vec![byte])))
        .collect::<Vec<_>>();
    let stream = Box::pin(futures_util::stream::iter(chunks));
    let mut parsed = ndjson_from_bytes::<Value>(stream, None);
    let mut items = Vec::new();
    while let Some(item) = parsed.next().await {
        items.push(item.expect("valid NDJSON item"));
    }
    assert_eq!(items, vec![json!({ "data": "é" }), json!({ "last": true })]);
}

#[tokio::test]
async fn ndjson_refuses_lines_over_budget() {
    let raw = Bytes::from("{\"data\":\"0123456789\"}\n");
    let stream = Box::pin(futures_util::stream::once(async move { Ok(raw) }));
    let mut parsed = ndjson_from_bytes::<Value>(stream, Some(8));
    let error = parsed
        .next()
        .await
        .expect("error item")
        .expect_err("overflow expected");
    assert_eq!(error.code, "output_overflow");
}

#[tokio::test]
async fn refused_mutation_carries_envelope_trace_and_is_sent_once() {
    let count = Arc::new(AtomicUsize::new(0));
    let traceparents = Arc::new(Mutex::new(Vec::<String>::new()));

    type RequestTraceState = (Arc<AtomicUsize>, Arc<Mutex<Vec<String>>>);

    let app = Router::new()
        .route(
            "/v1/sandboxes",
            post(
                |State((count, traceparents)): State<RequestTraceState>,
                 headers: HeaderMap| async move {
                    count.fetch_add(1, Ordering::SeqCst);
                    assert_eq!(
                        headers
                            .get(header::AUTHORIZATION)
                            .and_then(|v| v.to_str().ok()),
                        Some("Bearer private-test-key")
                    );
                    let parent = headers
                        .get("traceparent")
                        .and_then(|v| v.to_str().ok())
                        .expect("traceparent header")
                        .to_owned();
                    let parts: Vec<&str> = parent.split('-').collect();
                    assert_eq!(parts.len(), 4);
                    assert_eq!(parts[0], "00");
                    assert_eq!(parts[1].len(), 32);
                    assert_ne!(parts[1], "0".repeat(32));
                    assert_eq!(parts[2].len(), 16);
                    assert_ne!(parts[2], "0".repeat(16));
                    assert_eq!(parts[3].len(), 2);
                    traceparents.lock().await.push(parent);
                    (
                        StatusCode::SERVICE_UNAVAILABLE,
                        Json(json!({ "error": { "code": "no_room", "message": "No room" } })),
                    )
                },
            ),
        )
        .with_state((Arc::clone(&count), Arc::clone(&traceparents)));

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move { axum::serve(listener, app).await.expect("serve") });

    let client = Hermitbox::connect(format!("http://{addr}"), "private-test-key").expect("client");
    for idx in 0..2 {
        let error = client
            .create_sandbox(SandboxOptions::new().image("alpine"))
            .await
            .expect_err("expected refusal");
        assert_eq!(error.status, Some(StatusCode::SERVICE_UNAVAILABLE));
        assert_eq!(error.code, "no_room");
        assert_eq!(error.message, "No room");
        let sent = traceparents.lock().await;
        let expected_trace = sent[idx].split('-').nth(1).expect("trace id");
        assert_eq!(error.trace_id.as_deref(), Some(expected_trace));
    }
    assert_eq!(count.load(Ordering::SeqCst), 2);
    let sent = traceparents.lock().await;
    assert_ne!(sent[0].split('-').nth(1), sent[1].split('-').nth(1));
}

#[tokio::test]
async fn redirects_are_never_followed() {
    let redirected = Arc::new(AtomicUsize::new(0));
    let app = Router::new()
        .route(
            "/v1/project",
            get(|| async {
                (
                    StatusCode::FOUND,
                    [(header::LOCATION, "/leaked")],
                    "redirect",
                )
                    .into_response()
            }),
        )
        .route(
            "/leaked",
            get(|State(hit): State<Arc<AtomicUsize>>| async move {
                hit.fetch_add(1, Ordering::SeqCst);
                StatusCode::OK
            }),
        )
        .with_state(Arc::clone(&redirected));

    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    tokio::spawn(async move { axum::serve(listener, app).await.expect("serve") });

    let client = Hermitbox::connect(format!("http://{addr}"), "secret-key").expect("client");
    let error = client.project().await.expect_err("redirect must fail");
    assert_eq!(error.status, Some(StatusCode::FOUND));
    assert_eq!(redirected.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn ndjson_cancels_source_when_consumer_drops() {
    use std::pin::Pin;
    use std::task::{Context, Poll};

    struct PendingDropStream {
        dropped: Option<tokio::sync::oneshot::Sender<()>>,
    }

    impl Drop for PendingDropStream {
        fn drop(&mut self) {
            if let Some(tx) = self.dropped.take() {
                let _ = tx.send(());
            }
        }
    }

    impl futures_util::Stream for PendingDropStream {
        type Item = hermitbox::Result<bytes::Bytes>;

        fn poll_next(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
            Poll::Pending
        }
    }

    let (dropped_tx, dropped_rx) = tokio::sync::oneshot::channel();
    let source: hermitbox::ByteStream = Box::pin(PendingDropStream {
        dropped: Some(dropped_tx),
    });
    let stream = hermitbox::ndjson_from_bytes::<serde_json::Value>(source, None);
    drop(stream);

    tokio::time::timeout(std::time::Duration::from_secs(2), dropped_rx)
        .await
        .expect("decoder task must cancel when consumer drops")
        .expect("source stream must be dropped");
}
