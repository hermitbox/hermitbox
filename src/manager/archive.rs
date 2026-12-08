// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

//! Carries a data's data between this node and an object store: export out, restore in, over
//! presigned URLs. Local snapshots are `snapshots.rs`, which uploads through `pack_and_put`
//! here; whether the disk has room is asked of `room.rs`.
//!
//! Parts (`archive/`):
//! - `snapshot_tests.rs`: local snapshot restore and deletion during a real file copy.

#[cfg(test)]
mod snapshot_tests;

use super::*;

impl Manager {
    // ─── data transfer ─────────────────────────────────────────────────────────────────────

    /// The workload's data as a gzip tarball, PUT to a presigned URL. Only the current copy
    /// exports (its exact epoch, never a superseded one), so a stale copy can't become the newest
    /// backup. A running workload exports only if the caller says it paused its saving.
    pub async fn export(
        self: &Arc<Self>,
        id: WorkloadId,
        request: ExportRequest,
        epoch: Option<u64>,
    ) -> Result<ExportResponse, NodeError> {
        let own = self.clone();
        tokio::spawn(async move {
            let lock = own.lock_for(&id);
            let _guard = lock.lock().await;
            let started = Instant::now();
            let result = own.export_locked(&id, request, epoch).await;
            own.metrics.operation("export", &result, started.elapsed());
            result
        })
        .await
        .map_err(|_| NodeError::Internal("Export task did not complete".into()))?
    }

    async fn export_locked(
        &self,
        id: &WorkloadId,
        request: ExportRequest,
        epoch: Option<u64>,
    ) -> Result<ExportResponse, NodeError> {
        let started = Instant::now();
        crate::protocol::validate_exclude(&request.exclude).map_err(NodeError::Invalid)?;
        if let Some(parts) = &request.parts {
            parts.validate().map_err(NodeError::Invalid)?;
        }
        let recipient = request
            .encryption
            .as_ref()
            .map(crate::archive_crypto::Recipient::parse)
            .transpose()
            .map_err(NodeError::Invalid)?;
        let encrypted = recipient.is_some();
        let record = self.record(id)?;
        check_epoch(&record, epoch, EpochRule::Exact)?;
        if !request.exclude.is_empty() && !self.record_runtime(&record)?.supports_data_exclude() {
            return Err(NodeError::Invalid(vec![FieldError {
                field: "exclude".into(),
                problem: "This backend exports a disk image; filtering guest paths is unavailable"
                    .into(),
            }]));
        }
        let running = self.observe_fork_target(&record).await?.is_some_and(|i| {
            matches!(
                i.status,
                ContainerStatus::Running | ContainerStatus::Restarting | ContainerStatus::Paused
            )
        });
        if running && !request.quiesced {
            return Err(NodeError::Conflict {
                code: ConflictCode::NotQuiesced,
                message:
                    "stop the workload, or pause its saving and say so (quiesced), before exporting"
                        .into(),
            });
        }
        let (packed, parts) = self
            .copy_data(
                &record,
                running,
                self.pack_and_put(
                    self.store.data_dir(id),
                    request.exclude,
                    &request.url,
                    &request.headers,
                    request.parts.as_ref(),
                    recipient,
                ),
            )
            .await?;
        let format = if encrypted {
            ARCHIVE_FORMAT_ENCRYPTED
        } else {
            ARCHIVE_FORMAT_PLAIN
        };
        tracing::info!(
            workload = %id,
            bytes = packed.size_bytes,
            sha256 = %packed.sha256,
            format,
            parts = parts.as_ref().map_or(0, Vec::len),
            "exported"
        );
        Ok(ExportResponse {
            size_bytes: packed.size_bytes,
            sha256: packed.sha256,
            format: format.into(),
            entries: packed.entries,
            duration_ms: started.elapsed().as_millis() as u64,
            parts,
        })
    }

