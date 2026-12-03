// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

//! The node signs sandbox capabilities; agents and edges verify with the public key alone.
//! Signing material has no Debug representation and is never part of a protocol response.

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use ml_dsa::{
    Keypair, MlDsa65, Signature, Verifier, VerifyingKey,
    pkcs8::{
        SubjectPublicKeyInfoRef,
        der::Decode,
        spki::{AssociatedAlgorithmIdentifier, EncodePublicKey},
    },
    signature::Signer,
};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};

pub const TOKEN_PREFIX: &str = "pa1";
pub const TOKEN_LIFETIME_SECONDS: i64 = 5 * 60;
pub const TOKEN_CLOCK_SKEW_SECONDS: i64 = 30;
pub const MAX_TOKEN_BYTES: usize = 8192;
pub const FILE_TOKEN_LIFETIME_SECONDS: i64 = 60;
const SEED_BYTES: usize = 32;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum Scope {
    Sandbox,
    Routes,
    File,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct Claims {
    pub sandbox: String,
    pub epoch: u64,
    pub issued_at: i64,
    pub expires_at: i64,
    pub scope: Scope,
    pub max_ports: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_exec_seconds: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file: Option<FileAccess>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct FileAccess {
    pub path: String,
    pub method: FileMethod,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "UPPERCASE")]
pub enum FileMethod {
    Get,
    Put,
}

impl Claims {
    pub fn allows_file(&self, endpoint: &str, method: &str, path: Option<&str>) -> bool {
        self.scope == Scope::File
            && endpoint == "/_hermitbox/files/content"
            && self.file.as_ref().is_some_and(|file| {
                path == Some(file.path.as_str())
                    && matches!(
                        (&file.method, method),
                        (FileMethod::Get, "GET") | (FileMethod::Put, "PUT")
                    )
            })
    }
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum AuthError {
    #[error("Invalid sandbox token")]
    Invalid,
    #[error("Sandbox token expired")]
    Expired,
    #[error("Sandbox token has another scope")]
    Scope,
}

pub struct SigningKey(Box<ml_dsa::SigningKey<MlDsa65>>);

impl SigningKey {
    /// The second value goes straight into the container's private bootstrap environment.
    pub fn generate() -> Result<(Self, String), AuthError> {
        let mut seed = [0u8; SEED_BYTES];
        SystemRandom::new()
            .fill(&mut seed)
            .map_err(|_| AuthError::Invalid)?;
        Ok((Self::from_bytes(&seed)?, URL_SAFE_NO_PAD.encode(seed)))
    }

    fn from_bytes(bytes: &[u8]) -> Result<Self, AuthError> {
        let seed: [u8; SEED_BYTES] = bytes.try_into().map_err(|_| AuthError::Invalid)?;
        Ok(Self(Box::new(ml_dsa::SigningKey::<MlDsa65>::from_seed(
            &seed.into(),
        ))))
    }

    pub fn from_encoded(encoded: &str) -> Result<Self, AuthError> {
        let bytes = URL_SAFE_NO_PAD
            .decode(encoded)
            .map_err(|_| AuthError::Invalid)?;
        Self::from_bytes(&bytes)
    }

    pub fn public_key(&self) -> String {
        let spki = self
            .0
            .verifying_key()
            .to_public_key_der()
            .expect("ML-DSA-65 public key encodes as SubjectPublicKeyInfo");
        URL_SAFE_NO_PAD.encode(spki.as_bytes())
    }

    #[cfg(feature = "server")]
    pub(crate) fn sign_bytes(&self, bytes: &[u8]) -> String {
        URL_SAFE_NO_PAD.encode(self.0.sign(bytes).encode())
    }

    pub fn sign(&self, claims: &Claims) -> Result<String, AuthError> {
        let payload =
            URL_SAFE_NO_PAD.encode(serde_json::to_vec(claims).map_err(|_| AuthError::Invalid)?);
        let signed = format!("{TOKEN_PREFIX}.{payload}");
        let token = format!(
            "{signed}.{}",
            URL_SAFE_NO_PAD.encode(self.0.sign(signed.as_bytes()).encode())
        );
        if token.len() > MAX_TOKEN_BYTES {
            return Err(AuthError::Invalid);
        }
        Ok(token)
    }
}

pub(crate) fn verify_bytes(
    key: &str,
    bytes: &[u8],
    encoded_signature: &str,
) -> Result<(), AuthError> {
    let spki = URL_SAFE_NO_PAD
        .decode(key)
        .map_err(|_| AuthError::Invalid)?;
    let info = SubjectPublicKeyInfoRef::from_der(&spki).map_err(|_| AuthError::Invalid)?;
    if info.algorithm.oid != MlDsa65::ALGORITHM_IDENTIFIER.oid {
        return Err(AuthError::Invalid);
    }
    let verifying = VerifyingKey::<MlDsa65>::try_from(info).map_err(|_| AuthError::Invalid)?;
    let raw_signature = URL_SAFE_NO_PAD
        .decode(encoded_signature)
        .map_err(|_| AuthError::Invalid)?;
    let signature =
        Signature::<MlDsa65>::try_from(raw_signature.as_slice()).map_err(|_| AuthError::Invalid)?;
    verifying
        .verify(bytes, &signature)
        .map_err(|_| AuthError::Invalid)
}

pub fn verify(
    token: &str,
    key: &str,
    sandbox: &str,
    epoch: u64,
    now: i64,
) -> Result<Claims, AuthError> {
    if token.len() > MAX_TOKEN_BYTES {
        return Err(AuthError::Invalid);
    }
    let (signed, encoded_signature) = token.rsplit_once('.').ok_or(AuthError::Invalid)?;
    let (prefix, payload) = signed.split_once('.').ok_or(AuthError::Invalid)?;
    if prefix != TOKEN_PREFIX {
        return Err(AuthError::Invalid);
    }
    verify_bytes(key, signed.as_bytes(), encoded_signature)?;
    let bytes = URL_SAFE_NO_PAD
        .decode(payload)
        .map_err(|_| AuthError::Invalid)?;
    let claims: Claims = serde_json::from_slice(&bytes).map_err(|_| AuthError::Invalid)?;
    if claims.sandbox != sandbox || claims.epoch != epoch {
        return Err(AuthError::Scope);
    }
    if claims.expires_at <= now {
        return Err(AuthError::Expired);
    }
    if claims.issued_at > now.saturating_add(TOKEN_CLOCK_SKEW_SECONDS)
        || claims.expires_at <= claims.issued_at
        || claims.expires_at.saturating_sub(claims.issued_at)
            > if claims.scope == Scope::File {
                FILE_TOKEN_LIFETIME_SECONDS
            } else {
                TOKEN_LIFETIME_SECONDS
            }
    {
        return Err(AuthError::Invalid);
    }
    Ok(claims)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::signature::{Ed25519KeyPair, KeyPair};

    fn claims() -> Claims {
        Claims {
            sandbox: "sandbox-a".into(),
            epoch: 7,
            issued_at: 1000,
            expires_at: 1300,
            scope: Scope::Sandbox,
            max_ports: 3,
            max_exec_seconds: Some(30),
            file: None,
        }
    }

    #[test]
    fn a_token_is_bound_to_key_sandbox_epoch_and_expiry() {
        let (_, encoded) = SigningKey::generate().unwrap();
        let key = SigningKey::from_encoded(&encoded).unwrap();
        let token = key.sign(&claims()).unwrap();
        assert_eq!(
            verify(&token, &key.public_key(), "sandbox-a", 7, 1100).unwrap(),
            claims()
        );
        assert_eq!(
            verify(&token, &key.public_key(), "sandbox-b", 7, 1100),
            Err(AuthError::Scope)
        );
        assert_eq!(
            verify(&token, &key.public_key(), "sandbox-a", 8, 1100),
            Err(AuthError::Scope)
        );
        assert_eq!(
            verify(&token, &key.public_key(), "sandbox-a", 7, 1300),
            Err(AuthError::Expired)
        );
        let (other, _) = SigningKey::generate().unwrap();
        assert_eq!(
            verify(&token, &other.public_key(), "sandbox-a", 7, 1100),
            Err(AuthError::Invalid)
        );
        assert_ne!(encoded, key.public_key());
    }

    #[test]
    fn signed_claims_cannot_gain_an_unbounded_or_future_lifetime() {
        let (key, _) = SigningKey::generate().unwrap();
        for (issued_at, expires_at) in [(1000, 1301), (1100, 1400), (1000, 1000)] {
            let claims = Claims {
                issued_at,
                expires_at,
                ..claims()
            };
            let token = key.sign(&claims).unwrap();
            assert!(verify(&token, &key.public_key(), "sandbox-a", 7, 1000).is_err());
        }
    }

    #[test]
    fn malformed_and_oversized_tokens_are_refused() {
        let (key, _) = SigningKey::generate().unwrap();
        for token in [
            "",
            "pa1.a",
            "pa1.a.a",
            "pa2.a.a",
            &"a".repeat(MAX_TOKEN_BYTES + 1),
        ] {
            assert_eq!(
                verify(token, &key.public_key(), "sandbox-a", 7, 1000),
                Err(AuthError::Invalid)
            );
        }
        assert!(
            key.sign(&Claims {
                sandbox: "a".repeat(MAX_TOKEN_BYTES),
                ..claims()
            })
            .is_err()
        );
    }

    #[test]
    fn classical_and_other_ml_dsa_keys_and_tokens_are_refused() {
        use ml_dsa::{MlDsa44, MlDsa87};
        use ring::signature::{ECDSA_P256_SHA256_ASN1_SIGNING, EcdsaKeyPair};

        let rng = SystemRandom::new();
        let payload = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims()).unwrap());
        let signed = format!("{TOKEN_PREFIX}.{payload}");

        // Ed25519 PKCS#8 private key, raw 32-byte public key and RFC 8410 SPKI DER are refused.
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
        assert!(SigningKey::from_encoded(&URL_SAFE_NO_PAD.encode(pkcs8.as_ref())).is_err());
        let ed = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
        let ed_token = format!(
            "{signed}.{}",
            URL_SAFE_NO_PAD.encode(ed.sign(signed.as_bytes()).as_ref())
        );
        let raw_pub = URL_SAFE_NO_PAD.encode(ed.public_key().as_ref());
        assert_eq!(
            verify(&ed_token, &raw_pub, "sandbox-a", 7, 1100),
            Err(AuthError::Invalid)
        );
        let mut ed_spki = vec![
            0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
        ];
        ed_spki.extend_from_slice(ed.public_key().as_ref());
        assert_eq!(
            verify(
                &ed_token,
                &URL_SAFE_NO_PAD.encode(&ed_spki),
                "sandbox-a",
                7,
                1100
            ),
            Err(AuthError::Invalid)
        );

        // ECDSA P-256 PKCS#8 private key and RFC 5480 SPKI DER are refused.
        let p256_pkcs8 =
            EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &rng).unwrap();
        assert!(SigningKey::from_encoded(&URL_SAFE_NO_PAD.encode(p256_pkcs8.as_ref())).is_err());
        let p256 =
            EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, p256_pkcs8.as_ref(), &rng)
                .unwrap();
        let p256_sig = p256.sign(&rng, signed.as_bytes()).unwrap();
        let p256_token = format!("{signed}.{}", URL_SAFE_NO_PAD.encode(p256_sig.as_ref()));
        let mut p256_spki = vec![
            0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06,
            0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
        ];
        p256_spki.extend_from_slice(p256.public_key().as_ref());
        assert_eq!(
            verify(
                &p256_token,
                &URL_SAFE_NO_PAD.encode(&p256_spki),
                "sandbox-a",
                7,
                1100
            ),
            Err(AuthError::Invalid)
        );

        // Non-65 ML-DSA parameter sets (ML-DSA-44 and ML-DSA-87) are refused.
        let seed = [0x11u8; SEED_BYTES];
        let k44 = ml_dsa::SigningKey::<MlDsa44>::from_seed(&seed.into());
        let pub44 = URL_SAFE_NO_PAD.encode(k44.verifying_key().to_public_key_der().unwrap());
        let tok44 = format!(
            "{signed}.{}",
            URL_SAFE_NO_PAD.encode(k44.sign(signed.as_bytes()).encode())
        );
        assert_eq!(
            verify(&tok44, &pub44, "sandbox-a", 7, 1100),
            Err(AuthError::Invalid)
        );

        let k87 = ml_dsa::SigningKey::<MlDsa87>::from_seed(&seed.into());
        let pub87 = URL_SAFE_NO_PAD.encode(k87.verifying_key().to_public_key_der().unwrap());
        let tok87 = format!(
            "{signed}.{}",
            URL_SAFE_NO_PAD.encode(k87.sign(signed.as_bytes()).encode())
        );
        assert_eq!(
            verify(&tok87, &pub87, "sandbox-a", 7, 1100),
            Err(AuthError::Invalid)
        );
    }
}
