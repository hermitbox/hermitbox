// SPDX-License-Identifier: AGPL-3.0-only
//! Construct the host-configured backend. Fleet enrollment and server setup stay in main.
pub(crate) use super::agent_metadata::PROCESS_POLICY_UNMEASURED;
use super::{ContainerRuntime, docker::DockerRuntime};
use crate::capability::{Capability, State};
use crate::config::{Config, RuntimeKind};
use std::collections::BTreeMap;
use std::sync::Arc;

/// One construction's backends and the original reasons it omitted other tiers. These are
/// construction observations, not a new probe or a claim about a backend's later availability.
pub(crate) struct Construction {
    pub(crate) runtime: Arc<dyn ContainerRuntime>,
    pub(crate) unavailable: BTreeMap<&'static str, Capability>,
}

pub async fn create(config: &Config) -> anyhow::Result<Arc<dyn ContainerRuntime>> {
    if config.runtime == RuntimeKind::Auto {
        return Ok(auto(config).await?.runtime);
    }
    let runtime: Arc<dyn ContainerRuntime> = if config.runtime == RuntimeKind::Vm {
        if rustix::process::geteuid().is_root() {
            // Root's VM authority is the separate worker's; this daemon holds only its lifetime.
            Arc::new(super::vm::worker::frontend::Frontend::installed(&config.state_dir).await?)
        } else {
            let runtime = super::vm::instance::VmRuntime::new(
                &config.state_dir,
                super::vm::policy::settings(config)?,
            )
            .await?;
            // The tier announces memory sleep only once this host's restore test has passed.
            runtime.probe_memory_sleep_in_background();
            Arc::new(runtime)
        }
    } else if config.runtime == RuntimeKind::Wasm {
        Arc::new(crate::runtime::wasm::WasmRuntime::new(&config.state_dir, &config.wasm).await?)
    } else if config.runtime == RuntimeKind::Process {
        let served = crate::runtime::process::Served {
            ports: config.network.port_range[0]..=config.network.port_range[1],
            api_port: config.api.listen.port(),
        };
        Arc::new(
            // Limits first: the daemon may move into its own leaf only before it starts any child.
            crate::runtime::process::ProcessRuntime::new(
                &config.state_dir,
                config.process.clone(),
            )?
            .with_configured_agent(config.workloads.agent_binary.clone())
            .with_resources()
            .with_network(served)
            .await,
        )
    } else {
        anyhow::ensure!(
            config.docker.enabled,
            "the container tier is disabled by this host preset"
        );
        let socket = super::engine::socket(&config.docker).await?;
        let docker = container(config, &socket)?;
        if let Ok(Ok(info)) =
            tokio::time::timeout(super::engine::PROBE_TIMEOUT, docker.info()).await
            && let Some(problem) = info.container_policy_problem
        {
            anyhow::bail!(problem);
        }
        if config.store_lease.enabled {
            docker.check_store_lease().await?;
            crate::store_lease::check_policy(&config.state_dir, true)?;
        }
        Arc::new(docker)
    };
    Ok(runtime)
}

/// The same construction used by `create`, keeping its initial off reasons for a refusal's
/// diagnosis. A second probe could replace the evidence that caused this construction to omit it.
pub(crate) async fn create_with_reasons(config: &Config) -> anyhow::Result<Construction> {
    if config.runtime == RuntimeKind::Auto {
        auto(config).await
    } else {
        let runtime = create(config).await?;
        let unavailable = TIERS
            .into_iter()
            .filter(|tier| !runtime.tiers().contains(tier))
            .map(|tier| (tier, selected_elsewhere()))
            .collect();
        Ok(Construction {
            runtime,
            unavailable,
        })
    }
}

/// The backend `create` would build, with each tier it left out, why and what would turn it on:
/// what the node announces, so a refusal for a missing tier can name both.
pub async fn create_offering(
    config: &Config,
) -> anyhow::Result<(
    Arc<dyn ContainerRuntime>,
    BTreeMap<String, crate::protocol::wire::TierOff>,
)> {
    let Construction {
        runtime,
        unavailable,
    } = create_with_reasons(config).await?;
    let off = unavailable
        .into_iter()
        .map(|(tier, off)| {
            (
                tier.to_owned(),
                crate::protocol::wire::TierOff {
                    reason: off.evidence,
                    action: off.action,
                },
            )
        })
        .collect();
    Ok((runtime, off))
}

