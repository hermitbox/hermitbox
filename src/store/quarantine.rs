// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

//! Released host ports still in quarantine (`RestingPort`), kept in `ports.json` so a restarted
//! hermitboxd doesn't hand out a port a route may still point at. Which ports rest, and for how long,
//! is `ports.rs`'s.

use std::fs;

use super::{RestingPort, Store, StoreError};
use crate::durable;

impl Store {
    /// Quarantined ports survive restarts, so a restarted daemon can't hand out a port a route
    /// may still point at. Rewritten whole, atomically, on each release.
    pub(crate) fn save_resting_ports(&self, ports: &[RestingPort]) -> Result<(), StoreError> {
        let bytes = serde_json::to_vec_pretty(ports).expect("serializes");
        Ok(durable::write_atomic(
            &self.root.join("ports.json"),
            &bytes,
            0o600,
        )?)
    }

    pub(crate) fn load_resting_ports(&self) -> Vec<RestingPort> {
        let path = self.root.join("ports.json");
        let bytes = match fs::read(&path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Default::default();
            }
            Err(error) => {
                tracing::warn!(path = %path.display(), %error, "unreadable port quarantine record; ignored");
                return Default::default();
            }
        };
        match serde_json::from_slice(&bytes) {
            Ok(ports) => ports,
            Err(error) => {
                tracing::warn!(path = %path.display(), %error, "corrupt port quarantine record; ignored");
                Default::default()
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::Proto;

    #[test]
    fn ports_in_quarantine_are_read_back_as_saved() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::open(tmp.path()).unwrap();
        let resting = [RestingPort {
            protocol: Proto::Udp,
            port: 42001,
            released_at_unix: 1_000,
        }];
        store.save_resting_ports(&resting).unwrap();
        assert_eq!(store.load_resting_ports(), resting);
    }

    #[test]
    fn corrupt_or_unreadable_quarantine_recovers_empty() {
        let tmp = tempfile::tempdir().unwrap();
        let store = Store::open(tmp.path()).unwrap();
        let path = store.root.join("ports.json");
        fs::write(&path, b"{not json").unwrap();
        assert!(store.load_resting_ports().is_empty());
        fs::remove_file(&path).unwrap();
        fs::create_dir(&path).unwrap();
        assert!(store.load_resting_ports().is_empty());
    }
}
