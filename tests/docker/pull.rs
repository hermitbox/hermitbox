// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

//! A real Docker pulling from a registry that rate limits every request: hermitboxd pulls again
//! after a wait, inside the pull's budget, and then returns the engine's refusal.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use bytes::Bytes;
use http_body_util::Full;
use hyper::service::service_fn;
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use rustls_pki_types::{CertificateDer, PrivateKeyDer, pem::PemObject};

use hermitboxd::config::DockerConfig;
use hermitboxd::runtime::ContainerRuntime;
use hermitboxd::runtime::docker::DockerRuntime;

/// The distribution API's base path, which a client asks first and which answers 200.
const API_BASE: &str = "/v2/";

/// A registry on 127.0.0.1 (an insecure registry by Docker's default, so its self-signed
/// certificate is accepted) that answers every request but the base with 429 and the
/// distribution specification's `TOOMANYREQUESTS` error, as a rate-limited registry does. Returns
/// its port and the times it was asked for something other than the base.
async fn rate_limited_registry() -> (u16, Arc<Mutex<Vec<Instant>>>) {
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
                        seen.lock().unwrap().push(Instant::now());
                        let body =
                            r#"{"errors":[{"code":"TOOMANYREQUESTS","message":"slow down"}]}"#;
                        Ok(Response::builder()
                            .status(StatusCode::TOO_MANY_REQUESTS)
                            .header("content-type", "application/json")
                            .body(Full::new(Bytes::from_static(body.as_bytes())))
                            .unwrap())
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

#[tokio::test]
#[ignore = "needs a Docker daemon"]
async fn a_rate_limited_pull_is_pulled_again_then_refused() {
    let (port, asked) = rate_limited_registry().await;
    let runtime = DockerRuntime::new(&DockerConfig::default().socket).unwrap();
    let image = format!("127.0.0.1:{port}/hermitbox-test/rate-limited:1");
    let refused = runtime
        .ensure_image(&image, Duration::from_secs(5))
        .await
        .expect_err("every pull is rate limited");
    let asked = asked.lock().unwrap();
    assert!(!asked.is_empty(), "Docker asked the registry: {refused}");
    let spread = *asked.last().unwrap() - asked[0];
    assert!(
        spread >= Duration::from_secs(1),
        "a second pull came after a wait, not within one pull ({spread:?}): {refused}"
    );
}
