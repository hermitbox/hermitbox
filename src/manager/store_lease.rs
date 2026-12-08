// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

//! The host's opt-in lease admission and ephemeral grants. Neither presigned URL reaches the workload record or view.
use super::*;
use crate::protocol::StoreLeaseIdentity;
use crate::protocol::{MIN_STORE_LEASE_SECONDS, STORE_LEASE_MARGIN_SECONDS, StoreLeaseGrant};
use crate::store_lease::Held;

impl Manager {
    /// The tiers this node's runtime left out, with why and what would turn each on
    /// (`runtime::configured::create_offering`), for each heartbeat to carry.
    pub fn set_tiers_off(
        &self,
        off: std::collections::BTreeMap<String, crate::protocol::wire::TierOff>,
    ) {
        *self.tiers_off.lock().unwrap() = off;
    }

    pub(crate) fn tiers_off(
        &self,
    ) -> std::collections::BTreeMap<String, crate::protocol::wire::TierOff> {
        self.tiers_off.lock().unwrap().clone()
    }

    pub fn features(&self) -> Vec<String> {
        let mut features = crate::protocol::features();
        features.push(format!("default-tier-{}", self.runtime.isolation()));
        if let Some(abi) = self.host_probe.lock().unwrap().landlock_abi {
            features.push(format!("landlock-abi-{abi}"));
        }
        if self.config.store_lease.enabled && self.runtime.tiers().contains(&"container") {
            features.push("store-lease".into());
        }
        for tier in self.runtime.tiers() {
            if !self.runtime.tier_ready(tier) {
                continue;
            }
            features.push(format!("tier-{tier}"));
            let rootless = if self.runtime.multi_tier() {
                self.runtime
                    .tier_info(tier)
                    .is_some_and(|info| info.rootless)
            } else {
                self.runtime_info
                    .lock()
                    .unwrap()
                    .as_ref()
                    .is_some_and(|info| info.rootless)
            };
            if crate::runtime::engine_tier(tier) && rootless {
                features.push(crate::protocol::OBSERVED_RESOURCE_LIMITS_FEATURE.into());
            }
            if matches!(tier, "container" | "process") {
                features.push(crate::protocol::NATIVE_BROWSER_POLICY_FEATURE.into());
            }
            let Some(isolation) = crate::protocol::Isolation::from_name(tier) else {
                continue;
            };
            let Ok(runtime) = self.runtime_for(Some(isolation)) else {
                continue;
            };
            for (feature, available) in [
                (
                    crate::protocol::NETWORK_POLICY_FEATURE,
                    runtime.supports_network_policy(),
                ),
                (
                    crate::protocol::EGRESS_HOSTNAMES_FEATURE,
                    runtime.supports_hostname_egress(),
                ),
                (
                    crate::protocol::EGRESS_ADDRESSES_FEATURE,
                    runtime.supports_egress_addresses(),
                ),
                (
                    hermitbox_agent::contract::FUSE_FEATURE,
                    runtime.supports_native_fuse(),
                ),
                ("agent", self.agent_binary(runtime.as_ref()).is_some()),
                (
                    "wasm-packages",
                    isolation == crate::protocol::Isolation::Wasm,
                ),
                (
                    crate::protocol::PROCESSES_FEATURE,
                    isolation != crate::protocol::Isolation::Wasm
                        && self.agent_binary(runtime.as_ref()).is_some()
                        && self
                            .host_probe
                            .lock()
                            .unwrap()
                            .on(&spec_processes_key(tier)),
                ),
                (
                    crate::protocol::PROCESS_READY_FEATURE,
                    isolation != crate::protocol::Isolation::Wasm
                        && self.agent_binary(runtime.as_ref()).is_some()
                        && self.host_probe.lock().unwrap().on(&process_ready_key(tier)),
                ),
            ] {
                if available {
                    features.push(format!("tier-{tier}:{feature}"));
                }
            }
            if isolation == crate::protocol::Isolation::Process {
                if hermitbox_agent::process_capabilities::probe().network {
                    features.push("process-network-landlock".into());
                }
                features.push("process-network-seccomp".into());
                features.push(
                    if rustix::process::geteuid().is_root() {
                        "process-uid-pool"
                    } else {
                        "process-shared-uid"
                    }
                    .into(),
                );
                let probe = self.host_probe.lock().unwrap();
                features.push(
                    crate::runtime::process::unix_sockets::UnixSockets::here(
                        probe.on(crate::runtime::process::NAMESPACES),
                    )
                    .feature()
                    .into(),
                );
                for (capability, feature) in [
                    (
                        hermitbox_agent::process_tool_policy::DESKTOP_CAPABILITY,
                        crate::protocol::NATIVE_DESKTOP_FEATURE,
                    ),
                    (
                        hermitbox_agent::process_tool_policy::SSH_CAPABILITY,
                        crate::protocol::NATIVE_SSH_FEATURE,
                    ),
                ] {
                    if probe.on(capability) {
                        features.push(format!("tier-{tier}:{feature}"));
                    }
                }
            }
            features.extend(
                self.tier_guarantees(tier)
                    .into_iter()
                    .filter(|(_, on)| *on)
                    .map(|(guarantee, _)| format!("tier-{tier}:{}", guarantee.feature())),
            );
            if let Some(backend) = self.tier_backend(tier) {
                features.push(format!(
                    "tier-{tier}:{}{}",
                    crate::protocol::ENGINE_FEATURE_PREFIX,
                    backend.engine.as_str()
                ));
                features.push(format!(
                    "tier-{tier}:{}",
                    if backend.rootless {
                        crate::protocol::ROOTLESS_FEATURE
                    } else {
                        crate::protocol::ROOTFUL_FEATURE
                    }
                ));
            }
        }
        features
    }

