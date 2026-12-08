// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

//! Whether a node trusts an upgrade offer: only for a hermitboxd release, and never an older one.
//!
//! Every release is signed: release.yml signs its version and its binary's sha256 with an ML-DSA-65
//! (FIPS 204) key only that workflow holds, and publishes the signature as `hermitboxd.sig`, among the
//! release's files and beside the binary in the image. A control plane passes it on in its offer
//! but can't make one, so neither it nor its fleet CA can have hosts run a hermitboxd of their own.
//! A node also never goes back to an older hermitboxd, so an old release, signed in its day, can't be
//! offered to undo a fix. The checks run before anything is downloaded, so a binary that fails
//! them is never run, not even for its `--version`.
//!
//! What is signed is three lines, as release.yml writes them:
//!
//! ```text
//! hermitboxd release
//! <version>
//! <sha256, lowercase hex>
//! ```
//!
//! The keys are the PEM blocks in `deploy/release-keys.pem`, compiled in: the release key, which
//! release.yml signs with, and a recovery key, which signs only the release that replaces a release
//! key that is lost or leaks. A new key is added there a release before release.yml signs with it,
//! and the old one goes a release after. Every key is ML-DSA-65, so no signature a node takes can
//! be forged by a quantum computer, and a key of any other algorithm is refused by name.

use std::collections::HashSet;

use ml_dsa::pkcs8::der::Decode;
use ml_dsa::pkcs8::der::oid::db::DB;
use ml_dsa::pkcs8::spki::AssociatedAlgorithmIdentifier;
use ml_dsa::pkcs8::{SubjectPublicKeyInfoRef, spki};
use ml_dsa::{MlDsa65, Signature, Verifier, VerifyingKey};
use rustls_pki_types::SubjectPublicKeyInfoDer;
use rustls_pki_types::pem::PemObject;
use sha2::{Digest, Sha256};

use crate::protocol::wire::UpgradeOffer;

/// The public keys a release may be signed by, as `openssl pkey -pubout` and Bun's
/// `KeyObject.export({ type: 'spki', format: 'pem' })` write them.
const RELEASE_KEYS: &str = include_str!("../../deploy/release-keys.pem");
const RELEASE_KEY_ALGORITHM: &str = "ml-dsa-65";
const PEM_BEGIN: &str = "-----BEGIN PUBLIC KEY-----";
const PEM_END: &str = "-----END PUBLIC KEY-----";

/// Role declared for a release key in `deploy/release-keys.pem`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ReleaseKeyRole {
    Active,
    Recovery,
}

impl ReleaseKeyRole {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Recovery => "recovery",
        }
    }
}

/// One parsed release verifying key with its ID and role.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ReleaseKey {
    pub(crate) id: String,
    pub(crate) role: ReleaseKeyRole,
    pub(crate) key: VerifyingKey<MlDsa65>,
}

/// The keys a node takes a release's signature from.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ReleaseKeys(Vec<ReleaseKey>);

fn parse_preamble(preamble: &str, spki: &[u8]) -> Result<(String, ReleaseKeyRole), String> {
    let mut id: Option<String> = None;
    let mut role: Option<ReleaseKeyRole> = None;
    for raw in preamble.lines() {
        let line = raw.trim();
        if let Some(value) = line.strip_prefix("id:") {
            if id.is_some() {
                return Err("release key block repeats id header".into());
            }
            let value = value.trim();
            if value.is_empty() {
                return Err("release key id header cannot be empty".into());
            }
            id = Some(value.to_owned());
        } else if let Some(value) = line.strip_prefix("role:") {
            if role.is_some() {
                return Err("release key block repeats role header".into());
            }
            let parsed = match value.trim() {
                "active" => ReleaseKeyRole::Active,
                "recovery" => ReleaseKeyRole::Recovery,
                other => return Err(format!("invalid release key role '{other}'")),
            };
            role = Some(parsed);
        }
    }
    let id = id.unwrap_or_else(|| {
        let digest = hex::encode(Sha256::digest(spki));
        digest[..16].to_owned()
    });
    Ok((id, role.unwrap_or(ReleaseKeyRole::Active)))
}

