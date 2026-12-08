// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

//! Archive encryption and decryption using `age` v1 with hybrid ML-KEM-768 + X25519
//! (`age-mlkem768x25519`). Nodes never receive or hold long-lived decryption keys: export and
//! upload receive a public `age1pq1...` recipient, and restore receives only the unwrapped
//! 16-byte per-archive `age` file key. Not for archive layout or compression (`crate::tarball`).

use std::fmt;
use std::io::{self, BufRead, Write};
use std::iter;

use age_core::format::{FILE_KEY_BYTES, Stanza};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use zeroize::Zeroizing;

use crate::protocol::{
    ARCHIVE_ENCRYPTION_ALGORITHM, ArchiveDecryption, ArchiveEncryption, FieldError,
};

pub(crate) const ALGORITHM: &str = ARCHIVE_ENCRYPTION_ALGORITHM;
// Defined by the `age` v1 specification (`age::pq` / `age_core::format::grease_the_joint`,
// not exported as constants by `age` 0.13.0).
pub(crate) const PQ_STANZA_TAG: &str = "mlkem768x25519";
const GREASE_STANZA_SUFFIX: &str = "-grease";

/// Validated hybrid ML-KEM-768 + X25519 `age` public recipient (`age1pq1...`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Recipient(age::pq::Recipient);

impl Recipient {
    pub(crate) fn parse(spec: &ArchiveEncryption) -> Result<Self, Vec<FieldError>> {
        let mut errors = Vec::new();
        if spec.algorithm != ALGORITHM {
            errors.push(FieldError {
                field: "encryption.algorithm".into(),
                problem: format!("must be {ALGORITHM}"),
            });
        }
        let recipient = spec
            .recipient
            .parse::<age::pq::Recipient>()
            .map_err(|why| FieldError {
                field: "encryption.recipient".into(),
                problem: format!("must be a post-quantum age1pq recipient ({why})"),
            });
        match recipient {
            Ok(parsed) if errors.is_empty() => Ok(Self(parsed)),
            Ok(_) => Err(errors),
            Err(err) => {
                errors.push(err);
                Err(errors)
            }
        }
    }

    pub(crate) fn wrap_writer<W: Write>(&self, out: W) -> io::Result<age::stream::StreamWriter<W>> {
        let encryptor = age::Encryptor::with_recipients(iter::once(&self.0 as &dyn age::Recipient))
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e.to_string()))?;
        encryptor.wrap_output(out)
    }
}

/// Zeroized 16-byte per-archive `age` file key supplied only for a single URL restore.
#[derive(Clone)]
pub(crate) struct FileKey(Zeroizing<[u8; FILE_KEY_BYTES]>);

impl fmt::Debug for FileKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_tuple("FileKey").field(&"<redacted>").finish()
    }
}

impl FileKey {
    pub(crate) fn parse(spec: &ArchiveDecryption) -> Result<Self, Vec<FieldError>> {
        let mut errors = Vec::new();
        if spec.algorithm != ALGORITHM {
            errors.push(FieldError {
                field: "decryption.algorithm".into(),
                problem: format!("must be {ALGORITHM}"),
            });
        }
        let decoded = STANDARD
            .decode(&spec.file_key)
            .map(Zeroizing::new)
            .map_err(|_| FieldError {
                field: "decryption.fileKey".into(),
                problem: "must be base64".into(),
            });
        let raw = match decoded {
            Ok(bytes) => bytes,
            Err(err) => {
                errors.push(err);
                return Err(errors);
            }
        };
        if raw.len() != FILE_KEY_BYTES {
            errors.push(FieldError {
                field: "decryption.fileKey".into(),
                problem: format!("must decode to {FILE_KEY_BYTES} bytes"),
            });
        }
        if !errors.is_empty() {
            return Err(errors);
        }
        let mut key = Zeroizing::new([0u8; FILE_KEY_BYTES]);
        key.copy_from_slice(&raw);
        Ok(Self(key))
    }

    pub(crate) fn decrypt_reader<R: BufRead>(
        &self,
        input: R,
    ) -> io::Result<age::stream::StreamReader<R>> {
        let decryptor = age::Decryptor::new_buffered(input)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
        let identity = SingleFileKeyIdentity(&self.0);
        decryptor
            .decrypt(iter::once(&identity as &dyn age::Identity))
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))
    }
}

struct SingleFileKeyIdentity<'a>(&'a [u8; FILE_KEY_BYTES]);