    /// The concrete engine serving `tier` on this host, once that tier's runtime info has been
    /// observed. Absent until probed, so callers never guess Docker or rootful in silence.
    pub(super) fn tier_backend(&self, tier: &str) -> Option<crate::protocol::BackendView> {
        if !self.runtime.tier_ready(tier) {
            return None;
        }
        let info = self.runtime_info.lock().unwrap();
        let tier_info = self.runtime.tier_info(tier);
        let info = if self.runtime.multi_tier() {
            tier_info.as_ref()
        } else {
            info.as_ref()
        }?;
        let engine = match crate::protocol::Isolation::from_name(tier)? {
            crate::protocol::Isolation::Container | crate::protocol::Isolation::Gvisor => {
                if info.podman {
                    crate::protocol::BackendEngine::Podman
                } else {
                    crate::protocol::BackendEngine::Docker
                }
            }
            crate::protocol::Isolation::Vm => crate::protocol::BackendEngine::Firecracker,
            crate::protocol::Isolation::Process => crate::protocol::BackendEngine::Process,
            crate::protocol::Isolation::Wasm => crate::protocol::BackendEngine::Agentos,
        };
        Some(crate::protocol::BackendView {
            engine,
            rootless: info.rootless,
        })
    }

    pub async fn refresh_host_probe(&self) {
        let mut report = crate::probe::run().await;
        if let Ok(runtime) = self.runtime_for(Some(crate::protocol::Isolation::Process)) {
            if let Some(capability) = runtime.kernel_network_policy() {
                report
                    .capabilities
                    .insert(crate::bpf::CAPABILITY.into(), capability);
            }
            if let Some(capability) = runtime.process_limits() {
                report.capabilities.insert(
                    crate::runtime::process::resources::CAPABILITY.into(),
                    capability,
                );
            }
            let available = match self.agent_binary(runtime.as_ref()) {
                Some(binary) => runtime.native_browser(&binary).await,
                None => Err(crate::runtime::RuntimeError::Other(
                    "No trusted process agent executable".into(),
                )),
            };
            let capability = match available {
                Ok(()) => crate::capability::Capability::on(
                    "Native process browser prerequisites are verified",
                ),
                Err(problem) => crate::capability::Capability::new(
                    crate::capability::State::Off,
                    problem.to_string(),
                    "Inspect the agent, native descriptor, host namespace/IPC policy and legacy process history",
                ),
            };
            report.capabilities.insert(
                hermitbox_agent::process_tool_policy::BROWSER_CAPABILITY.into(),
                capability,
            );
            let binary = self.agent_binary(runtime.as_ref());
            let namespaces = match &binary {
                Some(binary) => runtime
                    .process_namespaces(binary)
                    .await
                    .map_err(|error| error.to_string()),
                None => Err("No trusted process agent executable".into()),
            };
            report.capabilities.insert(
                crate::runtime::process::NAMESPACES.into(),
                namespace_capability(binary.as_deref(), namespaces),
            );
            crate::probe::insert_unix_sockets(&mut report);
            let desktop = match &binary {
                Some(binary) => runtime
                    .native_desktop(binary)
                    .await
                    .map_err(|error| error.to_string()),
                None => Err("No trusted process agent executable".into()),
            };
            let ssh_supported = if desktop.is_ok() {
                match &binary {
                    Some(binary) => crate::runtime::process_ssh_supported(binary).await,
                    None => false,
                }
            } else {
                false
            };
            report.capabilities.insert(
                hermitbox_agent::process_tool_policy::DESKTOP_CAPABILITY.into(),
                crate::capability::process_tools::desktop_capability(&desktop),
            );
            report.capabilities.insert(
                hermitbox_agent::process_tool_policy::SSH_CAPABILITY.into(),
                crate::capability::process_tools::ssh_capability(&desktop, ssh_supported),
            );
        }
        *self.host_probe.lock().unwrap() = report;
    }

