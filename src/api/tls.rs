// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

//! Mutual TLS: the only way into the workload API.
//!
//! Why mTLS rather than bearer tokens: hermitboxd holds a root-equivalent socket, so its API is
//! worth attacking. With mTLS no secret crosses the wire (a leaked request log reveals nothing),
//! both sides are authenticated, captured traffic can't be replayed (TLS 1.3, no 0-RTT), and it is
//! what node agents with this much power already use (kubelet, Nomad, Docker's own TCP socket).
//!
//! Three checks, all of which must pass:
//! 1. The client's chain leads to the configured client CA (webpki).
//! 2. Its certificate states client authentication (extended key usage clientAuth): webpki
//!    refuses one that names other usages only, and `StatedClientAuth` one that names none, so a
//!    node's server certificate or a general-purpose certificate from the same CA can't call a node.
//! 3. One of its DNS names is in `allowed_clients`: a valid certificate for someone else (another
//!    deployment, an edge) is refused with 403.

use std::path::Path;
use std::sync::Arc;

use rustls::client::danger::HandshakeSignatureValid;
use rustls::server::danger::{ClientCertVerified, ClientCertVerifier};
use rustls::server::{ClientHello, ResolvesServerCert, WebPkiClientVerifier};
use rustls::sign::CertifiedKey;
use rustls::{
    CertificateError, DigitallySignedStruct, DistinguishedName, RootCertStore, SignatureScheme,
};
use rustls_pki_types::{CertificateDer, UnixTime};

use crate::config::TlsConfig;
use crate::tls::{TlsSetupError, load_certs, load_key, provider};

/// Who is on the other end of a connection, attached to each request it sends.
#[derive(Clone, Debug, Default)]
pub(crate) struct ClientIdentity {
    pub(crate) names: Vec<String>,
    /// The allowed name it matched, if any.
    pub(crate) allowed: Option<String>,
}

/// The API's own certificate, replaceable while serving: a renewed one is used for new
/// connections, and connections already open keep the one they started with.
#[derive(Debug)]
pub struct ServerCert(std::sync::RwLock<Arc<CertifiedKey>>);

impl ServerCert {
    pub(crate) fn load(cert: &Path, key: &Path) -> Result<Self, TlsSetupError> {
        Ok(Self(std::sync::RwLock::new(Arc::new(certified_key(
            cert, key,
        )?))))
    }

    /// Switches to the certificate and key in these files, once they are known to match.
    pub(crate) fn replace(&self, cert: &Path, key: &Path) -> Result<(), TlsSetupError> {
        let next = Arc::new(certified_key(cert, key)?);
        *self.0.write().unwrap() = next;
        Ok(())
    }
}

impl ResolvesServerCert for ServerCert {
    fn resolve(&self, _hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        Some(self.0.read().unwrap().clone())
    }
}

fn certified_key(cert: &Path, key: &Path) -> Result<CertifiedKey, TlsSetupError> {
    CertifiedKey::from_der(load_certs(cert)?, load_key(key)?, &provider())
        .map_err(|e| TlsSetupError::Rustls(format!("{}: {e}", cert.display())))
}

/// The API's client-CA verifier, replaceable while serving: a rotated trust bundle applies to
/// new handshakes, while already-open connections keep the verification they started with.
#[derive(Debug)]
pub struct ReloadableClientVerifier(std::sync::RwLock<Arc<dyn ClientCertVerifier>>);

impl ReloadableClientVerifier {
    pub(crate) fn load(client_ca: &Path) -> Result<Self, TlsSetupError> {
        Ok(Self(std::sync::RwLock::new(verifier_from_path(client_ca)?)))
    }

    /// Switches to the client CA bundle in `client_ca`, once every certificate loads cleanly.
    pub(crate) fn replace(&self, client_ca: &Path) -> Result<(), TlsSetupError> {
        let next = verifier_from_path(client_ca)?;
        *self.0.write().unwrap() = next;
        Ok(())
    }
}

impl ClientCertVerifier for ReloadableClientVerifier {
    fn offer_client_auth(&self) -> bool {
        self.0.read().unwrap().offer_client_auth()
    }

    fn client_auth_mandatory(&self) -> bool {
        self.0.read().unwrap().client_auth_mandatory()
    }

    fn root_hint_subjects(&self) -> &[DistinguishedName] {
        // Omitting CA hints avoids borrowing across the RwLock guard and is valid in TLS 1.3
        // (RFC 8446 section 4.2.4); fleet clients present their sole configured certificate.
        &[]
    }

