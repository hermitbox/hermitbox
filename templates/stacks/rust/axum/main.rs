// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: Apache-2.0
use axum::{Json, Router, routing::get};
use std::{collections::BTreeMap, env, error::Error};
use tokio::net::TcpListener;

async fn index() -> Json<BTreeMap<&'static str, &'static str>> {
    Json(BTreeMap::from([("message", "Ready to edit")]))
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error>> {
    let port = env::var("PORT").unwrap_or_else(|_| "3000".into()).parse::<u16>()?;
    let listener = TcpListener::bind(("127.0.0.1", port)).await?;
    axum::serve(listener, Router::new().route("/", get(index))).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn index_returns_the_project_message() {
        assert!(index().await.0.contains_key("message"));
    }
}
