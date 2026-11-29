// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

//! Aggregate logs through the authenticated agent API using a real child process.
use super::*;

#[tokio::test]
async fn sandbox_logs_retain_output_of_public_processes_with_their_identity() {
    let (_dir, agent, token) = fixture().await;
    let internal = agent
        .processes
        .start(request("printf internal-payload"), "internal", Some(2))
        .unwrap();
    assert_eq!(internal.wait().await.code, Some(0));
    let request =
        json!({"command":["sh","-c","printf complete"], "env":{"PRIVATE":"unused-fixture-value"}});
    let (status, view) = call(
        &agent,
        &token,
        "POST",
        "/_hermitbox/processes",
        request.clone(),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let (_, retry) = call(&agent, &token, "POST", "/_hermitbox/processes", request).await;
    assert_eq!(view["id"], retry["id"]);
    let id = view["id"].as_str().unwrap();
    agent.processes.get(id).unwrap().wait().await;
    let (status, replay) = call(&agent, &token, "GET", "/_hermitbox/logs", Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    let retained = replay["chunks"].as_array().unwrap();
    assert!(
        retained
            .iter()
            .any(|c| c["process"] == id && c["stream"] == "end")
    );
    let chunks: Vec<_> = retained.iter().filter(|c| c["stream"] != "end").collect();
    assert_eq!(
        chunks.len(),
        1,
        "a retried public process has one copy of its output in the sandbox log"
    );
    assert_eq!(chunks[0]["process"], id);
    assert_eq!(chunks[0]["stream"], "stdout");
    assert_eq!(chunks[0]["bytes"], "Y29tcGxldGU=");
    assert!(!replay.to_string().contains("unused-fixture-value"));
}

#[tokio::test]
async fn shell_logs_contain_application_output_without_internal_command_boundaries() {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let (_dir, agent, token) = fixture().await;
    let (status, shell) = call(&agent, &token, "POST", "/_hermitbox/shells", json!({})).await;
    assert_eq!(status, StatusCode::OK);
    let id = shell["id"].as_str().unwrap();
    let path = format!("/_hermitbox/shells/{id}/run");
    let (status, result) = call(
        &agent,
        &token,
        "POST",
        &path,
        json!({"command":"printf visible; printf warning >&2","timeout":1}),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(result["stdout"], "visible");
    let (_, replay) = call(&agent, &token, "GET", "/_hermitbox/logs", Value::Null).await;
    let chunks = replay["chunks"].as_array().unwrap();
    for (stream, wanted) in [("stdout", "visible"), ("stderr", "warning")] {
        let bytes: Vec<_> = chunks
            .iter()
            .filter(|c| c["process"] == id && c["stream"] == stream)
            .flat_map(|c| STANDARD.decode(c["bytes"].as_str().unwrap()).unwrap())
            .collect();
        assert_eq!(bytes, wanted.as_bytes());
    }
    assert!(
        chunks
            .iter()
            .any(|c| c["process"] == id && c["stream"] == "end")
    );
}
