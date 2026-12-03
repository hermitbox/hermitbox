// SPDX-License-Identifier: Apache-2.0
//! Decoded command and terminal output streams: UTF-8 chunk assembly, line framing and bounded
//! capture helpers. Owns no transport or process handles.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;

use crate::error::{HermitboxError, Result};
use crate::generated::defaults::CAPTURE_BYTES;
use crate::generated::operations::{AgentEvent, AgentResult};
use crate::transport::{BoxStream, ReceiverStream, next_or_closed};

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

/// Decoded output or exit event from an agent process or terminal stream.
#[derive(Debug, Clone)]
pub(crate) enum OutputEvent {
    Chunk {
        stream: StreamName,
        data: String,
        truncated: bool,
    },
    Exit(AgentResult),
}

/// Decode base64 `AgentEvent` frames into incremental UTF-8 chunks and the terminal exit result.
pub(crate) fn decode_output(mut events: BoxStream<AgentEvent>) -> BoxStream<OutputEvent> {
    let (tx, rx) = mpsc::channel::<Result<OutputEvent>>(64);
    tokio::spawn(async move {
        let mut stdout_buf = Utf8StreamDecoder::default();
        let mut stderr_buf = Utf8StreamDecoder::default();
        while let Some(item) = next_or_closed(&mut events, &tx).await {
            let event = match item {
                Ok(event) => event,
                Err(error) => {
                    let _ = tx.send(Err(error)).await;
                    return;
                }
            };
            match event {
                AgentEvent::Output { bytes, stream } => {
                    let stream_name = match stream.as_str() {
                        "stdout" => StreamName::Stdout,
                        "stderr" => StreamName::Stderr,
                        _ => {
                            let _ = tx
                                .send(Err(HermitboxError::local(
                                    "agent_protocol",
                                    "Unknown output stream",
                                )))
                                .await;
                            return;
                        }
                    };
                    let decoded = match BASE64.decode(&bytes) {
                        Ok(raw) => raw,
                        Err(error) => {
                            let _ = tx
                                .send(Err(HermitboxError::local(
                                    "agent_protocol",
                                    format!("Invalid output base64: {error}"),
                                )))
                                .await;
                            return;
                        }
                    };
                    let decoder = match stream_name {
                        StreamName::Stdout => &mut stdout_buf,
                        StreamName::Stderr => &mut stderr_buf,
                    };
                    let text = decoder.push(&decoded);
                    if !text.is_empty()
                        && tx
                            .send(Ok(OutputEvent::Chunk {
                                stream: stream_name,
                                data: text,
                                truncated: false,
                            }))
                            .await
                            .is_err()
                    {
                        return;
                    }
                }
                AgentEvent::Truncated => {
                    if tx
                        .send(Ok(OutputEvent::Chunk {
                            stream: StreamName::Stdout,
                            data: String::new(),
                            truncated: true,
                        }))
                        .await
                        .is_err()
                    {
                        return;
                    }
                }
                AgentEvent::Exit { result } => {
                    let stdout_tail = stdout_buf.finish();
                    if !stdout_tail.is_empty()
                        && tx
                            .send(Ok(OutputEvent::Chunk {
                                stream: StreamName::Stdout,
                                data: stdout_tail,
                                truncated: false,
                            }))
                            .await
                            .is_err()
                    {
                        return;
                    }
                    let stderr_tail = stderr_buf.finish();
                    if !stderr_tail.is_empty()
                        && tx
                            .send(Ok(OutputEvent::Chunk {
                                stream: StreamName::Stderr,
                                data: stderr_tail,
                                truncated: false,
                            }))
                            .await
                            .is_err()
                    {
                        return;
                    }
                    if result.stdout_truncated
                        && tx
                            .send(Ok(OutputEvent::Chunk {
                                stream: StreamName::Stdout,
                                data: String::new(),
                                truncated: true,
                            }))
                            .await
                            .is_err()
                    {
                        return;
                    }
                    if result.stderr_truncated
                        && tx
                            .send(Ok(OutputEvent::Chunk {
                                stream: StreamName::Stderr,
                                data: String::new(),
                                truncated: true,
                            }))
                            .await
                            .is_err()
                    {
                        return;
                    }
                    let _ = tx.send(Ok(OutputEvent::Exit(result))).await;
                    // Close at the protocol's exit event without waiting for an intermediary EOF.
                    return;
                }
            }
        }
    });
    Box::pin(ReceiverStream(rx))
}

