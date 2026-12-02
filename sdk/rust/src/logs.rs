// SPDX-License-Identifier: Apache-2.0
//! Log record types and bounded per-process log frame decoder for sandbox logs.

use std::collections::{HashMap, VecDeque};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use serde::{Deserialize, Serialize};
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;
use tokio::sync::mpsc;

use crate::error::{HermitboxError, Result};
use crate::generated::defaults::{CAPTURE_BYTES, LOG_PROCESS};
use crate::generated::operations::{AgentLogChunk, AgentLogFrame, LogStreamKind};
use crate::stream::{StreamName, Utf8StreamDecoder};
use crate::transport::{BoxStream, ReceiverStream};

/// Options for `Sandbox::logs`.
#[derive(Debug, Clone, Default)]
pub struct LogsOptions {
    pub tail: Option<u64>,
    pub since: Option<String>,
    pub follow: bool,
}

impl LogsOptions {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn tail(mut self, count: u64) -> Self {
        self.tail = Some(count);
        self
    }

    pub fn since(mut self, timestamp: impl Into<String>) -> Self {
        self.since = Some(timestamp.into());
        self
    }

    pub fn follow(mut self, follow: bool) -> Self {
        self.follow = follow;
        self
    }
}

/// One decoded line or truncation gap yielded by `Sandbox::logs`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum LogRecord {
    Line {
        process: String,
        ts: String,
        stream: StreamName,
        line: String,
    },
    Gap {
        event: String,
        reason: String,
    },
}

fn gap_record() -> LogRecord {
    LogRecord::Gap {
        event: "gap".to_owned(),
        reason: "Agent log history or subscriber output was truncated".to_owned(),
    }
}

struct PendingChannel {
    process: String,
    stream: StreamName,
    at_ms: i64,
    text: String,
    beginning: bool,
    decoder: Utf8StreamDecoder,
}

struct DecoderState {
    since_ms: i64,
    channels: HashMap<(String, StreamName), PendingChannel>,
    order: VecDeque<(String, StreamName)>,
    buffered: usize,
}

impl DecoderState {
    fn new(since_ms: i64) -> Self {
        Self {
            since_ms,
            channels: HashMap::new(),
            order: VecDeque::new(),
            buffered: 0,
        }
    }

    fn emit_line(&self, item: &PendingChannel, text: String) -> Option<LogRecord> {
        if item.at_ms < self.since_ms {
            return None;
        }
        let ts = format_millis(item.at_ms);
        Some(LogRecord::Line {
            process: item.process.clone(),
            ts,
            stream: item.stream,
            line: text,
        })
    }

    fn flush(&mut self, key: &(String, StreamName)) -> Vec<LogRecord> {
        self.order.retain(|existing| existing != key);
        let Some(mut item) = self.channels.remove(key) else {
            return Vec::new();
        };
        self.buffered = self.buffered.saturating_sub(item.text.len());
        let tail = item.decoder.finish();
        item.text.push_str(&tail);
        if item.text.is_empty() {
            return Vec::new();
        }
        let text = std::mem::take(&mut item.text);
        self.emit_line(&item, text).into_iter().collect()
    }

    fn finish_all(&mut self) -> Vec<LogRecord> {
        let mut out = Vec::new();
        while let Some(key) = self.order.pop_front() {
            out.extend(self.flush(&key));
        }
        out
    }