    /// Packs `root` into a spool file and sends it to the store: in one PUT to `url`, or in
    /// `parts` when it is larger than one PUT carries here (`transfer.max_put_mb`). Without parts
    /// such an archive is refused before anything is sent. The spool goes either way.
    pub(super) async fn pack_and_put(
        &self,
        root: std::path::PathBuf,
        exclude: Vec<String>,
        url: &str,
        extra_headers: &BTreeMap<String, String>,
        parts: Option<&PartsTarget>,
        recipient: Option<crate::archive_crypto::Recipient>,
    ) -> Result<(crate::tarball::Packed, Option<Vec<PutPart>>), NodeError> {
        let tls = tls_for(url)?;
        let need = {
            let root = root.clone();
            tokio::task::spawn_blocking(move || crate::tarball::tree_bytes(&root))
                .await
                .unwrap_or(0)
        };
        self.admit_disk(need, "the archive's spool")?;
        let spool_dir = self.store.spool_dir();
        std::fs::create_dir_all(&spool_dir).map_err(|source| NodeError::Io {
            what: "spool".into(),
            source,
        })?;
        let suffix = if recipient.is_some() {
            ARCHIVE_FORMAT_ENCRYPTED
        } else {
            ARCHIVE_FORMAT_PLAIN
        };
        let spool = spool_dir.join(format!("{}.{suffix}", uuid::Uuid::new_v4()));
        let _cleanup = RemoveOnDrop(spool.clone());
        let packed = {
            let spool = spool.clone();
            // Watched as it is written, as a restore is: admitted alone, it may not be alone.
            let mut watch = self.floor_watch();
            blocking(move || match recipient.as_ref() {
                Some(recipient) => crate::tarball::pack_encrypted(
                    &root,
                    &spool,
                    &exclude,
                    recipient,
                    &mut |read| watch.wrote(read).map_err(|e| e.to_string()),
                ),
                None => crate::tarball::pack(&root, &spool, &exclude, &mut |read| {
                    watch.wrote(read).map_err(|e| e.to_string())
                }),
            })
            .await?
            .map_err(|e| copy_failed("packing the data", e))?
        };
        let limit = self.config.transfer.max_put_bytes();
        if let (Some(parts), true) = (parts, packed.size_bytes > limit) {
            let put = put_parts(
                &spool,
                packed.size_bytes,
                parts,
                self.config.transfer.idle(),
            )
            .await?;
            return Ok((packed, Some(put)));
        }
        one_put(packed.size_bytes, limit)?;
        let (body, length) = crate::http_client::file_body(&spool)
            .await
            .map_err(|source| NodeError::Io {
                what: "spool".into(),
                source,
            })?;
        let mut headers: Vec<(&str, String)> = extra_headers
            .iter()
            .map(|(k, v)| (k.as_str(), v.clone()))
            .collect();
        headers.push(("content-length", length.to_string()));
        let response = crate::http_client::send(
            hyper::Method::PUT,
            url,
            &headers,
            body,
            tls,
            crate::tarball::TRANSFER_LIMIT,
        )
        .await
        .map_err(|e| NodeError::TransferBroke {
            what: "uploading the archive",
            source: e.into(),
        })?;
        if !response.status().is_success() {
            let status = response.status();
            // A few bytes, but a store that stops sending them would hold the export, and the
            // workload with it, forever: past the idle time the refusal is told without them.
            let idle = self.config.transfer.idle();
            let text = tokio::time::timeout(idle, crate::http_client::read_body(response, 4096))
                .await
                .ok()
                .and_then(Result::ok)
                .unwrap_or_default();
            return Err(NodeError::Transfer(format!(
                "the store refused the upload: {}",
                store_refusal(status, &text)
            )));
        }
        Ok((packed, None))
    }