impl ReleaseKeys {
    /// The release keys compiled in; none, so that no upgrade is taken, if the file holds none
    /// (`the_release_keys_are_ml_dsa_65_keys` keeps that from being released). A debug build also
    /// takes the PEM file HERMITBOXD_TEST_RELEASE_KEY names, so an end-to-end test can sign the
    /// hermitboxd it serves; a release build never does.
    pub(crate) fn ours() -> Self {
        let keys = Self::from_pem(RELEASE_KEYS.as_bytes()).unwrap_or_else(|e| {
            tracing::error!(error = %e, "deploy/release-keys.pem holds no release key, so no upgrade is taken");
            Self(Vec::new())
        });
        #[cfg(debug_assertions)]
        let mut keys = keys;
        #[cfg(debug_assertions)]
        if let Some(path) =
            std::env::var_os("HERMITBOXD_TEST_RELEASE_KEY").filter(|p| !p.is_empty())
        {
            let path = std::path::PathBuf::from(path);
            match std::fs::read(&path)
                .map_err(|e| e.to_string())
                .and_then(|pem| Self::from_pem(&pem))
            {
                Ok(test) => {
                    let existing: HashSet<String> =
                        keys.0.iter().map(|entry| entry.id.clone()).collect();
                    for mut entry in test.0 {
                        if existing.contains(&entry.id) {
                            entry.id = format!("test-{}", entry.id);
                        }
                        keys.0.push(entry);
                    }
                }
                Err(e) => {
                    tracing::warn!(error = %e, path = %path.display(), "HERMITBOXD_TEST_RELEASE_KEY taken as no key")
                }
            }
        }
        keys
    }

    /// Every PUBLIC KEY in `pem`, each of which must be an ML-DSA-65 one.
    pub(crate) fn from_pem(pem: &[u8]) -> Result<Self, String> {
        let text = std::str::from_utf8(pem).map_err(|e| format!("not UTF-8 PEM: {e}"))?;
        let mut keys = Vec::new();
        let mut seen_ids = HashSet::new();
        let mut cursor = 0usize;
        while let Some(rel_start) = text[cursor..].find(PEM_BEGIN) {
            let start = cursor + rel_start;
            let preamble = &text[cursor..start];
            let Some(rel_end) = text[start..].find(PEM_END) else {
                return Err("unterminated PUBLIC KEY block".into());
            };
            let end = start + rel_end + PEM_END.len();
            cursor = end;
            let block = &text[start..end];
            let mut parsed = SubjectPublicKeyInfoDer::pem_slice_iter(block.as_bytes());
            let spki = parsed
                .next()
                .ok_or_else(|| "no PUBLIC KEY".to_owned())?
                .map_err(|e| format!("not a PEM PUBLIC KEY: {e}"))?;
            let key = ml_dsa_65(&spki)?;
            let (id, role) = parse_preamble(preamble, spki.as_ref())?;
            if !seen_ids.insert(id.clone()) {
                return Err(format!("duplicate release key id '{id}'"));
            }
            keys.push(ReleaseKey { id, role, key });
        }
        if keys.is_empty() {
            return Err("no PUBLIC KEY".into());
        }
        Ok(Self(keys))
    }

    /// Returns the trusted release key whose signature verifies `statement`.
    pub(crate) fn verify_signed(
        &self,
        statement: &str,
        signature: &str,
        expected_id: Option<&str>,
        expected_role: Option<&str>,
    ) -> Option<&ReleaseKey> {
        let signature = hex::decode(signature).ok()?;
        let signature = Signature::<MlDsa65>::try_from(signature.as_slice()).ok()?;
        self.0.iter().find(|entry| {
            expected_id.is_none_or(|id| entry.id == id)
                && expected_role.is_none_or(|role| entry.role.as_str() == role)
                && entry.key.verify(statement.as_bytes(), &signature).is_ok()
        })
    }
}

/// The ML-DSA-65 key `spki` holds, or why it holds none: a key of another algorithm is named, as
/// const-oid's registry names its object identifier.
fn ml_dsa_65(spki: &[u8]) -> Result<VerifyingKey<MlDsa65>, String> {
    let info = SubjectPublicKeyInfoRef::from_der(spki)
        .map_err(|e| format!("not a SubjectPublicKeyInfo: {e}"))?;
    let wanted = MlDsa65::ALGORITHM_IDENTIFIER.oid;
    let oid = info.algorithm.oid;
    if oid != wanted {
        let name = DB
            .by_oid(&oid)
            .map_or_else(|| oid.to_string(), str::to_owned);
        let ml_dsa_65 = DB.by_oid(&wanted).unwrap_or("ML-DSA-65");
        return Err(format!("a PUBLIC KEY of {name}, not {ml_dsa_65}"));
    }
    VerifyingKey::try_from(info)
        .map_err(|e: spki::Error| format!("not an ML-DSA-65 PUBLIC KEY: {e}"))
}

