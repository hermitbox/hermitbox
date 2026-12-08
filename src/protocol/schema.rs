// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

//! The wire types as OpenAPI 3.1 documents, in openapi/. Each release carries them, and the control
//! plane (cubepals/cubepals) pins a release's and generates its TypeScript types from them: the
//! protocol is written down once, here, and neither side keeps a copy of the other's by hand.
//!
//! Two documents, because serde reads a type differently from how it writes it: a field with a
//! default may be left out of what the node reads but is always in what it writes, so `Resources`
//! requires different fields in each direction.
//! - `node-reads.openapi.json`, as the node deserializes: its API's requests, and the control
//!   plane's answers to enrollment, heartbeats and renewal.
//! - `node-writes.openapi.json`, as the node serializes: its views and answers, log lines and
//!   errors, and its own requests to the control plane.
//!
//! Only tests derive the schemas, so none of this reaches the binary. A test fails when a committed
//! document is not what the types say; `HERMITBOXD_WRITE_SCHEMA=1 cargo test --lib protocol::schema`
//! writes them again. The documents don't describe the API's paths: those are in docs/reference/protocol.md.

use std::path::Path;

use schemars::SchemaGenerator;
use schemars::generate::{Contract, SchemaSettings};
use serde_json::{Value, json};

use super::wire::{
    EnrollRequest, EnrollResponse, HeartbeatRequest, HeartbeatResponse, RenewRequest, RenewResponse,
};
use super::*;

/// Where the documents are committed, and where a release takes them from.
const OPENAPI: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/openapi");

/// Adds each type's schema, and the schemas of the types it holds, to the generator's components.
macro_rules! schemas {
    ($generator:expr; $($ty:ty),+ $(,)?) => { $( $generator.subschema_for::<$ty>(); )+ };
}

fn node_reads() -> Value {
    let mut result = document(
        "hermitboxd: what a node reads",
        Contract::Deserialize,
        |g| {
            schemas!(g;
                AgentTokenRequest, StoreLeaseGrant, StoreLeaseObject, WorkloadSpec, StopRequest, FenceRequest, ExecRequest, ExportRequest, RestoreRequest, SnapshotRequest,
                UploadRequest, EnrollResponse, HeartbeatResponse, RenewResponse,
            );
        },
    );
    result["components"]["schemas"]["StoreLeaseGrant"]["properties"]["seconds"]["minimum"] =
        json!(MIN_STORE_LEASE_SECONDS);
    result["components"]["schemas"]["StoreLeaseGrant"]["x-renew-margin-seconds"] =
        json!(STORE_LEASE_MARGIN_SECONDS);
    result
}

fn node_writes() -> Value {
    document("hermitboxd: what a node writes", Contract::Serialize, |g| {
        schemas!(g;
            BackendView, Guarantee, hermitbox_agent::auth::Claims, AgentTokenResponse, FileList, FileInfo, StoreLeaseIdentity, WorkloadView, ListResponse, WorkloadMetrics, StatsView, LogRecord, EnsureResponse, PowerResponse, FenceResponse,
            DeleteResponse, ExecResponse, ExecEvent, ExportResponse, RestoreResponse, SnapshotResponse, SnapshotList,
            SnapshotDeleteResponse, NodeHealth, NodeStatus, ErrorBody, EnrollRequest, HeartbeatRequest, RenewRequest,
        );
    })
}