impl age::Identity for SingleFileKeyIdentity<'_> {
    fn unwrap_stanza(
        &self,
        stanza: &Stanza,
    ) -> Option<Result<age_core::format::FileKey, age::DecryptError>> {
        if stanza.tag != PQ_STANZA_TAG {
            return None;
        }
        Some(Ok(age_core::format::FileKey::init_with_mut(|fk| {
            fk.copy_from_slice(self.0);
        })))
    }

    fn unwrap_stanzas(
        &self,
        stanzas: &[Stanza],
    ) -> Option<Result<age_core::format::FileKey, age::DecryptError>> {
        let mut has_pq_stanza = false;
        for stanza in stanzas {
            if stanza.tag == PQ_STANZA_TAG {
                has_pq_stanza = true;
            } else if !(stanza.tag.len() > GREASE_STANZA_SUFFIX.len()
                && stanza.tag.ends_with(GREASE_STANZA_SUFFIX))
            {
                return Some(Err(age::DecryptError::InvalidHeader));
            }
        }
        if !has_pq_stanza {
            return Some(Err(age::DecryptError::InvalidHeader));
        }
        stanzas.iter().find_map(|stanza| self.unwrap_stanza(stanza))
    }
}

#[cfg(test)]
mod tests {
    use std::io::{BufReader, Read};
    use std::process::Command;

    use age_core::secrecy::ExposeSecret as _;

    use super::*;

    fn test_key_and_spec() -> (age::pq::Identity, ArchiveEncryption) {
        let id = age::pq::Identity::generate();
        let spec = ArchiveEncryption {
            algorithm: ALGORITHM.into(),
            recipient: id.to_public().to_string(),
        };
        (id, spec)
    }

    fn encrypt_bytes(recipient: &Recipient, data: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        let mut writer = recipient.wrap_writer(&mut out).unwrap();
        writer.write_all(data).unwrap();
        writer.finish().unwrap();
        out
    }

    fn extract_file_key(id: &age::pq::Identity, ciphertext: &[u8]) -> FileKey {
        let mut reader = BufReader::new(ciphertext);
        let age_file_key = age::Identity::unwrap_stanzas(id, &parse_stanzas(&mut reader))
            .unwrap()
            .unwrap();
        let encoded = STANDARD.encode(age_file_key.expose_secret());
        FileKey::parse(&ArchiveDecryption {
            algorithm: ALGORITHM.into(),
            file_key: encoded,
        })
        .unwrap()
    }

    fn parse_stanzas(reader: &mut impl BufRead) -> Vec<Stanza> {
        let mut header = String::new();
        loop {
            let mut line = String::new();
            let n = reader.read_line(&mut line).unwrap();
            assert!(n > 0, "unexpected EOF before header MAC");
            if line.starts_with("--- ") {
                break;
            }
            header.push_str(&line);
        }
        let mut lines = header.lines();
        assert_eq!(lines.next(), Some("age-encryption.org/v1"));
        let mut stanzas = Vec::new();
        let mut current: Option<(String, Vec<String>, Vec<u8>)> = None;
        for line in lines {
            if let Some(rest) = line.strip_prefix("-> ") {
                if let Some((tag, args, body)) = current.take() {
                    stanzas.push(Stanza { tag, args, body });
                }
                let mut parts = rest.split(' ').map(str::to_owned);
                let tag = parts.next().unwrap();
                current = Some((tag, parts.collect(), Vec::new()));
            } else if let Some((_, _, body)) = current.as_mut()
                && !line.is_empty()
            {
                body.extend_from_slice(
                    &base64::engine::general_purpose::STANDARD_NO_PAD
                        .decode(line)
                        .unwrap(),
                );
            }
        }
        if let Some((tag, args, body)) = current.take() {
            stanzas.push(Stanza { tag, args, body });
        }
        stanzas
    }

    #[test]
    fn round_trips_across_empty_boundary_and_multi_chunk_payloads() {
        let (id, spec) = test_key_and_spec();
        let recipient = Recipient::parse(&spec).unwrap();
        for size in [0usize, 17, 65_536, 150_000] {
            let plain: Vec<u8> = (0..size).map(|i| (i % 251) as u8).collect();
            let ciphertext = encrypt_bytes(&recipient, &plain);
            assert!(ciphertext.starts_with(b"age-encryption.org/v1\n"));
            let file_key = extract_file_key(&id, &ciphertext);
            assert!(!format!("{file_key:?}").contains(&STANDARD.encode([0u8; 16])));
            let mut decrypted = Vec::new();
            file_key
                .decrypt_reader(BufReader::new(&ciphertext[..]))
                .unwrap()
                .read_to_end(&mut decrypted)
                .unwrap();
            assert_eq!(decrypted, plain, "size {size}");
        }
    }