/// What a release's signature signs (module docs). None for a version or a sha256 that could be
/// read as another pair: a version is one word, a sha256 is 64 hex digits.
pub(crate) fn statement(version: &str, sha256: &str) -> Option<String> {
    let word = !version.is_empty() && !version.chars().any(|c| c.is_whitespace() || c.is_control());
    let digest = sha256.len() == 64 && sha256.bytes().all(|b| b.is_ascii_hexdigit());
    (word && digest).then(|| {
        format!(
            "hermitboxd release\n{version}\n{}\n",
            sha256.to_ascii_lowercase()
        )
    })
}

/// SemVer 2.0.0 (`MAJOR.MINOR.PATCH[-PRERELEASE]`, no build metadata) in precedence order.
fn parse_release_version(version: &str) -> Option<semver::Version> {
    let parsed = semver::Version::parse(version).ok()?;
    parsed.build.is_empty().then_some(parsed)
}

fn platform_matches(platform: &str) -> bool {
    match std::env::consts::ARCH {
        "x86_64" => matches!(platform, "x86_64" | "linux-x86_64" | "linux-x64"),
        "aarch64" => matches!(platform, "aarch64" | "linux-aarch64" | "linux-arm64"),
        other => platform == other || platform == format!("linux-{other}"),
    }
}

/// Whether a node that runs `from` installs `offer`: signed by one of `keys`, and not older than
/// `from`. Says why not.
pub(crate) fn check(offer: &UpgradeOffer, from: &str, keys: &ReleaseKeys) -> Result<(), String> {
    let to = &offer.version;
    let running = match (parse_release_version(to), parse_release_version(from)) {
        (Some(offered), Some(running)) if offered < running => {
            return Err(format!(
                "hermitboxd {to} is older than the {from} this node runs, and a node never goes back"
            ));
        }
        (Some(_), Some(running)) => running,
        _ => {
            return Err(format!(
                "hermitboxd {to} can't be told apart from the {from} this node runs as newer or older"
            ));
        }
    };
    if let Some(floor) = offer.min_installer_version.as_deref() {
        let Some(floor_version) = parse_release_version(floor) else {
            return Err(format!(
                "the offer of hermitboxd {to} has an invalid minInstallerVersion '{floor}'"
            ));
        };
        if running < floor_version {
            return Err(format!(
                "hermitboxd {to} requires node version {floor} or newer (running {from})"
            ));
        }
    }
    if let Some(platform) = offer.platform.as_deref()
        && !platform_matches(platform)
    {
        return Err(format!(
            "the offer of hermitboxd {to} is for platform '{platform}', not {}",
            std::env::consts::ARCH
        ));
    }
    if let Some(alg) = offer.algorithm.as_deref()
        && alg != RELEASE_KEY_ALGORITHM
    {
        return Err(format!(
            "the offer of hermitboxd {to} specifies unsupported signature algorithm '{alg}'"
        ));
    }
    if let Some(role) = offer.role.as_deref()
        && !matches!(role, "active" | "recovery")
    {
        return Err(format!(
            "the offer of hermitboxd {to} specifies invalid key role '{role}'"
        ));
    }
    let Some(signature) = offer.signature.as_deref() else {
        return Err(format!(
            "the offer of hermitboxd {to} carries no release signature, so it wasn't installed"
        ));
    };
    let Some(statement) = statement(to, &offer.sha256) else {
        return Err(format!(
            "the offer of hermitboxd {to} names no sha256, so it wasn't installed"
        ));
    };
    let Some(matched) = keys.verify_signed(
        &statement,
        signature,
        offer.key_id.as_deref(),
        offer.role.as_deref(),
    ) else {
        return Err(format!(
            "the offer's signature isn't a hermitboxd release key's for {to} with sha256 {}, so it wasn't installed",
            offer.sha256
        ));
    };
    if matched.role == ReleaseKeyRole::Recovery {
        tracing::warn!(
            key_id = %matched.id,
            version = %to,
            "upgrade offer verified by recovery release key"
        );
    }
    Ok(())
}

