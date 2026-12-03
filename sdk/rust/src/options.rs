// SPDX-License-Identifier: Apache-2.0
//! Builder option types for creating, filtering, and observing sandboxes (`SandboxOptions`,
//! `SandboxFilters`, `EventsOptions`, `TopOptions`). Owns no network transport or handle state.

use std::collections::BTreeMap;

use serde_json::Value;

use crate::duration::DurationSpec;
use crate::error::Result;
use crate::generated::api::{
    Guarantee, Isolation, MakeRequest, MakeRequestEgress, MakeRequestEgressAddresses,
    MakeRequestMount, MakeRequestPort, MakeRequestResources, MakeRequestRestart,
    MakeRequestStorage, NetworkMode, RequiredTool, SandboxState, ServiceKind,
};
use crate::generated::defaults::DEFAULT_ENTRYPOINT;

/// Options for creating a sandbox (`Hermitbox::create_sandbox`) or forking a snapshot
/// (`Snapshot::fork_with`).
#[derive(Clone, Default)]
pub struct SandboxOptions {
    pub make: MakeRequest,
    pub idle: Option<DurationSpec>,
    pub ttl: Option<DurationSpec>,
    pub repo: Option<String>,
    pub branch: Option<String>,
    pub token: Option<String>,
    pub wake: Option<bool>,
    pub idempotency_key: Option<String>,
}

impl std::fmt::Debug for SandboxOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SandboxOptions")
            .field("make", &self.make)
            .field("idle", &self.idle)
            .field("ttl", &self.ttl)
            .field("repo", &self.repo)
            .field("branch", &self.branch)
            .field("token", &self.token.as_ref().map(|_| "[redacted]"))
            .field("wake", &self.wake)
            .field("idempotency_key", &self.idempotency_key)
            .finish()
    }
}

impl SandboxOptions {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn image(mut self, image: impl Into<String>) -> Self {
        self.make.image = Some(image.into());
        self
    }

    pub fn isolation(mut self, isolation: Isolation) -> Self {
        self.make.isolation = Some(isolation);
        self
    }

    pub fn template(mut self, template: impl Into<String>) -> Self {
        self.make.template = Some(template.into());
        self
    }

    pub fn snapshot(mut self, snapshot: impl Into<String>) -> Self {
        self.make.snapshot = Some(snapshot.into());
        self
    }

    pub fn packages(mut self, packages: Vec<String>) -> Self {
        self.make.packages = Some(packages);
        self
    }

    pub fn services(mut self, services: Vec<ServiceKind>) -> Self {
        self.make.services = Some(services);
        self
    }

    pub fn entrypoint(mut self, entrypoint: Vec<String>) -> Self {
        self.make.entrypoint = Some(entrypoint);
        self
    }

    pub fn resources(mut self, resources: MakeRequestResources) -> Self {
        self.make.resources = Some(resources);
        self
    }

    pub fn units(mut self, units: u64) -> Self {
        self.make.units = Some(units);
        self
    }

    pub fn storage(mut self, storage: MakeRequestStorage) -> Self {
        self.make.storage = Some(storage);
        self
    }

    pub fn ports(mut self, ports: Vec<MakeRequestPort>) -> Self {
        self.make.ports = Some(ports);
        self
    }

    pub fn spare_ports(mut self, spare_ports: u16) -> Self {
        self.make.spare_ports = Some(u64::from(spare_ports));
        self
    }

    pub fn network(mut self, network: NetworkMode) -> Self {
        self.make.network = Some(network);
        self
    }

    pub fn env(mut self, env: BTreeMap<String, String>) -> Self {
        self.make.env = Some(env);
        self
    }

    pub fn env_var(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.make
            .env
            .get_or_insert_with(BTreeMap::new)
            .insert(key.into(), value.into());
        self
    }

    pub fn secrets(mut self, secrets: BTreeMap<String, String>) -> Self {
        self.make.secrets = Some(secrets);
        self
    }

    pub fn secret(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.make
            .secrets
            .get_or_insert_with(BTreeMap::new)
            .insert(key.into(), value.into());
        self
    }

    pub fn ttl(mut self, ttl: impl Into<DurationSpec>) -> Self {
        self.ttl = Some(ttl.into());
        self
    }

    pub fn idle(mut self, idle: impl Into<DurationSpec>) -> Self {
        self.idle = Some(idle.into());
        self
    }

    pub fn require(mut self, guarantees: impl IntoIterator<Item = Guarantee>) -> Self {
        self.make.require = Some(guarantees.into_iter().collect());
        self
    }

    pub fn required_tools(mut self, tools: impl IntoIterator<Item = RequiredTool>) -> Self {
        self.make.required_tools = Some(tools.into_iter().collect());
        self
    }

    pub fn restart(mut self, restart: MakeRequestRestart) -> Self {
        self.make.restart = Some(restart);
        self
    }

    pub fn labels(mut self, labels: BTreeMap<String, String>) -> Self {
        self.make.labels = Some(labels);
        self
    }