    #[test]
    fn rejects_wrong_key_tamper_truncation_and_trailing_garbage() {
        let (id, spec) = test_key_and_spec();
        let recipient = Recipient::parse(&spec).unwrap();
        let ciphertext = encrypt_bytes(&recipient, &vec![42u8; 70_000]);
        let wrong_key = FileKey::parse(&ArchiveDecryption {
            algorithm: ALGORITHM.into(),
            file_key: STANDARD.encode([9u8; 16]),
        })
        .unwrap();
        assert!(
            wrong_key
                .decrypt_reader(BufReader::new(&ciphertext[..]))
                .is_err()
        );

        let file_key = extract_file_key(&id, &ciphertext);
        let mut tampered = ciphertext.clone();
        let last = tampered.len() - 1;
        tampered[last] ^= 0xff;
        let mut out = Vec::new();
        assert!(
            file_key
                .decrypt_reader(BufReader::new(&tampered[..]))
                .unwrap()
                .read_to_end(&mut out)
                .is_err()
        );

        let truncated = &ciphertext[..ciphertext.len() - 1];
        out.clear();
        assert!(
            file_key
                .decrypt_reader(BufReader::new(truncated))
                .unwrap()
                .read_to_end(&mut out)
                .is_err()
        );

        let mut trailing = ciphertext;
        trailing.extend_from_slice(b"extra");
        out.clear();
        assert!(
            file_key
                .decrypt_reader(BufReader::new(&trailing[..]))
                .unwrap()
                .read_to_end(&mut out)
                .is_err()
        );
    }

    #[test]
    fn rejects_classical_recipients_stanzas_and_malformed_inputs() {
        let classical = "age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p";
        assert!(
            Recipient::parse(&ArchiveEncryption {
                algorithm: ALGORITHM.into(),
                recipient: classical.into(),
            })
            .is_err()
        );
        let (_id, valid_spec) = test_key_and_spec();
        assert!(
            Recipient::parse(&ArchiveEncryption {
                algorithm: "age-x25519".into(),
                recipient: valid_spec.recipient,
            })
            .is_err()
        );
        assert!(
            FileKey::parse(&ArchiveDecryption {
                algorithm: "age-x25519".into(),
                file_key: STANDARD.encode([1u8; 16]),
            })
            .is_err()
        );
        assert!(
            FileKey::parse(&ArchiveDecryption {
                algorithm: ALGORITHM.into(),
                file_key: STANDARD.encode([1u8; 15]),
            })
            .is_err()
        );

        let identity = SingleFileKeyIdentity(&[7u8; FILE_KEY_BYTES]);
        let make_stanza = |tag: &str| Stanza {
            tag: tag.into(),
            args: vec!["arg".into()],
            body: vec![0u8; 32],
        };
        assert!(
            age::Identity::unwrap_stanzas(&identity, &[make_stanza("X25519")])
                .unwrap()
                .is_err()
        );
        assert!(
            age::Identity::unwrap_stanzas(&identity, &[make_stanza("deadbeef-grease")])
                .unwrap()
                .is_err()
        );
        assert!(
            age::Identity::unwrap_stanzas(
                &identity,
                &[make_stanza(PQ_STANZA_TAG), make_stanza("X25519")]
            )
            .unwrap()
            .is_err()
        );
        assert!(
            age::Identity::unwrap_stanzas(
                &identity,
                &[make_stanza(PQ_STANZA_TAG), make_stanza("deadbeef-grease")]
            )
            .unwrap()
            .is_ok()
        );
    }

    #[test]
    fn interoperates_with_age_cli_when_present() {
        let candidates = [
            std::env::var_os("HOME").map(|h| std::path::PathBuf::from(h).join(".local/bin/age")),
            Some(std::path::PathBuf::from("age")),
        ];
        let Some(age_bin) = candidates.into_iter().flatten().find(|bin| {
            Command::new(bin)
                .arg("--version")
                .output()
                .is_ok_and(|o| o.status.success())
        }) else {
            return;
        };
        let (id, spec) = test_key_and_spec();
        let recipient = Recipient::parse(&spec).unwrap();
        let plain = b"rust-to-age-cli-roundtrip-payload";
        let ciphertext = encrypt_bytes(&recipient, plain);
        let dir = tempfile::tempdir().unwrap();
        let key_path = dir.path().join("key.txt");
        let ct_path = dir.path().join("archive.tar.gz.age");
        std::fs::write(&key_path, id.to_string().expose_secret()).unwrap();
        std::fs::write(&ct_path, &ciphertext).unwrap();
        let out = Command::new(&age_bin)
            .args(["-d", "-i"])
            .arg(&key_path)
            .arg(&ct_path)
            .output()
            .unwrap();
        if !out.status.success() {
            // Older distro `age` binaries (<1.3) do not understand `mlkem768x25519`.
            let stderr = String::from_utf8_lossy(&out.stderr);
            if stderr.contains("mlkem768x25519") || stderr.contains("unknown recipient") {
                return;
            }
            panic!("age -d failed: {stderr}");
        }
        assert_eq!(out.stdout, plain);
    }
}
