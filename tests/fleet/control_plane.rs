// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

//! The control plane fleet.rs joins and enrolls against, served in-process over TLS: a fleet CA of
//! its own, the endpoint's enrollment and renewal answers, and the faults a test can ask of them.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use bytes::Bytes;
use hermitboxd::protocol::wire::{
    EnrollRequest, EnrollResponse, HeartbeatResponse, RenewRequest, RenewResponse,
};
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use ml_dsa::pkcs8::DecodePublicKey;
use ml_dsa::{MlDsa65, Signature, Verifier, VerifyingKey};
use rcgen::{
    BasicConstraints, CertificateParams, DnType, ExtendedKeyUsagePurpose, IsCa, Issuer, KeyPair,
    KeyUsagePurpose, PublicKeyData, SignatureAlgorithm,
};
use rustls_pki_types::pem::PemObject;
use rustls_pki_types::{CertificateDer, CertificateSigningRequestDer, PrivateKeyDer};
use x509_parser::certification_request::X509CertificationRequest;
use x509_parser::prelude::FromDer;

use super::support;

/// A fleet CA, as the control plane holds it: its key signs every node's certificates.
pub(super) struct Ca {
    pub(super) issuer: Issuer<'static, KeyPair>,
    pub(super) pem: String,
}

impl Ca {
    pub(super) fn new(name: &str) -> Self {
        let key = KeyPair::generate_for(hermitboxd::certs::FLEET_KEY_ALGORITHM).unwrap();
        let mut params = CertificateParams::new(Vec::<String>::new()).unwrap();
        params.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
        params.key_usages = vec![
            KeyUsagePurpose::KeyCertSign,
            KeyUsagePurpose::DigitalSignature,
        ];
        params.distinguished_name.push(DnType::CommonName, name);
        let pem = params.self_signed(&key).unwrap().pem();
        Self {
            issuer: Issuer::new(params, key),
            pem,
        }
    }

    /// A certificate for `key` under `name`: serverAuth, or clientAuth.
    pub(super) fn issue(&self, key: &impl PublicKeyData, name: &str, server: bool) -> String {
        let mut params = CertificateParams::new(vec![name.to_owned()]).unwrap();
        params.extended_key_usages = vec![if server {
            ExtendedKeyUsagePurpose::ServerAuth
        } else {
            ExtendedKeyUsagePurpose::ClientAuth
        }];
        params.key_usages = vec![KeyUsagePurpose::DigitalSignature];
        params.signed_by(key, &self.issuer).unwrap().pem()
    }
}

/// How the control plane answers an enrollment.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Answer {
    /// As a control plane does.
    Issue,
    /// Spends the token and never answers: the node waits until it is restarted.
    Never,
    /// Spends the token and drops the connection: the answer is lost on the way.
    Lost,
    /// Names a CA the node wasn't provisioned with.
    OtherCa,
    /// Names the fleet CA, its PEM written with CRLF line ends.
    Crlf,
    /// A sandbox certificate for another key than the one asked for.
    WrongKey,
}

/// How the control plane answers a renewal.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(super) enum Renewal {
    /// As a control plane does.
    #[default]
    Issue,
    /// As a control plane does, the fleet CA's PEM written with CRLF line ends.
    Crlf,
    /// Refuses: the control plane is down, say.
    Refuse,
    /// Names a CA the node wasn't provisioned with.
    OtherCa,
    /// A sandbox certificate for another key than the one asked for.
    WrongKey,
    /// Issues leaves with `State::renewal_issuer` and answers with `State::renewal_ca_pem`.
    Custom,
}

/// What the control plane holds, and what it was asked.
#[derive(Default)]
pub(super) struct State {
    /// Each token, and who spent it: the key its request was for, and the node it made.
    pub(super) tokens: HashMap<String, Option<(Vec<u8>, String)>>,
    /// How the next enrollments are answered, in order; then `Issue`.
    pub(super) answers: Vec<Answer>,
    /// Every enrollment asked for: its token, and the key its request was for.
    pub(super) enrollments: Vec<(String, Vec<u8>)>,
    /// Whether heartbeat answers ask the node to renew, and how its renewal is answered.
    pub(super) renew: bool,
    pub(super) renewal: Renewal,
    pub(super) renewal_ca: Option<(Arc<Ca>, String)>,
    /// Every heartbeat: the client certificate it came with.
    pub(super) beats: Vec<Vec<u8>>,
    /// Every renewal asked for: the client certificate it came with, and the key its request was
    /// for.
    pub(super) renewals: Vec<(Vec<u8>, Vec<u8>)>,
}

