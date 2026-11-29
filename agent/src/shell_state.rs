// SPDX-License-Identifier: AGPL-3.0-only
//! Persistent shell state contains process handles and output queues, without HTTP dependencies.
use crate::{
    logbook::{LogStream, Logbook},
    process::{Event, Process},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex},
};
use tokio::sync::{Mutex as AsyncMutex, mpsc};
#[derive(Default)]
pub struct Shells(pub(crate) Mutex<HashMap<String, Arc<Shell>>>);
pub(crate) struct Shell {
    pub(crate) process: Arc<Process>,
    pub(crate) output: AsyncMutex<ShellOutput>,
}
pub(crate) struct ShellOutput {
    pub(crate) replay: VecDeque<Event>,
    pub(crate) live: mpsc::Receiver<Event>,
}

/// The persistent shell multiplexes command results on two pipes. Publish only bytes known
/// to precede the command's private marker, including when its prefix straddles reads.
pub(crate) struct CommandLog<'a> {
    journal: &'a Logbook,
    id: &'a str,
    stdout: usize,
    stderr: usize,
    pub(crate) complete: bool,
}
impl<'a> CommandLog<'a> {
    pub(crate) fn new(journal: &'a Logbook, id: &'a str) -> Self {
        Self {
            journal,
            id,
            stdout: 0,
            stderr: 0,
            complete: false,
        }
    }
    pub(crate) fn output(&mut self, stream: &str, buffer: &[u8], marker: &[u8]) {
        let (cursor, channel) = if stream == "stdout" {
            (&mut self.stdout, LogStream::Stdout)
        } else {
            (&mut self.stderr, LogStream::Stderr)
        };
        let pending = &buffer[*cursor..];
        let visible = pending
            .windows(marker.len())
            .position(|part| part == marker)
            .unwrap_or_else(|| {
                let partial = (1..marker.len().min(pending.len() + 1))
                    .rev()
                    .find(|&n| pending.ends_with(&marker[..n]))
                    .unwrap_or(0);
                pending.len() - partial
            });
        if visible > 0 {
            self.journal
                .append(self.id, channel, &STANDARD.encode(&pending[..visible]));
            *cursor += visible;
        }
    }
}
impl Drop for CommandLog<'_> {
    fn drop(&mut self) {
        if !self.complete {
            self.journal.append(self.id, LogStream::Gap, "");
        }
        self.journal.append(self.id, LogStream::End, "");
    }
}
