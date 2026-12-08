// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

//! Local snapshots of a workload's data: taken, listed, deleted, uploaded, and a fork from one that
//! takes its source's memory too. Packing and sending an upload is `pack_and_put` in `archive.rs`;
//! restoring from a snapshot is `restore` there.

use super::*;

impl Manager {
    // ─── snapshots ─────────────────────────────────────────────────────────────────────────

    /// A copy of the workload's data beside it, on this node: what a backup is first, before it
    /// is uploaded, and what a restore on this node reads. Taken from the current copy only, like
    /// an export, and from a running workload only while its saving is paused.
    pub async fn snapshot(
        self: &Arc<Self>,
        id: WorkloadId,
        request: SnapshotRequest,
        epoch: Option<u64>,
    ) -> Result<SnapshotResponse, NodeError> {
        let own = self.clone();
        tokio::spawn(async move {
            let lock = own.lock_for(&id);
            let _guard = lock.lock().await;
            let started = Instant::now();
            let result = own.snapshot_locked(&id, request, epoch).await;
            own.metrics
                .operation("snapshot", &result, started.elapsed());
            result
        })
        .await
        .map_err(|_| NodeError::Internal("Snapshot task did not complete".into()))?
    }

    async fn snapshot_locked(
        &self,
        id: &WorkloadId,
        request: SnapshotRequest,
        epoch: Option<u64>,
    ) -> Result<SnapshotResponse, NodeError> {
        let started = Instant::now();
        let record = self.record(id)?;
        check_epoch(&record, epoch, EpochRule::Exact)?;
        if let Some(existing) = self.store.snapshot(id, &request.id) {
            return Ok(SnapshotResponse {
                created: false,
                snapshot: existing,
            });
        }
        if record.phase == Phase::Creating {
            return Err(NodeError::Conflict {
                code: ConflictCode::NotCreated,
                message: "the workload's creation didn't finish; PUT its spec again".into(),
            });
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
                message: "stop the workload, or pause its saving and say so (quiesced), before a snapshot".into(),
            });
        }
        // Asleep with its memory outside it (a VM's): that memory, which a fork from this snapshot
        // on this node can take while the workload still sleeps with it.
        let memory = if running && self.suspension(id).suspended() {
            self.note(
                self.record_runtime(&record)?
                    .memory_image(&record.container_name)
                    .await,
            )?
        } else {
            None
        };
        let data = self.store.data_dir(id);
        // The data's full size, even where the copy will share blocks with it: a shared copy is
        // free only until the data changes, and then takes as much as a plain one. Counted as
        // free, copies could pile up on a node near its floor and need that space later.
        let need = {
            let data = data.clone();
            tokio::task::spawn_blocking(move || crate::tarball::tree_bytes(&data))
                .await
                .unwrap_or(0)
        };
        self.admit_disk(need, "a snapshot")?;
        let into = {
            let (store, id, snapshot) = (self.store.clone(), id.clone(), request.id.clone());
            blocking(move || store.prepare_snapshot(&id, &snapshot)).await??
        };
        let copied = self
            .copy_data(&record, running, async {
                let (into, beside) = (into.clone(), self.store.snapshot_dir(id, &request.id));
                // Watched as it is written: snapshots of other workloads may be admitted beside it.
                let mut watch = self.floor_watch();
                blocking(move || {
                    // On disk before snapshot.json says the snapshot exists.
                    let disk = crate::durable::FilesystemSync::begin(&beside)?;
                    let copied = crate::tree::copy_tree(&data, &into, None, &[], &mut |copied| {
                        watch.wrote(copied).map_err(|e| e.to_string())
                    })?;
                    disk.finish().map(|()| copied)
                })
                .await?
                .map_err(|error| archive::copy_failed("copying the data", error))
            })
            .await;
        let copied = match copied {
            Ok(copied) => copied,
            Err(e) => {
                if let Err(remove_error) = self.remove_snapshot(id, &request.id).await {
                    tracing::warn!(workload = %id, snapshot = %request.id, error = %remove_error, "rollback snapshot cleanup failed");
                }
                return Err(e);
            }
        };
        let view = SnapshotView {
            id: request.id.clone(),
            workload: id.clone(),
            epoch: record.epoch,
            created_at: now_str(),
            size_bytes: copied.walked.bytes,
            files: copied.walked.files,
            method: copied.method,
            quiesced: running,
            spec_digest: record.spec_digest.clone(),
            duration_ms: started.elapsed().as_millis() as u64,
            memory,
        };
        let finished = {
            let (store, view) = (self.store.clone(), view.clone());
            blocking(move || store.finish_snapshot(&view)).await?
        };
        if let Err(e) = finished {
            if let Err(remove_error) = self.remove_snapshot(id, &request.id).await {
                tracing::warn!(workload = %id, snapshot = %request.id, error = %remove_error, "rollback snapshot cleanup failed");
            }
            return Err(e.into());
        }
        tracing::info!(
            workload = %id,
            snapshot = %view.id,
            bytes = view.size_bytes,
            method = view.method.as_str(),
            took_ms = view.duration_ms,
            "snapshot taken"
        );
        Ok(SnapshotResponse {
            created: true,
            snapshot: view,
        })
    }

    /// A fork into `id` (created, never started) from another workload's snapshot that takes that
    /// workload's memory too: where the snapshot was taken of it asleep with the memory it still
    /// sleeps with, on the same tier, and `id`'s spec is what that memory holds. The fork is then
    /// asleep, and its first start resumes it. None when it can't; the fork then copies the
    /// snapshot's disk alone, and the log says why.
    pub(super) async fn fork_with_memory(
        &self,
        id: &WorkloadId,
        record: &WorkloadRecord,
        fork: &crate::protocol::ForkSource,
        target: &ContainerInfo,
    ) -> Result<Option<RestoreResponse>, NodeError> {
        if !observed_fork_target_matches(record, target) {
            return Err(NodeError::Conflict {
                code: ConflictCode::NameTaken,
                message: "The observed fork target is not the recorded generation".into(),
            });
        }
        if target.status != ContainerStatus::Created {
            return Ok(None);
        }
        let view = self
            .store
            .snapshot(&fork.workload, &fork.snapshot)
            .ok_or_else(|| NodeError::SnapshotNotFound(fork.snapshot.to_string()))?;
        let Some(image) = view.memory else {
            return Ok(None);
        };
        let Ok(source) = self.record(&fork.workload) else {
            return Ok(None);
        };
        if source.id == *id
            || self.record_tier(&source) != self.record_tier(record)
            || !self.suspension(&source.id).suspended()
        {
            return Ok(None);
        }
        // Admit its full size before even a reflink can make a shared copy.
        self.admit_disk(view.size_bytes, "restoring the snapshot")?;
        let response = RestoreResponse {
            size_bytes: view.size_bytes,
            sha256: None,
            entries: view.files,
            skipped: 0,
            unpacked_bytes: view.size_bytes,
            previous_data: None,
            duration_ms: 0,
        };
        let receipt = crate::store::MemoryForkRestore {
            source_workload: fork.workload.clone(),
            source_snapshot: fork.snapshot.clone(),
            target: id.clone(),
            epoch: record.epoch,
            generation: record.generation,
            spec_digest: record.spec_digest.clone(),
            container_name: record.container_name.clone(),
            container_id: target.id.clone(),
            response,
        };
        let intent = crate::store::MemoryForkIntent {
            image: uuid::Uuid::new_v4().simple().to_string(),
            started_at: now_str(),
            receipt,
        };
        self.publish_memory_fork(record, &source, &image, intent)
            .await
    }

    async fn publish_memory_fork(
        &self,
        record: &WorkloadRecord,
        source: &WorkloadRecord,
        image: &str,
        intent: crate::store::MemoryForkIntent,
    ) -> Result<Option<RestoreResponse>, NodeError> {
        let id = &record.id;
        let runtime = self.record_runtime(record)?;
        let target_image = intent.image.clone();
        let suspend = SuspendRecord {
            fork_intent: Some(intent),
            ..self.suspension(id)
        };
        self.save_suspension(id, suspend).await?;
        let result = runtime
            .fork_memory(
                &source.container_name,
                &record.container_name,
                image,
                &target_image,
            )
            .await;
        // A runtime error may follow publication. Only a positively observed uncommitted target
        // can fall back to a disk-only fork; a failed observation leaves the intent for recovery.
        let observed = self.observe(record).await?;
        if let Some(response) = self.settle_memory_fork(record, observed.as_ref()).await? {
            tracing::info!(workload = %id, source = %source.id, "forked with the source's memory");
            return Ok(Some(response));
        }
        if let Err(problem) = result {
            tracing::info!(workload = %id, source = %source.id, %problem, "the fork copies the snapshot's disk without its memory");
            return Ok(None);
        }
        Err(NodeError::RuntimeUnavailable(
            "The memory fork's paused target identity is unconfirmed".into(),
        ))
    }

    /// A locked lifecycle or data-copy request must know whether its target already holds a
    /// committed memory fork before it decides how to start, suspend or copy that workload.
    pub(super) async fn observe_fork_target(
        &self,
        record: &WorkloadRecord,
    ) -> Result<Option<ContainerInfo>, NodeError> {
        let observed = self.observe(record).await?;
        self.settle_memory_fork(record, observed.as_ref()).await?;
        Ok(observed)
    }

    /// Complete the manager's half of an interrupted fork only for the image requested of its
    /// exact runtime generation. A created target without an image never committed.
    pub(super) async fn settle_memory_fork(
        &self,
        record: &WorkloadRecord,
        observed: Option<&ContainerInfo>,
    ) -> Result<Option<RestoreResponse>, NodeError> {
        let mut suspend = self.suspension(&record.id);
        let Some(intent) = suspend.fork_intent.take() else {
            return Ok(None);
        };
        let unconfirmed = || {
            NodeError::RuntimeUnavailable(
                "The pending memory fork's target identity is unconfirmed".into(),
            )
        };
        let info = observed
            .filter(|i| fork_target_matches(&intent.receipt, record, i))
            .ok_or_else(unconfirmed)?;
        let image = self.note(
            self.record_runtime(record)?
                .memory_image(&record.container_name)
                .await,
        )?;
        if info.status == ContainerStatus::Created && image.is_none() {
            self.save_suspension(&record.id, suspend).await?;
            return Ok(None);
        }
        if info.status != ContainerStatus::Paused || image.as_deref() != Some(&intent.image) {
            return Err(unconfirmed());
        }
        let mut receipt = intent.receipt;
        if let Some(started) = parse_time(Some(&intent.started_at)) {
            receipt.response.duration_ms = (now() - started)
                .whole_milliseconds()
                .try_into()
                .unwrap_or(0);
        }
        let response = receipt.response.clone();
        suspend.suspended_at = Some(now_str());
        suspend.fork_restore = Some(receipt);
        self.save_suspension(&record.id, suspend).await?;
        self.state.lock().unwrap().disk.remove(&record.id);
        Ok(Some(response))
    }

    /// An exact completed operation can be acknowledged while its target still sleeps. No
    /// source lookup is needed: the source may have woken or its snapshot may have been removed.
    pub(super) fn completed_memory_fork(
        &self,
        record: &WorkloadRecord,
        fork: &crate::protocol::ForkSource,
        info: &ContainerInfo,
    ) -> Option<RestoreResponse> {
        let suspend = self.suspension(&record.id);
        let receipt = suspend.fork_restore.as_ref()?;
        (suspend.suspended()
            && suspend.pending.is_none()
            && info.status == ContainerStatus::Paused
            && receipt.source_workload == fork.workload
            && receipt.source_snapshot == fork.snapshot
            && fork_target_matches(receipt, record, info))
        .then(|| receipt.response.clone())
    }

    pub fn snapshots(&self, id: &WorkloadId) -> Result<SnapshotList, NodeError> {
        self.record(id)?;
        Ok(SnapshotList {
            snapshots: self.store.snapshots(id),
        })
    }

    /// Removes a snapshot. Nothing to remove is not an error: the workload or the snapshot may
    /// already be gone, with the workload's data, and the control plane only needs it gone.
    pub async fn delete_snapshot(
        self: &Arc<Self>,
        id: WorkloadId,
        snapshot: SnapshotId,
    ) -> Result<SnapshotDeleteResponse, NodeError> {
        let guard = self.lock_for(&id).lock_owned().await;
        if self
            .state
            .lock()
            .unwrap()
            .uploading
            .contains(&(id.clone(), snapshot.clone()))
        {
            return Err(NodeError::Conflict {
                code: ConflictCode::SnapshotBusy,
                message: "the snapshot is being uploaded; delete it once that ends".into(),
            });
        }
        let store = self.store.clone();
        blocking(move || {
            // Even if the request is cancelled, a restore must wait for removal to finish.
            let _guard = guard;
            let existed = store.remove_snapshot(&id, &snapshot)?;
            if existed {
                tracing::info!(workload = %id, %snapshot, "snapshot removed");
            }
            Ok(SnapshotDeleteResponse { existed })
        })
        .await?
    }

    /// Removes a snapshot's tree, finished or not, off the async threads. Returns whether there was
    /// one.
    async fn remove_snapshot(
        &self,
        id: &WorkloadId,
        snapshot: &SnapshotId,
    ) -> Result<bool, NodeError> {
        let (store, id, snapshot) = (self.store.clone(), id.clone(), snapshot.clone());
        Ok(blocking(move || store.remove_snapshot(&id, &snapshot)).await??)
    }

    /// A snapshot as a gzip tarball, PUT to a presigned URL. It doesn't hold the workload's lock:
    /// a snapshot never changes, and an upload of a large one shouldn't hold up a stop.
    pub async fn upload_snapshot(
        self: &Arc<Self>,
        id: WorkloadId,
        snapshot: SnapshotId,
        request: UploadRequest,
    ) -> Result<ExportResponse, NodeError> {
        let started = Instant::now();
        let result = async {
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
            let uploading = {
                let lock = self.lock_for(&id);
                let _guard = lock.lock().await;
                if self.store.snapshot(&id, &snapshot).is_none() {
                    return Err(NodeError::SnapshotNotFound(snapshot.to_string()));
                }
                self.mark_uploading(&id, &snapshot)
                    .ok_or_else(|| NodeError::Conflict {
                        code: ConflictCode::SnapshotBusy,
                        message: "this snapshot is being uploaded already".into(),
                    })?
            };
            let root = self.store.snapshot_dir(&id, &snapshot).join("data");
            let packed = self
                .pack_and_put(
                    root,
                    Vec::new(),
                    &request.url,
                    &request.headers,
                    request.parts.as_ref(),
                    recipient,
                )
                .await;
            drop(uploading);
            let (packed, parts) = packed?;
            let format = if encrypted {
                ARCHIVE_FORMAT_ENCRYPTED
            } else {
                ARCHIVE_FORMAT_PLAIN
            };
            tracing::info!(
                workload = %id,
                %snapshot,
                bytes = packed.size_bytes,
                format,
                parts = parts.as_ref().map_or(0, Vec::len),
                "snapshot uploaded"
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
        .await;
        self.metrics.operation("upload", &result, started.elapsed());
        result
    }
}

fn fork_target_matches(
    receipt: &crate::store::MemoryForkRestore,
    record: &WorkloadRecord,
    info: &ContainerInfo,
) -> bool {
    receipt.target == record.id
        && receipt.epoch == record.epoch
        && receipt.generation == record.generation
        && receipt.spec_digest == record.spec_digest
        && receipt.container_name == record.container_name
        && receipt.container_id == info.id
        && observed_fork_target_matches(record, info)
}

fn observed_fork_target_matches(record: &WorkloadRecord, info: &ContainerInfo) -> bool {
    info.name == record.container_name
        && record.container_id.as_deref() == Some(info.id.as_str())
        && info.labels.get(LABEL_GENERATION) == Some(&record.generation.to_string())
        && info.labels.get(LABEL_DIGEST) == Some(&record.spec_digest)
        && info.labels.get(LABEL_EPOCH) == record.epoch.map(|epoch| epoch.to_string()).as_ref()
}
