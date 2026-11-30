// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

//! Samples what workloads use: CPU, memory, disk. The node-wide totals made from these samples
//! are in `node.rs`; the memory a workload was promised is counted in `room.rs`.

use super::*;
use crate::protocol::WorkloadMetrics;

impl Manager {
    pub(crate) fn cached_gateway(
        &self,
        id: &WorkloadId,
    ) -> Option<crate::runtime::egress::activity::Snapshot> {
        self.state
            .lock()
            .unwrap()
            .stats
            .get(id)?
            .raw
            .hostname_gateway
            .clone()
    }
    /// The CPU ceiling in millicores, reported only where the tier and copy enforce it.
    fn cpu_limit_millis(
        &self,
        record: &WorkloadRecord,
        observed: Option<&ContainerInfo>,
    ) -> Option<u32> {
        if record.isolation == crate::protocol::Isolation::Wasm || self.runtime.is_wasm() {
            return None;
        }
        if observed.and_then(|info| info.cpu_enforced) == Some(false) {
            return None;
        }
        record.spec.resources.cpu_millis
    }

    pub(crate) fn cached_metrics(&self, id: &WorkloadId) -> Option<WorkloadMetrics> {
        let state = self.state.lock().unwrap();
        let sample = state.stats.get(id)?;
        let record = state.records.get(id)?;
        let info = state.observed.get(id).and_then(|o| o.info.as_ref());
        Some(WorkloadMetrics {
            at: sample.measured_at.clone(),
            cpu_cores: sample.cores,
            cpu_seconds_total: sample.raw.cpu_total_ns.map(|ns| ns as f64 / 1e9),
            cpu_throttled_periods: sample.raw.cpu_throttled_periods,
            cpu_limit_millis: self.cpu_limit_millis(record, info),
            memory_bytes: sample.raw.memory_usage,
            memory_working_set_bytes: sample.working_set(),
            memory_limit_bytes: sample.raw.memory_limit,
            pids: sample.raw.pids,
            pids_limit: sample.raw.pids_limit,
            network_rx_bytes: sample.raw.rx_bytes,
            network_tx_bytes: sample.raw.tx_bytes,
            data_used_bytes: state.disk.get(id).map(|(bytes, _)| *bytes),
        })
    }
    // ─── observation ───────────────────────────────────────────────────────────────────────

    pub async fn stats(self: &Arc<Self>, id: &WorkloadId) -> Result<StatsView, NodeError> {
        let record = self.record(id)?;
        let info = self.observe(&record).await?;
        let raw = if info
            .as_ref()
            .is_some_and(|i| i.status == ContainerStatus::Running)
        {
            self.note(self.runtime.stats(&record.container_name).await)?
        } else {
            None
        };
        let sample = raw.map(|raw| self.store_sample(id, raw));
        let state = self.state_of(&record, info.as_ref());
        let (used, _) = self.state.lock().unwrap().disk.get(id).cloned().unzip();
        let s = sample.as_ref();
        Ok(StatsView {
            at: now_str(),
            state,
            uptime_seconds: info
                .as_ref()
                .filter(|i| i.status == ContainerStatus::Running)
                .and_then(|i| i.started_at)
                .map(|t| (now() - t).whole_seconds().max(0) as u64),
            cpu_cores: s.and_then(|s| s.cores),
            cpu_seconds_total: s.and_then(|s| s.raw.cpu_total_ns).map(|ns| ns as f64 / 1e9),
            cpu_throttled_periods: s.and_then(|s| s.raw.cpu_throttled_periods),
            cpu_limit_millis: self.cpu_limit_millis(&record, info.as_ref()),
            memory_bytes: s.and_then(|s| s.raw.memory_usage),
            memory_working_set_bytes: s.and_then(StatsSample::working_set),
            memory_limit_bytes: s.and_then(|s| s.raw.memory_limit),
            pids: s.and_then(|s| s.raw.pids),
            pids_limit: s.and_then(|s| s.raw.pids_limit),
            network_rx_bytes: s.and_then(|s| s.raw.rx_bytes),
            network_tx_bytes: s.and_then(|s| s.raw.tx_bytes),
            data_used_bytes: used,
        })
    }

    /// Keeps a sample and works out cores in use since the previous one.
    fn store_sample(&self, id: &WorkloadId, raw: RawStats) -> StatsSample {
        let mut state = self.state.lock().unwrap();
        let at = Instant::now();
        let cores = state.stats.get(id).and_then(|prev| {
            let dt = at.duration_since(prev.at).as_secs_f64();
            let (now_ns, then_ns) = (raw.cpu_total_ns?, prev.raw.cpu_total_ns?);
            (dt >= 0.5 && now_ns >= then_ns).then(|| (now_ns - then_ns) as f64 / 1e9 / dt)
        });
        let sample = StatsSample {
            measured_at: now_str(),
            at,
            raw,
            cores: cores.or(state.stats.get(id).and_then(|p| p.cores)),
        };
        state.stats.insert(id.clone(), sample.clone());
        sample
    }

    /// Samples every running workload (the metrics' source). Called on an interval.
    pub async fn sample_all(self: &Arc<Self>) {
        let running: Vec<(WorkloadId, String)> = {
            let state = self.state.lock().unwrap();
            state
                .records
                .values()
                .filter(|r| {
                    state
                        .observed
                        .get(&r.id)
                        .and_then(|o| o.info.as_ref())
                        .is_some_and(|i| i.status == ContainerStatus::Running)
                })
                .map(|r| (r.id.clone(), r.container_name.clone()))
                .collect()
        };
        for (id, name) in running {
            if let Ok(Some(raw)) = self.runtime.stats(&name).await {
                self.store_sample(&id, raw);
            }
        }
    }