/// A release key of a test's own, as release.yml's `HERMITBOXD_RELEASE_KEY` is one.
#[cfg(test)]
pub(crate) type TestKey = ml_dsa::SigningKey<MlDsa65>;

/// A key of a test's own: ML-DSA's 32-byte seed, from ring's system random source.
#[cfg(test)]
pub(crate) fn test_seed<P: ml_dsa::MlDsaParams>() -> ml_dsa::SigningKey<P> {
    use ring::rand::SecureRandom;
    let mut seed = ml_dsa::Seed::default();
    ring::rand::SystemRandom::new().fill(&mut seed).unwrap();
    ml_dsa::SigningKey::from_seed(&seed)
}

/// `key`'s public half, as a PEM PUBLIC KEY block.
#[cfg(test)]
pub(crate) fn test_public_pem<P>(key: &ml_dsa::SigningKey<P>) -> String
where
    P: ml_dsa::MlDsaParams
        + AssociatedAlgorithmIdentifier<Params = ml_dsa::pkcs8::der::AnyRef<'static>>,
{
    use ml_dsa::Keypair;
    use spki::EncodePublicKey;
    key.verifying_key()
        .to_public_key_pem(spki::der::pem::LineEnding::LF)
        .unwrap()
}

/// A release key of a test's own, and the keys that take its signatures: for tests here and in
/// `upgrade.rs`.
#[cfg(test)]
pub(crate) fn test_key() -> (TestKey, ReleaseKeys) {
    let key = test_seed();
    let keys = ReleaseKeys::from_pem(test_public_pem(&key).as_bytes()).unwrap();
    (key, keys)
}

/// `key`'s signature of `version` and `sha256`, in hex, as release.yml makes one.
#[cfg(test)]
pub(crate) fn test_signature(key: &TestKey, version: &str, sha256: &str) -> String {
    use ml_dsa::{SignatureEncoding, Signer};
    hex::encode(
        key.sign(statement(version, sha256).unwrap().as_bytes())
            .to_bytes(),
    )
}

#[cfg(test)]
mod tests {
    use ml_dsa::{Keypair, MlDsa44};
    use rcgen::{KeyPair, PKCS_ECDSA_P256_SHA256, PKCS_ED25519};

    use super::*;

    fn offer(version: &str, sha256: &str, signature: Option<String>) -> UpgradeOffer {
        UpgradeOffer {
            version: version.into(),
            sha256: sha256.into(),
            signature,
            key_id: None,
            algorithm: None,
            role: None,
            platform: None,
            min_installer_version: None,
        }
    }

    #[test]
    fn the_release_keys_are_ml_dsa_65_keys() {
        let compiled = ReleaseKeys::from_pem(RELEASE_KEYS.as_bytes()).unwrap();
        assert_eq!(compiled.0.len(), 2, "the release key and the recovery key");
        assert_eq!(compiled.0[0].id, "release-2026-ml-dsa-65");
        assert_eq!(compiled.0[0].role, ReleaseKeyRole::Active);
        assert_eq!(compiled.0[1].id, "recovery-2026-ml-dsa-65");
        assert_eq!(compiled.0[1].role, ReleaseKeyRole::Recovery);
        assert!(ReleaseKeys::ours().0.starts_with(&compiled.0));
    }

