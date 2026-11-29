// SPDX-License-Identifier: AGPL-3.0-only
//! A live gateway retains its most recently observed hostnames. No paths or payloads enter its report.
pub(crate) use crate::protocol::wire::{
    GatewayDestination as Destination, GatewayOutcome as Outcome, GatewayService as Service,
    GatewaySnapshot as Snapshot,
};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

const CAPACITY: usize = 64;

#[derive(Default)]
pub(super) struct Journal(Mutex<Snapshot>);

impl Journal {
    pub(super) fn record(&self, host: &str, service: Service, outcome: Outcome) {
        let host = host.trim_end_matches('.');
        if host.is_empty()
            || host.len() > 253
            || !host.split('.').all(|label| {
                !label.is_empty()
                    && label.len() <= 63
                    && label
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
            })
        {
            return;
        }
        let host = host.to_ascii_lowercase();
        let mut state = self.0.lock().unwrap();
        let events = &mut state.destinations;
        if let Some(index) = events.iter().position(|entry| {
            entry.host == host && entry.service == service && entry.outcome == outcome
        }) {
            events.remove(index);
        } else if events.len() == CAPACITY {
            events.pop_front();
            state.truncated = true;
        }
        state.destinations.push_back(Destination {
            host,
            service,
            outcome,
            last_seen_ms: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64,
        });
    }

    pub(super) fn snapshot(&self) -> Snapshot {
        self.0.lock().unwrap().clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounds_deduplicates_and_keeps_only_hostnames() {
        let journal = Journal::default();
        journal.record(
            "secret@example.test/path?key=value",
            Service::Http,
            Outcome::Denied,
        );
        assert!(journal.snapshot().destinations.is_empty());
        for i in 0..CAPACITY {
            journal.record(
                &format!("{i}.EXAMPLE.test."),
                Service::Http,
                Outcome::Reached,
            )
        }
        journal.record("0.example.test", Service::Http, Outcome::Reached);
        journal.record("new.example.test", Service::Dns, Outcome::Denied);
        let snapshot = journal.snapshot();
        assert_eq!(snapshot.destinations.len(), CAPACITY);
        assert!(snapshot.truncated);
        assert!(
            snapshot
                .destinations
                .iter()
                .any(|row| row.host == "0.example.test")
        );
        assert!(
            !snapshot
                .destinations
                .iter()
                .any(|row| row.host == "1.example.test")
        );
        assert_eq!(
            snapshot.destinations.back().unwrap().outcome,
            Outcome::Denied
        );
    }
}