    fn read_chunk(&mut self, chunk: AgentLogChunk) -> Result<Vec<LogRecord>> {
        let owner = chunk.process.unwrap_or_else(|| LOG_PROCESS.to_owned());
        match chunk.stream {
            LogStreamKind::End => {
                let mut out = self.flush(&(owner.clone(), StreamName::Stdout));
                out.extend(self.flush(&(owner, StreamName::Stderr)));
                return Ok(out);
            }
            LogStreamKind::Gap => {
                let _ = self.flush(&(owner.clone(), StreamName::Stdout));
                let _ = self.flush(&(owner, StreamName::Stderr));
                return Ok(vec![gap_record()]);
            }
            LogStreamKind::Stdout | LogStreamKind::Stderr => {}
        }
        let stream = match chunk.stream {
            LogStreamKind::Stdout => StreamName::Stdout,
            LogStreamKind::Stderr => StreamName::Stderr,
            _ => unreachable!(),
        };
        let key = (owner.clone(), stream);
        if !self.channels.contains_key(&key) {
            self.order.push_back(key.clone());
            self.channels.insert(
                key.clone(),
                PendingChannel {
                    process: owner,
                    stream,
                    at_ms: chunk.at as i64,
                    text: String::new(),
                    beginning: true,
                    decoder: Utf8StreamDecoder::default(),
                },
            );
        }
        let raw_bytes = BASE64.decode(&chunk.bytes).map_err(|error| {
            HermitboxError::local(
                "agent_protocol",
                format!("Invalid log chunk base64: {error}"),
            )
        })?;
        let mut out = Vec::new();
        let item = self.channels.get_mut(&key).expect("channel inserted above");
        self.buffered = self.buffered.saturating_sub(item.text.len());
        if !raw_bytes.is_empty() {
            if item.beginning {
                item.at_ms = chunk.at as i64;
            }
            item.beginning = raw_bytes.last() == Some(&b'\n');
        }
        let decoded = item.decoder.push(&raw_bytes);
        item.text.push_str(&decoded);

        let mut start = 0usize;
        loop {
            let remaining = &item.text[start..];
            let newline = remaining.find('\n');
            if newline.is_none() && remaining.len() < CAPTURE_BYTES {
                break;
            }
            let mut size = match newline {
                Some(pos) => pos.min(CAPTURE_BYTES),
                None => CAPTURE_BYTES,
            };
            while size > 0 && !remaining.is_char_boundary(size) {
                size -= 1;
            }
            if size == 0 && !remaining.is_empty() && newline != Some(0) {
                size = remaining.chars().next().map_or(0, char::len_utf8);
            }
            let line = remaining[..size].trim_end_matches('\r').to_owned();
            if item.at_ms >= self.since_ms {
                out.push(LogRecord::Line {
                    process: item.process.clone(),
                    ts: format_millis(item.at_ms),
                    stream: item.stream,
                    line,
                });
            }
            start += size + usize::from(newline == Some(size));
            item.at_ms = chunk.at as i64;
        }
        if start > 0 {
            item.text.drain(..start);
        }
        self.buffered += item.text.len();

        while self.buffered > CAPTURE_BYTES || self.channels.len() > 512 {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            out.extend(self.flush(&oldest));
        }
        Ok(out)
    }
}

/// Decode raw `AgentLogFrame` items into bounded `LogRecord` lines and gaps.
pub fn decode_log_frames(
    mut frames: BoxStream<AgentLogFrame>,
    options: LogsOptions,
) -> Result<BoxStream<LogRecord>> {
    let since_ms = match &options.since {
        None => i64::MIN,
        Some(raw) => OffsetDateTime::parse(raw, &Rfc3339)
            .map_err(|_| HermitboxError::local("invalid_timestamp", "since is a timestamp"))?
            .unix_timestamp_nanos()
            .div_euclid(1_000_000) as i64,
    };
    let (tx, rx) = mpsc::channel::<Result<LogRecord>>(64);
    tokio::spawn(async move {
        let mut state = DecoderState::new(since_ms);
        while let Some(item) = crate::transport::next_or_closed(&mut frames, &tx).await {
            let frame = match item {
                Ok(frame) => frame,
                Err(error) => {
                    let _ = tx.send(Err(error)).await;
                    return;
                }
            };
            match frame {
                AgentLogFrame::Replay { chunks } => {
                    let tail = options.tail.map(|v| v as usize);
                    let mut kept = VecDeque::new();
                    for chunk in chunks {
                        let records = match state.read_chunk(chunk) {
                            Ok(records) => records,
                            Err(error) => {
                                let _ = tx.send(Err(error)).await;
                                return;
                            }
                        };
                        if !push_replay(&tx, &mut kept, tail, records).await {
                            return;
                        }
                    }
                    if !options.follow {
                        let flushed = state.finish_all();
                        if !push_replay(&tx, &mut kept, tail, flushed).await {
                            return;
                        }
                    }
                    for record in kept {
                        if tx.send(Ok(record)).await.is_err() {
                            return;
                        }
                    }
                }
                AgentLogFrame::Chunk { chunk } => match state.read_chunk(chunk) {
                    Ok(records) => {
                        for record in records {
                            if tx.send(Ok(record)).await.is_err() {
                                return;
                            }
                        }
                    }
                    Err(error) => {
                        let _ = tx.send(Err(error)).await;
                        return;
                    }
                },
                AgentLogFrame::Gap => {
                    state.channels.clear();
                    state.order.clear();
                    state.buffered = 0;
                    if tx.send(Ok(gap_record())).await.is_err() {
                        return;
                    }
                }
            }
        }
        if options.follow {
            for record in state.finish_all() {
                if tx.send(Ok(record)).await.is_err() {
                    return;
                }
            }
        }
    });
    Ok(Box::pin(ReceiverStream(rx)))
}