pub(super) struct Shared {
    pub(super) ca: Arc<Ca>,
    pub(super) state: Mutex<State>,
    pub(super) acceptor: Mutex<tokio_rustls::TlsAcceptor>,
}

pub(super) struct ControlPlane {
    pub(super) url: String,
    pub(super) shared: Arc<Shared>,
}

impl ControlPlane {
    pub(super) async fn start() -> Self {
        Self::start_after(Duration::ZERO).await
    }

    /// One whose port refuses connections for `delay`, as an endpoint still coming up does.
    pub(super) async fn start_after(delay: Duration) -> Self {
        let ca = Arc::new(Ca::new("test fleet CA"));
        let acceptor = tokio_rustls::TlsAcceptor::from(endpoint_tls(&ca, &ca.pem));
        let shared = Arc::new(Shared {
            ca,
            state: Mutex::default(),
            acceptor: Mutex::new(acceptor),
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let url = format!("https://{address}");
        let serving = shared.clone();
        tokio::spawn(async move {
            let listener = if delay.is_zero() {
                listener
            } else {
                drop(listener);
                tokio::time::sleep(delay).await;
                tokio::net::TcpListener::bind(address).await.unwrap()
            };
            while let Ok((tcp, _)) = listener.accept().await {
                let acceptor = serving.acceptor.lock().unwrap().clone();
                let shared = serving.clone();
                tokio::spawn(async move {
                    let Ok(tls) = acceptor.accept(tcp).await else {
                        return;
                    };
                    let peer = tls
                        .get_ref()
                        .1
                        .peer_certificates()
                        .and_then(|c| c.first())
                        .map(|c| c.to_vec());
                    let service = hyper::service::service_fn(move |request| {
                        answer(shared.clone(), peer.clone(), request)
                    });
                    let _ = http1::Builder::new()
                        .serve_connection(TokioIo::new(tls), service)
                        .await;
                });
            }
        });
        Self { url, shared }
    }

    pub(super) fn ca_pem(&self) -> &str {
        &self.shared.ca.pem
    }

    /// A new one-time token.
    pub(super) fn token(&self) -> String {
        let token = uuid::Uuid::new_v4().to_string();
        self.shared
            .state
            .lock()
            .unwrap()
            .tokens
            .insert(token.clone(), None);
        token
    }

    pub(super) fn answer_next(&self, answer: Answer) {
        self.shared.state.lock().unwrap().answers.push(answer);
    }

    pub(super) fn enrollments(&self) -> Vec<(String, Vec<u8>)> {
        self.shared.state.lock().unwrap().enrollments.clone()
    }

    /// The node a token made, once spent.
    pub(super) fn node_of(&self, token: &str) -> Option<String> {
        self.shared
            .state
            .lock()
            .unwrap()
            .tokens
            .get(token)
            .cloned()
            .flatten()
            .map(|(_, node)| node)
    }

    /// From now on heartbeat answers ask the node to renew, and its renewal is answered so.
    pub(super) fn ask_to_renew(&self, renewal: Renewal) {
        let mut state = self.shared.state.lock().unwrap();
        (state.renew, state.renewal) = (true, renewal);
    }

    /// Switches the endpoint TLS config and custom renewal issuer/CA bundle cleanly at runtime.
    pub(super) fn rotate_ca(
        &self,
        issuing: Arc<Ca>,
        client_roots_pem: &str,
        response_ca_pem: String,
    ) {
        *self.shared.acceptor.lock().unwrap() =
            tokio_rustls::TlsAcceptor::from(endpoint_tls(&issuing, client_roots_pem));
        let mut state = self.shared.state.lock().unwrap();
        state.renewal = Renewal::Custom;
        state.renewal_ca = Some((issuing, response_ca_pem));
        state.renew = false;
    }

    pub(super) fn beats(&self) -> Vec<Vec<u8>> {
        self.shared.state.lock().unwrap().beats.clone()
    }

    pub(super) fn renewals(&self) -> Vec<(Vec<u8>, Vec<u8>)> {
        self.shared.state.lock().unwrap().renewals.clone()
    }

    pub(super) async fn until(&self, what: &str, done: impl Fn(&State) -> bool) {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let finished = done(&self.shared.state.lock().unwrap());
            if finished {
                return;
            }
            assert!(
                Instant::now() < deadline,
                "the control plane never saw {what}"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
}

/// The endpoint's own TLS: a certificate for 127.0.0.1 from `ca`, and client certificates
/// trusted from `client_roots_pem` checked when one is presented (enrollment presents none).
fn endpoint_tls(ca: &Ca, client_roots_pem: &str) -> Arc<rustls::ServerConfig> {
    let provider = hermitboxd::tls::provider();
    let key = KeyPair::generate_for(hermitboxd::certs::FLEET_KEY_ALGORITHM).unwrap();
    let chain =
        vec![CertificateDer::from_pem_slice(ca.issue(&key, "127.0.0.1", true).as_bytes()).unwrap()];
    let mut roots = rustls::RootCertStore::empty();
    for cert in CertificateDer::pem_slice_iter(client_roots_pem.as_bytes()) {
        roots.add(cert.unwrap()).unwrap();
    }
    let clients = rustls::server::WebPkiClientVerifier::builder_with_provider(
        Arc::new(roots),
        provider.clone(),
    )
    .allow_unauthenticated()
    .build()
    .unwrap();
    let config = rustls::ServerConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])
        .unwrap()
        .with_client_cert_verifier(clients)
        .with_single_cert(
            chain,
            PrivateKeyDer::from_pem_slice(key.serialize_pem().as_bytes()).unwrap(),
        )
        .unwrap();
    Arc::new(config)
}

type Answered = Result<Response<Full<Bytes>>, std::io::Error>;

fn json(status: StatusCode, body: &impl serde::Serialize) -> Answered {
    let body = Full::new(Bytes::from(serde_json::to_vec(body).unwrap()));
    Ok(Response::builder()
        .status(status)
        .header(hyper::header::CONTENT_TYPE, "application/json")
        .body(body)
        .unwrap())
}

fn refused(status: StatusCode, code: &str) -> Answered {
    json(
        status,
        &serde_json::json!({ "error": { "code": code, "message": code } }),
    )
}

/// `peer` is the client certificate the connection came with, if any.
async fn answer(
    shared: Arc<Shared>,
    peer: Option<Vec<u8>>,
    request: Request<Incoming>,
) -> Answered {
    let path = request.uri().path().to_owned();
    let body = request
        .into_body()
        .collect()
        .await
        .map_err(std::io::Error::other)?
        .to_bytes();
    match (path.as_str(), peer) {
        ("/fleet/v1/enroll", _) => enroll(&shared, serde_json::from_slice(&body).unwrap()).await,
        ("/fleet/v1/ca.pem", _) => {
            let pem = shared
                .state
                .lock()
                .unwrap()
                .renewal_ca
                .as_ref()
                .map(|(_, pem)| pem.clone())
                .unwrap_or_else(|| shared.ca.pem.clone());
            Ok(Response::new(Full::new(Bytes::from(pem))))
        }
        (path, None) if path.starts_with("/fleet/v1/nodes/") => {
            refused(StatusCode::UNAUTHORIZED, "certificate_required")
        }
        (path, Some(peer)) if path.ends_with("/heartbeat") => {
            let mut state = shared.state.lock().unwrap();
            state.beats.push(peer);
            let answer = HeartbeatResponse {
                lifecycle: "active".into(),
                fences: Vec::new(),
                heartbeat_seconds: Some(1),
                lease_seconds: Some(120),
                renew: state.renew,
                upgrade: None,
            };
            json(StatusCode::OK, &answer)
        }
        (path, Some(peer)) if path.ends_with("/renew") => {
            renew(&shared, peer, serde_json::from_slice(&body).unwrap())
        }
        _ => refused(StatusCode::NOT_FOUND, "no_route"),
    }
}

/// An ML-DSA-65 public key parsed from a verified PKCS#10 certificate signing request.
struct VerifiedCsrKey(Vec<u8>);

impl PublicKeyData for VerifiedCsrKey {
    fn der_bytes(&self) -> &[u8] {
        &self.0
    }

    fn algorithm(&self) -> &'static SignatureAlgorithm {
        hermitboxd::certs::FLEET_KEY_ALGORITHM
    }
}

fn verified_csr_key(csr_pem: &str) -> VerifiedCsrKey {
    let der = CertificateSigningRequestDer::from_pem_slice(csr_pem.as_bytes())
        .expect("a PEM certificate signing request");
    let (rest, csr) = X509CertificationRequest::from_der(der.as_ref())
        .expect("a DER certificate signing request");
    assert!(rest.is_empty(), "trailing CSR DER bytes");
    let spki = &csr.certification_request_info.subject_pki;
    let verifying =
        VerifyingKey::<MlDsa65>::from_public_key_der(spki.raw).expect("an ML-DSA-65 CSR key");
    let signature = Signature::<MlDsa65>::try_from(csr.signature_value.data.as_ref())
        .expect("an ML-DSA-65 CSR signature");
    verifying
        .verify(csr.certification_request_info.raw, &signature)
        .expect("a valid ML-DSA-65 CSR signature");
    VerifiedCsrKey(spki.subject_public_key.data.to_vec())
}

/// As the control plane enrolls: a token is spent once, and a spent one is answered again only
/// for the key that spent it, with fresh certificates for the same node.
async fn enroll(shared: &Shared, request: EnrollRequest) -> Answered {
    let key = verified_csr_key(&request.csr_pem);
    let (node, answer) = {
        let mut state = shared.state.lock().unwrap();
        state
            .enrollments
            .push((request.token.clone(), key.der_bytes().to_vec()));
        let node = match state.tokens.get(&request.token) {
            None => return refused(StatusCode::FORBIDDEN, "invalid_token"),
            Some(None) => uuid::Uuid::new_v4().to_string(),
            Some(Some((spender, node))) if spender.as_slice() == key.der_bytes() => node.clone(),
            Some(Some(_)) => return refused(StatusCode::FORBIDDEN, "invalid_token"),
        };
        state.tokens.insert(
            request.token,
            Some((key.der_bytes().to_vec(), node.clone())),
        );
        let answer = if state.answers.is_empty() {
            Answer::Issue
        } else {
            state.answers.remove(0)
        };
        (node, answer)
    };
    let ca_pem = match answer {
        Answer::Never => return std::future::pending().await,
        Answer::Lost => return Err(std::io::Error::other("the answer is lost on the way")),
        Answer::OtherCa => Ca::new("another CA").pem,
        Answer::Crlf => shared.ca.pem.replace('\n', "\r\n"),
        Answer::Issue | Answer::WrongKey => shared.ca.pem.clone(),
    };
    let name = format!("{node}.nodes.test.fleet");
    let server_cert_pem = match answer {
        Answer::WrongKey => shared.ca.issue(
            &KeyPair::generate_for(hermitboxd::certs::FLEET_KEY_ALGORITHM).unwrap(),
            &name,
            true,
        ),
        _ => shared.ca.issue(&key, &name, true),
    };
    json(
        StatusCode::OK,
        &EnrollResponse {
            node_id: node,
            deployment_id: "test".into(),
            server_cert_pem,
            client_cert_pem: shared.ca.issue(&key, &name, false),
            ca_pem,
            allowed_clients: vec![support::CLIENT.into()],
            heartbeat_seconds: 5,
        },
    )
}

/// New certificates for the key in the request, asked for with the node's current certificate.
fn renew(shared: &Shared, peer: Vec<u8>, request: RenewRequest) -> Answered {
    let key = verified_csr_key(&request.csr_pem);
    let (renewal, custom) = {
        let mut state = shared.state.lock().unwrap();
        state.renewals.push((peer, key.der_bytes().to_vec()));
        (state.renewal, state.renewal_ca.clone())
    };
    let name = format!("{}.nodes.test.fleet", request.node_id);
    let (server_cert_pem, client_cert_pem, ca_pem) = match renewal {
        Renewal::Refuse => return refused(StatusCode::SERVICE_UNAVAILABLE, "unavailable"),
        Renewal::Issue => (
            shared.ca.issue(&key, &name, true),
            shared.ca.issue(&key, &name, false),
            shared.ca.pem.clone(),
        ),
        Renewal::Crlf => (
            shared.ca.issue(&key, &name, true),
            shared.ca.issue(&key, &name, false),
            shared.ca.pem.replace('\n', "\r\n"),
        ),
        Renewal::OtherCa => (
            shared.ca.issue(&key, &name, true),
            shared.ca.issue(&key, &name, false),
            Ca::new("another CA").pem,
        ),
        Renewal::WrongKey => (
            shared.ca.issue(
                &KeyPair::generate_for(hermitboxd::certs::FLEET_KEY_ALGORITHM).unwrap(),
                &name,
                true,
            ),
            shared.ca.issue(&key, &name, false),
            shared.ca.pem.clone(),
        ),
        Renewal::Custom => {
            let (issuer, ca_pem) = custom.expect("Renewal::Custom requires renewal_ca");
            (
                issuer.issue(&key, &name, true),
                issuer.issue(&key, &name, false),
                ca_pem,
            )
        }
    };
    json(
        StatusCode::OK,
        &RenewResponse {
            server_cert_pem,
            client_cert_pem,
            ca_pem,
        },
    )
}