    /// Replaces a stopped workload's data: from an archive at a presigned URL, checked against its
    /// sha256, or from one of the workload's snapshots on this node. The new data is put together
    /// beside the current data before anything is replaced, so a bad or unsafe archive costs
    /// nothing; the data it replaces goes to the trash.
    pub async fn restore(
        self: &Arc<Self>,
        id: WorkloadId,
        request: RestoreRequest,
        epoch: Option<u64>,
    ) -> Result<RestoreResponse, NodeError> {
        let source = RestoreSource::try_from(request).map_err(NodeError::Invalid)?;
        let from = match &source {
            RestoreSource::Fork(fork) => &fork.workload,
            _ => &id,
        };
        // Opposing forks take the same two locks in the same order. An ordinary restore,
        // including a fork from the target's own snapshot, needs only its target's lock.
        let first = self.lock_for((&id).min(from)).lock_owned().await;
        let second = if from != &id {
            Some(self.lock_for((&id).max(from)).lock_owned().await)
        } else {
            None
        };
        let local = !matches!(source, RestoreSource::Url { .. });
        let own = self.clone();
        let restore = async move {
            let _held = (first, second);
            let started = Instant::now();
            let result = own.restore_locked(&id, source, epoch).await;
            own.metrics.operation("restore", &result, started.elapsed());
            result
        };
        if local {
            // Blocking file copies can outlive a disconnected caller. The same task owns the
            // source and staging directory through cleanup or publication.
            tokio::spawn(restore)
                .await
                .map_err(|_| NodeError::Internal("Snapshot restore task did not complete".into()))?
        } else {
            restore.await
        }
    }

    async fn restore_locked(
        &self,
        id: &WorkloadId,
        source: RestoreSource,
        epoch: Option<u64>,
    ) -> Result<RestoreResponse, NodeError> {
        let started = Instant::now();
        let record = self.record(id)?;
        check_epoch(&record, epoch, EpochRule::Exact)?;
        if record.phase != Phase::Active {
            return Err(NodeError::Conflict {
                code: ConflictCode::NotCreated,
                message: "PUT the workload's spec before restoring into it".into(),
            });
        }
        let observed = self.observe_fork_target(&record).await?;
        if let (RestoreSource::Fork(fork), Some(info)) = (&source, observed.as_ref())
            && let Some(completed) = self.completed_memory_fork(&record, fork, info)
        {
            return Ok(completed);
        }
        let running = observed.as_ref().is_some_and(|i| {
            matches!(
                i.status,
                ContainerStatus::Running | ContainerStatus::Restarting | ContainerStatus::Paused
            )
        });
        if running {
            return Err(NodeError::Conflict {
                code: ConflictCode::NotStopped,
                message: "stop the workload before restoring into it".into(),
            });
        }
        let restoring = self.store.restoring_dir(id);
        // What an earlier restore left unfinished is settled first, as a start would settle it.
        self.settle_restore(id).await?;
        let owner = self.data_owner(id)?;
        let made = match &source {
            RestoreSource::Url {
                url,
                sha256,
                decryption,
            } => {
                self.unpack_from(
                    id,
                    url,
                    sha256.as_deref(),
                    decryption.as_ref(),
                    &restoring,
                    owner,
                )
                .await
            }
            RestoreSource::Snapshot(snapshot) => {
                self.copy_from_snapshot(id, id, snapshot, &restoring, owner)
                    .await
            }
            RestoreSource::Fork(fork) => {
                if let Some(target) = observed.as_ref()
                    && let Some(response) = self.fork_with_memory(id, &record, fork, target).await?
                {
                    return Ok(response);
                }
                self.copy_from_snapshot(id, &fork.workload, &fork.snapshot, &restoring, owner)
                    .await
            }
        };
        let made = match made {
            Ok(made) => made,
            Err(e) => {
                match blocking(move || std::fs::remove_dir_all(&restoring)).await {
                    Ok(Ok(())) => {}
                    Ok(Err(remove_error))
                        if remove_error.kind() == std::io::ErrorKind::NotFound => {}
                    Ok(Err(remove_error)) => {
                        tracing::warn!(workload = %id, error = %remove_error, "rollback restoring directory cleanup failed");
                    }
                    Err(join_error) => {
                        tracing::warn!(workload = %id, error = %join_error, "rollback restoring directory cleanup task failed");
                    }
                }
                return Err(e);
            }
        };
        let swapped = {
            let (store, id) = (self.store.clone(), id.clone());
            blocking(move || store.swap_in_restored(&id, now().unix_timestamp())).await?
        };
        let previous = match swapped {
            Ok(previous) => previous,
            Err(e) => {
                // Settled as a crash here would be at the next start: the old data or the new is
                // in place, whole.
                if let Err(settle_error) = self.settle_restore(id).await {
                    tracing::warn!(workload = %id, error = %settle_error, "failed to settle interrupted restore");
                }
                return Err(e.into());
            }
        };
        self.state.lock().unwrap().disk.remove(id);
        tracing::info!(workload = %id, bytes = made.size_bytes, entries = made.entries, from = ?source, "restored");
        Ok(RestoreResponse {
            previous_data: previous.map(|p| p.to_string_lossy().into_owned()),
            duration_ms: started.elapsed().as_millis() as u64,
            ..made
        })
    }