/// Every tier a node can serve, in the order `auto` tries them.
const TIERS: [&str; 5] = [
    "container",
    crate::protocol::Isolation::Gvisor.as_str(),
    "process",
    "wasm",
    "vm",
];

/// What a construction error leaves for a person to do: the doctor names the tier's prerequisites.
fn construction_failed(tier: &str, error: impl ToString) -> Capability {
    Capability::new(
        State::Off,
        error.to_string(),
        format!("Run hermitbox doctor to see what the {tier} tier needs"),
    )
}

/// Read configured prerequisites without attaching kernel programs or starting compute.
pub async fn availability(config: &Config) -> BTreeMap<&'static str, Option<String>> {
    availability_with_kernel_policy(config, None)
        .await
        .into_iter()
        .map(|(tier, off)| (tier, off.map(|off| off.evidence)))
        .collect()
}

/// Each tier that is off, with why and what would turn it on.
pub(crate) async fn availability_with_kernel_policy(
    config: &Config,
    kernel_policy: Option<bool>,
) -> BTreeMap<&'static str, Option<Capability>> {
    let mut available = host_availability(config).await;
    if available["process"].is_none()
        && let Err(reason) = super::agent_metadata::require_configured_process_agent(
            &config.workloads.agent_binary,
            kernel_policy,
        )
        .await
    {
        available.insert(
            "process",
            Some(Capability::new(
                State::Off,
                reason,
                "Run hermitbox upgrade, or the one-line installer again, so the process agent \
                 matches this hermitboxd",
            )),
        );
    }
    available
}

/// Whether this process runs inside a container: the files and variable container engines and
/// systemd-nspawn leave (Docker's `/.dockerenv`, Podman's `/run/.containerenv`, systemd's
/// `/run/systemd/container` and `$container`), as `deploy/host-context.ts` reads them.
fn inside_container() -> bool {
    [
        "/.dockerenv",
        "/run/.containerenv",
        "/run/systemd/container",
    ]
    .iter()
    .any(|path| std::path::Path::new(path).exists())
        || std::env::var_os("container").is_some()
}

/// Why the container engine is off, and what turns it on. The installers turn it off only inside
/// a container (`deploy/supervisor.ts`): an engine reached from there starts its containers beside
/// this one, where this container's sandbox data isn't.
fn engine_off(problem: Option<String>) -> Capability {
    const ENGINE: &str = "Start a Docker-compatible engine this user can reach: rootless Docker or \
                          Podman as this user, or Docker as root with the server preset";
    match problem {
        Some(problem) => Capability::new(State::Off, problem, ENGINE),
        None if inside_container() => Capability::new(
            State::Off,
            "off inside a container: an engine reached from here runs its containers outside \
             this one, without its sandboxes' data",
            "Run Hermitbox on the engine's own host: there the user preset uses this user's \
             rootless Docker or Podman, and the server preset installs Docker as root",
        ),
        None => Capability::new(
            State::Off,
            "this node's configuration turns the container engine off",
            "Set enabled = true under [docker] in hermitboxd.toml",
        ),
    }
}