    /// Asks each ready tier's agent again whether it starts a spec's processes (`features`):
    /// the host's agent executable, or, for a tier that boots its own agent, its guest bootstrap.
    pub async fn refresh_spec_processes(&self) {
        self.ask_spec_processes(true, false).await;
    }

    /// Asks the tiers that have not yet answered whether they start a spec's processes, and says
    /// whether every tier this host serves has now answered. A tier answers once it is ready; a
    /// tier that boots its own agent (a VM's guest bootstrap, whose bundle may first have to be
    /// fetched) answers only when `guests` is set. Until a tier has answered, it announces no
    /// processes, so placement is only ever conservative.
    pub async fn answer_spec_processes(&self, guests: bool) -> bool {
        self.ask_spec_processes(guests, true).await
    }

    async fn ask_spec_processes(&self, guests: bool, only_unanswered: bool) -> bool {
        let mut host = None;
        let mut answers = Vec::new();
        let mut answered = true;
        for tier in self.runtime.tiers() {
            let Some(isolation) = crate::protocol::Isolation::from_name(tier) else {
                continue;
            };
            if isolation == crate::protocol::Isolation::Wasm {
                continue;
            }
            let key = spec_processes_key(tier);
            if only_unanswered
                && self
                    .host_probe
                    .lock()
                    .unwrap()
                    .capabilities
                    .contains_key(&key)
            {
                continue;
            }
            let Ok(runtime) = self.runtime_for(Some(isolation)) else {
                answered = false;
                continue;
            };
            if !self.runtime.tier_ready(tier) || (runtime.boots_own_agent() && !guests) {
                answered = false;
                continue;
            }
            // A guest bootstrap that couldn't be had yet (a failed fetch) is no answer.
            let Ok(guest) = runtime.guest_processes_version().await else {
                answered = false;
                continue;
            };
            if host.is_none() {
                host = self.spec_processes_capability().await;
            }
            // The agent that couldn't be asked (it timed out) is no answer either.
            let Some(host) = host.clone() else {
                answered = false;
                continue;
            };
            // A tier that boots its own agent answers with its guest's version; any other with
            // the host's agent executable.
            let [processes, ready] = match guest {
                Some(version) => spec_processes_answers(
                    Some(version),
                    "Update this host's VM bundle with hermitbox",
                ),
                None => host,
            };
            answers.push((key, processes));
            answers.push((process_ready_key(tier), ready));
        }
        self.host_probe.lock().unwrap().capabilities.extend(answers);
        answered
    }

    /// Whether the trusted agent executable starts a spec's processes, and waits on a process's
    /// readyPort, asked of it; `None` when it could not be asked this time, to be asked again.
    async fn spec_processes_capability(&self) -> Option<[crate::capability::Capability; 2]> {
        let binary = self
            .runtime
            .tiers()
            .into_iter()
            .filter_map(crate::protocol::Isolation::from_name)
            .filter(|isolation| *isolation != crate::protocol::Isolation::Wasm)
            .filter_map(|isolation| self.runtime_for(Some(isolation)).ok())
            .find_map(|runtime| self.agent_binary(runtime.as_ref()));
        let Some(binary) = binary else {
            return Some(spec_processes_answers(
                None,
                "Install hermitbox's agent on this host",
            ));
        };
        let found = crate::runtime::agent_capabilities(&binary).await?;
        Some(spec_processes_answers(
            Some(found.processes_version),
            "Update hermitbox on this host",
        ))
    }