/// Convert raw agent events into a stream of decoded non-empty stdout/stderr chunks.
/// Yields `Err(HermitboxError { code: "exec_interrupted", .. })` if the stream ends before an
/// exit event (unless `closed_locally` is set by an explicit client terminal close), or
/// `Err(HermitboxError { code: "output_truncated", .. })` after delivering surviving chunks if
/// the agent reported replay or capture truncation.
pub(crate) fn chunks_from_events(
    events: BoxStream<AgentEvent>,
    closed_locally: Option<Arc<AtomicBool>>,
) -> BoxStream<Chunk> {
    let mut decoded = decode_output(events);
    let (tx, rx) = mpsc::channel::<Result<Chunk>>(64);
    tokio::spawn(async move {
        let mut truncated = false;
        let mut exited = false;
        while let Some(item) = next_or_closed(&mut decoded, &tx).await {
            match item {
                Ok(OutputEvent::Chunk {
                    stream,
                    data,
                    truncated: is_truncated,
                }) => {
                    truncated |= is_truncated;
                    if !data.is_empty() && tx.send(Ok(Chunk { stream, data })).await.is_err() {
                        return;
                    }
                }
                Ok(OutputEvent::Exit(result)) => {
                    exited = true;
                    truncated |= result.stdout_truncated || result.stderr_truncated;
                }
                Err(error) => {
                    let _ = tx.send(Err(error)).await;
                    return;
                }
            }
        }
        let allow_close = closed_locally
            .as_ref()
            .is_some_and(|flag| flag.load(Ordering::Acquire));
        if !exited && !allow_close {
            let _ = tx
                .send(Err(HermitboxError::local(
                    "exec_interrupted",
                    "Process stream ended before exit",
                )))
                .await;
        } else if truncated {
            let _ = tx
                .send(Err(HermitboxError::local(
                    "output_truncated",
                    "Process output was truncated by the agent; use events() to inspect raw frames",
                )))
                .await;
        }
    });
    Box::pin(ReceiverStream(rx))
}

/// Split decoded stdout/stderr chunks into complete lines with bounded per-stream buffers.
pub(crate) fn lines_stream(mut chunks: BoxStream<Chunk>) -> BoxStream<String> {
    let (tx, rx) = mpsc::channel::<Result<String>>(64);
    tokio::spawn(async move {
        let mut stdout_rest = String::new();
        let mut stderr_rest = String::new();
        while let Some(item) = next_or_closed(&mut chunks, &tx).await {
            let chunk = match item {
                Ok(chunk) => chunk,
                Err(error) => {
                    if error.code == "output_truncated" {
                        for leftover in [stdout_rest, stderr_rest] {
                            if !leftover.is_empty() && tx.send(Ok(leftover)).await.is_err() {
                                return;
                            }
                        }
                    }
                    let _ = tx.send(Err(error)).await;
                    return;
                }
            };
            let rest = match chunk.stream {
                StreamName::Stdout => &mut stdout_rest,
                StreamName::Stderr => &mut stderr_rest,
            };
            let mut slice = chunk.data.as_str();
            while let Some(pos) = slice.find('\n') {
                let segment = &slice[..pos];
                if rest.len() + segment.len() > CAPTURE_BYTES {
                    let _ = tx
                        .send(Err(HermitboxError::local(
                            "line_too_long",
                            "Output line exceeds the bounded line buffer",
                        )))
                        .await;
                    return;
                }
                rest.push_str(segment);
                let line = rest.trim_end_matches('\r').to_owned();
                rest.clear();
                if tx.send(Ok(line)).await.is_err() {
                    return;
                }
                slice = &slice[pos + 1..];
            }
            if rest.len() + slice.len() > CAPTURE_BYTES {
                let _ = tx
                    .send(Err(HermitboxError::local(
                        "line_too_long",
                        "Output line exceeds the bounded line buffer",
                    )))
                    .await;
                return;
            }
            rest.push_str(slice);
        }
        for leftover in [stdout_rest, stderr_rest] {
            if !leftover.is_empty() && tx.send(Ok(leftover)).await.is_err() {
                return;
            }
        }
    });
    Box::pin(ReceiverStream(rx))
}

#[derive(Default)]
pub(crate) struct Utf8StreamDecoder {
    pending: Vec<u8>,
}

impl Utf8StreamDecoder {
    pub(crate) fn push(&mut self, bytes: &[u8]) -> String {
        self.pending.extend_from_slice(bytes);
        let mut out = String::new();
        loop {
            match std::str::from_utf8(&self.pending) {
                Ok(valid) => {
                    out.push_str(valid);
                    self.pending.clear();
                    break;
                }
                Err(error) => {
                    let valid_up_to = error.valid_up_to();
                    if valid_up_to > 0 {
                        if let Ok(prefix) = std::str::from_utf8(&self.pending[..valid_up_to]) {
                            out.push_str(prefix);
                        }
                        self.pending.drain(..valid_up_to);
                    }
                    if let Some(len) = error.error_len() {
                        out.push('\u{FFFD}');
                        self.pending.drain(..len);
                    } else {
                        break;
                    }
                }
            }
        }
        out
    }

    pub(crate) fn finish(&mut self) -> String {
        if self.pending.is_empty() {
            return String::new();
        }
        let out = String::from_utf8_lossy(&self.pending).into_owned();
        self.pending.clear();
        out
    }
}