/// Why the vm tier is off and what turns it on. Root's VM authority is the separate worker's, so
/// root asks the worker; this daemon may not see `/dev/kvm` itself (the server unit's
/// `PrivateDevices=yes`). An ordinary user's own backend needs KVM first.
fn vm_off(config: &Config) -> Option<Capability> {
    if !matches!(config.runtime, RuntimeKind::Auto | RuntimeKind::Vm) {
        return Some(selected_elsewhere());
    }
    if rustix::process::geteuid().is_root() {
        let problem = super::vm::worker::frontend::Frontend::available(&config.state_dir)
            .err()?
            .to_string();
        return Some(Capability::new(
            State::Off,
            problem,
            format!(
                "Run systemctl status {}: the worker serves the vm tier where the host has KVM",
                super::vm::worker::frontend::WORKER_UNIT
            ),
        ));
    }
    if let Err(problem) = super::vm::instance::VmRuntime::kvm() {
        return Some(Capability::new(
            State::Off,
            problem.to_string(),
            if cfg!(target_arch = "x86_64") {
                "Run on a host with KVM, and give this user read and write access to /dev/kvm \
                 (usually its kvm group)"
            } else {
                "Run the vm tier on an x86_64 host with KVM"
            },
        ));
    }
    let problem = super::vm::policy::settings(config).err()?.to_string();
    Some(Capability::new(
        State::Off,
        problem,
        "Run the one-line installer again, which installs the signed VM bundle",
    ))
}

fn selected_elsewhere() -> Capability {
    Capability::new(
        State::Off,
        "configuration selects another tier",
        "Set runtime = auto",
    )
}

async fn host_availability(config: &Config) -> BTreeMap<&'static str, Option<Capability>> {
    let process = if matches!(config.runtime, RuntimeKind::Auto | RuntimeKind::Process) {
        process_available(None)
    } else {
        selected_elsewhere()
    };
    let docker = async {
        let socket = super::engine::socket(&config.docker).await?;
        let docker = container(config, &socket)
            .map_err(|error| super::RuntimeError::Other(error.to_string()))?;
        tokio::time::timeout(super::engine::PROBE_TIMEOUT, docker.info())
            .await
            .map_err(|_| {
                super::RuntimeError::Unavailable("container policy probe timed out".into())
            })?
    };
    let engine = if !matches!(config.runtime, RuntimeKind::Auto | RuntimeKind::Container) {
        Err(selected_elsewhere())
    } else if !config.docker.enabled {
        Err(engine_off(None))
    } else {
        docker
            .await
            .map_err(|error| engine_off(Some(error.to_string())))
    };
    let container = match &engine {
        Err(off) => Some(off.clone()),
        Ok(info) => info.container_policy_problem.clone().map(|problem| {
            Capability::new(
                State::Off,
                problem,
                "Select a supported Docker engine with docker.socket",
            )
        }),
    };
    // gVisor is the container backend with another engine runtime, so it needs that tier first.
    let gvisor = if config.runtime != RuntimeKind::Auto {
        Some(selected_elsewhere())
    } else {
        container.clone().or_else(|| {
            engine
                .as_ref()
                .ok()
                .and_then(super::docker::gvisor_problem)
                .map(|problem| {
                    Capability::new(
                        State::Off,
                        problem,
                        "Install gVisor's runsc and register it with the engine (runsc install), \
                         or install Hermitbox as root with the server preset, which adds it",
                    )
                })
        })
    };
    let wasm = if matches!(config.runtime, RuntimeKind::Auto | RuntimeKind::Wasm) {
        Some(wasm_available(&config.wasm)).filter(|wasm| wasm.state != State::On)
    } else {
        Some(selected_elsewhere())
    };
    BTreeMap::from([
        ("container", container),
        (crate::protocol::Isolation::Gvisor.as_str(), gvisor),
        ("process", (process.state != State::On).then_some(process)),
        ("vm", vm_off(config)),
        ("wasm", wasm),
    ])
}