    /// Measures each workload's data on disk, and the snapshots beside it. Called on an interval;
    /// blocking work off-thread.
    pub(crate) async fn measure_disk(self: &Arc<Self>) {
        let ids: Vec<WorkloadId> = self.state.lock().unwrap().records.keys().cloned().collect();
        let dirs: Vec<std::path::PathBuf> =
            ids.iter().map(|id| self.store.snapshots_dir(id)).collect();
        let snapshots = tokio::task::spawn_blocking(move || {
            dirs.iter()
                .filter(|d| d.exists())
                .filter_map(|d| crate::tree::disk_usage(d).ok())
                .sum::<u64>()
        })
        .await;
        if let Ok(bytes) = snapshots {
            self.state.lock().unwrap().snapshot_bytes = Some(bytes);
        }
        for id in ids {
            let dir = self.store.data_dir(&id);
            let used = tokio::task::spawn_blocking(move || crate::tree::disk_usage(&dir)).await;
            if let Ok(Ok(bytes)) = used {
                let mut state = self.state.lock().unwrap();
                if state.records.contains_key(&id) {
                    state.disk.insert(id.clone(), (bytes, now()));
                }
                let over = state.records.get(&id).is_some_and(|r| {
                    bytes > u64::from(r.spec.storage.size_gb) * 1024 * 1024 * 1024
                });
                drop(state);
                if over {
                    self.set_issue(
                        &id,
                        Issue::new(
                            IssueCode::OverStorage,
                            "data is larger than the size the spec promised",
                        ),
                    );
                } else {
                    self.clear_issue(&id, IssueCode::OverStorage);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime::fake::FakeRuntime;

    #[tokio::test]
    async fn heartbeat_metrics_forward_pids_throttling_and_enforced_cpu_limit() {
        let directory = tempfile::tempdir().unwrap();
        let (uid, gid) = (
            rustix::process::geteuid().as_raw(),
            rustix::process::getegid().as_raw(),
        );
        let config: Config = toml::from_str(&format!(
            "deployment_id = 'test'\nnode_id = 'node'\nstate_dir = '{}'\n[api]\nlisten = '127.0.0.1:0'\n\
             [workloads]\nallowed_images = ['alpine:']\ndata_owner = '{uid}:{gid}'\n[capacity]\nmin_free_disk_mb = 1\n",
            directory.path().display()
        ))
        .unwrap();
        let runtime = Arc::new(FakeRuntime::new());
        let store = Store::open(&config.state_dir).unwrap();
        let manager = Manager::new(
            Arc::new(config),
            runtime,
            store,
            Arc::new(Metrics::new()),
            Arc::new(|_, _| true),
        );
        assert!(manager.reconcile(Records::FromDisk).await.error.is_none());
        let id = WorkloadId::parse("box-metrics").unwrap();
        let spec = serde_json::from_value(serde_json::json!({
            "image": "alpine:3.22",
            "resources": {"memoryMb": 256, "cpuMillis": 1500, "pidsLimit": 128},
            "storage": {"mountPath": "/data", "sizeGb": 1}
        }))
        .unwrap();
        manager
            .ensure(id.clone(), spec, Precondition::None, Some(1))
            .await
            .unwrap();
        manager.start(id.clone(), Some(1)).await.unwrap();
        manager.store_sample(
            &id,
            RawStats {
                cpu_total_ns: Some(2_500_000_000),
                cpu_throttled_periods: Some(7),
                memory_usage: Some(64 * 1024 * 1024),
                memory_inactive_file: Some(4 * 1024 * 1024),
                memory_limit: Some(256 * 1024 * 1024),
                pids: Some(12),
                pids_limit: Some(128),
                rx_bytes: Some(1024),
                tx_bytes: Some(2048),
                hostname_gateway: None,
            },
        );
        manager
            .state
            .lock()
            .unwrap()
            .disk
            .insert(id.clone(), (4096, now()));
        let report = crate::fleet::heartbeat::heartbeat_report(
            &manager,
            &crate::ids::NodeId::from("node"),
            "s",
            None,
            1,
        );
        let metrics = report.workloads[0]
            .metrics
            .as_ref()
            .expect("heartbeat carries typed metrics");
        assert_eq!(metrics.cpu_seconds_total, Some(2.5));
        assert_eq!(metrics.cpu_throttled_periods, Some(7));
        assert_eq!(metrics.cpu_limit_millis, Some(1500));
        assert_eq!(metrics.memory_bytes, Some(64 * 1024 * 1024));
        assert_eq!(metrics.memory_working_set_bytes, Some(60 * 1024 * 1024));
        assert_eq!(metrics.memory_limit_bytes, Some(256 * 1024 * 1024));
        assert_eq!(metrics.pids, Some(12));
        assert_eq!(metrics.pids_limit, Some(128));
        assert_eq!(metrics.network_rx_bytes, Some(1024));
        assert_eq!(metrics.network_tx_bytes, Some(2048));
        assert_eq!(metrics.data_used_bytes, Some(4096));

        // Unenforced CPU never reports a ceiling.
        manager
            .state
            .lock()
            .unwrap()
            .observed
            .get_mut(&id)
            .unwrap()
            .info
            .as_mut()
            .unwrap()
            .cpu_enforced = Some(false);
        assert_eq!(manager.cached_metrics(&id).unwrap().cpu_limit_millis, None);
    }
}
