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

use ml_dsa::pkcs8::der::Decode;
use ml_dsa::pkcs8::der::oid::db::DB;
use ml_dsa::pkcs8::spki::AssociatedAlgorithmIdentifier;
use ml_dsa::pkcs8::{SubjectPublicKeyInfoRef, spki};
use ml_dsa::{MlDsa65, Signature, Verifier, VerifyingKey};
use rustls_pki_types::SubjectPublicKeyInfoDer;
use rustls_pki_types::pem::PemObject;

use crate::protocol::wire::UpgradeOffer;

/// The public keys a release may be signed by, as `openssl pkey -pubout` and Bun's
/// `KeyObject.export({ type: 'spki', format: 'pem' })` write them.
const RELEASE_KEYS: &str = include_str!("../../deploy/release-keys.pem");

/// The keys a node takes a release's signature from.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ReleaseKeys(Vec<VerifyingKey<MlDsa65>>);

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
                Ok(test) => keys.0.extend(test.0),
                Err(e) => {
                    tracing::warn!(error = %e, path = %path.display(), "HERMITBOXD_TEST_RELEASE_KEY taken as no key")
                }
            }
        }
        keys
    }

    /// Every PUBLIC KEY in `pem`, each of which must be an ML-DSA-65 one.
    pub(crate) fn from_pem(pem: &[u8]) -> Result<Self, String> {
        let mut keys = Vec::new();
        for spki in SubjectPublicKeyInfoDer::pem_slice_iter(pem) {
            let spki = spki.map_err(|e| format!("not a PEM PUBLIC KEY: {e}"))?;
            keys.push(ml_dsa_65(&spki)?);
        }
        if keys.is_empty() {
            return Err("no PUBLIC KEY".into());
        }
        Ok(Self(keys))
    }

    /// Whether `signature`, in hex, is one of these keys' over `statement`: ML-DSA-65's
    /// pure signature with an empty context, as Bun's `crypto.sign(null, …)` makes one.
    fn signed(&self, statement: &str, signature: &str) -> bool {
        let Ok(signature) = hex::decode(signature) else {
            return false;
        };
        let Ok(signature) = Signature::<MlDsa65>::try_from(signature.as_slice()) else {
            return false;
        };
        self.0
            .iter()
            .any(|key| key.verify(statement.as_bytes(), &signature).is_ok())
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

#[derive(Clone, Copy, PartialEq, Eq)]
enum PreId<'a> {
    Num(u64),
    Alpha(&'a str),
}

impl Ord for PreId<'_> {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        match (self, other) {
            (Self::Num(a), Self::Num(b)) => a.cmp(b),
            (Self::Num(_), Self::Alpha(_)) => std::cmp::Ordering::Less,
            (Self::Alpha(_), Self::Num(_)) => std::cmp::Ordering::Greater,
            (Self::Alpha(a), Self::Alpha(b)) => a.cmp(b),
        }
    }
}

impl PartialOrd for PreId<'_> {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

/// SemVer 2.0.0 (`MAJOR.MINOR.PATCH[-PRERELEASE]`, no build metadata) in precedence order.
#[derive(PartialEq, Eq)]
struct SemVer<'a> {
    major: u64,
    minor: u64,
    patch: u64,
    pre: Vec<PreId<'a>>,
}

impl<'a> SemVer<'a> {
    fn parse(version: &'a str) -> Option<Self> {
        let (core, pre_raw) = match version.split_once('-') {
            Some((core, pre)) => (core, Some(pre)),
            None => (version, None),
        };
        let mut core_parts = core.split('.').map(parse_core_num);
        let major = core_parts.next()??;
        let minor = core_parts.next()??;
        let patch = core_parts.next()??;
        if core_parts.next().is_some() {
            return None;
        }
        let mut pre = Vec::new();
        if let Some(raw) = pre_raw {
            if raw.is_empty() {
                return None;
            }
            for id in raw.split('.') {
                pre.push(parse_pre_id(id)?);
            }
        }
        Some(Self {
            major,
            minor,
            patch,
            pre,
        })
    }
}

fn parse_core_num(part: &str) -> Option<u64> {
    if part.is_empty()
        || !part.bytes().all(|b| b.is_ascii_digit())
        || (part.len() > 1 && part.starts_with('0'))
    {
        return None;
    }
    part.parse().ok()
}

fn parse_pre_id(part: &str) -> Option<PreId<'_>> {
    if part.is_empty() || !part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return None;
    }
    if part.bytes().all(|b| b.is_ascii_digit()) {
        if part.len() > 1 && part.starts_with('0') {
            return None;
        }
        return Some(PreId::Num(part.parse().ok()?));
    }
    Some(PreId::Alpha(part))
}

impl Ord for SemVer<'_> {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        (self.major, self.minor, self.patch)
            .cmp(&(other.major, other.minor, other.patch))
            .then_with(|| match (self.pre.is_empty(), other.pre.is_empty()) {
                (true, true) => std::cmp::Ordering::Equal,
                (true, false) => std::cmp::Ordering::Greater,
                (false, true) => std::cmp::Ordering::Less,
                (false, false) => self.pre.cmp(&other.pre),
            })
    }
}

impl PartialOrd for SemVer<'_> {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

/// Whether a node that runs `from` installs `offer`: signed by one of `keys`, and not older than
/// `from`. Says why not.
pub(crate) fn check(offer: &UpgradeOffer, from: &str, keys: &ReleaseKeys) -> Result<(), String> {
    let to = &offer.version;
    match (SemVer::parse(to), SemVer::parse(from)) {
        (Some(offered), Some(running)) if offered < running => {
            return Err(format!(
                "hermitboxd {to} is older than the {from} this node runs, and a node never goes back"
            ));
        }
        (Some(_), Some(_)) => {}
        _ => {
            return Err(format!(
                "hermitboxd {to} can't be told apart from the {from} this node runs as newer or older"
            ));
        }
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
    if !keys.signed(&statement, signature) {
        return Err(format!(
            "the offer's signature isn't a hermitboxd release key's for {to} with sha256 {}, so it wasn't installed",
            offer.sha256
        ));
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
        }
    }

    #[test]
    fn the_release_keys_are_ml_dsa_65_keys() {
        let compiled = ReleaseKeys::from_pem(RELEASE_KEYS.as_bytes()).unwrap();
        assert_eq!(compiled.0.len(), 2, "the release key and the recovery key");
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
        assert_eq!(keys.0, [key.verifying_key(), next.verifying_key()]);

        let refused = |pem: &str| ReleaseKeys::from_pem(pem.as_bytes()).unwrap_err();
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
        for malformed in ["0.4.0-", "0.4.0-01", "0.4.0+1", "dev"] {
            assert!(
                check(&signed(malformed), "0.3.5", &keys)
                    .unwrap_err()
                    .contains("can't be told apart"),
                "expected refusal for {malformed}"
            );
        }
        assert!(
            check(&signed("0.4.0"), "dev", &keys)
                .unwrap_err()
                .contains("can't be told apart")
        );
    }
}