async fn auto(config: &Config) -> anyhow::Result<Construction> {
    let mut selected = config.clone();
    let mut engine_error = None;
    if config.docker.enabled {
        match super::engine::socket(&config.docker).await {
            Ok(socket) => selected.docker.socket = socket,
            Err(error) => {
                engine_error = Some(error.to_string());
                selected.docker.enabled = false;
            }
        }
        selected.docker.discover = false;
    }
    let config = &selected;
    // Keep process journals available for existing lifecycle operations when the installed
    // supervisor cannot start new compute. Its runtime reports that admission failure in info().
    let mut available = host_availability(config).await;
    if let Some(reason) = engine_error {
        available.insert("container", Some(engine_off(Some(reason))));
    }
    let mut backends = Vec::new();
    let mut reasons = Vec::new();
    let mut unavailable = BTreeMap::new();
    for tier in TIERS {
        if let Some(off) = &available[tier] {
            reasons.push(format!("{tier}: {}", off.evidence));
            unavailable.insert(tier, off.clone());
            continue;
        }
        if tier == crate::protocol::Isolation::Gvisor.as_str() {
            // The same engine and host policy as the container tier, with runsc for each start.
            match container(config, &config.docker.socket) {
                Ok(docker) => backends.push(Arc::new(docker.gvisor()) as Arc<dyn ContainerRuntime>),
                Err(error) => {
                    reasons.push(format!("{tier}: {error}"));
                    unavailable.insert(tier, construction_failed(tier, error));
                }
            }
            continue;
        }
        let mut single = config.clone();
        single.runtime = match tier {
            "container" => RuntimeKind::Container,
            "process" => RuntimeKind::Process,
            "vm" => RuntimeKind::Vm,
            _ => RuntimeKind::Wasm,
        };
        // Boxing closes only the construction recursion; workload dispatch remains the router.
        match Box::pin(create(&single)).await {
            Ok(runtime) => backends.push(runtime),
            Err(error) => {
                reasons.push(format!("{tier}: {error}"));
                unavailable.insert(tier, construction_failed(tier, error));
            }
        }
    }
    for reason in &reasons {
        tracing::info!(reason, "isolation tier off");
    }
    if backends.is_empty() {
        anyhow::bail!("No isolation tier is available: {}", reasons.join("; "));
    }
    Ok(Construction {
        runtime: Arc::new(super::router::Router::new(backends)?),
        unavailable,
    })
}

fn container(config: &Config, socket: &std::path::Path) -> anyhow::Result<DockerRuntime> {
    let mut docker = DockerRuntime::new(socket)?
        .with_oom_journal(&config.state_dir)
        .with_native_tools(
            config.docker.native_tools_seccomp.as_deref(),
            config.docker.native_fuse,
            config.docker.native_tools_apparmor.as_deref(),
        )?;
    docker = docker.with_internal_ingress_agent(&config.workloads.agent_binary);
    docker.ownership = super::docker::ownership::Policy {
        user: config.workloads.user,
        owner: config.workloads.data_owner,
    };
    Ok(docker)
}

pub(crate) fn process_available(separate: Option<&Capability>) -> Capability {
    if !hermitbox_agent::process_capabilities::probe().filesystem {
        return Capability::new(
            State::Off,
            hermitbox_agent::process_capabilities::FILESYSTEM_UNAVAILABLE,
            "Use a host whose policy permits Landlock ABI 3 filesystem confinement",
        );
    }
    if rustix::process::geteuid().is_root() {
        let measured = separate
            .cloned()
            .unwrap_or_else(|| crate::capability::child("probe-separate-users"));
        if measured.state != State::On {
            return measured;
        }
    }
    Capability::on("Landlock ABI 3 filesystem confinement is enforceable")
}

