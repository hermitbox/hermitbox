// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

//! Encrypted export, snapshot upload, and delegated file-key restore integration tests. Covers
//! post-quantum `mlkem768x25519` ciphertext storage, classical recipient/malformed file-key
//! validation refusals, and atomic failure cleanup without disturbing existing workload data;
//! not for unencrypted transfer or multipart mechanics (`tests/transfer.rs`).

mod support;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use age_core::secrecy::ExposeSecret as _;
use base64::Engine as _;
use hermitboxd::manager::{NodeError, Precondition};
use hermitboxd::protocol::{
    ARCHIVE_ENCRYPTION_ALGORITHM, ARCHIVE_FORMAT_ENCRYPTED, ExportRequest, RestoreRequest,
    SnapshotRequest, UploadRequest,
};
use sha2::Digest as _;
use support::{fixture, id, spec};

const SNAP: &str = "0b6f1f2e-6a47-4c9a-9a39-2f4ac7e51f10";

async fn store() -> (String, Arc<Mutex<HashMap<String, Vec<u8>>>>) {
    let objects: Arc<Mutex<HashMap<String, Vec<u8>>>> = Arc::new(Mutex::new(HashMap::new()));
    let state = objects.clone();
    let app =
        axum::Router::new().route(
            "/{key}",
            axum::routing::put({
                let state = state.clone();
                move |axum::extract::Path(key): axum::extract::Path<String>,
                      body: axum::body::Bytes| async move {
                    let sum = hex::encode(sha2::Sha256::digest(&body));
                    state.lock().unwrap().insert(key, body.to_vec());
                    (
                        [(axum::http::header::ETAG, format!("\"{sum}\""))],
                        axum::http::StatusCode::OK,
                    )
                }
            })
            .get({
                move |axum::extract::Path(key): axum::extract::Path<String>| async move {
                    match state.lock().unwrap().get(&key).cloned() {
                        Some(bytes) => Ok(bytes),
                        None => Err(axum::http::StatusCode::NOT_FOUND),
                    }
                }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (base, objects)
}

#[tokio::test]
async fn encrypted_export_upload_and_restore_keep_ciphertext_in_store_and_protect_existing_data() {
    let f = fixture("").await;
    let (base, objects) = store().await;
    let src = f
        .manager
        .ensure(id("src"), spec(), Precondition::None, Some(1))
        .await
        .unwrap();
    let src_data = std::path::PathBuf::from(&src.workload.locate.data_dir);
    std::fs::write(src_data.join("secret.txt"), "top-secret-world-data\n").unwrap();

    let identity = age::pq::Identity::generate();
    let recipient = identity.to_public().to_string();

    // Invalid encryption recipient (classical age1...) is refused with 400 Invalid before transfer.
    let bad_export: ExportRequest = serde_json::from_value(serde_json::json!({
        "url": format!("{base}/bad.tar.gz.age"),
        "encryption": {
            "algorithm": ARCHIVE_ENCRYPTION_ALGORITHM,
            "recipient": "age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p",
        }
    }))
    .unwrap();
    assert!(matches!(
        f.manager.export(id("src"), bad_export, Some(1)).await,
        Err(NodeError::Invalid(_))
    ));

    // Encrypted export puts ciphertext in the store and returns `tar.gz.age`.
    let export_req: ExportRequest = serde_json::from_value(serde_json::json!({
        "url": format!("{base}/world.tar.gz.age"),
        "encryption": {
            "algorithm": ARCHIVE_ENCRYPTION_ALGORITHM,
            "recipient": recipient,
        }
    }))
    .unwrap();
    let exported = f
        .manager
        .export(id("src"), export_req, Some(1))
        .await
        .unwrap();
    assert_eq!(exported.format, ARCHIVE_FORMAT_ENCRYPTED);
    let stored = objects.lock().unwrap()["world.tar.gz.age"].clone();
    assert_eq!(exported.size_bytes, stored.len() as u64);
    assert!(stored.starts_with(b"age-encryption.org/v1\n"));
    assert!(!stored.windows(21).any(|w| w == b"top-secret-world-data"));

    // Encrypted snapshot upload also emits `tar.gz.age` and age ciphertext.
    let snap_req: SnapshotRequest = serde_json::from_value(serde_json::json!({
        "id": SNAP,
        "quiesced": false,
    }))
    .unwrap();
    f.manager
        .snapshot(id("src"), snap_req, Some(1))
        .await
        .unwrap();
    let upload_req: UploadRequest = serde_json::from_value(serde_json::json!({
        "url": format!("{base}/snap.tar.gz.age"),
        "encryption": {
            "algorithm": ARCHIVE_ENCRYPTION_ALGORITHM,
            "recipient": identity.to_public().to_string(),
        }
    }))
    .unwrap();
    let uploaded = f
        .manager
        .upload_snapshot(
            id("src"),
            hermitboxd::ids::SnapshotId::parse(SNAP).unwrap(),
            upload_req,
        )
        .await
        .unwrap();
    assert_eq!(uploaded.format, ARCHIVE_FORMAT_ENCRYPTED);
    assert!(objects.lock().unwrap()["snap.tar.gz.age"].starts_with(b"age-encryption.org/v1\n"));

    // Unwrap 16-byte age fileKey from stored header stanzas just as control does.
    let header_end = stored.windows(5).position(|w| w == b"\n--- ").unwrap();
    let mut stanzas = Vec::new();
    for line in std::str::from_utf8(&stored[..header_end])
        .unwrap()
        .lines()
        .skip(1)
    {
        if let Some(rest) = line.strip_prefix("-> ") {
            let mut parts = rest.split(' ').map(str::to_owned);
            stanzas.push(age_core::format::Stanza {
                tag: parts.next().unwrap(),
                args: parts.collect(),
                body: Vec::new(),
            });
        } else if let Some(last) = stanzas.last_mut()
            && !line.is_empty()
        {
            last.body.extend_from_slice(
                &base64::engine::general_purpose::STANDARD_NO_PAD
                    .decode(line)
                    .unwrap(),
            );
        }
    }
    let file_key = age::Identity::unwrap_stanzas(&identity, &stanzas)
        .unwrap()
        .unwrap();
    let file_key_b64 = base64::engine::general_purpose::STANDARD.encode(file_key.expose_secret());

    let dst = f
        .manager
        .ensure(id("dst"), spec(), Precondition::None, Some(1))
        .await
        .unwrap();
    let dst_data = std::path::PathBuf::from(&dst.workload.locate.data_dir);
    std::fs::write(dst_data.join("keep.txt"), "unchanged").unwrap();

    // Malformed decryption field fails validation before downloading.
    let bad_restore: RestoreRequest = serde_json::from_value(serde_json::json!({
        "url": format!("{base}/missing.tar.gz.age"),
        "decryption": { "algorithm": ARCHIVE_ENCRYPTION_ALGORITHM, "fileKey": "not-16-bytes" },
    }))
    .unwrap();
    assert!(matches!(
        f.manager.restore(id("dst"), bad_restore, Some(1)).await,
        Err(NodeError::Invalid(_))
    ));

    // Wrong file key fails decryption and leaves dst's existing files untouched.
    let wrong_restore: RestoreRequest = serde_json::from_value(serde_json::json!({
        "url": format!("{base}/world.tar.gz.age"),
        "sha256": exported.sha256,
        "decryption": {
            "algorithm": ARCHIVE_ENCRYPTION_ALGORITHM,
            "fileKey": base64::engine::general_purpose::STANDARD.encode([0u8; 16]),
        },
    }))
    .unwrap();
    assert!(matches!(
        f.manager.restore(id("dst"), wrong_restore, Some(1)).await,
        Err(NodeError::InvalidArchive(_))
    ));
    assert_eq!(
        std::fs::read_to_string(dst_data.join("keep.txt")).unwrap(),
        "unchanged"
    );

    // Valid file key decrypts and swaps restored data cleanly.
    let good_restore: RestoreRequest = serde_json::from_value(serde_json::json!({
        "url": format!("{base}/world.tar.gz.age"),
        "sha256": exported.sha256,
        "decryption": {
            "algorithm": ARCHIVE_ENCRYPTION_ALGORITHM,
            "fileKey": file_key_b64,
        },
    }))
    .unwrap();
    f.manager
        .restore(id("dst"), good_restore, Some(1))
        .await
        .unwrap();
    assert_eq!(
        std::fs::read_to_string(dst_data.join("secret.txt")).unwrap(),
        "top-secret-world-data\n"
    );
    assert!(!dst_data.join("keep.txt").exists());
}