/// An OpenAPI document with no paths: the schemas of the types `add` names, under
/// `components/schemas`, keys sorted as the control plane keeps every spec it pins.
fn document(title: &str, contract: Contract, add: impl FnOnce(&mut SchemaGenerator)) -> Value {
    let mut generator = SchemaSettings::draft2020_12()
        .with(|s| {
            s.definitions_path = "/components/schemas".into();
            s.meta_schema = None;
            s.contract = contract;
        })
        .into_generator();
    add(&mut generator);
    let mut document = json!({
        "openapi": "3.1.0",
        "info": { "title": title, "version": PROTOCOL_VERSION.to_string() },
        "paths": {},
        "components": { "schemas": generator.take_definitions(true) },
        "x-hermitbox-resources": {
            "minCpuMillis": crate::protocol::MIN_CPU_MILLIS,
            "defaultMinMemoryMb": crate::protocol::DEFAULT_MIN_MEMORY_MB,
            "cpuLimitProblem": crate::protocol::CPU_LIMIT_PROBLEM,
            "unenforcedMemoryFeature": crate::protocol::UNENFORCED_MEMORY_FEATURE,
            "observedGuaranteesFeature": crate::protocol::OBSERVED_RESOURCE_LIMITS_FEATURE,
            "nativeBrowserPolicyFeature": crate::protocol::NATIVE_BROWSER_POLICY_FEATURE
        },
        "x-hermitbox-native-tools": {"desktopFeature":crate::protocol::NATIVE_DESKTOP_FEATURE,"sshFeature":crate::protocol::NATIVE_SSH_FEATURE},
        "x-hermitbox-fleet": {"maxRequestBytes": crate::protocol::wire::FLEET_MAX_REQUEST_BYTES,
            "caTrustSetFeature": crate::protocol::CA_TRUST_SET_FEATURE},
        "x-hermitbox-network": {"defaultPortRange": crate::protocol::DEFAULT_PORT_RANGE,
            "policyFeature": crate::protocol::NETWORK_POLICY_FEATURE},
        "x-hermitbox-tiers": {"scopedFeatures": crate::protocol::TIER_SCOPED_FEATURES,
            "engineFeaturePrefix": crate::protocol::ENGINE_FEATURE_PREFIX,
            "rootlessFeature": crate::protocol::ROOTLESS_FEATURE, "rootfulFeature": crate::protocol::ROOTFUL_FEATURE},
        "x-hermitbox-wasm": {"imageProblem": crate::protocol::WASM_IMAGE_PROBLEM, "portProblem": crate::protocol::WASM_PORT_PROBLEM, "maxPackages": crate::protocol::MAX_WASM_PACKAGES,
            "maxHttpFrameBytes":agentos_sidecar_client::wire::DEFAULT_MAX_FRAME_BYTES, "packageNamePattern": crate::protocol::PACKAGE_NAME_PATTERN},
        "x-hermitbox-process": {"imageProblem": crate::protocol::PROCESS_IMAGE_PROBLEM,
            "namespaceHelper": hermitbox_agent::process_namespaces::HELPER},
        "x-hermitbox-processes": {"feature": crate::protocol::PROCESSES_FEATURE,
            "readyFeature": crate::protocol::PROCESS_READY_FEATURE,
            "maxProcesses": hermitbox_agent::spec_processes::MAX_PROCESSES,
            "maxNameBytes": hermitbox_agent::spec_processes::MAX_NAME_BYTES,
            "maxCommandArguments": crate::protocol::validate::MAX_ENTRYPOINT_ARGS,
            "maxBytes": crate::protocol::validate::MAX_PROCESSES_JSON,
            "minSecretMatch": crate::protocol::validate::MIN_SECRET_MATCH},
        "x-hermitbox-snapshots": {
            "localForksFeature": crate::protocol::LOCAL_FORKS_FEATURE,
            "encryptedArchivesFeature": crate::protocol::ENCRYPTED_ARCHIVES_FEATURE,
            "encryptionAlgorithm": crate::protocol::ARCHIVE_ENCRYPTION_ALGORITHM,
            "encryptedFormat": crate::protocol::ARCHIVE_FORMAT_ENCRYPTED
        },
        "x-hermitbox-agent": {
            "fileTokenLifetimeSeconds": hermitbox_agent::auth::FILE_TOKEN_LIFETIME_SECONDS,
            "captureBytes": hermitbox_agent::contract::CAPTURE_BYTES,
            "archiveBytes":hermitbox_agent::contract::ARCHIVE_BYTES,"archiveEntries":hermitbox_agent::contract::SEARCH_ENTRIES,
            "maxRequestBytes": hermitbox_agent::contract::MAX_REQUEST_BYTES,
            "defaultBinary": hermitbox_agent::contract::DEFAULT_BINARY,
            "tokenPrefix": hermitbox_agent::auth::TOKEN_PREFIX,
            "tokenLifetimeSeconds": hermitbox_agent::auth::TOKEN_LIFETIME_SECONDS,
            "tokenClockSkewSeconds": hermitbox_agent::auth::TOKEN_CLOCK_SKEW_SECONDS,
            "maxTokenBytes": hermitbox_agent::auth::MAX_TOKEN_BYTES,
            "forwardHeader": hermitbox_agent::contract::FORWARD_HEADER,
            // Where the agent keeps its logbook in the data directory, which control reads through
            // the node's file routes while compute is stopped or sleeping.
            "logPath": hermitbox_agent::logbook::LOG_PATH,
        },
    });
    document.sort_all_objects();
    document
}

/// Two-space indent and a newline at the end, as `JSON.stringify(spec, null, 2)` writes it.
fn canonical(document: &Value) -> String {
    format!(
        "{}\n",
        serde_json::to_string_pretty(document).expect("a document serializes")
    )
}

fn required<'a>(document: &'a Value, schema: &str) -> Vec<&'a str> {
    let required = document["components"]["schemas"][schema]["required"].as_array();
    required
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect()
}

#[test]
fn the_committed_documents_are_what_the_wire_types_say() {
    for (name, document) in [
        ("node-reads.openapi.json", node_reads()),
        ("node-writes.openapi.json", node_writes()),
    ] {
        let path = Path::new(OPENAPI).join(name);
        let generated = canonical(&document);
        if std::env::var_os("HERMITBOXD_WRITE_SCHEMA").is_some() {
            std::fs::write(&path, &generated).expect("writes the document");
            continue;
        }
        let committed = std::fs::read_to_string(&path).unwrap_or_default();
        assert!(
            committed == generated,
            "{} is not what the wire types say: run `HERMITBOXD_WRITE_SCHEMA=1 cargo test --lib protocol::schema` \
             and commit openapi/",
            path.display()
        );
    }
}

/// What the control plane's types stand on: a spec with a field the node doesn't know is refused, a
/// default may be left out of a request but is always in an answer, and an exit code may be null.
#[test]
fn the_documents_follow_serde_in_each_direction() {
    let (reads, writes) = (node_reads(), node_writes());
    assert_eq!(
        reads["components"]["schemas"]["WorkloadSpec"]["additionalProperties"],
        json!(false)
    );
    assert_eq!(required(&reads, "Resources"), ["memoryMb"]);
    assert_eq!(
        required(&writes, "Resources"),
        ["memoryMb", "cpuMillis", "cpuWeight", "pidsLimit"]
    );
    let exit_code = &writes["components"]["schemas"]["ExecResponse"]["properties"]["exitCode"];
    assert_eq!(exit_code["type"], json!(["integer", "null"]));
    assert!(
        required(&writes, "ExecResponse").contains(&"exitCode"),
        "written as null, never left out"
    );
}
