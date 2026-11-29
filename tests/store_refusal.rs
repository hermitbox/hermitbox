// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

//! What the node's log and its caller are told when the object store refuses an export: the
//! store's status and error code, never its body. A test binary of its own, so its subscriber
//! sees every line: tracing settles each log line's interest once, and a test on another thread
//! that reaches the same line with no subscriber can leave it off for this one.

mod support;

use std::sync::{Arc, Mutex};

use axum::Router;
use axum::body::Bytes;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::put;
use hermitboxd::manager::{NodeError, Precondition};
use hermitboxd::protocol::ExportRequest;
use support::{fixture, id, spec};

/// The node's log, as an fmt subscriber writes it.
#[derive(Clone, Default)]
struct Log(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for Log {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

const SENTINEL: &str = "inert-sentinel-7f3a";
/// The smallest part S3 takes, and so the parts this test cuts.
const PART: usize = hermitboxd::protocol::MIN_PART_BYTES as usize;

/// A store that reads every PUT whole, as a store does, then refuses it with a 500 whose S3 error
/// document repeats what it was sent.
async fn refusing_with_diagnostics() -> String {
    let app = Router::new()
        .route(
            "/{key}",
            put(|_body: Bytes| async {
                let document = format!(
                    "<?xml version=\"1.0\"?><Error><Code>InternalError</Code><Message>{SENTINEL}</Message>\
                     <Resource>/w.tar.gz?X-Amz-Signature={SENTINEL}</Resource></Error>"
                );
                (StatusCode::INTERNAL_SERVER_ERROR, document)
            }),
        )
        .layer(axum::extract::DefaultBodyLimit::disable());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    url
}

/// Bytes gzip can't shrink, so an archive of them needs parts.
fn noise(len: usize) -> Vec<u8> {
    let mut x = 0x9e37_79b9_7f4a_7c15_u64;
    (0..len)
        .map(|_| {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            x as u8
        })
        .collect()
}

#[tokio::test]
async fn a_store_refusal_reaches_the_log_and_the_caller_by_status_and_code_never_its_body() {
    let log = Log::default();
    let writer = log.clone();
    // The test's runtime has one thread, so the manager's tasks log here too.
    let _logging = tracing::subscriber::set_default(
        tracing_subscriber::fmt()
            .with_ansi(false)
            .with_writer(move || writer.clone())
            .finish(),
    );
    let f = fixture("[transfer]\nmax_put_mb = 1\n").await;
    let base = refusing_with_diagnostics().await;

    // One PUT.
    let small = f
        .manager
        .ensure(id("w"), spec(), Precondition::None, Some(1))
        .await
        .unwrap();
    std::fs::write(
        std::path::Path::new(&small.workload.locate.data_dir).join("level.dat"),
        b"mine",
    )
    .unwrap();
    let request: ExportRequest =
        serde_json::from_value(serde_json::json!({ "url": format!("{base}/w.tar.gz") })).unwrap();
    let whole = f
        .manager
        .export(id("w"), request, Some(1))
        .await
        .unwrap_err();

    // Parts: one refused with a 5xx is sent again, and logged each time, before the archive fails.
    let big = f
        .manager
        .ensure(id("big"), spec(), Precondition::None, Some(1))
        .await
        .unwrap();
    std::fs::write(
        std::path::Path::new(&big.workload.locate.data_dir).join("region.mca"),
        noise(PART + PART / 5),
    )
    .unwrap();
    let urls: Vec<String> = (1..=2)
        .map(|n| format!("{base}/part-{n}?X-Amz-Signature={SENTINEL}"))
        .collect();
    let request: ExportRequest = serde_json::from_value(serde_json::json!({
        "url": format!("{base}/big.tar.gz"),
        "parts": { "partSize": PART, "urls": urls },
    }))
    .unwrap();
    let parted = f
        .manager
        .export(id("big"), request, Some(1))
        .await
        .unwrap_err();

    for err in [whole, parted] {
        let told = err.to_string();
        assert!(matches!(err, NodeError::Transfer(_)), "{err:?}");
        assert!(
            told.contains("HTTP 500 Internal Server Error (InternalError)"),
            "{told}"
        );
        assert!(!told.contains(SENTINEL), "{told}");
        assert_eq!(err.into_response().status(), StatusCode::BAD_GATEWAY);
    }
    let logged = String::from_utf8_lossy(&log.0.lock().unwrap()).into_owned();
    assert_eq!(
        logged.matches("code=\"transfer_failed\"").count(),
        2,
        "{logged}"
    );
    assert_eq!(
        logged.matches("sending a part again").count(),
        2,
        "{logged}"
    );
    assert_eq!(
        logged
            .matches("HTTP 500 Internal Server Error (InternalError)")
            .count(),
        4,
        "{logged}"
    );
    assert!(!logged.contains(SENTINEL), "{logged}");
}
