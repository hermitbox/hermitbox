// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

//! `hermitboxd dev-certs`: a throwaway CA and certificates for trying hermitboxd locally and
//! for tests. Production would issue these from the control plane's own CA (the control plane holds the
//! client key; each host holds only its server key and the CA certificate) with short lifetimes
//! and rotation. See README, "Security model".

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::net::IpAddr;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

use ml_dsa::pkcs8::DecodePrivateKey;
use ml_dsa::{Keypair as _, MlDsa65, Signer as _, SigningKey as MlDsaSigningKey};
use rcgen::{
    BasicConstraints, CertificateParams, DistinguishedName, DnType, ExtendedKeyUsagePurpose, IsCa,
    Issuer, KeyPair, KeyUsagePurpose, PublicKeyData, SanType, SignatureAlgorithm, SigningKey,
};
use rustls_pki_types::PrivateKeyDer;
use rustls_pki_types::pem::PemObject;
use time::{Duration, OffsetDateTime};

pub struct DevCerts {
    pub ca_cert: PathBuf,
    pub node_cert: PathBuf,
    pub node_key: PathBuf,
    pub client_cert: PathBuf,
    pub client_key: PathBuf,
}

fn write(path: &Path, contents: &str, mode: u32) -> std::io::Result<()> {
    let mut file = OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .mode(mode)
        .open(path)?;
    file.write_all(contents.as_bytes())
}

/// Fleet CA, node, client and dev-certs key and signature algorithm: ML-DSA-65 (FIPS 204).
pub const FLEET_KEY_ALGORITHM: &SignatureAlgorithm = &rcgen::PKCS_ML_DSA_65;

/// NIST FIPS 204 `id-ml-dsa-65` object identifier (RFC 9881).
const ML_DSA_65_OID: &str = "2.16.840.1.101.3.4.3.18";

/// Checks that a DER-encoded certificate is a CA certificate using ML-DSA-65.
pub fn validate_fleet_ca_cert(der: &[u8]) -> Result<(), String> {
    let (_, cert) = x509_parser::parse_x509_certificate(der)
        .map_err(|e| format!("parsing CA certificate: {e}"))?;
    let sig_oid = cert.signature_algorithm.algorithm.to_id_string();
    if sig_oid != ML_DSA_65_OID {
        return Err(format!(
            "CA signature algorithm is {sig_oid}, expected ML-DSA-65 ({ML_DSA_65_OID})"
        ));
    }
    let pk_oid = cert.public_key().algorithm.algorithm.to_id_string();
    if pk_oid != ML_DSA_65_OID {
        return Err(format!(
            "CA public key algorithm is {pk_oid}, expected ML-DSA-65 ({ML_DSA_65_OID})"
        ));
    }
    match cert.basic_constraints() {
        Ok(Some(bc)) if bc.value.ca => Ok(()),
        Ok(_) => Err("certificate does not state BasicConstraints CA:TRUE".into()),
        Err(e) => Err(format!("invalid BasicConstraints extension: {e}")),
    }
}

/// An ML-DSA-65 private key that round-trips through RFC 9881 PKCS#8 PEM and signs CSRs.
///
/// `rcgen 0.14` generates ML-DSA-65 keys but omits ML-DSA from `KeyPair::from_pem`, so reloading a
/// persisted enrollment key parses PKCS#8 with `ml-dsa` and refuses any other algorithm.
pub struct FleetKey {
    signing: MlDsaSigningKey<MlDsa65>,
    public_key: Vec<u8>,
    pem: String,
}

impl FleetKey {
    pub fn generate() -> Result<Self, String> {
        let key = KeyPair::generate_for(FLEET_KEY_ALGORITHM).map_err(|e| e.to_string())?;
        Self::from_pem(&key.serialize_pem())
    }

    pub fn from_pem(pem: &str) -> Result<Self, String> {
        let der = PrivateKeyDer::from_pem_slice(pem.as_bytes())
            .map_err(|e| format!("not a PEM private key: {e}"))?;
        let PrivateKeyDer::Pkcs8(pkcs8) = der else {
            return Err("key is not ML-DSA-65 PKCS#8".into());
        };
        let signing = MlDsaSigningKey::<MlDsa65>::from_pkcs8_der(pkcs8.secret_pkcs8_der())
            .map_err(|e| format!("key is not ML-DSA-65: {e}"))?;
        let public_key = signing.verifying_key().encode().to_vec();
        Ok(Self {
            signing,
            public_key,
            pem: pem.to_owned(),
        })
    }

    pub fn serialize_pem(&self) -> &str {
        &self.pem
    }

    pub fn public_key_raw(&self) -> &[u8] {
        &self.public_key
    }
}

impl PublicKeyData for FleetKey {
    fn der_bytes(&self) -> &[u8] {
        &self.public_key
    }

    fn algorithm(&self) -> &'static SignatureAlgorithm {
        FLEET_KEY_ALGORITHM
    }
}

impl SigningKey for FleetKey {
    fn sign(&self, msg: &[u8]) -> Result<Vec<u8>, rcgen::Error> {
        Ok(self.signing.sign(msg).encode().to_vec())
    }
}

/// How far before now a certificate is valid from, so a peer whose clock runs a little behind
/// accepts it.
const BACKDATE: Duration = Duration::minutes(5);
/// How long a certificate made here stays valid.
const VALIDITY: Duration = Duration::days(30);

