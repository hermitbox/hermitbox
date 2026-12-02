// SPDX-License-Identifier: Apache-2.0
//! Eager command observation with bounded output capture and one live consumer. Execution itself
//! belongs to the sandbox agent.

use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex as StdMutex};
use std::task::{Context, Poll};

use futures_core::Stream;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, oneshot};

use crate::agent::Process;
use crate::duration::DurationSpec;
use crate::error::{HermitboxError, Result};
use crate::generated::defaults::CAPTURE_BYTES;
use crate::stream::{Chunk, OutputEvent, StreamName, decode_output, lines_stream, push_bounded};
use crate::transport::BoxStream;

/// Options for `Sandbox::run_with`, `Sandbox::stream_with`, and `Hermitbox::run`.
#[derive(Debug, Clone, Default)]
pub struct RunOptions {
    pub timeout: Option<DurationSpec>,
    pub env: BTreeMap<String, String>,
    pub cwd: Option<String>,
    pub stdin: Option<Vec<u8>>,
    pub idempotency_key: Option<String>,
}

impl RunOptions {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn timeout(mut self, value: impl Into<DurationSpec>) -> Self {
        self.timeout = Some(value.into());
        self
    }

    pub fn env(mut self, values: BTreeMap<String, String>) -> Self {
        self.env = values;
        self
    }

    pub fn env_var(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.env.insert(key.into(), value.into());
        self
    }

    pub fn cwd(mut self, cwd: impl Into<String>) -> Self {
        self.cwd = Some(cwd.into());
        self
    }

    pub fn stdin(mut self, input: impl AsRef<[u8]>) -> Self {
        self.stdin = Some(input.as_ref().to_vec());
        self
    }

    pub fn idempotency_key(mut self, key: impl Into<String>) -> Self {
        self.idempotency_key = Some(key.into());
        self
    }
}

/// Bounded result returned when a command exits.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunResult {
    pub stdout: String,
    pub stderr: String,
    pub code: Option<i64>,
    pub timed_out: bool,
    pub killed: bool,
    pub duration_ms: u64,
    pub stdout_truncated: bool,
    pub stderr_truncated: bool,
}

#[derive(Default)]
struct StreamBudget {
    held_bytes: usize,
    error: Option<HermitboxError>,
}

impl StreamBudget {
    fn record_error(budget: &StdMutex<Self>, error: HermitboxError) {
        let mut guard = budget
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.held_bytes = 0;
        if guard.error.is_none() {
            guard.error = Some(error);
        }
    }

    fn record_overflow(budget: &StdMutex<Self>) {
        Self::record_error(
            budget,
            HermitboxError::local(
                "stream_overflow",
                "Command output consumer fell behind; result remains available",
            ),
        );
    }

    fn take_error(budget: &StdMutex<Self>) -> Option<HermitboxError> {
        budget
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .error
            .take()
    }
}

/// Eagerly started command stream. Live chunks can be consumed once via `Stream` or `lines()`,
/// while `result()` always returns the final bounded `RunResult` without restarting the command.
pub struct CommandStream {
    chunks: Option<mpsc::Receiver<Chunk>>,
    budget: Arc<StdMutex<StreamBudget>>,
    result_rx: Option<oneshot::Receiver<Result<RunResult>>>,
    cached_result: Option<Result<RunResult>>,
}

impl std::fmt::Debug for CommandStream {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CommandStream").finish()
    }
}

impl CommandStream {
    /// Start observing a command eagerly on the Tokio runtime as soon as this handle is created.
    pub(crate) fn start<F>(spawn_process: F, observe: bool) -> Self
    where
        F: Future<Output = Result<Process>> + Send + 'static,
    {
        let (chunk_tx, chunk_rx) = mpsc::channel::<Chunk>(1024);
        let (result_tx, result_rx) = oneshot::channel::<Result<RunResult>>();
        let budget = Arc::new(StdMutex::new(StreamBudget::default()));
        let budget_for_task = Arc::clone(&budget);

        tokio::spawn(async move {
            let outcome = observe_command(
                spawn_process,
                observe.then_some((chunk_tx, budget_for_task)),
            )
            .await;
            let _ = result_tx.send(outcome);
        });

        Self {
            chunks: observe.then_some(chunk_rx),
            budget,
            result_rx: Some(result_rx),
            cached_result: None,
        }
    }

    /// Await the final bounded command result without starting the command again.
    pub async fn result(&mut self) -> Result<RunResult> {
        if let Some(cached) = &self.cached_result {
            return cached.clone();
        }
        let outcome = match self.result_rx.as_mut() {
            Some(rx) => rx.await.unwrap_or_else(|_| {
                Err(HermitboxError::local(
                    "exec_interrupted",
                    "Command observation task terminated unexpectedly",
                ))
            }),
            None => Err(HermitboxError::local(
                "exec_interrupted",
                "Command result unavailable",
            )),
        };
        self.result_rx = None;
        self.cached_result = Some(outcome.clone());
        outcome
    }

