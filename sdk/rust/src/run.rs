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

use crate::agent::{OutputEvent, Process, decode_output, push_bounded};
use crate::duration::DurationSpec;
use crate::error::{HermitboxError, Result};
use crate::generated::defaults::CAPTURE_BYTES;
use crate::transport::{BoxStream, ReceiverStream};

/// Stream channel for decoded command output chunks.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StreamName {
    Stdout,
    Stderr,
}

/// One decoded output chunk from stdout or stderr.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Chunk {
    pub stream: StreamName,
    pub data: String,
}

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

/// Eagerly started command stream. Live chunks can be consumed once via `Stream` or `lines()`,
/// while `result()` always returns the final bounded `RunResult` without restarting the command.
pub struct CommandStream {
    chunks: Option<mpsc::Receiver<Result<Chunk>>>,
    held_bytes: Arc<StdMutex<usize>>,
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
        let (chunk_tx, chunk_rx) = mpsc::channel::<Result<Chunk>>(1024);
        let (result_tx, result_rx) = oneshot::channel::<Result<RunResult>>();
        let held_bytes = Arc::new(StdMutex::new(0usize));
        let held_for_task = Arc::clone(&held_bytes);

        tokio::spawn(async move {
            let outcome =
                observe_command(spawn_process, observe.then_some((chunk_tx, held_for_task))).await;
            let _ = result_tx.send(outcome);
        });

        Self {
            chunks: observe.then_some(chunk_rx),
            held_bytes,
            result_rx: Some(result_rx),
            cached_result: None,
        }
    }

    /// Await the final bounded command result without starting the command again.
    pub async fn result(&mut self) -> Result<RunResult> {
        if let Some(cached) = &self.cached_result {
            return cached.clone();
        }
        let outcome = match self.result_rx.take() {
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
        let held = Arc::clone(&self.held_bytes);
        let chunk_stream: BoxStream<Chunk> = Box::pin(TrackedChunkStream { rx, held });
        Ok(lines_stream(chunk_stream))
    }
}

struct TrackedChunkStream {
    rx: mpsc::Receiver<Result<Chunk>>,
    held: Arc<StdMutex<usize>>,
}

impl Stream for TrackedChunkStream {
    type Item = Result<Chunk>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        match self.rx.poll_recv(cx) {
            Poll::Ready(Some(Ok(chunk))) => {
                if let Ok(mut guard) = self.held.lock() {
                    *guard = guard.saturating_sub(chunk.data.len());
                }
                Poll::Ready(Some(Ok(chunk)))
            }
            other => other,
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
            Poll::Ready(Some(Ok(chunk))) => {
                if let Ok(mut guard) = self.held_bytes.lock() {
                    *guard = guard.saturating_sub(chunk.data.len());
                }
                Poll::Ready(Some(Ok(chunk)))
            }
            Poll::Ready(Some(Err(error))) => {
                self.chunks = None;
                Poll::Ready(Some(Err(error)))
            }
            Poll::Ready(None) => {
                self.chunks = None;
                Poll::Ready(None)
            }
            Poll::Pending => Poll::Pending,
        }
    }
}

type ChunkObserver = (mpsc::Sender<Result<Chunk>>, Arc<StdMutex<usize>>);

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
            if let Some((tx, _)) = observer {
                let _ = tx.send(Err(error.clone())).await;
            }
            return Err(error);
        }
    };
    let events = match process.events().await {
        Ok(events) => events,
        Err(error) => {
            if let Some((tx, _)) = observer {
                let _ = tx.send(Err(error.clone())).await;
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
                if let Some((tx, _)) = observer
                    && !stream_failed
                {
                    let _ = tx.send(Err(error.clone())).await;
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
                if let Some((tx, held)) = &observer
                    && !stream_failed
                    && !data.is_empty()
                {
                    let overflow = {
                        let mut guard = held
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                        if *guard + data.len() > CAPTURE_BYTES {
                            *guard = 0;
                            true
                        } else {
                            *guard += data.len();
                            false
                        }
                    };
                    if overflow {
                        stream_failed = true;
                        let _ = tx.try_send(Err(HermitboxError::local(
                            "stream_overflow",
                            "Command output consumer fell behind; result remains available",
                        )));
                        observer = None;
                    } else if let Err(error) = tx.try_send(Ok(Chunk { stream, data })) {
                        if matches!(error, mpsc::error::TrySendError::Full(_)) {
                            stream_failed = true;
                            let _ = tx.try_send(Err(HermitboxError::local(
                                "stream_overflow",
                                "Command output consumer fell behind; result remains available",
                            )));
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
        if let Some((tx, _)) = observer
            && !stream_failed
        {
            let _ = tx.send(Err(error.clone())).await;
        }
        return Err(error);
    }
    Ok(result)
}

/// Split decoded stdout/stderr chunks into complete lines with bounded per-stream buffers.
pub(crate) fn lines_stream(mut chunks: BoxStream<Chunk>) -> BoxStream<String> {
    let (tx, rx) = mpsc::channel::<Result<String>>(64);
    tokio::spawn(async move {
        let mut stdout_rest = String::new();
        let mut stderr_rest = String::new();
        while let Some(item) = chunks.next().await {
            let chunk = match item {
                Ok(chunk) => chunk,
                Err(error) => {
                    let _ = tx.send(Err(error)).await;
                    return;
                }
            };
            let rest = match chunk.stream {
                StreamName::Stdout => &mut stdout_rest,
                StreamName::Stderr => &mut stderr_rest,
            };
            if rest.len() + chunk.data.len() > CAPTURE_BYTES {
                let _ = tx
                    .send(Err(HermitboxError::local(
                        "line_too_long",
                        "Output line exceeds the bounded line buffer",
                    )))
                    .await;
                return;
            }
            rest.push_str(&chunk.data);
            while let Some(pos) = rest.find('\n') {
                let line = rest[..pos].trim_end_matches('\r').to_owned();
                rest.drain(..=pos);
                if tx.send(Ok(line)).await.is_err() {
                    return;
                }
            }
        }
        for leftover in [stdout_rest, stderr_rest] {
            if !leftover.is_empty() && tx.send(Ok(leftover)).await.is_err() {
                return;
            }
        }
    });
    Box::pin(ReceiverStream(rx))
}