    fn verify_client_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        now: UnixTime,
    ) -> Result<ClientCertVerified, rustls::Error> {
        let verifier = self.0.read().unwrap().clone();
        verifier.verify_client_cert(end_entity, intermediates, now)
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        let verifier = self.0.read().unwrap().clone();
        verifier.verify_tls12_signature(message, cert, dss)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        let verifier = self.0.read().unwrap().clone();
        verifier.verify_tls13_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.read().unwrap().supported_verify_schemes()
    }

    fn requires_raw_public_keys(&self) -> bool {
        self.0.read().unwrap().requires_raw_public_keys()
    }
}

fn verifier_from_path(client_ca: &Path) -> Result<Arc<dyn ClientCertVerifier>, TlsSetupError> {
    let mut roots = RootCertStore::empty();
    for ca in load_certs(client_ca)? {
        roots
            .add(ca)
            .map_err(|e| TlsSetupError::Rustls(e.to_string()))?;
    }
    client_verifier(roots, provider())
}

/// TLS 1.3 only, client certificates required, no early data (0-RTT is replayable).
pub fn server_config(tls: &TlsConfig) -> Result<Arc<rustls::ServerConfig>, TlsSetupError> {
    Ok(reloadable_server_config(tls)?.0)
}

/// Handles for live-reloading the API's server certificate and trusted client CAs.
pub type ReloadableServerConfig = (
    Arc<rustls::ServerConfig>,
    Arc<ServerCert>,
    Arc<ReloadableClientVerifier>,
);

/// `server_config`, with handles that replace its own certificate and trusted client CAs.
pub fn reloadable_server_config(tls: &TlsConfig) -> Result<ReloadableServerConfig, TlsSetupError> {
    let provider = provider();
    let cert = Arc::new(ServerCert::load(&tls.cert, &tls.key)?);
    let verifier = Arc::new(ReloadableClientVerifier::load(&tls.client_ca)?);
    let mut config = rustls::ServerConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])
        .map_err(|e| TlsSetupError::Rustls(e.to_string()))?
        .with_client_cert_verifier(verifier.clone())
        .with_cert_resolver(cert.clone());
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    config.max_early_data_size = 0;
    Ok((Arc::new(config), cert, verifier))
}

/// Who may connect: a client certificate from `roots` that states clientAuth.
pub(crate) fn client_verifier(
    roots: RootCertStore,
    provider: Arc<rustls::crypto::CryptoProvider>,
) -> Result<Arc<dyn ClientCertVerifier>, TlsSetupError> {
    let verifier = WebPkiClientVerifier::builder_with_provider(Arc::new(roots), provider)
        .build()
        .map_err(|e| TlsSetupError::Rustls(e.to_string()))?;
    Ok(Arc::new(StatedClientAuth(verifier)))
}

/// rustls's client verifier, which follows RFC 5280 and so accepts a leaf with no extended key
/// usage at all, and then the node's own rule: the leaf states clientAuth. Chains, signatures and
/// names stay rustls's and webpki's; this only refuses what they let through.
#[derive(Debug)]
struct StatedClientAuth(Arc<dyn ClientCertVerifier>);

impl ClientCertVerifier for StatedClientAuth {
    fn offer_client_auth(&self) -> bool {
        self.0.offer_client_auth()
    }

    fn client_auth_mandatory(&self) -> bool {
        self.0.client_auth_mandatory()
    }

    fn root_hint_subjects(&self) -> &[DistinguishedName] {
        self.0.root_hint_subjects()
    }

    fn verify_client_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        now: UnixTime,
    ) -> Result<ClientCertVerified, rustls::Error> {
        let verified = self.0.verify_client_cert(end_entity, intermediates, now)?;
        if !states_client_auth(end_entity) {
            tracing::warn!(
                "refused a client certificate that doesn't state the clientAuth extended key usage: reissue it with clientAuth"
            );
            return Err(rustls::Error::InvalidCertificate(
                CertificateError::InvalidPurpose,
            ));
        }
        Ok(verified)
    }

    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Err(rustls::Error::PeerIncompatible(
            rustls::PeerIncompatible::Tls12NotOffered,
        ))
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.0.verify_tls13_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.supported_verify_schemes()
    }

    fn requires_raw_public_keys(&self) -> bool {
        self.0.requires_raw_public_keys()
    }
}