/// Ensure bounded capture room for stdout/stderr accumulation.
pub(crate) fn push_bounded(target: &mut String, data: &str, truncated: &mut bool) {
    let remaining = CAPTURE_BYTES.saturating_sub(target.len());
    if data.len() <= remaining {
        target.push_str(data);
    } else {
        let mut cut = remaining;
        while cut > 0 && !data.is_char_boundary(cut) {
            cut -= 1;
        }
        target.push_str(&data[..cut]);
        *truncated = true;
    }
}

#[cfg(test)]
mod tests {
    use futures_util::StreamExt;

    use super::*;

    #[tokio::test]
    async fn lines_stream_enforces_budget_per_line_across_chunk_boundaries() {
        let long_valid = "a".repeat(CAPTURE_BYTES - 1);
        let input: BoxStream<Chunk> = Box::pin(futures_util::stream::iter([
            Ok(Chunk {
                stream: StreamName::Stdout,
                data: long_valid.clone(),
            }),
            Ok(Chunk {
                stream: StreamName::Stdout,
                data: "\nx\n".to_owned(),
            }),
        ]));
        let mut lines = lines_stream(input);
        assert_eq!(lines.next().await.expect("first").expect("ok"), long_valid);
        assert_eq!(lines.next().await.expect("second").expect("ok"), "x");
        assert!(lines.next().await.is_none());

        let too_long: BoxStream<Chunk> = Box::pin(futures_util::stream::iter([Ok(Chunk {
            stream: StreamName::Stdout,
            data: format!("{}\n", "b".repeat(CAPTURE_BYTES + 1)),
        })]));
        let mut over = lines_stream(too_long);
        let err = over
            .next()
            .await
            .expect("error")
            .expect_err("line over CAPTURE_BYTES must fail");
        assert_eq!(err.code, "line_too_long");
    }

    #[tokio::test]
    async fn chunks_and_lines_surface_replay_truncation_after_surviving_output() {
        let events: BoxStream<AgentEvent> = Box::pin(futures_util::stream::iter([
            Ok(AgentEvent::Truncated),
            Ok(AgentEvent::Output {
                stream: "stdout".to_owned(),
                bytes: BASE64.encode("kept-line\ntail"),
            }),
            Ok(AgentEvent::Exit {
                result: AgentResult {
                    code: Some(0),
                    duration_ms: 5,
                    killed: false,
                    stderr_truncated: false,
                    stdout_truncated: false,
                    timed_out: false,
                },
            }),
        ]));
        let mut lines = lines_stream(chunks_from_events(events, None));
        assert_eq!(
            lines.next().await.expect("first line").expect("ok"),
            "kept-line"
        );
        assert_eq!(lines.next().await.expect("tail line").expect("ok"), "tail");
        let err = lines
            .next()
            .await
            .expect("truncation error")
            .expect_err("truncated stream must not end in plain EOF");
        assert_eq!(err.code, "output_truncated");
        assert!(lines.next().await.is_none());
    }

    #[tokio::test]
    async fn chunks_surface_exit_truncation_flags() {
        let events: BoxStream<AgentEvent> = Box::pin(futures_util::stream::iter([
            Ok(AgentEvent::Output {
                stream: "stderr".to_owned(),
                bytes: BASE64.encode("warn\n"),
            }),
            Ok(AgentEvent::Exit {
                result: AgentResult {
                    code: Some(0),
                    duration_ms: 5,
                    killed: false,
                    stderr_truncated: true,
                    stdout_truncated: false,
                    timed_out: false,
                },
            }),
        ]));
        let mut chunks = chunks_from_events(events, None);
        assert_eq!(
            chunks.next().await.expect("chunk").expect("ok"),
            Chunk {
                stream: StreamName::Stderr,
                data: "warn\n".to_owned(),
            }
        );
        let err = chunks
            .next()
            .await
            .expect("truncation error")
            .expect_err("exit truncation flag must surface error");
        assert_eq!(err.code, "output_truncated");
        assert!(chunks.next().await.is_none());
    }

    #[tokio::test]
    async fn chunks_and_lines_surface_exec_interrupted_when_exit_is_missing() {
        let events: BoxStream<AgentEvent> =
            Box::pin(futures_util::stream::iter([Ok(AgentEvent::Output {
                stream: "stdout".to_owned(),
                bytes: BASE64.encode("first\npartial"),
            })]));
        let mut lines = lines_stream(chunks_from_events(events, None));
        assert_eq!(lines.next().await.expect("first").expect("ok"), "first");
        let err = lines
            .next()
            .await
            .expect("interrupted error")
            .expect_err("EOF before exit must fail with exec_interrupted");
        assert_eq!(err.code, "exec_interrupted");
        assert!(lines.next().await.is_none());

        let closed = Arc::new(AtomicBool::new(true));
        let term_events: BoxStream<AgentEvent> =
            Box::pin(futures_util::stream::iter([Ok(AgentEvent::Output {
                stream: "stdout".to_owned(),
                bytes: BASE64.encode("bye\n"),
            })]));
        let mut term = chunks_from_events(term_events, Some(closed));
        assert_eq!(term.next().await.expect("chunk").expect("ok").data, "bye\n");
        assert!(term.next().await.is_none());
    }
}
