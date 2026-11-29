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

/// TLS 1.3 only, client certificates required, no early data (0-RTT is replayable).
pub fn server_config(tls: &TlsConfig) -> Result<Arc<rustls::ServerConfig>, TlsSetupError> {
    Ok(reloadable_server_config(tls)?.0)
}

/// `server_config`, with a handle that replaces its certificate (fleet mode renews it).
pub fn reloadable_server_config(
    tls: &TlsConfig,
) -> Result<(Arc<rustls::ServerConfig>, Arc<ServerCert>), TlsSetupError> {
    let provider = provider();
    let cert = Arc::new(ServerCert::load(&tls.cert, &tls.key)?);
    let mut roots = RootCertStore::empty();
    for ca in load_certs(&tls.client_ca)? {
        roots
            .add(ca)
            .map_err(|e| TlsSetupError::Rustls(e.to_string()))?;
    }
    let verifier = client_verifier(roots, provider.clone())?;
    let mut config = rustls::ServerConfig::builder_with_provider(provider)
        .with_protocol_versions(&[&rustls::version::TLS13])
        .map_err(|e| TlsSetupError::Rustls(e.to_string()))?
        .with_client_cert_verifier(verifier)
        .with_cert_resolver(cert.clone());
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    config.max_early_data_size = 0;
    Ok((Arc::new(config), cert))
}

/// Who may connect: a client certificate from `roots` that states clientAuth.
fn client_verifier(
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
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.0.verify_tls12_signature(message, cert, dss)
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
    use rcgen::{
        BasicConstraints, CertificateParams, ExtendedKeyUsagePurpose, IsCa, Issuer, KeyPair,
        KeyUsagePurpose,
    };
    use rustls_pki_types::{CertificateDer, UnixTime};

    use super::{RootCertStore, client_verifier};

    /// A dedicated CA, apart from the product's issuance, and a leaf from it with `usages`.
    fn verify(usages: Vec<ExtendedKeyUsagePurpose>) -> Result<(), rustls::Error> {
        let ca_key = KeyPair::generate().unwrap();
        let mut ca = CertificateParams::new(Vec::<String>::new()).unwrap();
        ca.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
        ca.key_usages = vec![KeyUsagePurpose::KeyCertSign];
        let ca_cert = ca.self_signed(&ca_key).unwrap();
        let issuer = Issuer::new(ca, ca_key);
        let mut leaf = CertificateParams::new(vec!["client.test".to_owned()]).unwrap();
        leaf.extended_key_usages = usages;
        let leaf = leaf
            .signed_by(&KeyPair::generate().unwrap(), &issuer)
            .unwrap();
        let mut roots = RootCertStore::empty();
        roots.add(ca_cert.der().clone()).unwrap();
        let leaf: CertificateDer<'static> = leaf.der().clone();
        client_verifier(roots, crate::tls::provider())
            .unwrap()
            .verify_client_cert(&leaf, &[], UnixTime::now())
            .map(|_| ())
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
}
