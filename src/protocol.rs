// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

//! Protocol v1: what the control plane sends and what hermitboxd answers.
//!
//! The vocabulary is workloads, not containers. A workload is a spec (image, environment,
//! resources, storage, ports, stop) hermitboxd keeps running or stopped on this host. Nothing
//! here names Docker, so hermitboxd could move to containerd or microVMs under the same
//! protocol. It mirrors the control plane's `RuntimeSpec` (apps/control/src/app/ports/runtime.ts) closely
//! on purpose: an `infra/fleet` adapter would translate field for field.
//!
//! Requests are strict (`deny_unknown_fields`): a node daemon that silently ignored a field a newer
//! control plane relies on — a limit, say — would be worse than one that refuses. Responses only
//! ever grow; clients must ignore fields they don't know. New request fields are announced in
//! `NodeHealth::features` before anyone sends them.
//!
//! Parts (`protocol/`):
//! - `errors.rs`: validation field errors, HTTP error payloads and the reserved label prefix.
//! - `spec.rs`: what a workload is, as the control plane sends it and as hermitboxd keeps it.
//! - `validate.rs`: decides whether a workload spec is one this host will run.
//! - `workload.rs`: what hermitboxd reports about one workload: its view, stats and log lines.
//! - `lifecycle.rs`: the verbs that create, start, suspend, stop, fence and delete a workload.
//! - `transfer.rs`: moving a workload's data: export, restore, snapshots and their upload.
//! - `store_lease.rs`: optional ephemeral store authority and its versioned object.
//! - `exec.rs`: running one command inside a workload.
//! - `agent.rs`: optional agent bootstrap, tokens and file metadata.
//! - `guarantees.rs`: additive measured enforcement names shared with the public contract.
//! - `node.rs`: what the node reports about itself.
//! - `wire.rs`: what a node and its control plane send each other: enrollment, heartbeats, renewal.
//! - `schema.rs`: tests only; these types as the OpenAPI documents the control plane's TypeScript
//!   types are generated from.

mod agent;
mod errors;
mod exec;
mod guarantees;
mod lifecycle;
mod node;
#[cfg(test)]
mod schema;
mod spec;
mod store_lease;
mod transfer;
mod validate;
pub mod wire;
mod workload;

pub use agent::*;
pub use errors::*;
pub use exec::*;
pub use guarantees::*;
pub use lifecycle::*;
pub use node::*;
pub use spec::*;
pub(crate) use store_lease::*;
pub use transfer::*;
pub(crate) use validate::*;
pub use workload::*;