    /// Settles what a restore left on disk when it didn't finish (`Store::recover_restore`), and
    /// says so. Returns the issue to report when that put the restored data in place: whoever asked
    /// for the restore may not have heard that it succeeded.
    pub(super) async fn settle_restore(&self, id: &WorkloadId) -> Result<Option<Issue>, NodeError> {
        let (store, of) = (self.store.clone(), id.clone());
        match blocking(move || store.recover_restore(&of, now().unix_timestamp())).await?? {
            Recovery::None => Ok(None),
            Recovery::Finished { previous } => {
                tracing::warn!(workload = %id, ?previous, "finished an interrupted restore: the restored data is in place");
                Ok(Some(Issue::new(
                    IssueCode::RestoreFinished,
                    "a restore was interrupted after its data was complete, and finished when hermitboxd started",
                )))
            }
            Recovery::Discarded => {
                tracing::warn!(workload = %id, "removed an interrupted restore that never replaced the data");
                Ok(None)
            }
        }
    }

    /// Downloads an archive to the spool, checks it, and unpacks it into `into`, keeping the disk
    /// above its floor all the while.
    async fn unpack_from(
        &self,
        id: &WorkloadId,
        url: &str,
        expected: Option<&str>,
        decryption: Option<&ArchiveDecryption>,
        into: &std::path::Path,
        owner: (u32, u32),
    ) -> Result<RestoreResponse, NodeError> {
        let file_key = decryption
            .map(crate::archive_crypto::FileKey::parse)
            .transpose()
            .map_err(NodeError::Invalid)?;
        let tls = tls_for(url)?;
        // Admitted against the disk's floor, as snapshots and exports are: nothing is downloaded
        // onto a disk already below it, and an archive that says how large it is must fit above
        // it. The rest is watched as it lands.
        self.check_disk()?;
        let response = crate::http_client::send(
            hyper::Method::GET,
            url,
            &[],
            crate::http_client::empty(),
            tls,
            Duration::from_hours(1),
        )
        .await
        .map_err(|e| NodeError::TransferBroke {
            what: "downloading the archive",
            source: e.into(),
        })?;
        if !response.status().is_success() {
            return Err(NodeError::Transfer(format!(
                "the store answered HTTP {}",
                response.status()
            )));
        }
        let announced = response
            .headers()
            .get(hyper::header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok()?.parse().ok());
        if let Some(length) = announced {
            self.admit_disk(length, "the archive's download")?;
        }
        let spool_dir = self.store.spool_dir();
        std::fs::create_dir_all(&spool_dir).map_err(|source| NodeError::Io {
            what: "spool".into(),
            source,
        })?;
        let suffix = if file_key.is_some() {
            ARCHIVE_FORMAT_ENCRYPTED
        } else {
            ARCHIVE_FORMAT_PLAIN
        };
        let spool = spool_dir.join(format!("{id}-{}.{suffix}", uuid::Uuid::new_v4()));
        let _cleanup = RemoveOnDrop(spool.clone());
        let (sha256, size_bytes) = self.spool(response.into_body(), &spool).await?;
        if let Some(expected) = expected
            && !expected.eq_ignore_ascii_case(&sha256)
        {
            return Err(NodeError::ChecksumMismatch {
                expected: expected.to_owned(),
                actual: sha256,
            });
        }
        let unpacked = {
            let (spool, into, beside) =
                (spool.clone(), into.to_owned(), self.store.workload_dir(id));
            let mut watch = self.floor_watch();
            blocking(move || {
                // On disk before anything calls it complete (`Store::swap_in_restored`).
                let disk = crate::durable::FilesystemSync::begin(&beside)?;
                let unpacked = match file_key.as_ref() {
                    Some(key) => crate::tarball::unpack_encrypted(
                        &spool,
                        &into,
                        owner,
                        key,
                        &mut |written| watch.wrote(written).map_err(|e| e.to_string()),
                    )?,
                    None => crate::tarball::unpack(&spool, &into, owner, &mut |written| {
                        watch.wrote(written).map_err(|e| e.to_string())
                    })?,
                };
                disk.finish()?;
                Ok(unpacked)
            })
            .await?
        };
        let unpacked = unpacked.map_err(|e| match e {
            crate::tarball::UnpackError::NoRoom(message) => NodeError::InsufficientDisk(message),
            crate::tarball::UnpackError::Io(io) => write_failed("unpacking", io),
            other => NodeError::InvalidArchive(other.to_string()),
        })?;
        Ok(RestoreResponse {
            size_bytes,
            sha256: Some(sha256),
            entries: unpacked.entries,
            skipped: unpacked.skipped,
            unpacked_bytes: unpacked.bytes,
            previous_data: None,
            duration_ms: 0,
        })
    }

