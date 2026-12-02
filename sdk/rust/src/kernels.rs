// SPDX-License-Identifier: Apache-2.0
//! Persistent Python and JavaScript kernel handles that preserve all Jupyter MIME forms.
//! Streaming never replays code; collected results keep displays and tracebacks separate from
//! stdout and stderr.

use std::collections::BTreeMap;
use std::sync::Arc;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use futures_util::StreamExt;
use http::Method;
use http::header::{CONTENT_TYPE, HeaderValue};
use reqwest::Body;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::{RwLock, mpsc};

use crate::agent::Agent;
use crate::duration::DurationSpec;
use crate::error::{HermitboxError, Result};
use crate::generated::agent::{KernelEvent, KernelLanguage, KernelView};
use crate::generated::defaults::{CAPTURE_BYTES, KERNELS_VERSION};
use crate::transport::{BoxStream, ReceiverStream, encode_segment, ndjson_stream};

/// Options for opening a Python or JavaScript kernel context.
#[derive(Debug, Clone, Default)]
pub struct KernelOptions {
    pub context: Option<String>,
}

impl KernelOptions {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn context(mut self, name: impl Into<String>) -> Self {
        self.context = Some(name.into());
        self
    }
}

/// Options for `Kernel::run_with` and `Kernel::stream_with`.
#[derive(Debug, Clone, Default)]
pub struct KernelRunOptions {
    pub timeout: Option<DurationSpec>,
}

impl KernelRunOptions {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn timeout(mut self, value: impl Into<DurationSpec>) -> Self {
        self.timeout = Some(value.into());
        self
    }
}

/// Structured traceback returned when kernel execution raises an exception.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KernelError {
    pub name: String,
    pub value: String,
    pub traceback: Vec<String>,
}

/// Rich MIME display or expression result emitted by a kernel.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RichKernelEvent {
    pub kind: String,
    pub data: Value,
    pub metadata: BTreeMap<String, Value>,
    pub execution_count: Option<u64>,
    pub display_id: Option<String>,
    pub update: Option<bool>,
}

/// Code completeness reply from `Kernel::complete`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KernelCompletion {
    pub status: String,
    #[serde(default)]
    pub indent: Option<String>,
}

/// Collected result from running code in a persistent kernel.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct KernelResult {
    pub events: Vec<KernelEvent>,
    pub results: Vec<RichKernelEvent>,
    pub stdout: String,
    pub stderr: String,
    pub error: Option<KernelError>,
    pub execution_count: Option<u64>,
    pub status: String,
    bytes: usize,
}

impl KernelResult {
    pub(crate) fn append(&mut self, event: KernelEvent) -> Result<()> {
        let encoded = serde_json::to_vec(&event)
            .map_err(|error| HermitboxError::local("serialize_error", error.to_string()))?;
        self.bytes += encoded.len();
        if self.bytes > CAPTURE_BYTES * 2 {
            return Err(HermitboxError::local(
                "output_overflow",
                "Kernel result exceeded capture budget",
            ));
        }
        match &event {
            KernelEvent::Stream { stream, text } => {
                if stream == "stdout" {
                    self.stdout.push_str(text);
                } else {
                    self.stderr.push_str(text);
                }
            }
            KernelEvent::Result {
                data,
                execution_count,
                metadata,
            } => {
                self.results.push(RichKernelEvent {
                    kind: "result".to_owned(),
                    data: data.clone(),
                    metadata: metadata.clone(),
                    execution_count: Some(*execution_count),
                    display_id: None,
                    update: None,
                });
            }
            KernelEvent::Display {
                data,
                display_id,
                metadata,
                update,
            } => {
                self.results.push(RichKernelEvent {
                    kind: "display".to_owned(),
                    data: data.clone(),
                    metadata: metadata.clone(),
                    execution_count: None,
                    display_id: display_id.clone(),
                    update: Some(*update),
                });
            }
            KernelEvent::Error {
                name,
                traceback,
                value,
            } => {
                self.error = Some(KernelError {
                    name: name.clone(),
                    value: value.clone(),
                    traceback: traceback.clone(),
                });
            }
            KernelEvent::Done {
                execution_count,
                status,
            } => {
                self.execution_count = *execution_count;
                self.status = status.clone();
            }
        }
        self.events.push(event);
        Ok(())
    }

    fn mime(&self, name: &str) -> Option<&Value> {
        for item in self.results.iter().rev() {
            if let Some(map) = item.data.as_object()
                && let Some(value) = map.get(name)
            {
                return Some(value);
            }
        }
        None
    }

    pub fn text(&self) -> Option<&str> {
        self.mime("text/plain").and_then(Value::as_str)
    }

    pub fn html(&self) -> Option<&str> {
        self.mime("text/html").and_then(Value::as_str)
    }

    pub fn json(&self) -> Option<&Value> {
        self.mime("application/json")
    }

    pub fn svg(&self) -> Option<&str> {
        self.mime("image/svg+xml").and_then(Value::as_str)
    }

    pub fn png(&self) -> Result<Option<Vec<u8>>> {
        let Some(value) = self.mime("image/png") else {
            return Ok(None);
        };
        let Some(encoded) = value.as_str() else {
            return Err(HermitboxError::local(
                "agent_protocol",
                "Invalid kernel PNG",
            ));
        };
        BASE64
            .decode(encoded)
            .map(Some)
            .map_err(|_| HermitboxError::local("agent_protocol", "Invalid kernel PNG"))
    }
}

/// Persistent Python or JavaScript execution context inside a sandbox.
#[derive(Debug, Clone)]
pub struct Kernel {
    agent: Agent,
    view: Arc<RwLock<KernelView>>,
}