    pub fn label(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.make
            .labels
            .get_or_insert_with(BTreeMap::new)
            .insert(key.into(), value.into());
        self
    }

    pub fn name(mut self, name: impl Into<String>) -> Self {
        self.make.name = Some(name.into());
        self
    }

    pub fn metadata(mut self, metadata: BTreeMap<String, Value>) -> Self {
        self.make.metadata = Some(metadata);
        self
    }

    pub fn workdir(mut self, workdir: impl Into<String>) -> Self {
        self.make.workdir = Some(workdir.into());
        self
    }

    pub fn user(mut self, user: impl Into<String>) -> Self {
        self.make.user = Some(user.into());
        self
    }

    pub fn auto_delete(mut self, enabled: bool) -> Self {
        self.make.auto_delete = Some(enabled);
        self
    }

    pub fn egress(mut self, egress: MakeRequestEgress) -> Self {
        self.make.egress = Some(egress);
        self
    }

    pub fn egress_addresses(mut self, addresses: MakeRequestEgressAddresses) -> Self {
        self.make.egress_addresses = Some(addresses);
        self
    }

    pub fn mounts(mut self, mounts: Vec<MakeRequestMount>) -> Self {
        self.make.mounts = Some(mounts);
        self
    }

    pub fn start(mut self, start: bool) -> Self {
        self.make.start = Some(start);
        self
    }

    pub fn region(mut self, region: impl Into<String>) -> Self {
        self.make.region = Some(region.into());
        self
    }

    pub fn repo(mut self, url: impl Into<String>) -> Self {
        self.repo = Some(url.into());
        self
    }

    pub fn branch(mut self, branch: impl Into<String>) -> Self {
        self.branch = Some(branch.into());
        self
    }

    pub fn token(mut self, token: impl Into<String>) -> Self {
        self.token = Some(token.into());
        self
    }

    pub fn wake(mut self, wake: bool) -> Self {
        self.wake = Some(wake);
        self
    }

    pub fn idempotency_key(mut self, key: impl Into<String>) -> Self {
        self.idempotency_key = Some(key.into());
        self
    }

    pub(crate) fn is_name_lookup_only(&self) -> bool {
        self.make.name.is_some()
            && self.idle.is_none()
            && self.ttl.is_none()
            && self.repo.is_none()
            && self.branch.is_none()
            && self.token.is_none()
            && self.idempotency_key.is_none()
            && {
                let mut stripped = self.make.clone();
                stripped.name = None;
                stripped == MakeRequest::default()
            }
    }
}

/// Convert `SandboxOptions` into the wire `MakeRequest`, normalizing durations and injecting the
/// default keep-alive entrypoint when an image is requested without an explicit entrypoint.
pub(crate) fn make_options(options: &SandboxOptions) -> Result<MakeRequest> {
    let mut body = options.make.clone();
    if let Some(idle) = &options.idle {
        body.idle = Some(idle.to_seconds()?);
    }
    if let Some(ttl) = &options.ttl {
        body.ttl = Some(ttl.to_seconds()?);
    }
    if body.image.is_some() && body.entrypoint.is_none() {
        body.entrypoint = Some(
            DEFAULT_ENTRYPOINT
                .iter()
                .map(|part| (*part).to_owned())
                .collect(),
        );
    }
    Ok(body)
}

/// Filters for `Hermitbox::sandboxes`.
#[derive(Debug, Clone, Default)]
pub struct SandboxFilters {
    pub labels: Option<BTreeMap<String, String>>,
    pub state: Option<SandboxState>,
    pub name: Option<String>,
}

impl SandboxFilters {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn label(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.labels
            .get_or_insert_with(BTreeMap::new)
            .insert(key.into(), value.into());
        self
    }

    pub fn labels(mut self, labels: BTreeMap<String, String>) -> Self {
        self.labels = Some(labels);
        self
    }

    pub fn state(mut self, state: SandboxState) -> Self {
        self.state = Some(state);
        self
    }

    pub fn name(mut self, name: impl Into<String>) -> Self {
        self.name = Some(name.into());
        self
    }
}

/// Options for `Sandbox::events`.
#[derive(Debug, Clone, Default)]
pub struct EventsOptions {
    pub since: Option<String>,
    pub follow: bool,
}

impl EventsOptions {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn since(mut self, since: impl Into<String>) -> Self {
        self.since = Some(since.into());
        self
    }

    pub fn follow(mut self, follow: bool) -> Self {
        self.follow = follow;
        self
    }
}

/// Options for `Sandbox::top`.
#[derive(Debug, Clone)]
pub struct TopOptions {
    pub since: Option<String>,
    pub follow: bool,
}

impl Default for TopOptions {
    fn default() -> Self {
        Self {
            since: None,
            follow: true,
        }
    }
}

impl TopOptions {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn since(mut self, since: impl Into<String>) -> Self {
        self.since = Some(since.into());
        self
    }

    pub fn follow(mut self, follow: bool) -> Self {
        self.follow = follow;
        self
    }
}