pub struct Authority {
    issuer: Issuer<'static, KeyPair>,
    pub pem: String,
}

pub fn authority(name: &str) -> anyhow::Result<Authority> {
    let key = KeyPair::generate_for(FLEET_KEY_ALGORITHM)?;
    let mut params = CertificateParams::new(Vec::<String>::new())?;
    params.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
    params.key_usages = vec![
        KeyUsagePurpose::KeyCertSign,
        KeyUsagePurpose::CrlSign,
        KeyUsagePurpose::DigitalSignature,
    ];
    let mut dn = DistinguishedName::new();
    dn.push(DnType::CommonName, name);
    params.distinguished_name = dn;
    params.not_before = OffsetDateTime::now_utc() - BACKDATE;
    params.not_after = OffsetDateTime::now_utc() + VALIDITY;
    let cert = params.self_signed(&key)?;
    Ok(Authority {
        pem: cert.pem(),
        issuer: Issuer::new(params, key),
    })
}

/// What a leaf certificate authenticates.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    /// A node (serverAuth).
    Server,
    /// A client (clientAuth).
    Client,
}

/// A leaf certificate for `role`.
pub fn leaf(
    ca: &Authority,
    dns: &[String],
    ips: &[IpAddr],
    role: Role,
) -> anyhow::Result<(String, String)> {
    let key = KeyPair::generate_for(FLEET_KEY_ALGORITHM)?;
    let mut params = CertificateParams::new(dns.to_vec())?;
    for ip in ips {
        params.subject_alt_names.push(SanType::IpAddress(*ip));
    }
    params.extended_key_usages = vec![match role {
        Role::Server => ExtendedKeyUsagePurpose::ServerAuth,
        Role::Client => ExtendedKeyUsagePurpose::ClientAuth,
    }];
    params.key_usages = vec![KeyUsagePurpose::DigitalSignature];
    let mut dn = DistinguishedName::new();
    dn.push(
        DnType::CommonName,
        dns.first().cloned().unwrap_or_else(|| "blockly".into()),
    );
    params.distinguished_name = dn;
    params.not_before = OffsetDateTime::now_utc() - BACKDATE;
    params.not_after = OffsetDateTime::now_utc() + VALIDITY;
    let cert = params.signed_by(&key, &ca.issuer)?;
    Ok((cert.pem(), key.serialize_pem()))
}

/// Writes the CA certificate (never its key), a node certificate, the allowed client's
/// certificate, and one `client-<name>` pair per extra name: identities from the same CA that the
/// node should refuse, for testing exactly that.
pub fn generate(
    out: &Path,
    node_dns: &[String],
    node_ips: &[IpAddr],
    client: &str,
    extra_clients: &[String],
) -> anyhow::Result<DevCerts> {
    fs::create_dir_all(out)?;
    let ca = authority("Blockly fleet dev CA (throwaway)")?;
    for name in extra_clients {
        let (cert, key) = leaf(&ca, std::slice::from_ref(name), &[], Role::Client)?;
        write(&out.join(format!("client-{name}.pem")), &cert, 0o644)?;
        write(&out.join(format!("client-{name}.key")), &key, 0o600)?;
    }
    let (node_cert, node_key) = leaf(&ca, node_dns, node_ips, Role::Server)?;
    let (client_cert, client_key) = leaf(&ca, &[client.to_owned()], &[], Role::Client)?;
    let paths = DevCerts {
        ca_cert: out.join("ca.pem"),
        node_cert: out.join("node.pem"),
        node_key: out.join("node.key"),
        client_cert: out.join("client.pem"),
        client_key: out.join("client.key"),
    };
    write(&paths.ca_cert, &ca.pem, 0o644)?;
    write(&paths.node_cert, &node_cert, 0o644)?;
    write(&paths.node_key, &node_key, 0o600)?;
    write(&paths.client_cert, &client_cert, 0o644)?;
    write(&paths.client_key, &client_key, 0o600)?;
    Ok(paths)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fleet_key_round_trips_ml_dsa_65_and_refuses_other_algorithms() {
        let generated = FleetKey::generate().expect("generate ML-DSA-65 fleet key");
        let reloaded = FleetKey::from_pem(generated.serialize_pem()).expect("reload ML-DSA-65 key");
        assert_eq!(reloaded.public_key_raw(), generated.public_key_raw());
        let csr = CertificateParams::new(Vec::<String>::new())
            .unwrap()
            .serialize_request(&reloaded)
            .expect("sign ML-DSA-65 CSR");
        assert!(csr.pem().unwrap().contains("BEGIN CERTIFICATE REQUEST"));

        for alg in [
            &rcgen::PKCS_ECDSA_P256_SHA256,
            &rcgen::PKCS_ECDSA_P384_SHA384,
            &rcgen::PKCS_ED25519,
            &rcgen::PKCS_ML_DSA_44,
            &rcgen::PKCS_ML_DSA_87,
        ] {
            let other = KeyPair::generate_for(alg).unwrap();
            assert!(
                FleetKey::from_pem(&other.serialize_pem()).is_err(),
                "FleetKey::from_pem must refuse {alg:?}"
            );
        }
    }
}
