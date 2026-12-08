// SPDX-License-Identifier: Apache-2.0
//! Exercise native tool handles (desktop, browser, SSH, mounts), SSH key redaction, and cleanup
//! of an agent SSH lease if control registration fails.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::http::StatusCode;
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use hermitbox::{BrowserEngine, Hermitbox, SshTransport};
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
        "id": "sbx_t",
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
async fn desktop_browser_ssh_and_mounts_work_and_hide_ssh_key() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let origin = format!("http://{addr}");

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
            "/v1/sandboxes/{id}/ssh",
            post(|| async {
                Json(json!({
                    "id": "00000000-0000-4000-8000-000000000001",
                    "host": "ssh.example.test",
                    "port": 2222,
                    "user": "sandbox",
                    "hostKey": "ecdsa-sha2-nistp384 AAAA",
                    "expiresAt": 9999999999i64,
                    "transport": "websocket",
                    "webSocketUrl": "wss://ssh.example.test/ws"
                }))
            })
            .delete(|| async { Json(json!({ "revoked": true })) }),
        )
        .route(
            "/_hermitbox/health",
            get(|| async { Json(json!({ "apiVersion": 2, "toolsVersion": 1 })) }),
        )
        .route(
            "/_hermitbox/desktop",
            post(|| async { Json(json!({ "url": "https://novnc.test", "expiresAt": 1234 })) }),
        )
        .route(
            "/_hermitbox/desktop/screenshot",
            post(|| async { b"\x89PNG-desktop".to_vec() }),
        )
        .route(
            "/_hermitbox/desktop/click",
            post(|| async { StatusCode::NO_CONTENT }),
        )
        .route(
            "/_hermitbox/desktop/move",
            post(|| async { StatusCode::NO_CONTENT }),
        )
        .route(
            "/_hermitbox/desktop/type",
            post(|| async { StatusCode::NO_CONTENT }),
        )
        .route(
            "/_hermitbox/desktop/key",
            post(|| async { StatusCode::NO_CONTENT }),
        )
        .route(
            "/_hermitbox/desktop/scroll",
            post(|| async { StatusCode::NO_CONTENT }),
        )
        .route(
            "/_hermitbox/browser",
            post(|| async { Json(json!({ "url": "wss://cdp.test", "expiresAt": 1234 })) }),
        )
        .route(
            "/_hermitbox/browser/screenshot",
            post(|| async { b"\x89PNG-browser".to_vec() }),
        )
        .route(
            "/_hermitbox/ssh",
            post(|| async {
                Json(json!({
                    "id": "00000000-0000-4000-8000-000000000001",
                    "port": 2222,
                    "slot": 1,
                    "user": "sandbox",
                    "hostKey": "ecdsa-sha2-nistp384 AAAA",
                    "expiresAt": 9999999999i64,
                    "running": true,
                    "webSocket": true,
                    "key": "PRIVATE-SSH-KEY-SECRET"
                }))
            }),
        )
        .route(
            "/_hermitbox/mounts",
            get(|| async {
                Json(json!({
                    "mounts": [{
                        "bucket": "data-bucket",
                        "path": "/data/mnt",
                        "readOnly": true,
                        "backend": "rclone",
                        "state": "mounted"
                    }]
                }))
            }),
        );

    tokio::spawn(async move { axum::serve(listener, app).await.expect("serve") });

    let hb = Hermitbox::connect(origin, "secret").expect("hb");
    let sandbox = hb.get_sandbox("sbx_t").await.expect("sandbox");

    let desktop_url = sandbox.desktop().open().await.expect("desktop");
    assert_eq!(desktop_url.url, "https://novnc.test");
    assert_eq!(
        sandbox.desktop().screenshot().await.expect("shot"),
        b"\x89PNG-desktop"
    );
    sandbox.desktop().click(10, 20).await.expect("click");
    sandbox.desktop().move_to(30, 40).await.expect("move");
    sandbox.desktop().type_text("hello").await.expect("type");
    sandbox.desktop().key("Return").await.expect("key");
    sandbox.desktop().scroll(0, -10).await.expect("scroll");

    let browser_url = sandbox.browser().open().await.expect("browser");
    assert_eq!(browser_url.url, "wss://cdp.test");
    // This agent's health names no browser engines: it predates them, so Lightpanda is refused
    // before a request that it would answer with Chromium.
    let refused = sandbox
        .browser()
        .open_engine(BrowserEngine::Lightpanda)
        .await
        .expect_err("an agent without browser engines refuses lightpanda");
    assert!(refused.to_string().contains("lightpanda browser engine"));
    sandbox
        .browser()
        .open_engine(BrowserEngine::Chromium)
        .await
        .expect("chromium needs no announcement");
    assert_eq!(
        sandbox
            .browser()
            .screenshot("https://example.com")
            .await
            .expect("browser shot"),
        b"\x89PNG-browser"
    );

    let access = sandbox.ssh().open().await.expect("ssh");
    assert_eq!(access.transport(), SshTransport::Websocket);
    assert_eq!(access.key(), "PRIVATE-SSH-KEY-SECRET");
    assert!(!format!("{access:?}").contains("PRIVATE-SSH-KEY-SECRET"));
    let serialized = serde_json::to_string(&access).expect("serialize");
    assert!(!serialized.contains("PRIVATE-SSH-KEY-SECRET"));
    assert!(sandbox.ssh().revoke().await.expect("revoke"));

    let mounts = sandbox.mounts().await.expect("mounts");
    assert_eq!(mounts.len(), 1);
    assert_eq!(mounts[0].bucket, "data-bucket");
}

#[tokio::test]
async fn ssh_cleans_up_agent_lease_when_control_register_fails() {
    let deleted = Arc::new(AtomicBool::new(false));
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    let origin = format!("http://{addr}");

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
            "/v1/sandboxes/{id}/ssh",
            post(|| async {
                (
                    StatusCode::FORBIDDEN,
                    Json(json!({ "error": { "code": "denied", "message": "SSH disabled" } })),
                )
            }),
        )
        .route(
            "/_hermitbox/health",
            get(|| async { Json(json!({ "apiVersion": 2, "toolsVersion": 1 })) }),
        )
        .route(
            "/_hermitbox/ssh",
            post(|| async {
                Json(json!({
                    "id": "lease_fail",
                    "port": 2222,
                    "slot": 1,
                    "user": "sandbox",
                    "hostKey": "ecdsa-sha2-nistp384 AAAA",
                    "expiresAt": 9999999999i64,
                    "running": true,
                    "webSocket": true,
                    "key": "PRIVATE"
                }))
            }),
        )
        .route(
            "/_hermitbox/ssh/{id}",
            delete({
                let deleted = Arc::clone(&deleted);
                move || {
                    let deleted = Arc::clone(&deleted);
                    async move {
                        deleted.store(true, Ordering::SeqCst);
                        StatusCode::NO_CONTENT
                    }
                }
            }),
        );

    tokio::spawn(async move { axum::serve(listener, app).await.expect("serve") });

    let hb = Hermitbox::connect(origin, "secret").expect("hb");
    let sandbox = hb.get_sandbox("sbx_t").await.expect("sandbox");
    let err = sandbox.ssh().open().await.expect_err("must fail");
    assert_eq!(err.code, "denied");
    assert!(deleted.load(Ordering::SeqCst));
}