impl Kernel {
    pub(crate) async fn open(
        agent: Agent,
        language: KernelLanguage,
        options: KernelOptions,
    ) -> Result<Self> {
        agent.require_kernels(KERNELS_VERSION).await?;
        let view: KernelView = agent
            .request(
                "/_hermitbox/kernels",
                Method::POST,
                Some(json!({
                    "language": language,
                    "context": options.context.unwrap_or_default(),
                })),
                None,
            )
            .await?;
        Ok(Self {
            agent,
            view: Arc::new(RwLock::new(view)),
        })
    }

    pub async fn view(&self) -> KernelView {
        self.view.read().await.clone()
    }

    pub async fn id(&self) -> String {
        self.view.read().await.id.clone()
    }

    pub async fn pid(&self) -> Option<u32> {
        self.view.read().await.pid
    }

    pub async fn process_id(&self) -> Option<String> {
        self.view.read().await.process_id.clone()
    }

    pub async fn context(&self) -> String {
        self.view.read().await.context.clone()
    }

    async fn path(&self, suffix: &str) -> String {
        let id = self.id().await;
        format!("/_hermitbox/kernels/{}{suffix}", encode_segment(&id))
    }

    /// Stream kernel events for `code` using the agent's default timeout.
    pub async fn stream(&self, code: &str) -> Result<BoxStream<KernelEvent>> {
        self.stream_with(code, KernelRunOptions::default()).await
    }

    /// Stream kernel events for `code` with an optional timeout override.
    pub async fn stream_with(
        &self,
        code: &str,
        options: KernelRunOptions,
    ) -> Result<BoxStream<KernelEvent>> {
        let payload = match options.timeout {
            None => json!({ "code": code }),
            Some(duration) => json!({ "code": code, "timeout": duration.to_seconds()? }),
        };
        let encoded = serde_json::to_vec(&payload)
            .map_err(|error| HermitboxError::local("serialize_error", error.to_string()))?;
        let response = self
            .agent
            .raw(
                &self.path("/execute").await,
                Method::POST,
                Some(Body::from(encoded)),
                vec![(CONTENT_TYPE, HeaderValue::from_static("application/json"))],
                None,
            )
            .await?;
        let mut raw = ndjson_stream::<Value>(response, Some(CAPTURE_BYTES * 2));
        let (tx, rx) = mpsc::channel::<Result<KernelEvent>>(64);
        tokio::spawn(async move {
            let mut done = false;
            while let Some(item) = raw.next().await {
                let value = match item {
                    Ok(value) => value,
                    Err(error) => {
                        let _ = tx.send(Err(error)).await;
                        return;
                    }
                };
                if done {
                    let _ = tx
                        .send(Err(HermitboxError::local(
                            "agent_protocol",
                            "Kernel sent data after done",
                        )))
                        .await;
                    return;
                }
                let event = match validate_kernel_event(value) {
                    Ok(event) => event,
                    Err(error) => {
                        let _ = tx.send(Err(error)).await;
                        return;
                    }
                };
                done = matches!(event, KernelEvent::Done { .. });
                if tx.send(Ok(event)).await.is_err() {
                    return;
                }
            }
            if !done {
                let _ = tx
                    .send(Err(HermitboxError::local(
                        "kernel_interrupted",
                        "Kernel stream ended without completion; inspect the kernel before retrying",
                    )))
                    .await;
            }
        });
        Ok(Box::pin(ReceiverStream(rx)))
    }

    /// Execute `code` and collect all streams, rich outputs and errors into a `KernelResult`.
    pub async fn run(&self, code: &str) -> Result<KernelResult> {
        self.run_with(code, KernelRunOptions::default()).await
    }

    /// Execute `code` with options and collect into a `KernelResult`.
    pub async fn run_with(&self, code: &str, options: KernelRunOptions) -> Result<KernelResult> {
        let mut events = self.stream_with(code, options).await?;
        let mut result = KernelResult::default();
        while let Some(item) = events.next().await {
            result.append(item?)?;
        }
        Ok(result)
    }

    /// Ask the kernel whether `code` is a complete statement.
    pub async fn complete(&self, code: &str) -> Result<KernelCompletion> {
        self.agent
            .request(
                &self.path("/complete").await,
                Method::POST,
                Some(json!({ "code": code })),
                None,
            )
            .await
    }

    /// Interrupt currently running code in this kernel.
    pub async fn interrupt(&self) -> Result<()> {
        self.agent
            .request_empty(&self.path("/interrupt").await, Method::POST, None, None)
            .await
    }

    /// Restart the kernel process and update its handle metadata.
    pub async fn restart(&self) -> Result<KernelView> {
        let next: KernelView = self
            .agent
            .request(&self.path("/restart").await, Method::POST, None, None)
            .await?;
        *self.view.write().await = next.clone();
        Ok(next)
    }

    /// Close and terminate this kernel.
    pub async fn close(&self) -> Result<()> {
        self.agent
            .request_empty(&self.path("").await, Method::DELETE, None, None)
            .await
    }
}

fn validate_kernel_event(value: Value) -> Result<KernelEvent> {
    let event: KernelEvent = serde_json::from_value(value)
        .map_err(|_| HermitboxError::local("agent_protocol", "Invalid kernel event"))?;
    match &event {
        KernelEvent::Stream { stream, .. } if stream != "stdout" && stream != "stderr" => Err(
            HermitboxError::local("agent_protocol", "Invalid kernel event"),
        ),
        KernelEvent::Result { data, .. } | KernelEvent::Display { data, .. }
            if !data.is_object() =>
        {
            Err(HermitboxError::local(
                "agent_protocol",
                "Invalid kernel event",
            ))
        }
        _ => Ok(event),
    }
}
