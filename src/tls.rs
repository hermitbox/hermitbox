// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

//! Certificates and keys, read from their PEM files, and the crypto provider every TLS setting is
//! built on: the API's server side (`api::tls`), the node's calls out (`http_client`), enrollment,
//! `hermitboxd join` and doctor.

use std::fs;
use std::path::Path;
use std::sync::Arc;

use rustls_pki_types::pem::PemObject;
use rustls_pki_types::{CertificateDer, PrivateKeyDer};

#[derive(Debug, thiserror::Error)]
pub enum TlsSetupError {
    #[error("{path}: {problem}")]
    File { path: String, problem: String },
    #[error("TLS configuration: {0}")]
    Rustls(String),
}

fn file_err(path: &Path, problem: impl ToString) -> TlsSetupError {
    TlsSetupError::File {
        path: path.display().to_string(),
        problem: problem.to_string(),
    }
}

pub(crate) fn load_certs(path: &Path) -> Result<Vec<CertificateDer<'static>>, TlsSetupError> {
    let certs: Vec<_> = CertificateDer::pem_file_iter(path)
        .map_err(|e| file_err(path, e))?
        .collect::<Result<_, _>>()
        .map_err(|e| file_err(path, e))?;
    if certs.is_empty() {
        return Err(file_err(path, "holds no certificate"));
    }
    Ok(certs)
}

pub(crate) fn load_key(path: &Path) -> Result<PrivateKeyDer<'static>, TlsSetupError> {
    use std::os::unix::fs::PermissionsExt;
    let mode = fs::metadata(path)
        .map_err(|e| file_err(path, e))?
        .permissions()
        .mode();
    if mode & 0o077 != 0 {
        return Err(file_err(
            path,
            format!(
                "is readable by others (mode {:o}); chmod 600 it",
                mode & 0o777
            ),
        ));
    }
    PrivateKeyDer::from_pem_file(path).map_err(|e| file_err(path, e))
}

/// Fleet and node TLS provider: AWS-LC, TLS 1.3 cipher suites only, and hybrid
/// `X25519MLKEM768` as the sole key-exchange group so classical-only handshakes
/// are refused on both ends.
pub fn provider() -> Arc<rustls::crypto::CryptoProvider> {
    let mut provider = rustls::crypto::aws_lc_rs::default_provider();
    provider
        .cipher_suites
        .retain(|suite| suite.version() == &rustls::version::TLS13);
    provider.kx_groups = vec![rustls::crypto::aws_lc_rs::kx_group::X25519MLKEM768];
    Arc::new(provider)
}

/// Outbound HTTPS provider for third-party endpoints (object stores, registries,
/// collectors): AWS-LC, TLS 1.3 cipher suites only, with hybrid `X25519MLKEM768`
/// first, then P-384, and legacy curves last only for third-party servers that
/// do not negotiate ML-KEM or P-384 yet.
pub fn outbound_provider() -> Arc<rustls::crypto::CryptoProvider> {
    use rustls::crypto::aws_lc_rs::kx_group;
    let mut provider = rustls::crypto::aws_lc_rs::default_provider();
    provider
        .cipher_suites
        .retain(|suite| suite.version() == &rustls::version::TLS13);
    provider.kx_groups = vec![
        kx_group::X25519MLKEM768,
        kx_group::SECP384R1,
        kx_group::X25519,
        kx_group::SECP256R1,
    ];
    Arc::new(provider)
}

/// Installs [`outbound_provider`] as the process-wide rustls default for crates
/// that build their own client configs (reqwest, OTLP, oci-client).
pub fn install_outbound_provider() {
    let _ = (*outbound_provider()).clone().install_default();
}

#[cfg(test)]
mod tests {
    use super::{outbound_provider, provider};
    use rustls::NamedGroup;

    #[test]
    fn fleet_provider_offers_only_tls13_and_x25519mlkem768() {
        let fleet = provider();
        assert!(!fleet.cipher_suites.is_empty());
        assert!(
            fleet
                .cipher_suites
                .iter()
                .all(|suite| suite.version() == &rustls::version::TLS13)
        );
        let groups: Vec<_> = fleet.kx_groups.iter().map(|g| g.name()).collect();
        assert_eq!(groups, vec![NamedGroup::X25519MLKEM768]);
    }

    #[test]
    fn outbound_provider_offers_only_tls13_and_prefers_x25519mlkem768_then_p384() {
        let out = outbound_provider();
        assert!(!out.cipher_suites.is_empty());
        assert!(
            out.cipher_suites
                .iter()
                .all(|suite| suite.version() == &rustls::version::TLS13)
        );
        let groups: Vec<_> = out.kx_groups.iter().map(|g| g.name()).collect();
        assert_eq!(
            groups,
            vec![
                NamedGroup::X25519MLKEM768,
                NamedGroup::secp384r1,
                NamedGroup::X25519,
                NamedGroup::secp256r1,
            ]
        );
    }
}