    /// Take a live stream of complete lines across stdout and stderr. `result()` remains usable
    /// on this `CommandStream` afterwards.
    pub fn lines(&mut self) -> Result<BoxStream<String>> {
        let rx = self.chunks.take().ok_or_else(|| {
            HermitboxError::local(
                "stream_consumed",
                "A command stream has one consumer; use result() for its result",
            )
        })?;
        let budget = Arc::clone(&self.budget);
        let chunk_stream: BoxStream<Chunk> = Box::pin(TrackedChunkStream { rx, budget });
        Ok(lines_stream(chunk_stream))
    }
}

struct TrackedChunkStream {
    rx: mpsc::Receiver<Chunk>,
    budget: Arc<StdMutex<StreamBudget>>,
}

impl Stream for TrackedChunkStream {
    type Item = Result<Chunk>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        match self.rx.poll_recv(cx) {
            Poll::Ready(Some(chunk)) => {
                if let Ok(mut guard) = self.budget.lock() {
                    guard.held_bytes = guard.held_bytes.saturating_sub(chunk.data.len());
                }
                Poll::Ready(Some(Ok(chunk)))
            }
            Poll::Ready(None) => match StreamBudget::take_error(&self.budget) {
                Some(error) => Poll::Ready(Some(Err(error))),
                None => Poll::Ready(None),
            },
            Poll::Pending => Poll::Pending,
        }
    }
}

impl Stream for CommandStream {
    type Item = Result<Chunk>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let Some(rx) = self.chunks.as_mut() else {
            return Poll::Ready(None);
        };
        match rx.poll_recv(cx) {
            Poll::Ready(Some(chunk)) => {
                if let Ok(mut guard) = self.budget.lock() {
                    guard.held_bytes = guard.held_bytes.saturating_sub(chunk.data.len());
                }
                Poll::Ready(Some(Ok(chunk)))
            }
            Poll::Ready(None) => {
                self.chunks = None;
                match StreamBudget::take_error(&self.budget) {
                    Some(error) => Poll::Ready(Some(Err(error))),
                    None => Poll::Ready(None),
                }
            }
            Poll::Pending => Poll::Pending,
        }
    }
}

type ChunkObserver = (mpsc::Sender<Chunk>, Arc<StdMutex<StreamBudget>>);

async fn observe_command<F>(
    spawn_process: F,
    mut observer: Option<ChunkObserver>,
) -> Result<RunResult>
where
    F: Future<Output = Result<Process>>,
{
    let process = match spawn_process.await {
        Ok(process) => process,
        Err(error) => {
            if let Some((_, budget)) = observer.take() {
                StreamBudget::record_error(&budget, error.clone());
            }
            return Err(error);
        }
    };
    let events = match process.events().await {
        Ok(events) => events,
        Err(error) => {
            if let Some((_, budget)) = observer.take() {
                StreamBudget::record_error(&budget, error.clone());
            }
            return Err(error);
        }
    };
    let mut decoded = decode_output(events);
    let mut result = RunResult::default();
    let mut exited = false;
    let mut stream_failed = false;

    while let Some(item) = decoded.next().await {
        let event = match item {
            Ok(event) => event,
            Err(error) => {
                if let Some((_, budget)) = observer.take()
                    && !stream_failed
                {
                    StreamBudget::record_error(&budget, error.clone());
                }
                return Err(error);
            }
        };
        match event {
            OutputEvent::Exit(exit) => {
                result.code = exit.code;
                result.timed_out = exit.timed_out;
                result.killed = exit.killed;
                result.duration_ms = exit.duration_ms;
                exited = true;
            }
            OutputEvent::Chunk {
                stream,
                data,
                truncated,
            } => {
                match stream {
                    StreamName::Stdout => {
                        push_bounded(&mut result.stdout, &data, &mut result.stdout_truncated);
                        if truncated {
                            result.stdout_truncated = true;
                        }
                    }
                    StreamName::Stderr => {
                        push_bounded(&mut result.stderr, &data, &mut result.stderr_truncated);
                        if truncated {
                            result.stderr_truncated = true;
                        }
                    }
                }
                if let Some((tx, budget)) = &observer
                    && !stream_failed
                    && !data.is_empty()
                {
                    let overflow = {
                        let mut guard = budget
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                        if guard.held_bytes + data.len() > CAPTURE_BYTES {
                            true
                        } else {
                            guard.held_bytes += data.len();
                            false
                        }
                    };
                    if overflow {
                        StreamBudget::record_overflow(budget);
                        stream_failed = true;
                        observer = None;
                    } else if let Err(error) = tx.try_send(Chunk { stream, data }) {
                        if matches!(error, mpsc::error::TrySendError::Full(_)) {
                            StreamBudget::record_overflow(budget);
                            stream_failed = true;
                        }
                        observer = None;
                    }
                }
            }
        }
    }

    if !exited {
        let error = HermitboxError::local(
            "exec_interrupted",
            "Command ended without an exit result; its outcome is unknown",
        );
        if let Some((_, budget)) = observer.take()
            && !stream_failed
        {
            StreamBudget::record_error(&budget, error.clone());
        }
        return Err(error);
    }
    Ok(result)
}
