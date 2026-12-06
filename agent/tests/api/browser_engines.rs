// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

//! The browser routes refuse what an engine can't give, naming it, before any tool starts.
use super::*;

#[tokio::test]
async fn engines_are_announced_and_refused_where_they_cannot_serve() {
    let (_dir, agent, token) = fixture().await;
    let (status, health) = call(&agent, &token, "GET", "/_hermitbox/health", Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        health["browserEngines"],
        json!(["chromium", "lightpanda", "kitesurf"])
    );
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
    // Kitesurf takes screenshots, so its refusal here is the missing engine, not its pixels.
    for (path, body) in [
        ("/_hermitbox/browser", json!({"engine":"kitesurf"})),
        (
            "/_hermitbox/browser/screenshot",
            json!({"url":"http://127.0.0.1:3000","engine":"kitesurf"}),
        ),
    ] {
        let (status, refused) = call(&agent, &token, "POST", path, body).await;
        assert_eq!(status, StatusCode::CONFLICT, "{path}");
        assert!(
            refused["error"]["message"]
                .as_str()
                .unwrap()
                .contains("no kitesurf engine"),
            "{path}"
        );
    }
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
