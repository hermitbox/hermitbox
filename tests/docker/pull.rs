// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

//! A real Docker pulling from a registry that turns every pull away for now, by rate limiting it or
//! by not having a blob its manifest names: hermitboxd pulls again after a wait, inside the pull's
//! budget, and then returns the engine's refusal.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use bytes::Bytes;
use http_body_util::Full;
use hyper::service::service_fn;
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use rustls_pki_types::{CertificateDer, PrivateKeyDer, pem::PemObject};
use sha2::{Digest, Sha256};

use hermitboxd::config::DockerConfig;
use hermitboxd::runtime::ContainerRuntime;
use hermitboxd::runtime::docker::DockerRuntime;

/// The distribution API's base path, which a client asks first and which answers 200.
const API_BASE: &str = "/v2/";

/// The distribution specification's error body: one error with `code` and `message`.
fn refusal(status: StatusCode, code: &str, message: &str) -> Response<Full<Bytes>> {
    let body = serde_json::json!({ "errors": [{ "code": code, "message": message }] });
    Response::builder()
        .status(status)
        .header("content-type", "application/json")
        .body(Full::new(Bytes::from(body.to_string())))
        .unwrap()
}

/// A registry on 127.0.0.1 (an insecure registry by Docker's default, so its self-signed
/// certificate is accepted) that answers the base with 200 and every other request with
/// `answer(path)`. Returns its port and each request but the base: its path and when it came.
async fn registry(
    answer: fn(&str) -> Response<Full<Bytes>>,
) -> (u16, Arc<Mutex<Vec<(String, Instant)>>>) {
    let signing_key = rcgen::KeyPair::generate_for(&rcgen::PKCS_ECDSA_P384_SHA384).unwrap();
    let cert = rcgen::CertificateParams::new(vec!["127.0.0.1".to_owned()])
        .unwrap()
        .self_signed(&signing_key)
        .unwrap();
    let config = rustls::ServerConfig::builder_with_provider(hermitboxd::tls::outbound_provider())
        .with_protocol_versions(&[&rustls::version::TLS13])
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(
            vec![CertificateDer::from(cert.der().to_vec())],
            PrivateKeyDer::from_pem_slice(signing_key.serialize_pem().as_bytes()).unwrap(),
        )
        .unwrap();
    let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(config));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let asked = Arc::new(Mutex::new(Vec::new()));
    let seen = asked.clone();
    tokio::spawn(async move {
        loop {
            let Ok((tcp, _)) = listener.accept().await else {
                return;
            };
            let acceptor = acceptor.clone();
            let seen = seen.clone();
            tokio::spawn(async move {
                let Ok(tls) = acceptor.accept(tcp).await else {
                    return;
                };
                let answer = service_fn(move |request: Request<hyper::body::Incoming>| {
                    let seen = seen.clone();
                    async move {
                        if request.uri().path() == API_BASE {
                            return Ok::<_, std::convert::Infallible>(
                                Response::builder()
                                    .header("content-type", "application/json")
                                    .body(Full::new(Bytes::from_static(b"{}")))
                                    .unwrap(),
                            );
                        }
                        let path = request.uri().path().to_owned();
                        seen.lock().unwrap().push((path.clone(), Instant::now()));
                        Ok(answer(&path))
                    }
                });
                let _ = hyper::server::conn::http1::Builder::new()
                    .serve_connection(TokioIo::new(tls), answer)
                    .await;
            });
        }
    });
    (port, asked)
}

/// The OCI image specification's media type for an image manifest.
const MANIFEST_TYPE: &str = "application/vnd.oci.image.manifest.v1+json";

fn digest(bytes: &[u8]) -> String {
    format!("sha256:{}", hex::encode(Sha256::digest(bytes)))
}

/// An image manifest naming a config and one layer that the registry doesn't have: a mirror that
/// has the manifest but is still fetching its blobs.
fn manifest() -> String {
    // A config no store has already: Docker would take a well-known one, `{}`, from its own.
    let config = br#"{"rootfs":{"type":"layers","diff_ids":[]},"hermitbox-test":"missing blob"}"#;
    serde_json::json!({
        "schemaVersion": 2,
        "mediaType": MANIFEST_TYPE,
        "config": {
            "mediaType": "application/vnd.oci.image.config.v1+json",
            "digest": digest(config),
            "size": config.len(),
        },
        "layers": [{
            "mediaType": "application/vnd.oci.image.layer.v1.tar+gzip",
            "digest": digest(b"layer"),
            "size": 5,
        }],
    })
    .to_string()
}

/// The manifest for any manifest request, and the distribution specification's `BLOB_UNKNOWN`
/// with 404 for any blob.
fn without_blobs(path: &str) -> Response<Full<Bytes>> {
    if path.contains("/manifests/") {
        let manifest = manifest();
        return Response::builder()
            .header("content-type", MANIFEST_TYPE)
            .header("docker-content-digest", digest(manifest.as_bytes()))
            .body(Full::new(Bytes::from(manifest)))
            .unwrap();
    }
    refusal(
        StatusCode::NOT_FOUND,
        "BLOB_UNKNOWN",
        "blob unknown to registry",
    )
}

/// Pulls `image` with a five-second budget and asserts it was refused, and that the requests whose
/// path holds `part` came over more than one pull, a wait apart.
async fn pulled_again_then_refused(image: &str, asked: &Mutex<Vec<(String, Instant)>>, part: &str) {
    let runtime = DockerRuntime::new(&DockerConfig::default().socket).unwrap();
    let refused = runtime
        .ensure_image(image, Duration::from_secs(5))
        .await
        .expect_err("every pull is turned away");
    let asked: Vec<Instant> = asked
        .lock()
        .unwrap()
        .iter()
        .filter(|(path, _)| path.contains(part))
        .map(|(_, at)| *at)
        .collect();
    assert!(!asked.is_empty(), "Docker asked the registry: {refused}");
    let spread = *asked.last().unwrap() - asked[0];
    assert!(
        spread >= Duration::from_secs(1),
        "a second pull came after a wait, not within one pull ({spread:?}): {refused}"
    );
}

#[tokio::test]
#[ignore = "needs a Docker daemon"]
async fn a_rate_limited_pull_is_pulled_again_then_refused() {
    let (port, asked) = registry(|_| {
        refusal(
            StatusCode::TOO_MANY_REQUESTS,
            "TOOMANYREQUESTS",
            "slow down",
        )
    })
    .await;
    let image = format!("127.0.0.1:{port}/hermitbox-test/rate-limited:1");
    pulled_again_then_refused(&image, &asked, "/").await;
}

#[tokio::test]
#[ignore = "needs a Docker daemon"]
async fn a_pull_missing_a_blob_is_pulled_again_then_refused() {
    let (port, asked) = registry(without_blobs).await;
    let image = format!("127.0.0.1:{port}/hermitbox-test/missing-blob:1");
    pulled_again_then_refused(&image, &asked, "/blobs/").await;
}
