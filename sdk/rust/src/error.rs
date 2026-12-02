// SPDX-License-Identifier: Apache-2.0
//! Error type returned by every public Rust SDK operation. Preserves HTTP status, wire error code,
//! optional structured details and the W3C request trace ID without ever including credentials.

use http::StatusCode;
use serde_json::Value;

/// Result alias for Hermitbox SDK operations.
pub type Result<T> = std::result::Result<T, HermitboxError>;

/// Failure returned by a Hermitbox API call, agent stream or local SDK check.
#[derive(Debug, Clone, thiserror::Error)]
#[error("{message}")]
pub struct HermitboxError {
    /// HTTP status returned by the server, or `None` for local / transport failures.
    pub status: Option<StatusCode>,
    /// Stable Hermitbox error code (e.g. `not_found`, `no_room`, `exec_interrupted`).
    pub code: String,
    /// Human-readable error message.
    pub message: String,
    /// Optional structured error details from the API or SDK.
    pub details: Option<Value>,
    /// W3C trace ID sent on the failing request, when one was started.
    pub trace_id: Option<String>,
}

impl HermitboxError {
    /// Construct an SDK error from its components.
    pub fn new(
        status: Option<StatusCode>,
        code: impl Into<String>,
        message: impl Into<String>,
        details: Option<Value>,
        trace_id: Option<String>,
    ) -> Self {
        Self {
            status,
            code: code.into(),
            message: message.into(),
            details,
            trace_id,
        }
    }

    /// Construct a local SDK error with no HTTP status.
    pub(crate) fn local(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self::new(None, code, message, None, None)
    }

    /// Construct a local SDK error carrying structured details.
    pub(crate) fn local_with_details(
        code: impl Into<String>,
        message: impl Into<String>,
        details: Value,
    ) -> Self {
        Self::new(None, code, message, Some(details), None)
    }

    /// Numeric HTTP status code, or `0` when no HTTP response was received.
    pub fn status_code(&self) -> u16 {
        self.status.map_or(0, |status| status.as_u16())
    }

    /// Attach a trace ID if none is already recorded.
    pub(crate) fn with_trace_id(mut self, trace_id: String) -> Self {
        if self.trace_id.is_none() {
            self.trace_id = Some(trace_id);
        }
        self
    }

    /// Wrap this error with the sandbox ID that was retained for inspection.
    pub(crate) fn with_sandbox_context(self, sandbox_id: &str) -> Self {
        let mut details = serde_json::Map::new();
        details.insert("sandboxId".to_owned(), Value::String(sandbox_id.to_owned()));
        if let Some(cause) = self.details {
            details.insert("cause".to_owned(), cause);
        }
        Self {
            details: Some(Value::Object(details)),
            ..self
        }
    }
}