    pub(crate) async fn refresh_firewall(&self) {
        if let Ok(firewall) = tokio::task::spawn_blocking(crate::probe::firewall).await {
            self.host_probe
                .lock()
                .unwrap()
                .capabilities
                .insert("host-firewall".into(), firewall);
        }
    }

    /// The process tier's kernel network policy as its runtime has it now, not as the last probe
    /// found it: a sandbox running without it turns it off until it stops.
    fn kernel_network_policy_on(&self) -> bool {
        self.runtime_for(Some(crate::protocol::Isolation::Process))
            .ok()
            .and_then(|runtime| runtime.kernel_network_policy())
            .is_some_and(|capability| capability.state == crate::capability::State::On)
    }

    pub(super) fn tier_guarantees(&self, tier: &str) -> BTreeMap<crate::protocol::Guarantee, bool> {
        use crate::protocol::Guarantee as G;
        if !self.runtime.tier_ready(tier) {
            return G::ALL
                .into_iter()
                .map(|guarantee| (guarantee, false))
                .collect();
        }
        let probe = self.host_probe.lock().unwrap();
        let info = self.runtime_info.lock().unwrap();
        let tier_info = self.runtime.tier_info(tier);
        let info = if self.runtime.multi_tier() {
            tier_info.as_ref()
        } else {
            info.as_ref()
        };
        // gVisor is the container backend with another runtime: the engine's limits, network
        // and firewall hold for it too; the browser's own sandbox is proved only for containers.
        let container = crate::runtime::engine_tier(tier);
        let vm = tier == crate::protocol::Isolation::Vm.as_str()
            && info.as_ref().is_some_and(|info| info.own_kernel);
        // A process sandbox's own cgroup holds its limits where the host delegates the controllers.
        let limited = container || vm || tier == "process";
        G::ALL
            .into_iter()
            .map(|guarantee| {
                let on = match guarantee {
                    G::SeparateUsers => tier == "process" && probe.on("separate-users"),
                    G::MemoryLimit => {
                        limited && info.as_ref().is_some_and(|info| info.memory_limit)
                    }
                    G::CpuLimit => limited && info.as_ref().is_some_and(|info| info.cpu_limit),
                    G::PrivateNetwork => container || vm,
                    // Each process sandbox reports its own network; PIDs are the tier's here.
                    G::PrivatePids => {
                        container
                            || vm
                            || (tier == "process" && probe.on(crate::runtime::process::NAMESPACES))
                    }
                    G::HostFirewall => {
                        (container
                            && info.as_ref().is_some_and(|info| !info.rootless)
                            && probe.on("host-firewall"))
                            || (tier == "process" && self.kernel_network_policy_on())
                    }
                    G::MemorySleep => {
                        ((container || tier == "process")
                            && (!container
                                || info
                                    .as_ref()
                                    .is_some_and(|info| !info.rootless && info.memory_limit)))
                            || (vm && info.as_ref().is_some_and(|info| info.memory_sleep))
                    }
                    G::BrowserSandbox => {
                        (tier == "container"
                            && self.config.docker.native_tools_seccomp.is_some()
                            && probe.on("user-namespaces"))
                            || (tier == "process"
                                && probe
                                    .on(hermitbox_agent::process_tool_policy::BROWSER_CAPABILITY))
                    }
                    G::OwnKernel => vm,
                };
                (guarantee, on)
            })
            .collect()
    }
    pub(super) fn require_store_lease(&self, record: &WorkloadRecord) -> Result<(), NodeError> {
        if !self.uses_store_lease(record) {
            return Ok(());
        }
        let parent = crate::store_lease::guard::docker_parent(
            record.id.as_str(),
            record.epoch.unwrap_or_default(),
        );
        let grouped = self
            .state
            .lock()
            .unwrap()
            .observed
            .get(&record.id)
            .and_then(|o| o.info.as_ref())
            .is_some_and(|i| i.cgroup_parent.as_deref() == Some(parent.as_str()));
        if !grouped {
            return Err(NodeError::Conflict {
                code: ConflictCode::StoreLeaseRequired,
                message: "PUT this spec again to apply this host's lease containment policy".into(),
            });
        }
        let held = self.store_leases.lock().unwrap();
        if held
            .get(&record.id)
            .is_some_and(|h| Some(h.epoch) == record.epoch && h.live())
        {
            return Ok(());
        }
        Err(NodeError::Conflict {
            code: ConflictCode::StoreLeaseRequired,
            message: "A live store lease is required before this host runs a sandbox".into(),
        })
    }
    pub(crate) fn store_lease_identity(
        &self,
        id: &WorkloadId,
        epoch: Option<u64>,
    ) -> Result<StoreLeaseIdentity, NodeError> {
        if !self.config.store_lease.enabled {
            return Err(NodeError::Conflict {
                code: ConflictCode::StoreLeaseRequired,
                message: "Store lease is disabled on this host".into(),
            });
        }
        let record = self.record(id)?;
        if !self.uses_store_lease(&record) {
            return Err(NodeError::Invalid(vec![FieldError {
                field: "storeLease".into(),
                problem: "store leases require container isolation".into(),
            }]));
        }
        check_epoch(&record, epoch, EpochRule::Exact)?;
        Ok(StoreLeaseIdentity {
            session: self.store_lease_session.clone(),
        })
    }
    pub(crate) async fn grant_store_lease(
        self: &Arc<Self>,
        id: WorkloadId,
        epoch: Option<u64>,
        grant: StoreLeaseGrant,
    ) -> Result<(), NodeError> {
        if !self.config.store_lease.enabled {
            return Err(NodeError::Invalid(vec![FieldError {
                field: "storeLease".into(),
                problem: "store-lease is disabled on this host".into(),
            }]));
        }
        if grant.session != self.store_lease_session {
            return Err(NodeError::Conflict {
                code: ConflictCode::StoreLeaseRequired,
                message: "The grant belongs to a different daemon session".into(),
            });
        }
        if grant.seconds < MIN_STORE_LEASE_SECONDS
            || grant.seconds > self.config.store_lease.max_seconds
            || grant.renew_seconds == 0
            || grant.renew_seconds.saturating_mul(2)
                >= grant.seconds.saturating_sub(STORE_LEASE_MARGIN_SECONDS)
            || grant.generation.is_empty()
        {
            return Err(NodeError::Invalid(vec![FieldError {
                field: "storeLease".into(),
                problem: "term/renewal exceed this host's lease policy".into(),
            }]));
        }
        for url in [&grant.read_url, &grant.write_url] {
            if url.len() > 16 * 1024
                || url.parse::<hyper::Uri>().ok().is_none_or(|u| {
                    !matches!(u.scheme_str(), Some("http" | "https")) || u.host().is_none()
                })
            {
                return Err(NodeError::Invalid(vec![FieldError {
                    field: "storeLease.url".into(),
                    problem: "an http(s) object-store URL is required".into(),
                }]));
            }
        }
        let read_uri = grant
            .read_url
            .parse::<hyper::Uri>()
            .map_err(|_| NodeError::Internal("Lease URL invalid".into()))?;
        let write_uri = grant
            .write_url
            .parse::<hyper::Uri>()
            .map_err(|_| NodeError::Internal("Lease URL invalid".into()))?;
        if read_uri.scheme() != write_uri.scheme()
            || read_uri.authority() != write_uri.authority()
            || read_uri.path() != write_uri.path()
        {
            return Err(NodeError::Invalid(vec![FieldError {
                field: "storeLease.url".into(),
                problem: "read and write must address the same lease object".into(),
            }]));
        }
        let lock = self.lock_for(&id);
        let _guard = lock.lock().await;
        let record = self.record(&id)?;
        check_epoch(&record, epoch, EpochRule::Exact)?;
        if !self.uses_store_lease(&record) {
            return Err(NodeError::Invalid(vec![FieldError {
                field: "storeLease".into(),
                problem: "store leases require container isolation".into(),
            }]));
        }
        let epoch = record
            .epoch
            .ok_or_else(|| NodeError::Internal("Store leases require placement epochs".into()))?;
        let parent = crate::store_lease::guard::docker_parent(id.as_str(), epoch);
        if self
            .inspect(&record.container_name)
            .await?
            .is_none_or(|i| i.cgroup_parent.as_deref() != Some(parent.as_str()))
        {
            return Err(NodeError::Conflict {
                code: ConflictCode::StoreLeaseRequired,
                message: "PUT the spec to create a lease-contained container first".into(),
            });
        }
        let previous = self.store_leases.lock().unwrap().get(&id).cloned();
        if let Some(previous) = previous.filter(|h| h.epoch == epoch) {
            if !previous.live() {
                return Err(NodeError::Conflict {
                    code: ConflictCode::StoreLeaseRequired,
                    message: "This lease expired; recovery needs a new epoch".into(),
                });
            }
            if previous.grant.read().unwrap().generation != grant.generation {
                return Err(NodeError::Conflict {
                    code: ConflictCode::StoreLeaseRequired,
                    message: "Lease generation changed".into(),
                });
            }
            *previous.grant.write().unwrap() = grant;
            return Ok(());
        }
        let held = Held::start(id.as_str(), epoch, self.config.node_id.as_str(), grant)
            .await
            .map_err(NodeError::Transfer)?;
        self.store_leases.lock().unwrap().insert(id, held);
        Ok(())
    }
    /// Enabling on a host with existing containers is fail-closed. A fresh process owns no grant.
    pub async fn stop_unleased(self: &Arc<Self>) -> Result<(), NodeError> {
        if !self.config.store_lease.enabled {
            return Ok(());
        }
        for view in self.list(None) {
            if self.uses_store_lease(&self.record(&view.id)?)
                && matches!(
                    view.state,
                    WorkloadState::Running | WorkloadState::Suspended | WorkloadState::Restarting
                )
            {
                self.kill(view.id, view.epoch).await?;
            }
        }
        Ok(())
    }
    pub(super) fn store_lease_issue(&self, record: &WorkloadRecord) -> Option<Issue> {
        if !self.uses_store_lease(record) {
            return None;
        }
        self.store_leases
            .lock()
            .unwrap()
            .get(&record.id)
            .filter(|h| h.epoch == record.epoch.unwrap_or_default() && !h.live())
            .map(|_| {
                Issue::new(
                    IssueCode::StoreLeaseExpired,
                    "Object-store lease could not renew; independent watchdog fencing requested",
                )
            })
    }
}