/// Whether the leaf's extended key usage extension is there and names clientAuth.
fn states_client_auth(leaf: &CertificateDer<'_>) -> bool {
    let Ok((_, cert)) = x509_parser::parse_x509_certificate(leaf) else {
        return false;
    };
    matches!(cert.extended_key_usage(), Ok(Some(eku)) if eku.value.client_auth)
}

/// The identity a verified client certificate proves. `allowed` is matched against the DNS
/// names webpki considers valid for the certificate.
pub(crate) fn identify(
    certs: Option<&[CertificateDer<'static>]>,
    allowed: &[String],
) -> ClientIdentity {
    let Some(leaf) = certs.and_then(|c| c.first()) else {
        return ClientIdentity::default();
    };
    let Ok(cert) = webpki::EndEntityCert::try_from(leaf) else {
        return ClientIdentity::default();
    };
    let names: Vec<String> = cert.valid_dns_names().map(str::to_owned).collect();
    let allowed = allowed
        .iter()
        .find(|a| names.iter().any(|n| n.eq_ignore_ascii_case(a)))
        .cloned();
    ClientIdentity { names, allowed }
}

#[cfg(test)]
mod tests {
    use std::io::{Read, Write};
    use std::sync::Arc;

    use rcgen::{
        BasicConstraints, CertificateParams, ExtendedKeyUsagePurpose, IsCa, Issuer, KeyPair,
        KeyUsagePurpose,
    };
    use rustls::crypto::aws_lc_rs::{self, kx_group};
    use rustls::server::danger::ClientCertVerifier;
    use rustls::{ClientConfig, ClientConnection, NamedGroup, ServerConnection};
    use rustls_pki_types::pem::PemObject;
    use rustls_pki_types::{CertificateDer, PrivateKeyDer, ServerName, UnixTime};

    use super::{RootCertStore, client_verifier, server_config};
    use crate::certs;
    use crate::config::TlsConfig;

    /// A dedicated CA, apart from the product's issuance, and a leaf from it with `usages`.
    fn verify_with(
        alg: &'static rcgen::SignatureAlgorithm,
        usages: Vec<ExtendedKeyUsagePurpose>,
    ) -> Result<(), rustls::Error> {
        let ca_key = KeyPair::generate_for(alg).unwrap();
        let mut ca = CertificateParams::new(Vec::<String>::new()).unwrap();
        ca.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        ca.key_usages = vec![KeyUsagePurpose::KeyCertSign];
        let ca_cert = ca.self_signed(&ca_key).unwrap();
        let issuer = Issuer::new(ca, ca_key);
        let mut leaf = CertificateParams::new(vec!["client.test".to_owned()]).unwrap();
        leaf.extended_key_usages = usages;
        let leaf = leaf
            .signed_by(&KeyPair::generate_for(alg).unwrap(), &issuer)
            .unwrap();
        let mut roots = RootCertStore::empty();
        roots.add(ca_cert.der().clone()).unwrap();
        let leaf: CertificateDer<'static> = leaf.der().clone();
        client_verifier(roots, crate::tls::provider())
            .unwrap()
            .verify_client_cert(&leaf, &[], UnixTime::now())
            .map(|_| ())
    }

    fn verify(usages: Vec<ExtendedKeyUsagePurpose>) -> Result<(), rustls::Error> {
        verify_with(certs::FLEET_KEY_ALGORITHM, usages)
    }

    #[test]
    fn a_client_certificate_must_state_client_auth() {
        verify(vec![ExtendedKeyUsagePurpose::ClientAuth]).expect("clientAuth is accepted");
        verify(vec![
            ExtendedKeyUsagePurpose::ServerAuth,
            ExtendedKeyUsagePurpose::ClientAuth,
        ])
        .expect("clientAuth among others is accepted");
        assert!(verify(vec![]).is_err(), "no extended key usage is refused");
        assert!(
            verify(vec![ExtendedKeyUsagePurpose::ServerAuth]).is_err(),
            "serverAuth alone is refused"
        );
    }

    #[test]
    fn classical_and_other_ml_dsa_certificates_are_refused() {
        for alg in [
            &rcgen::PKCS_ECDSA_P256_SHA256,
            &rcgen::PKCS_ECDSA_P384_SHA384,
            &rcgen::PKCS_ED25519,
            &rcgen::PKCS_ML_DSA_44,
            &rcgen::PKCS_ML_DSA_87,
        ] {
            assert!(
                verify_with(alg, vec![ExtendedKeyUsagePurpose::ClientAuth]).is_err(),
                "non-ML-DSA-65 client certificate must be refused"
            );
            // ServerConfig also refuses loading a non-ML-DSA-65 server certificate/key.
            let dir = tempfile::tempdir().unwrap();
            let ca_key = KeyPair::generate_for(alg).unwrap();
            let mut ca_params = CertificateParams::new(Vec::<String>::new()).unwrap();
            ca_params.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
            ca_params.key_usages = vec![KeyUsagePurpose::KeyCertSign];
            let ca_cert = ca_params.self_signed(&ca_key).unwrap();
            let issuer = Issuer::new(ca_params, ca_key);
            let leaf_key = KeyPair::generate_for(alg).unwrap();
            let mut leaf_params = CertificateParams::new(vec!["localhost".to_owned()]).unwrap();
            leaf_params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
            let leaf_cert = leaf_params.signed_by(&leaf_key, &issuer).unwrap();
            let ca_path = dir.path().join("ca.pem");
            let cert_path = dir.path().join("node.pem");
            let key_path = dir.path().join("node.key");
            std::fs::write(&ca_path, ca_cert.pem()).unwrap();
            std::fs::write(&cert_path, leaf_cert.pem()).unwrap();
            std::fs::write(&key_path, leaf_key.serialize_pem()).unwrap();
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&key_path, std::fs::Permissions::from_mode(0o600)).unwrap();
            assert!(
                server_config(&TlsConfig {
                    cert: cert_path,
                    key: key_path,
                    client_ca: ca_path,
                    allowed_clients: vec!["control-plane.test".into()],
                })
                .is_err(),
                "non-ML-DSA-65 server key must be refused"
            );
        }
    }

    fn drive_handshake(
        client: &mut ClientConnection,
        server: &mut ServerConnection,
    ) -> Result<(), rustls::Error> {
        let mut buf = Vec::new();
        while client.is_handshaking() || server.is_handshaking() {
            buf.clear();
            while client.wants_write() {
                client.write_tls(&mut buf).unwrap();
            }
            if !buf.is_empty() {
                let mut slice = buf.as_slice();
                while !slice.is_empty() {
                    server.read_tls(&mut slice).unwrap();
                }
                server.process_new_packets()?;
            }
            buf.clear();
            while server.wants_write() {
                server.write_tls(&mut buf).unwrap();
            }
            if !buf.is_empty() {
                let mut slice = buf.as_slice();
                while !slice.is_empty() {
                    client.read_tls(&mut slice).unwrap();
                }
                client.process_new_packets()?;
            }
        }
        // Complete any post-handshake TLS 1.3 client certificate alert on the server.
        let _ = client.writer().write_all(b"ping");
        buf.clear();
        while client.wants_write() {
            client.write_tls(&mut buf).unwrap();
        }
        if !buf.is_empty() {
            let mut slice = buf.as_slice();
            while !slice.is_empty() {
                server.read_tls(&mut slice).unwrap();
            }
            server.process_new_packets()?;
            let mut sink = [0u8; 4];
            let _ = server.reader().read(&mut sink);
        }
        Ok(())
    }

    #[test]
    fn server_requires_tls13_and_x25519mlkem768_and_refuses_classical_and_tls12() {
        let dir = tempfile::tempdir().unwrap();
        let dev = certs::generate(
            dir.path(),
            &["localhost".into()],
            &[],
            "control-plane.test",
            &[],
        )
        .unwrap();
        let tls = server_config(&TlsConfig {
            cert: dev.node_cert,
            key: dev.node_key,
            client_ca: dev.ca_cert.clone(),
            allowed_clients: vec!["control-plane.test".into()],
        })
        .unwrap();
        let ca = CertificateDer::from_pem_file(&dev.ca_cert).unwrap();
        let client_chain = vec![CertificateDer::from_pem_file(&dev.client_cert).unwrap()];
        let client_key = || PrivateKeyDer::from_pem_file(&dev.client_key).unwrap();
        let roots = || {
            let mut store = RootCertStore::empty();
            store.add(ca.clone()).unwrap();
            store
        };

        // Post-quantum hybrid TLS 1.3 client succeeds and negotiates X25519MLKEM768.
        let pq_client = Arc::new(
            ClientConfig::builder_with_provider(crate::tls::provider())
                .with_protocol_versions(&[&rustls::version::TLS13])
                .unwrap()
                .with_root_certificates(roots())
                .with_client_auth_cert(client_chain.clone(), client_key())
                .unwrap(),
        );
        let mut client =
            ClientConnection::new(pq_client, ServerName::try_from("localhost").unwrap()).unwrap();
        let mut server = ServerConnection::new(tls.clone()).unwrap();
        drive_handshake(&mut client, &mut server).expect("X25519MLKEM768 TLS 1.3 succeeds");
        assert_eq!(
            server.negotiated_key_exchange_group().unwrap().name(),
            NamedGroup::X25519MLKEM768
        );

        // Classical-only TLS 1.3 clients (X25519, P-256, P-384) are refused.
        for group in [kx_group::X25519, kx_group::SECP256R1, kx_group::SECP384R1] {
            let mut classical = aws_lc_rs::default_provider();
            classical.kx_groups = vec![group];
            let classical_client = Arc::new(
                ClientConfig::builder_with_provider(Arc::new(classical))
                    .with_protocol_versions(&[&rustls::version::TLS13])
                    .unwrap()
                    .with_root_certificates(roots())
                    .with_client_auth_cert(client_chain.clone(), client_key())
                    .unwrap(),
            );
            let mut client =
                ClientConnection::new(classical_client, ServerName::try_from("localhost").unwrap())
                    .unwrap();
            let mut server = ServerConnection::new(tls.clone()).unwrap();
            assert!(
                drive_handshake(&mut client, &mut server).is_err(),
                "classical-only group {:?} must be refused",
                group.name()
            );
        }

        // A TLS 1.2 client is refused.
        let tls12_provider = Arc::new(aws_lc_rs::default_provider());
        let tls12_client = Arc::new(
            ClientConfig::builder_with_provider(tls12_provider)
                .with_protocol_versions(&[&rustls::version::TLS12])
                .unwrap()
                .with_root_certificates(roots())
                .with_client_auth_cert(client_chain, client_key())
                .unwrap(),
        );
        let mut client =
            ClientConnection::new(tls12_client, ServerName::try_from("localhost").unwrap())
                .unwrap();
        let mut server = ServerConnection::new(tls).unwrap();
        assert!(
            drive_handshake(&mut client, &mut server).is_err(),
            "TLS 1.2 client must be refused"
        );
    }

    #[test]
    fn reloadable_client_verifier_rotates_and_retires_cas() {
        let dir = tempfile::tempdir().unwrap();
        let ca1 = certs::authority("ca-1").unwrap();
        let ca2 = certs::authority("ca-2").unwrap();
        let (leaf1_pem, _) = certs::leaf(
            &ca1,
            &["client-1.test".to_owned()],
            &[],
            certs::Role::Client,
        )
        .unwrap();
        let (leaf2_pem, _) = certs::leaf(
            &ca2,
            &["client-2.test".to_owned()],
            &[],
            certs::Role::Client,
        )
        .unwrap();
        let leaf1 = CertificateDer::from_pem_slice(leaf1_pem.as_bytes()).unwrap();
        let leaf2 = CertificateDer::from_pem_slice(leaf2_pem.as_bytes()).unwrap();

        let ca_path = dir.path().join("ca.pem");
        std::fs::write(&ca_path, &ca1.pem).unwrap();
        let verifier = super::ReloadableClientVerifier::load(&ca_path).unwrap();
        assert!(
            verifier
                .verify_client_cert(&leaf1, &[], UnixTime::now())
                .is_ok()
        );
        assert!(
            verifier
                .verify_client_cert(&leaf2, &[], UnixTime::now())
                .is_err()
        );

        // Overlap bundle accepts both CAs.
        let overlap = format!("{}\n{}", ca1.pem.trim_end(), ca2.pem);
        std::fs::write(&ca_path, overlap).unwrap();
        verifier.replace(&ca_path).unwrap();
        assert!(
            verifier
                .verify_client_cert(&leaf1, &[], UnixTime::now())
                .is_ok()
        );
        assert!(
            verifier
                .verify_client_cert(&leaf2, &[], UnixTime::now())
                .is_ok()
        );

        // Retiring ca1 refuses leaf1 while keeping leaf2 valid.
        std::fs::write(&ca_path, &ca2.pem).unwrap();
        verifier.replace(&ca_path).unwrap();
        assert!(
            verifier
                .verify_client_cert(&leaf1, &[], UnixTime::now())
                .is_err()
        );
        assert!(
            verifier
                .verify_client_cert(&leaf2, &[], UnixTime::now())
                .is_ok()
        );
    }
}