pub(crate) const PROTOCOL_VERSION: u32 = 1;
/// Opt-in acceptance of a memory reservation on an engine without memory enforcement.
pub const UNENFORCED_MEMORY_FEATURE: &str = "unenforced-memory";
/// Rootless resource guarantees are bounded by observations of each workload copy.
pub(crate) const OBSERVED_RESOURCE_LIMITS_FEATURE: &str = "observed-resource-limits";
/// Native browser guarantees include the immutable policy bound to the observed workload copy.
pub(crate) const NATIVE_DESKTOP_FEATURE: &str = "native-desktop";
pub(crate) const NATIVE_SSH_FEATURE: &str = "native-ssh";
pub(crate) const NATIVE_BROWSER_POLICY_FEATURE: &str = "native-browser-policy";
/// These capabilities are published as tier-qualified tokens for each currently ready backend.
pub const TIER_SCOPED_FEATURES: &[&str] = &[
    NETWORK_POLICY_FEATURE,
    EGRESS_HOSTNAMES_FEATURE,
    EGRESS_ADDRESSES_FEATURE,
    NATIVE_DESKTOP_FEATURE,
    NATIVE_SSH_FEATURE,
    hermitbox_agent::contract::FUSE_FEATURE,
    "agent",
    "wasm-packages",
    PROCESSES_FEATURE,
    PROCESS_READY_FEATURE,
];
/// A spec's `processes`, started and kept running by the tier's agent at every boot.
pub const PROCESSES_FEATURE: &str = "processes";
/// A spec process's `readyPort`, which the tier's agent waits on before the rest starts.
pub const PROCESS_READY_FEATURE: &str = "process-ready";
/// A ready tier names the engine serving it as `tier-<tier>:engine-<engine>`.
pub(crate) const ENGINE_FEATURE_PREFIX: &str = "engine-";
/// A ready tier says whether its engine runs rootless (`tier-<tier>:rootless`) or rootful.
pub(crate) const ROOTLESS_FEATURE: &str = "rootless";
pub(crate) const ROOTFUL_FEATURE: &str = "rootful";
/// Availability of network none with retained private ingress.
pub const NETWORK_POLICY_FEATURE: &str = "network-policy";
/// Availability of a workload's hostname egress policy, enforced by the tier serving it.
pub(crate) const EGRESS_HOSTNAMES_FEATURE: &str = "egress-hostnames";
/// A restore takes another workload's snapshot on this node (`RestoreRequest::fork`), with its
/// memory where the snapshot was taken of it asleep with that memory.
pub(crate) const LOCAL_FORKS_FEATURE: &str = "local-forks";
/// The node trusts bounded CA overlap sets and hot-reloads client CA roots on renewal.
pub(crate) const CA_TRUST_SET_FEATURE: &str = "ca-trust-set";
/// The node encrypts exported/uploaded archives on write (`age-mlkem768x25519`) and decrypts on restore.
pub(crate) const ENCRYPTED_ARCHIVES_FEATURE: &str = "encrypted-archives";
/// Availability of a workload's address rules (`egressAddresses`), enforced by the tier serving it.
pub(crate) const EGRESS_ADDRESSES_FEATURE: &str = "egress-addresses";
/// Default host memory floor; the operator may configure a different policy.
pub const DEFAULT_MIN_MEMORY_MB: u32 = 256;
/// Default inclusive host listener pool, also used for legacy image configurations.
pub const DEFAULT_PORT_RANGE: [u16; 2] = [42000, 42999];
/// Every protocol version this hermitboxd speaks, PROTOCOL_VERSION among them.
pub(crate) const SUPPORTED_VERSIONS: &[u32] = &[1];
/// Sent on every response so a client can tell which protocol answered.
pub(crate) const PROTOCOL_HEADER: &str = "blocklyd-protocol";
/// Makes an exec run once: a repeat with the same key gets the first answer.
pub(crate) const IDEMPOTENCY_KEY_HEADER: &str = "idempotency-key";
/// Names a request in the node's logs and in its answer; one is made when a client sends none.
pub(crate) const REQUEST_ID_HEADER: &str = "x-request-id";
/// Must echo the workload id for `DELETE …?data=delete`: data never goes on a single typo.
pub const CONFIRM_DELETE_HEADER: &str = "x-blockly-confirm-delete-data";
/// Features a client may rely on, beyond protocol v1's base. Only ever added to (`features_only_grow`).
pub(crate) const FEATURES: &[&str] = &[
    "exec-idempotency-key",
    "logs-follow-across-restarts",
    "conditional-put",
    "placement-epochs",
    "data-transfer",
    "local-snapshots",
    "export-exclude",
    "execution-lease",
    "certificate-renewal",
    "resume-after-reboot",
    "multipart-upload",
    "self-upgrade",
    "suspend",
    "signed-upgrade",
    "exec-stream",
    "files",
    "cpu-reservation",
    "workload-options",
    "workload-metrics",
    UNENFORCED_MEMORY_FEATURE,
    LOCAL_FORKS_FEATURE,
    CA_TRUST_SET_FEATURE,
    ENCRYPTED_ARCHIVES_FEATURE,
];

impl ProtocolVersions {
    /// This build's, as enrollment, heartbeats and `/v1/health` say them.
    pub fn ours() -> Self {
        Self {
            current: PROTOCOL_VERSION,
            supported: SUPPORTED_VERSIONS.to_vec(),
        }
    }
}

/// FEATURES, in order, as enrollment, heartbeats and `/v1/health` say them.
pub fn features() -> Vec<String> {
    FEATURES.iter().map(|f| (*f).to_owned()).collect()
}

pub const PACKAGE_NAME_PATTERN: &str = "^[a-z][a-z0-9-]{0,63}$";

/// The placement epoch a mutating request acts for: a fencing token the control plane issues,
/// bumped each time a workload is placed anew (moved, recovered, or brought back). A node refuses
/// a request older than the copy it holds, so a delayed or stale caller can't act on it.
pub const EPOCH_HEADER: &str = "blocklyd-epoch";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn this_build_speaks_its_own_protocol_version() {
        let ours = ProtocolVersions::ours();
        assert_eq!(ours.current, PROTOCOL_VERSION);
        assert!(ours.supported.contains(&PROTOCOL_VERSION));
        // What enrollment, heartbeats and /v1/health have always sent.
        assert_eq!(
            serde_json::to_value(&ours).unwrap(),
            serde_json::json!({ "current": 1, "supported": [1] })
        );
        assert_eq!(features(), FEATURES);
    }

    /// The control plane stops placing on, or upgrading, a node without a feature it needs, so a
    /// feature once shipped stays: these are all the ones shipped so far.
    #[test]
    fn features_only_grow() {
        let shipped = [
            "exec-idempotency-key",
            "logs-follow-across-restarts",
            "conditional-put",
            "placement-epochs",
            "data-transfer",
            "local-snapshots",
            "export-exclude",
            "execution-lease",
            "certificate-renewal",
            "resume-after-reboot",
            "multipart-upload",
            "self-upgrade",
        ];
        for feature in shipped {
            assert!(
                FEATURES.contains(&feature),
                "{feature} shipped: control planes rely on it, so it stays"
            );
        }
    }
}