    #[test]
    fn a_public_key_is_read_from_its_pem_and_any_other_algorithm_is_refused_by_name() {
        let key = test_seed::<MlDsa65>();
        let next = test_seed::<MlDsa65>();
        // A file of two, as during a change of keys, with words around them.
        let both = format!(
            "the release key\n{}and the next\n{}",
            test_public_pem(&key),
            test_public_pem(&next)
        );
        let keys = ReleaseKeys::from_pem(both.as_bytes()).unwrap();
        assert_eq!(
            keys.0.iter().map(|e| &e.key).collect::<Vec<_>>(),
            vec![&key.verifying_key(), &next.verifying_key()]
        );

        let labeled = format!(
            "id: rel-1\nrole: active\n{}id: rec-1\nrole: recovery\n{}",
            test_public_pem(&key),
            test_public_pem(&next)
        );
        let parsed = ReleaseKeys::from_pem(labeled.as_bytes()).unwrap();
        assert_eq!(parsed.0[0].id, "rel-1");
        assert_eq!(parsed.0[0].role, ReleaseKeyRole::Active);
        assert_eq!(parsed.0[1].id, "rec-1");
        assert_eq!(parsed.0[1].role, ReleaseKeyRole::Recovery);

        let refused = |pem: &str| ReleaseKeys::from_pem(pem.as_bytes()).unwrap_err();
        assert!(
            refused(&format!(
                "id: same\nrole: active\n{}id: same\nrole: recovery\n{}",
                test_public_pem(&key),
                test_public_pem(&next)
            ))
            .contains("duplicate release key id")
        );
        assert!(
            refused(&format!("id: x\nrole: standby\n{}", test_public_pem(&key))).contains("role")
        );
        let ed25519 = KeyPair::generate_for(&PKCS_ED25519)
            .unwrap()
            .public_key_pem();
        assert_eq!(
            refused(&ed25519),
            "a PUBLIC KEY of id-Ed25519, not id-ml-dsa-65"
        );
        let p256 = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256)
            .unwrap()
            .public_key_pem();
        assert_eq!(
            refused(&p256),
            "a PUBLIC KEY of id-ecPublicKey, not id-ml-dsa-65"
        );
        assert_eq!(
            refused(&test_public_pem(&test_seed::<MlDsa44>())),
            "a PUBLIC KEY of id-ml-dsa-44, not id-ml-dsa-65"
        );
        // One key of another algorithm refuses the whole file, so none of it is half taken.
        assert!(refused(&format!("{}{ed25519}", test_public_pem(&key))).contains("id-Ed25519"));
        assert!(ReleaseKeys::from_pem(b"").is_err());
    }

    #[test]
    fn an_offer_is_trusted_only_signed_for_its_version_and_sha256() {
        let (key, keys) = test_key();
        let sha = "ab".repeat(32);
        let signed = test_signature(&key, "0.3.0", &sha);
        check(&offer("0.3.0", &sha, Some(signed.clone())), "0.2.0", &keys).unwrap();
        check(
            &offer("0.3.0", &sha.to_uppercase(), Some(signed.clone())),
            "0.2.0",
            &keys,
        )
        .unwrap();

        let refused = |offered: UpgradeOffer| check(&offered, "0.2.0", &keys).unwrap_err();
        assert!(refused(offer("0.3.0", &sha, None)).contains("no release signature"));
        assert!(
            refused(offer("0.3.1", &sha, Some(signed.clone())))
                .contains("isn't a hermitboxd release key's")
        );
        assert!(refused(offer("0.3.0", &"cd".repeat(32), Some(signed.clone()))).contains("isn't"));
        assert!(refused(offer("0.3.0", &sha, Some("zz".into()))).contains("isn't"));
        let (stranger, _) = test_key();
        assert!(
            refused(offer(
                "0.3.0",
                &sha,
                Some(test_signature(&stranger, "0.3.0", &sha))
            ))
            .contains("isn't")
        );
        // Lines that would read as another statement are never signed for.
        assert!(
            refused(offer("0.3.0\nx", &sha, Some(signed.clone()))).contains("can't be told apart")
        );
        assert!(refused(offer("0.3.0", "ab", Some(signed))).contains("names no sha256"));
    }

    #[test]
    fn additive_offer_metadata_is_enforced_when_present() {
        let active = test_seed::<MlDsa65>();
        let recovery = test_seed::<MlDsa65>();
        let keys = ReleaseKeys::from_pem(
            format!(
                "id: rel-k\nrole: active\n{}id: rec-k\nrole: recovery\n{}",
                test_public_pem(&active),
                test_public_pem(&recovery)
            )
            .as_bytes(),
        )
        .unwrap();
        let sha = "ab".repeat(32);
        let sig = test_signature(&recovery, "0.4.0", &sha);
        let valid = UpgradeOffer {
            version: "0.4.0".into(),
            sha256: sha.clone(),
            signature: Some(sig.clone()),
            key_id: Some("rec-k".into()),
            algorithm: Some("ml-dsa-65".into()),
            role: Some("recovery".into()),
            platform: Some(std::env::consts::ARCH.into()),
            min_installer_version: Some("0.2.0".into()),
        };
        check(&valid, "0.3.0", &keys).unwrap();
        assert!(
            check(
                &UpgradeOffer {
                    role: Some("active".into()),
                    ..valid.clone()
                },
                "0.3.0",
                &keys
            )
            .is_err()
        );
        assert!(
            check(
                &UpgradeOffer {
                    key_id: Some("rel-k".into()),
                    ..valid.clone()
                },
                "0.3.0",
                &keys
            )
            .is_err()
        );
        assert!(
            check(
                &UpgradeOffer {
                    algorithm: Some("ed25519".into()),
                    ..valid.clone()
                },
                "0.3.0",
                &keys
            )
            .unwrap_err()
            .contains("unsupported signature algorithm")
        );
        assert!(
            check(
                &UpgradeOffer {
                    min_installer_version: Some("0.3.5".into()),
                    ..valid.clone()
                },
                "0.3.0",
                &keys
            )
            .unwrap_err()
            .contains("requires node version")
        );
        let wrong_arch = if std::env::consts::ARCH == "x86_64" {
            "aarch64"
        } else {
            "x86_64"
        };
        assert!(
            check(
                &UpgradeOffer {
                    platform: Some(wrong_arch.into()),
                    ..valid
                },
                "0.3.0",
                &keys
            )
            .unwrap_err()
            .contains("is for platform")
        );
    }

    #[test]
    fn the_previous_release_key_and_its_signature_are_refused() {
        // An Ed25519 key, whose private half was thrown away, and its `openssl pkeyutl -sign
        // -rawin` of hermitboxd 9.9.9's statement (tests/fixtures/README.md): a node takes no
        // key but an ML-DSA-65 one, and so no signature it made.
        let old = ReleaseKeys::from_pem(include_bytes!(
            "../../tests/fixtures/release-signature/key.pub"
        ));
        assert!(old.unwrap_err().contains("id-Ed25519"));
        let signature = hex::encode(include_bytes!(
            "../../tests/fixtures/release-signature/blocklyd.sig"
        ));
        let sha = "9b4b33bf5e345140064483ae6c85c2165a1746cbebf5987a3c802f36981e7e8b";
        let (_, keys) = test_key();
        assert!(
            check(
                &offer("9.9.9", sha, Some(signature.clone())),
                "0.3.5",
                &keys
            )
            .is_err()
        );
        assert!(check(&offer("9.9.8", sha, Some(signature)), "0.3.5", &keys).is_err());
    }

    #[test]
    fn a_node_never_goes_back_to_an_older_hermitboxd() {
        let (key, keys) = test_key();
        let sha = "ab".repeat(32);
        let signed =
            |version: &str| offer(version, &sha, Some(test_signature(&key, version, &sha)));
        for older in ["0.2.9", "0.1.10", "0.3.4", "0.3.5-nightly.20261208.2"] {
            let refused = check(&signed(older), "0.3.5", &keys).unwrap_err();
            assert!(refused.contains("never goes back"), "{refused}");
        }
        for newer_or_same in [
            "0.3.5",
            "0.3.6",
            "0.10.0",
            "1.0.0",
            "0.4.0-alpha.1",
            "0.4.0-rc.1",
        ] {
            check(&signed(newer_or_same), "0.3.5", &keys).unwrap();
        }
        check(&signed("0.3.5-nightly.20261208.1"), "0.3.4", &keys).unwrap();
        check(
            &signed("0.3.5-nightly.20261208.2"),
            "0.3.5-nightly.20261208.1",
            &keys,
        )
        .unwrap();
        check(&signed("0.3.5"), "0.3.5-nightly.20261208.2", &keys).unwrap();
        check(&signed("0.4.0-alpha.beta"), "0.4.0-alpha.1", &keys).unwrap();
        check(&signed("0.4.0-rc.1"), "0.4.0-alpha.beta", &keys).unwrap();
        check(&signed("0.4.0"), "0.4.0-rc.1", &keys).unwrap();
        let older_nightly = check(
            &signed("0.3.5-nightly.20261208.1"),
            "0.3.5-nightly.20261208.2",
            &keys,
        )
        .unwrap_err();
        assert!(older_nightly.contains("never goes back"), "{older_nightly}");
        for malformed in ["0.4.0-", "0.4.0-01", "0.4.0+1", "v0.4.0", "dev"] {
            assert!(
                check(&signed(malformed), "0.3.5", &keys)
                    .unwrap_err()
                    .contains("can't be told apart"),
                "expected refusal for {malformed}"
            );
        }
        assert!(
            check(&offer(" 0.4.0", &sha, None), "0.3.5", &keys)
                .unwrap_err()
                .contains("can't be told apart")
        );
        assert!(
            check(&signed("0.4.0"), "dev", &keys)
                .unwrap_err()
                .contains("can't be told apart")
        );
    }
}