    /// Writes a downloaded archive to `spool` and gives its sha256 and size, keeping the disk above
    /// its floor all the while.
    async fn spool(
        &self,
        mut body: hyper::body::Incoming,
        spool: &std::path::Path,
    ) -> Result<(String, u64), NodeError> {
        use http_body_util::BodyExt;
        use std::io::Write;
        // The network is read here; the spool is written on a blocking thread at idle priority, as
        // the unpack after it is, so a download's disk writes wait behind a booting sandbox's.
        let (frames, mut landed) = tokio::sync::mpsc::channel::<bytes::Bytes>(SPOOL_FRAMES);
        let spooling = {
            let (spool, mut watch) = (spool.to_owned(), self.floor_watch());
            blocking(move || {
                let _idle = crate::priority::Idle::enter();
                let mut file = crate::tarball::Hashing::new(
                    std::fs::File::create(&spool).map_err(|source| NodeError::Io {
                        what: "spool".into(),
                        source,
                    })?,
                );
                while let Some(data) = landed.blocking_recv() {
                    file.write_all(&data)
                        .map_err(|e| write_failed("spool", e))?;
                    watch.wrote(file.bytes())?;
                    if file.bytes() > crate::tarball::MAX_UNPACKED_BYTES {
                        return Err(NodeError::InvalidArchive(
                            "the archive is larger than any world".into(),
                        ));
                    }
                }
                let (spooled, sha256, size_bytes) = file.finish();
                spooled.sync_all().map_err(|e| write_failed("spool", e))?;
                Ok((sha256, size_bytes))
            })
        };
        // A body that stops coming never ends by itself, and this holds the workload's lock: it
        // fails once nothing arrives for a while, or once nobody is waiting for it any more.
        let idle = self.config.transfer.idle();
        let deadline = tokio::time::Instant::now() + crate::tarball::TRANSFER_LIMIT;
        let stalled = move |_| {
            let why = if tokio::time::Instant::now() < deadline {
                format!("nothing arrived for {idle:?}")
            } else {
                format!("not finished within {:?}", crate::tarball::TRANSFER_LIMIT)
            };
            NodeError::Transfer(format!("downloading the archive: {why}"))
        };
        let receiving = async move {
            while let Some(frame) = tokio::time::timeout_at(
                deadline.min(tokio::time::Instant::now() + idle),
                body.frame(),
            )
            .await
            .map_err(stalled)?
            {
                let frame = frame.map_err(|e| NodeError::TransferBroke {
                    what: "downloading the archive",
                    source: e.into(),
                })?;
                // A closed channel means the writer stopped, and says why below.
                if let Ok(data) = frame.into_data()
                    && frames.send(data).await.is_err()
                {
                    break;
                }
            }
            Ok::<(), NodeError>(())
        };
        let (received, spooled) = tokio::join!(receiving, spooling);
        received?;
        spooled?
    }

