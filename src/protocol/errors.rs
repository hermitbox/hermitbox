// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

//! Protocol error payloads, validation problem strings and bounds shared by protocol submodules.

use serde::{Deserialize, Serialize};

/// The existing minimum requested CPU rate, shared by all runtime policies.
pub const MIN_CPU_MILLIS: u32 = 100;
/// Process hosts share hermitbox's bundled userland rather than pulling workload images.
pub const WASM_PORT_PROBLEM: &str =
    "this host runs the wasm tier; application ports require HTTP over TCP";
pub const WASM_IMAGE_PROBLEM: &str = "this host runs the wasm tier; images are not available";
pub const MAX_WASM_PACKAGES: usize = 32;
pub const PROCESS_IMAGE_PROBLEM: &str = "this host runs the process tier; images are not available";
pub const CPU_LIMIT_PROBLEM: &str = "CPU ceilings and weights require container isolation";

/// Label keys hermitboxd writes itself; a spec may not set anything under this prefix, so a
/// request can never forge ownership of a container.
pub(crate) const RESERVED_LABEL_PREFIX: &str = "blocklyd.";

/// One thing wrong with a request, by the JSON path of the field.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct FieldError {
    pub(crate) field: String,
    pub(crate) problem: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[cfg_attr(test, derive(schemars::JsonSchema))]
pub(crate) struct ErrorBody {
    pub(crate) error: ErrorDetail,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[cfg_attr(test, derive(schemars::JsonSchema))]
pub(crate) struct ErrorDetail {
    pub(crate) code: String,
    pub(crate) message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) details: Option<serde_json::Value>,
}
