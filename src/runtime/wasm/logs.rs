// SPDX-License-Identifier: AGPL-3.0-only
//! Interpret guest application records and preserve the bounded journal's loss signals.
use super::*;
use futures_util::{StreamExt, stream};
use hermitbox_agent::logbook::Frame;
use tokio::sync::broadcast;

pub(super) fn stream(
    replay: Vec<Frame>,
    receiver: broadcast::Receiver<Frame>,
    options: LogOptions,
) -> BoxStream<'static, Result<LogChunk, RuntimeError>> {
    let mut chunks = Vec::new();
    for frame in replay {
        match frame {
            Frame::Replay { chunks: retained } => {
                chunks.extend(
                    retained
                        .into_iter()
                        .filter_map(|chunk| log_chunk(chunk, options.since_unix)),
                );
            }
            Frame::Chunk { chunk } => chunks.extend(log_chunk(chunk, options.since_unix)),
            Frame::Gap => chunks.push(Err(error("Wasm logs have a gap"))),
        }
    }
    if let Some(tail) = options.tail {
        let mut excess = chunks
            .iter()
            .filter(|output| output.is_ok())
            .count()
            .saturating_sub(tail as usize);
        chunks.retain(|output| {
            if output.is_ok() && excess > 0 {
                excess -= 1;
                return false;
            }
            true
        });
    }
    let live = stream::unfold(
        options.follow.then_some(receiver),
        move |receiver| async move {
            let mut receiver = receiver?;
            loop {
                match receiver.recv().await {
                    Ok(hermitbox_agent::logbook::Frame::Chunk { chunk }) => {
                        if let Some(output) = log_chunk(chunk, options.since_unix) {
                            return Some((output, Some(receiver)));
                        }
                    }
                    Ok(hermitbox_agent::logbook::Frame::Gap)
                    | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        return Some((Err(error("Wasm logs have a gap")), None));
                    }
                    Ok(_) => {}
                    Err(_) => return None,
                }
            }
        },
    );
    Box::pin(stream::iter(chunks).chain(live))
}

fn log_chunk(
    chunk: hermitbox_agent::logbook::Chunk,
    since: Option<i64>,
) -> Option<Result<LogChunk, RuntimeError>> {
    use base64::Engine;
    if since.is_some_and(|start| chunk.at / 1000 < start.max(0) as u64) {
        return None;
    }
    let stream = crate::runtime::logs::channel(chunk.stream).transpose()?;
    Some(stream.and_then(|stream| {
        let content = base64::engine::general_purpose::STANDARD
            .decode(chunk.bytes)
            .map_err(error)?;
        let timestamp = OffsetDateTime::from_unix_timestamp_nanos(i128::from(chunk.at) * 1_000_000)
            .map_err(error)?;
        let mut bytes = format!("{} ", format_time(timestamp)).into_bytes();
        bytes.extend(content);
        Ok(LogChunk {
            stream,
            bytes: bytes.into(),
        })
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use hermitbox_agent::logbook::{Chunk, LogStream as Channel};

    fn chunk(at: u64, stream: Channel) -> Chunk {
        Chunk {
            at,
            stream,
            process: "entry".into(),
            bytes: "b2sK".into(),
        }
    }

    #[tokio::test]
    async fn limits_keep_loss_signals_and_apply_to_live_timestamps() {
        let (sender, receiver) = broadcast::channel(8);
        let replay = vec![
            Frame::Replay {
                chunks: vec![
                    chunk(2000, Channel::Stdout),
                    chunk(3000, Channel::Gap),
                    chunk(4000, Channel::Stderr),
                ],
            },
            Frame::Gap,
        ];
        let mut output = stream(
            replay,
            receiver,
            LogOptions {
                since_unix: Some(2),
                tail: Some(1),
                follow: true,
            },
        );
        sender
            .send(Frame::Chunk {
                chunk: chunk(1000, Channel::Stdout),
            })
            .unwrap();
        sender
            .send(Frame::Chunk {
                chunk: chunk(5000, Channel::Stderr),
            })
            .unwrap();
        drop(sender);
        assert!(
            output
                .next()
                .await
                .unwrap()
                .unwrap_err()
                .to_string()
                .contains("gap")
        );
        assert_eq!(
            output.next().await.unwrap().unwrap().stream,
            LogStream::Stderr
        );
        assert!(
            output
                .next()
                .await
                .unwrap()
                .unwrap_err()
                .to_string()
                .contains("gap")
        );
        assert_eq!(
            output.next().await.unwrap().unwrap().stream,
            LogStream::Stderr
        );
        assert!(output.next().await.is_none());
    }
}