    /// Copies one of the workload's snapshots into `into`, sharing blocks where it can.
    /// Copies `of`'s snapshot (`id`'s own, or another workload's for a fork) into `into`, beside
    /// `id`'s data.
    async fn copy_from_snapshot(
        &self,
        id: &WorkloadId,
        of: &WorkloadId,
        snapshot: &SnapshotId,
        into: &std::path::Path,
        owner: (u32, u32),
    ) -> Result<RestoreResponse, NodeError> {
        let view = self
            .store
            .snapshot(of, snapshot)
            .ok_or_else(|| NodeError::SnapshotNotFound(snapshot.to_string()))?;
        // Its full size, even where the copy shares blocks (see `snapshot_locked`).
        self.admit_disk(view.size_bytes, "restoring the snapshot")?;
        let from = self.store.snapshot_dir(of, snapshot).join("data");
        let (into, beside) = (into.to_owned(), self.store.workload_dir(id));
        let mut watch = self.floor_watch();
        let copied = blocking(move || {
            // On disk before anything calls it complete (`Store::swap_in_restored`).
            let disk = crate::durable::FilesystemSync::begin(&beside)?;
            let copied = crate::tree::copy_tree(&from, &into, Some(owner), &[], &mut |copied| {
                #[cfg(test)]
                snapshot_tests::after_file(&into);
                watch.wrote(copied).map_err(|e| e.to_string())
            })?;
            let walked = copied.walked;
            if walked.skipped != 0 || walked.files != view.files || walked.bytes != view.size_bytes {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    format!(
                        "snapshot copy skipped {} entries and copied {} of {} files, {} of {} bytes",
                        walked.skipped, walked.files, view.files, walked.bytes, view.size_bytes
                    ),
                ));
            }
            disk.finish().map(|()| copied)
        })
        .await?
        .map_err(|e| copy_failed("copying the snapshot", e))?;
        Ok(RestoreResponse {
            size_bytes: copied.walked.bytes,
            sha256: None,
            entries: copied.walked.entries(),
            skipped: copied.walked.skipped,
            unpacked_bytes: copied.walked.bytes,
            previous_data: None,
            duration_ms: 0,
        })
    }
}

/// Refuses an archive one presigned PUT can't carry, before any of it is sent: the store would
/// refuse it only once it had it all, and every retry would send it all again.
fn one_put(size_bytes: u64, limit_bytes: u64) -> Result<(), NodeError> {
    if size_bytes > limit_bytes {
        return Err(NodeError::ArchiveTooLarge {
            size_bytes,
            limit_bytes,
        });
    }
    Ok(())
}

/// Downloaded frames waiting for the spool's writer: a few, so the network runs ahead of the disk
/// only a little.
const SPOOL_FRAMES: usize = 16;

/// How many times one part is sent before the archive fails: the store's own hiccups pass.
const PART_TRIES: u32 = 3;

/// Sends the spool in parts, `part_size` bytes each but the last, each to its own presigned URL,
/// and returns what finishes the upload: each part's number and ETag. Parts too few for the
/// archive are refused before anything is sent, as one PUT too small is. A part the store failed
/// to take (a dropped connection, a 5xx) is sent again; one it refused fails the archive, and the
/// control plane drops the upload.
async fn put_parts(
    spool: &std::path::Path,
    size: u64,
    parts: &PartsTarget,
    idle: Duration,
) -> Result<Vec<PutPart>, NodeError> {
    let needed = crate::tarball::parts_needed(size, parts.part_size);
    if needed > parts.urls.len() as u64 {
        return Err(NodeError::ArchiveTooLarge {
            size_bytes: size,
            limit_bytes: parts.capacity(),
        });
    }
    let mut put = Vec::with_capacity(needed as usize);
    for (index, url) in parts.urls.iter().take(needed as usize).enumerate() {
        let number = index as u64 + 1;
        let offset = index as u64 * parts.part_size;
        let length = parts.part_size.min(size - offset);
        let tls = tls_for(url)?;
        let mut tries = 0;
        let etag = loop {
            tries += 1;
            match put_part(
                spool,
                url,
                &parts.headers,
                offset,
                length,
                tls.clone(),
                idle,
            )
            .await
            {
                Ok(etag) => break etag,
                Err((message, transient)) if transient && tries < PART_TRIES => {
                    tracing::warn!(part = number, of = needed, error = %message, "sending a part again");
                    tokio::time::sleep(Duration::from_secs(u64::from(tries))).await;
                }
                Err((message, _)) => {
                    return Err(NodeError::Transfer(format!(
                        "uploading part {number} of {needed}: {message}"
                    )));
                }
            }
        };
        put.push(PutPart { number, etag });
    }
    Ok(put)
}