fn namespace_capability(
    binary: Option<&std::path::Path>,
    probed: Result<(), String>,
) -> crate::capability::Capability {
    match binary {
        Some(binary) => crate::runtime::process::namespaces::capability(binary, probed),
        None => crate::capability::Capability::new(
            crate::capability::State::Off,
            probed.err().unwrap_or_default(),
            "Install a release whose agent is protected",
        ),
    }
}

/// The host probe's record of whether `tier` starts a spec's processes.
fn spec_processes_key(tier: &str) -> String {
    format!("{}:{tier}", crate::protocol::PROCESSES_FEATURE)
}

/// The host probe's record of whether `tier` waits on a process's readyPort.
fn process_ready_key(tier: &str) -> String {
    format!("{}:{tier}", crate::protocol::PROCESS_READY_FEATURE)
}

/// What an agent taking `--processes` at `version` answers for spec processes and for a
/// process's readyPort; `None` is no agent executable at all.
fn spec_processes_answers(
    version: Option<u16>,
    update: &str,
) -> [crate::capability::Capability; 2] {
    use crate::capability::{Capability, State};
    use hermitbox_agent::spec_processes as spec;
    let Some(version) = version else {
        let none = Capability::new(State::Off, "No trusted agent executable", update);
        return [none.clone(), none];
    };
    let answer = |from: u16, evidence: &str, problem: &str| {
        if version >= from {
            Capability::on(evidence)
        } else {
            Capability::new(State::Off, problem, update)
        }
    };
    [
        answer(
            spec::FIRST_VERSION,
            "The trusted agent starts a spec's processes",
            spec::UNSUPPORTED,
        ),
        answer(
            spec::READY_VERSION,
            "The trusted agent waits on a process's readyPort",
            spec::READY_UNSUPPORTED,
        ),
    ]
}
