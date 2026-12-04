// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

//! Outbound TLS provider for the sandbox agent: AWS-LC, TLS 1.3 cipher suites only,
//! with hybrid `X25519MLKEM768` preferred ahead of P-384 and legacy curves.

use std::sync::Arc;

/// Returns the agent's TLS 1.3-only AWS-LC crypto provider with hybrid
/// `X25519MLKEM768` preferred first.
pub fn provider() -> Arc<rustls::crypto::CryptoProvider> {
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

/// Installs [`provider`] as the process-wide rustls default.
pub fn install_default() {
    let _ = (*provider()).clone().install_default();
}

#[cfg(test)]
mod tests {
    use super::provider;
    use rustls::NamedGroup;

    #[test]
    fn agent_provider_is_tls13_only_and_prefers_x25519mlkem768() {
        let p = provider();
        assert!(!p.cipher_suites.is_empty());
        assert!(
            p.cipher_suites
                .iter()
                .all(|suite| suite.version() == &rustls::version::TLS13)
        );
        assert_eq!(p.kx_groups[0].name(), NamedGroup::X25519MLKEM768);
        assert_eq!(p.kx_groups[1].name(), NamedGroup::secp384r1);
    }
}