/// One part: `length` bytes of the spool from `offset`, PUT to its URL. The ETag the store answers
/// with, or why not, and whether trying again could help.
async fn put_part(
    spool: &std::path::Path,
    url: &str,
    extra_headers: &BTreeMap<String, String>,
    offset: u64,
    length: u64,
    tls: Option<Arc<rustls::ClientConfig>>,
    idle: Duration,
) -> Result<String, (String, bool)> {
    let body = crate::http_client::file_range_body(spool, offset, length)
        .await
        .map_err(|e| (format!("reading the spool: {e}"), false))?;
    let mut headers: Vec<(&str, String)> = extra_headers
        .iter()
        .map(|(k, v)| (k.as_str(), v.clone()))
        .collect();
    headers.push(("content-length", length.to_string()));
    let response = crate::http_client::send(
        hyper::Method::PUT,
        url,
        &headers,
        body,
        tls,
        crate::tarball::TRANSFER_LIMIT,
    )
    .await
    .map_err(|e| (e.to_string(), e.is_transient()))?;
    let status = response.status();
    let etag = response
        .headers()
        .get(hyper::header::ETAG)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    // A few bytes, but a store that stops sending them would hold the export forever: a stall is
    // a part the store failed to take, and it is sent again like one.
    let text = tokio::time::timeout(idle, crate::http_client::read_body(response, 4096))
        .await
        .map_err(|_| {
            (
                format!("the store's answer stopped: nothing arrived for {idle:?}"),
                true,
            )
        })?
        .unwrap_or_default();
    if !status.is_success() {
        let transient = status.is_server_error()
            || status == hyper::StatusCode::TOO_MANY_REQUESTS
            || status == hyper::StatusCode::REQUEST_TIMEOUT;
        return Err((
            format!("the store refused it: {}", store_refusal(status, &text)),
            transient,
        ));
    }
    etag.filter(|e| !e.is_empty())
        .ok_or_else(|| ("the store answered without an ETag".to_owned(), false))
}

/// Where an S3 error response names what went wrong: its `Code` element (Amazon S3 API Reference,
/// "Error responses"). S3-compatible stores answer refusals the same way.
const STORE_ERROR_CODE: (&str, &str) = ("<Code>", "</Code>");
/// The longest store error code told; S3's are short words.
const STORE_ERROR_CODE_MAX: usize = 64;

/// How a store's refusal is told, to the caller and so in the node's log: its status and, when its
/// body names one, the store's error code, ASCII letters and digits only. The rest of the body never
/// is: a store's diagnostics can repeat the request it refused, presigned query and all.
fn store_refusal(status: hyper::StatusCode, body: &[u8]) -> String {
    let text = String::from_utf8_lossy(body);
    let (open, close) = STORE_ERROR_CODE;
    let code = text
        .split_once(open)
        .and_then(|(_, rest)| rest.split_once(close))
        .map(|(code, _)| code.trim())
        .filter(|code| {
            !code.is_empty()
                && code.len() <= STORE_ERROR_CODE_MAX
                && code.bytes().all(|b| b.is_ascii_alphanumeric())
        });
    match code {
        Some(code) => format!("HTTP {status} ({code})"),
        None => format!("HTTP {status}"),
    }
}