async fn push_replay(
    tx: &mpsc::Sender<Result<LogRecord>>,
    kept: &mut VecDeque<LogRecord>,
    tail: Option<usize>,
    records: Vec<LogRecord>,
) -> bool {
    match tail {
        None => {
            for record in records {
                if tx.send(Ok(record)).await.is_err() {
                    return false;
                }
            }
        }
        Some(0) => {}
        Some(limit) => {
            for record in records {
                kept.push_back(record);
                while kept.len() > limit {
                    kept.pop_front();
                }
            }
        }
    }
    true
}

fn format_millis(millis: i64) -> String {
    let nanos = i128::from(millis) * 1_000_000;
    OffsetDateTime::from_unix_timestamp_nanos(nanos)
        .ok()
        .and_then(|dt| dt.format(&Rfc3339).ok())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use futures_util::StreamExt;

    use super::*;

    #[tokio::test]
    async fn decode_log_frames_splits_multibyte_long_lines_at_char_boundary() {
        let mut payload = vec![b'a'; CAPTURE_BYTES - 1];
        payload.extend_from_slice("€\n".as_bytes());
        let frame = AgentLogFrame::Chunk {
            chunk: AgentLogChunk {
                at: 1_700_000_000_000,
                bytes: BASE64.encode(&payload),
                process: Some("main".to_owned()),
                stream: LogStreamKind::Stdout,
            },
        };
        let input = Box::pin(futures_util::stream::iter([Ok(frame)]));
        let mut records = decode_log_frames(input, LogsOptions::new()).expect("decoder");

        let mut lines = Vec::new();
        while let Some(item) = records.next().await {
            if let LogRecord::Line { line, .. } = item.expect("valid record") {
                lines.push(line);
            }
        }
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].len(), CAPTURE_BYTES - 1);
        assert_eq!(lines[1], "€");
    }

    #[test]
    fn completed_channels_are_removed_from_eviction_queue() {
        let mut state = DecoderState::new(i64::MIN);
        for idx in 0..1000 {
            let proc_id = format!("proc-{idx}");
            let _ = state
                .read_chunk(AgentLogChunk {
                    at: 1_700_000_000_000,
                    bytes: BASE64.encode(b"hi\n"),
                    process: Some(proc_id.clone()),
                    stream: LogStreamKind::Stdout,
                })
                .expect("stdout chunk");
            let _ = state
                .read_chunk(AgentLogChunk {
                    at: 1_700_000_000_001,
                    bytes: String::new(),
                    process: Some(proc_id),
                    stream: LogStreamKind::End,
                })
                .expect("end chunk");
        }
        assert!(state.channels.is_empty());
        assert!(state.order.is_empty());
    }
}