pub(crate) fn wasm_available(config: &crate::config::WasmConfig) -> Capability {
    if rustix::process::geteuid().is_root() {
        let users = crate::capability::child("probe-separate-users");
        if users.state != State::On {
            return users;
        }
    }
    let library = crate::capability::c_library().to_ascii_lowercase();
    if std::env::consts::ARCH != "x86_64"
        || !(library.contains("glibc")
            || library.contains("gnu libc")
            || library.contains("gnu c library"))
    {
        return Capability::new(
            State::Off,
            "The current agentOS distribution needs an x86_64 GNU host",
            "Use process on a Landlock host or install a compatible supported distribution",
        );
    }
    crate::capability::probe_phase("wasm-distribution");
    let distribution = crate::runtime::wasm::check_distribution(config);
    crate::capability::probe_phase("wasm-distribution-complete");
    match distribution {
        Ok(()) => Capability::on("The pinned agentOS binary and packages are verified"),
        Err(error) => Capability::new(
            State::Off,
            error.to_string(),
            "Install the pinned agentOS distribution for this host",
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        manager::{Manager, Records},
        metrics::Metrics,
        runtime::RuntimeError,
        store::Store,
    };
    use hermitbox_agent::process_environment::{UNSUPPORTED, VERSION};
    use std::{fs, os::unix::fs::PermissionsExt, path::Path};

    #[test]
    fn a_turned_off_engine_says_why_and_names_a_host_it_can_use() {
        let off = engine_off(None);
        assert_eq!(off.state, State::Off);
        if inside_container() {
            assert!(
                off.evidence.contains("inside a container"),
                "{}",
                off.evidence
            );
            assert!(off.action.contains("engine's own host"), "{}", off.action);
        } else {
            assert!(off.action.contains("[docker]"), "{}", off.action);
        }
        let failed = engine_off(Some("/run/docker.sock: Permission denied".into()));
        assert_eq!(failed.evidence, "/run/docker.sock: Permission denied");
        assert!(failed.action.contains("rootless"), "{}", failed.action);
    }

    #[test]
    fn an_unavailable_runtime_says_only_its_own_reason() {
        assert_eq!(
            RuntimeError::Unavailable("VM requires working /dev/kvm: absent".into()).to_string(),
            "VM requires working /dev/kvm: absent"
        );
    }

    #[test]
    fn a_vm_tier_without_kvm_names_kvm_access() {
        let mut config: Config =
            toml::from_str("deployment_id = \"vm-off\"\n[api]\nlisten = \"127.0.0.1:0\"\n")
                .unwrap();
        config.runtime = RuntimeKind::Auto;
        // Root asks the VM worker, never this daemon's own /dev/kvm.
        if rustix::process::geteuid().is_root()
            || super::super::vm::instance::VmRuntime::kvm().is_ok()
        {
            return;
        }
        let off = vm_off(&config).expect("no KVM leaves the vm tier off");
        assert!(off.action.contains("KVM"), "{}", off.action);
        assert!(!off.evidence.starts_with("container"), "{}", off.evidence);
    }

    #[tokio::test]
    async fn configured_process_availability_refuses_legacy_agent() {
        if rustix::process::geteuid().is_root() {
            return;
        }
        let directory =
            tempfile::tempdir_in(std::env::var_os("HOME").expect("the test runner has a home"))
                .unwrap();
        let binary = directory.path().join("agent");
        fs::copy(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/agent-metadata"),
            &binary,
        )
        .unwrap();
        fs::set_permissions(&binary, fs::Permissions::from_mode(0o700)).unwrap();
        let metadata_path = binary.with_extension("json");
        let legacy = r#"{"browserPolicy":true}"#;
        fs::write(&metadata_path, legacy).unwrap();
        assert_eq!(
            crate::runtime::protected_agent(&binary, true).as_ref(),
            Some(&binary)
        );
        let metadata = crate::runtime::agent_metadata::query(&binary)
            .await
            .unwrap();
        assert!(metadata.process_environment_version < VERSION);
        assert_eq!(
            crate::runtime::agent_metadata::require_configured_process_agent(&binary, Some(false))
                .await,
            Err(UNSUPPORTED)
        );
        let filesystem = hermitbox_agent::process_capabilities::probe().filesystem;

        let mut config: Config = toml::from_str(
            r#"
runtime = "process"
deployment_id = "legacy-agent-test"
[api]
listen = "127.0.0.1:0"
"#,
        )
        .unwrap();
        config.state_dir = directory.path().join("state");
        config.workloads.agent_binary = binary.clone();

        // A Landlock host can reach the supervisor-specific refusal.
        if filesystem {
            let tiers = availability(&config).await;
            assert_eq!(
                tiers["process"].as_deref(),
                Some(UNSUPPORTED),
                "configured process availability must report the launch refusal for older agents"
            );
        }

        let runtime = Arc::new(
            super::super::process::ProcessRuntime::new(&config.state_dir, config.process.clone())
                .unwrap()
                .with_configured_agent(binary.clone()),
        );
        if filesystem {
            assert!(
                matches!(runtime.info().await, Err(RuntimeError::Unavailable(reason)) if reason == UNSUPPORTED)
            );
        }
        let store = Store::open(&config.state_dir).unwrap();
        let manager = Manager::new(
            Arc::new(config),
            runtime,
            store,
            Arc::new(Metrics::new()),
            Arc::new(|_, _| true),
        );
        let reconcile = manager.reconcile(Records::FromDisk).await;
        assert_eq!(reconcile.error, None);
        assert!(manager.reconciled());
        assert!(
            !manager.docker_up(),
            "complete inventory must not admit placement on an unready process runtime"
        );
        let current = serde_json::json!({"browserPolicy":true,"processEnvironmentVersion":VERSION})
            .to_string();
        if filesystem {
            fs::write(&metadata_path, &current).unwrap();
            let tiers = availability(&manager.config).await;
            assert!(
                tiers["process"]
                    .as_deref()
                    .is_some_and(|reason| reason.contains("depends on")),
                "Offline tier checks must report an unmeasured kernel prerequisite for the legacy agent"
            );
        }
        for (compatible, metadata) in [(false, legacy), (true, current.as_str()), (false, legacy)] {
            fs::write(&metadata_path, metadata).unwrap();
            let capability = crate::runtime::agent_metadata::require_configured_process_agent(
                &binary,
                Some(false),
            )
            .await;
            assert_eq!(
                capability,
                if compatible { Ok(()) } else { Err(UNSUPPORTED) }
            );
            let advertised = compatible && filesystem;
            let health = manager.health().await;
            assert_eq!(health.docker, advertised);
            assert!(
                health
                    .features
                    .iter()
                    .any(|feature| feature == "default-tier-process")
            );
            for feature in ["tier-process", "tier-process:agent"] {
                assert_eq!(
                    health.features.iter().any(|entry| entry == feature),
                    advertised,
                    "{feature}"
                );
            }
        }
        // A spec's processes are announced and taken only once the agent reports them, and a
        // process's readyPort only once it reports that; until then a request naming them is
        // refused by name.
        use hermitbox_agent::spec_processes as spec;
        let reporting = |version: u16| {
            let mut announcing: serde_json::Value = serde_json::from_str(&current).unwrap();
            announcing["processesVersion"] = version.into();
            announcing.to_string()
        };
        let plain = vec![crate::protocol::ProcessSpec {
            name: "web".into(),
            command: vec!["x".into()],
            ready_port: None,
        }];
        let ready = vec![crate::protocol::ProcessSpec {
            ready_port: Some(5432),
            ..plain[0].clone()
        }];
        for (metadata, version) in [
            (current.clone(), 0),
            (reporting(spec::FIRST_VERSION), spec::FIRST_VERSION),
            (reporting(spec::READY_VERSION), spec::READY_VERSION),
        ] {
            fs::write(&metadata_path, metadata).unwrap();
            manager.refresh_spec_processes().await;
            let features = manager.health().await.features;
            for (feature, from) in [
                ("tier-process:processes", spec::FIRST_VERSION),
                ("tier-process:process-ready", spec::READY_VERSION),
            ] {
                assert_eq!(
                    features.iter().any(|entry| entry == feature),
                    version >= from && filesystem,
                    "{feature} at {version}"
                );
            }
            for (processes, from, problem) in [
                (&plain, spec::FIRST_VERSION, spec::UNSUPPORTED),
                (&ready, spec::READY_VERSION, spec::READY_UNSUPPORTED),
            ] {
                let outcome = manager
                    .require_spec_processes(manager.runtime.as_ref(), processes)
                    .await;
                match outcome {
                    Ok(()) => assert!(version >= from),
                    Err(crate::manager::NodeError::Invalid(problems)) => {
                        assert!(version < from);
                        assert_eq!(problems[0].field, "processes");
                        // An agent before any processes says so, whatever the list asks.
                        let expected = if version < spec::FIRST_VERSION {
                            spec::UNSUPPORTED
                        } else {
                            problem
                        };
                        assert_eq!(problems[0].problem, expected);
                    }
                    Err(other) => panic!("{other:?}"),
                }
            }
        }
    }
}
