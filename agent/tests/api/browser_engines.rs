// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

//! The browser routes refuse what an engine can't give, naming it, before any tool starts.
use super::*;

#[tokio::test]
async fn lightpanda_is_announced_and_refused_where_it_cannot_serve() {
    let (_dir, agent, token) = fixture().await;
    let (status, health) = call(&agent, &token, "GET", "/_hermitbox/health", Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(health["browserEngines"], json!(["chromium", "lightpanda"]));
    let (status, refused) = call(
        &agent,
        &token,
        "POST",
        "/_hermitbox/browser/screenshot",
        json!({"url":"http://127.0.0.1:3000","engine":"lightpanda"}),
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(refused["error"]["code"], "unsupported");
    assert!(
        refused["error"]["message"]
            .as_str()
            .unwrap()
            .contains("lightpanda browser engine renders no pixels")
    );
    // This agent's image carries no Lightpanda, as an earlier browser template doesn't.
    let (status, refused) = call(
        &agent,
        &token,
        "POST",
        "/_hermitbox/browser",
        json!({"engine":"lightpanda"}),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert!(
        refused["error"]["message"]
            .as_str()
            .unwrap()
            .contains("no lightpanda engine")
    );
    let (status, refused) = call(
        &agent,
        &token,
        "POST",
        "/_hermitbox/browser",
        json!({"engine":"webkit"}),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(refused["error"]["code"], "invalid_request");
}