/// A write that failed for want of space reached the disk's floor the hard way; any other failure
/// is hermitboxd's own.
fn write_failed(what: &str, e: std::io::Error) -> NodeError {
    if e.kind() == std::io::ErrorKind::StorageFull {
        NodeError::InsufficientDisk(format!("{what}: {e}"))
    } else {
        NodeError::Io {
            what: what.to_owned(),
            source: e,
        }
    }
}

/// A copy or a pack its floor watch stopped reached the disk's floor, as one a write failed for
/// want of space did; any other failure is hermitboxd's own.
pub(super) fn copy_failed(what: &str, e: std::io::Error) -> NodeError {
    match crate::tree::NoRoom::of(&e) {
        Some(refused) => NodeError::InsufficientDisk(refused.to_owned()),
        None => write_failed(what, e),
    }
}

/// Removes a spool file however the transfer ends.
struct RemoveOnDrop(std::path::PathBuf);

impl Drop for RemoveOnDrop {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// TLS for a presigned URL: none for http (a local store), the system's roots for https.
fn tls_for(url: &str) -> Result<Option<Arc<rustls::ClientConfig>>, NodeError> {
    if url.starts_with("https://") {
        crate::http_client::public_tls()
            .map(Some)
            .map_err(NodeError::Transfer)
    } else if url.starts_with("http://") {
        Ok(None)
    } else {
        Err(NodeError::Invalid(vec![FieldError {
            field: "url".into(),
            problem: "must be an http(s) URL".into(),
        }]))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_copy_the_floor_or_a_full_disk_stopped_is_insufficient_disk_and_any_other_failure_internal()
    {
        let refused =
            crate::tree::NoRoom::ask(&mut |_| Err("only 3 MB free".into()), 1).unwrap_err();
        assert!(
            matches!(copy_failed("copying", refused), NodeError::InsufficientDisk(m) if m == "only 3 MB free")
        );
        let full = std::io::Error::from(std::io::ErrorKind::StorageFull);
        assert!(matches!(
            copy_failed("copying", full),
            NodeError::InsufficientDisk(_)
        ));
        let eio = std::io::Error::from_raw_os_error(libc::EIO);
        let said = format!("copying: {eio}");
        let failed = copy_failed("copying", eio);
        assert!(matches!(failed, NodeError::Io { .. }), "{failed:?}");
        assert_eq!(failed.to_string(), said, "as the API answers it");
    }

    #[test]
    fn a_store_refusal_is_told_by_its_status_and_a_plain_code_never_its_body() {
        let sentinel = "inert-sentinel-7f3a";
        let refused = hyper::StatusCode::INTERNAL_SERVER_ERROR;
        let s3 = format!("<Error><Code>InternalError</Code><Message>{sentinel}</Message></Error>");
        assert_eq!(
            store_refusal(refused, s3.as_bytes()),
            format!("HTTP {refused} (InternalError)")
        );
        let long = "A".repeat(STORE_ERROR_CODE_MAX + 1);
        for body in [
            sentinel.to_owned(),
            format!("<Code>{sentinel}</Code>"),
            format!("<Code>Internal Error {sentinel}</Code>"),
            format!("<Code>{long}</Code>"),
            format!("<Code></Code>{sentinel}"),
            format!("<Code>InternalError{sentinel}"),
        ] {
            let told = store_refusal(refused, body.as_bytes());
            assert_eq!(told, format!("HTTP {refused}"), "{body}");
            assert!(!told.contains(sentinel));
        }
        assert_eq!(
            store_refusal(refused, b"\xff\xfe"),
            format!("HTTP {refused}")
        );
    }

    #[test]
    fn an_archive_one_put_cant_carry_is_refused_before_it_is_sent() {
        let limit = crate::protocol::MAX_SINGLE_PUT_BYTES;
        assert_eq!(
            crate::config::TransferConfig::default().max_put_bytes(),
            limit,
            "the default is R2's"
        );
        assert!(one_put(limit, limit).is_ok());
        let err = one_put(limit + 1, limit).unwrap_err();
        assert!(
            matches!(err, NodeError::ArchiveTooLarge { size_bytes, limit_bytes } if size_bytes == limit + 1 && limit_bytes == limit),
            "{err:?}"
        );
    }
}
