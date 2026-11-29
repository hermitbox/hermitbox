// SPDX-License-Identifier: AGPL-3.0-only
//! Optional per-copy observations share a bounded part of a node's heartbeat.
use crate::protocol::wire::{FLEET_MAX_REQUEST_BYTES, GatewaySnapshot, HeartbeatRequest};

const SAMPLE_BUDGET: usize = 256 * 1024;

/// Add observations after all mandatory fields, including the upgrade failure, have been set.
/// The cursor advances only on an acknowledged beat. Manager lists copies in workload ID order.
pub(super) fn attach(
    request: &mut HeartbeatRequest,
    cursor: usize,
    mut sample: impl FnMut(&str) -> Option<GatewaySnapshot>,
) -> usize {
    let count = request.workloads.len();
    let start = cursor.checked_rem(count).unwrap_or(0);
    let mut remaining = None;
    let mut included = false;
    for offset in 0..count {
        let index = (start + offset) % count;
        let Some(mut snapshot) = sample(&request.workloads[index].id) else {
            continue;
        };
        // Skip the extra measurement entirely on nodes without hostname gateways.
        let budget = remaining.get_or_insert_with(|| {
            serde_json::to_vec(request).map_or(0, |core| {
                FLEET_MAX_REQUEST_BYTES
                    .saturating_sub(core.len())
                    .min(SAMPLE_BUDGET)
            })
        });
        let size = |sample: &GatewaySnapshot| {
            // A workload always has required fields, so a new optional property adds one comma.
            serde_json::to_vec(sample).map_or(usize::MAX, |value| {
                value.len() + br#","hostnameGateway":"#.len()
            })
        };
        let mut required = size(&snapshot);
        if required > *budget && included {
            // Start with this copy's whole sample on the next acknowledged heartbeat.
            return index;
        }
        while required > *budget {
            // A large core may leave less than a single sample. Keep its newest destinations.
            if snapshot.destinations.pop_front().is_none() {
                return (index + 1) % count;
            }
            snapshot.truncated = true;
            required = size(&snapshot);
        }
        *budget -= required;
        request.workloads[index].hostname_gateway = Some(snapshot);
        included = true;
    }
    0
}
