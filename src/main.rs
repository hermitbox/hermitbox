// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

//! hermitboxd: hermitbox's node daemon. See README.md.

use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::Context;
use clap::{Parser, Subcommand, ValueEnum};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;
use tracing::{error, info, warn};

/// How often a tier that has not yet said whether it starts a spec's processes is asked again.
const SPEC_PROCESSES_RETRY: Duration = Duration::from_secs(30);

use hermitboxd::api::tls::{ReloadableClientVerifier, ServerCert};
use hermitboxd::api::{self, AppState};
use hermitboxd::config::{Config, FleetConfig, Mode, TlsConfig};
use hermitboxd::fleet::identity::{Credentials, Identity};
use hermitboxd::manager::{Manager, Records};
use hermitboxd::metrics::Metrics;
use hermitboxd::store::Store;
use hermitboxd::upgrade::Upgrader;
use hermitboxd::upgrade::backstop::Backstop;
use hermitboxd::{certs, doctor, ports, reconcile};

#[derive(Parser)]
#[command(
    name = "hermitboxd",
    version,
    about = "hermitbox's node daemon: runs sandboxes on this host for a hermitbox control plane."
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Clone, Copy, ValueEnum)]
enum LogFormat {
    Json,
    Pretty,
}

#[derive(Subcommand)]
enum Command {
    #[command(hide = true)]
    LocalStop {
        #[arg(long)]
        config: PathBuf,
        #[arg(long)]
        purge: bool,
    },
    /// Report measured host capabilities without modifying host configuration.
    Probe {
        #[arg(long)]
        json: bool,
        /// Apply this node's configured tier selection to the host report.
        #[arg(long)]
        config: Option<PathBuf>,
    },
    #[command(hide = true)]
    ProbeUserNamespace,
    #[command(hide = true)]
    ProbeKvm,
    #[command(hide = true)]
    ProbeSeparateUsers,
    /// The AppArmor profile this host needs for the namespace helper beside `agent`, or nothing.
    #[command(hide = true)]
    NamespaceProfile {
        #[arg(long)]
        agent: PathBuf,
    },
    /// Hold root's VM authority for this node's hermitboxd, as its own installed service.
    #[command(hide = true)]
    VmWorker {
        #[arg(long)]
        config: PathBuf,
        /// Only say whether this host can serve the tier, as the service's start condition.
        #[arg(long)]
        check: bool,
    },
    #[command(hide = true)]
    LeaseWatchdog {
        #[arg(long)]
        group: PathBuf,
        #[arg(long)]
        deadline: u64,
    },
    /// Run the daemon.
    Serve {
        #[arg(long, default_value = hermitboxd::config::PATH)]
        config: PathBuf,
        #[arg(long, value_enum, default_value = "json")]
        log_format: LogFormat,
    },
    /// Check a configuration file (and its certificates) and exit: doctor's first check alone.
    CheckConfig {
        #[arg(long)]
        config: PathBuf,
    },
    /// Reserve configured workload ports from the host's outgoing ephemeral allocation.
    ReservePorts {
        #[arg(long, default_value = hermitboxd::config::PATH)]
        config: PathBuf,
    },
    /// Write hermitboxd's systemd units as this release ships them where they differ, and print the
    /// paths written, one a line.
    #[command(hide = true)]
    InstallUnits {
        /// Where `/` is, for tests.
        #[arg(long, default_value = "/")]
        root: PathBuf,
    },
    /// Make this host a node of the fleet a pasted token names: its configuration, the fleet CA,
    /// the token and the systemd unit, then start it. A token for the node this host already is
    /// enrolls it again under its id.
    /// The `bk1.` token `bun scripts/fleet.ts token` prints arrives on standard input, its first
    /// line, so it never shows in the process's arguments.
    Join {
        /// The address to serve the fleet on, when the host has several private ones or none.
        #[arg(long)]
        address: Option<IpAddr>,
        /// Write everything, but leave the service stopped.
        #[arg(long)]
        no_start: bool,
        /// Image reference prefix allowed on this host, repeated for each prefix.
        #[arg(long = "allow-image")]
        allow_images: Vec<String>,
        /// Origin the sandbox agent uses for exposed port URLs (e.g. http://127.0.0.1:7331).
        #[arg(long = "agent-public-origin")]
        agent_public_origin: Option<String>,
        /// Where `/` is, for tests.
        #[arg(long, hide = true, default_value = "/")]
        root: PathBuf,
        /// The configuration, for tests that keep it elsewhere.
        #[arg(long, hide = true, default_value = hermitboxd::config::PATH)]
        config: PathBuf,
        /// What to run as systemctl, for tests that run hermitboxd as a plain process.
        #[arg(long, hide = true, default_value = "systemctl")]
        systemctl: PathBuf,
    },
    /// Check this host the way hermitboxd will use it, and say what to fix.
    Doctor {
        #[arg(long, default_value = hermitboxd::config::PATH)]
        config: PathBuf,
        /// Print {checks: [{name, status, detail, fix}]} instead of text.
        #[arg(long)]
        json: bool,
        /// Fail only on what keeps hermitboxd from starting, and report the rest as warnings.
        #[arg(long)]
        preflight: bool,
        /// First apply the safe fixes (daemon.json, the state directory) on a host with no sandboxes.
        #[arg(long)]
        fix: bool,
    },
    /// Keep workloads off this host, and off the ports hermitboxd serves on the private network: the
    /// host's firewall rules (one nftables table), as root. The unit runs it before every start.
    Isolate {
        #[arg(long, default_value = hermitboxd::config::PATH)]
        config: PathBuf,
    },
    /// Upgrade to the hermitboxd the control plane serves, and restart into it. It puts this one back
    /// by itself if the new one doesn't come up.
    Upgrade {
        #[arg(long, default_value = hermitboxd::config::PATH)]
        config: PathBuf,
        /// Install it, and leave the running hermitboxd as it is until the next restart.
        #[arg(long)]
        no_restart: bool,
        /// After the service stopped (its ExecStopPost): put this binary back if the one on trial
        /// stopped before it came up, as systemd's SERVICE_RESULT (or EXIT_CODE and EXIT_STATUS) says.
        #[arg(long, hide = true)]
        exited: bool,
    },
    /// Write a throwaway CA, a node certificate and a client certificate, for local use only.
    DevCerts {
        #[arg(long)]
        out: PathBuf,
        #[arg(long = "node-dns", default_value = "localhost")]
        node_dns: Vec<String>,
        #[arg(long = "node-ip", default_value = "127.0.0.1")]
        node_ip: Vec<IpAddr>,
        #[arg(long, default_value = "control-plane.dev.blockly.internal")]
        client: String,
        /// Also issue a client certificate for this name from the same CA (repeatable).
        #[arg(long = "extra-client")]
        extra_client: Vec<String>,
    },
}

fn init_tracing(format: LogFormat) {
    let filter = tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| {
        tracing_subscriber::EnvFilter::new("info,hyper=warn,bollard=warn,rustls=warn")
    });
    match format {
        LogFormat::Json => tracing_subscriber::fmt()
            .json()
            .with_current_span(true)
            .with_span_list(false)
            .with_env_filter(filter)
            .init(),
        LogFormat::Pretty => tracing_subscriber::fmt().with_env_filter(filter).init(),
    }
}

fn print_probe(json: bool, config: Option<&std::path::Path>) -> anyhow::Result<()> {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(anyhow::Error::from)
        .and_then(|runtime| {
            let report = if let Some(path) = config {
                runtime.block_on(hermitboxd::probe::for_config(&Config::load(path)?))
            } else {
                runtime.block_on(hermitboxd::probe::tier_report())
            };
            if json {
                println!("{}", serde_json::to_string_pretty(&report)?);
            } else {
                print!("{}", report.text());
            }
            Ok(())
        })
}

/// What `hermitbox up --preset server` loads for the namespace helper beside `agent`, or nothing.
fn print_namespace_profile(agent: &std::path::Path) -> anyhow::Result<()> {
    print!(
        "{}",
        hermitboxd::runtime::process::namespaces::needed_profile(agent).unwrap_or_default()
    );
    Ok(())
}

/// Writes hermitboxd's units under `root` where they differ and prints each path written.
fn print_installed_units(root: &std::path::Path) -> anyhow::Result<()> {
    hermitboxd::cli::join::install_units(root)
        .map(|written| written.iter().for_each(|path| println!("{path}")))
}

fn main() -> ExitCode {
    if let Some(error) = hermitboxd::runtime::wasm::dispatch_sidecar() {
        eprintln!("agentOS launcher refused: {error}");
        return ExitCode::FAILURE;
    }
    let cli = Cli::parse();
    let result = match cli.command {
        Command::LocalStop { config, purge } => {
            hermitboxd::cli::local_stop::command(&config, purge)
        }
        Command::ProbeUserNamespace => hermitboxd::probe::user_namespace_child(),
        Command::ProbeKvm => hermitboxd::probe::kvm_child(),
        Command::ProbeSeparateUsers => hermitboxd::probe::separate_users_child(),
        Command::NamespaceProfile { agent } => print_namespace_profile(&agent),
        Command::VmWorker { config, check } => vm_worker(&config, check),
        Command::Probe { json, config } => print_probe(json, config.as_deref()),
        Command::LeaseWatchdog { group, deadline } => {
            hermitboxd::store_lease::guard::run(&group, deadline).map_err(Into::into)
        }
        Command::Serve { config, log_format } => {
            init_tracing(log_format);
            // Two workers are plenty: hermitboxd waits on Docker and the network, and blocking
            // work (disk walks) goes to tokio's blocking pool.
            match tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
            {
                Ok(runtime) => {
                    let result = runtime.block_on(serve(&config));
                    // Blocking work in flight (a disk walk) can't be cancelled; don't let it hold
                    // the exit hostage.
                    runtime.shutdown_timeout(Duration::from_secs(5));
                    result
                }
                Err(e) => Err(e.into()),
            }
        }
        Command::ReservePorts { config } => Config::load(&config)
            .map_err(anyhow::Error::from)
            .and_then(|config| {
                hermitboxd::cli::port_reservation::reserve(
                    config.network.port_range,
                    std::path::Path::new("/"),
                )
            }),
        Command::CheckConfig { config } => {
            let report = doctor::Report {
                checks: vec![doctor::check_config(&config).0],
                fixed: None,
            };
            print_report(&report, false, false)
        }
        Command::Doctor {
            config,
            json,
            preflight,
            fix,
        } => {
            match tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            {
                Ok(runtime) => {
                    let report = runtime.block_on(doctor::run(&doctor::Options {
                        config,
                        preflight,
                        fix,
                    }));
                    print_report(&report, json, preflight)
                }
                Err(e) => Err(e.into()),
            }
        }
        Command::InstallUnits { root } => print_installed_units(&root),
        Command::Join {
            address,
            no_start,
            allow_images,
            agent_public_origin,
            root,
            config,
            systemctl,
        } => hermitboxd::cli::join::read_token(std::io::stdin().lock())
            .and_then(|token| {
                let join = hermitboxd::cli::join::Join {
                    token,
                    address,
                    config,
                    root,
                    start: !no_start,
                    systemctl,
                    allow_images,
                    agent_public_origin,
                };
                tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .map_err(anyhow::Error::from)
                    .and_then(|runtime| runtime.block_on(hermitboxd::cli::join::join(join)))
            })
            .map(|said| print!("{said}")),
        Command::Isolate { config } => tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(anyhow::Error::from)
            .and_then(|runtime| runtime.block_on(hermitboxd::isolation::isolate(&config)))
            .map(|said| print!("{said}")),
        Command::Upgrade {
            config,
            exited: true,
            ..
        } => {
            let state_dir = hermitboxd::upgrade::stopped::state_dir(&config);
            let layout = hermitboxd::upgrade::Layout::new(&state_dir, Path::new("/"));
            let var = |name: &str| std::env::var(name).ok();
            let (result, code, status) =
                (var("SERVICE_RESULT"), var("EXIT_CODE"), var("EXIT_STATUS"));
            hermitboxd::upgrade::exited(
                &layout,
                result.as_deref(),
                code.as_deref(),
                status.as_deref(),
            )
            .map(|said| eprint!("{said}"))
        }
        Command::Upgrade {
            config, no_restart, ..
        } => tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(anyhow::Error::from)
            .and_then(|runtime| {
                runtime.block_on(hermitboxd::cli::upgrade::upgrade(&config, !no_restart))
            })
            .map(|said| print!("{said}")),
        Command::DevCerts {
            out,
            node_dns,
            node_ip,
            client,
            extra_client,
        } => certs::generate(&out, &node_dns, &node_ip, &client, &extra_client).map(|_| {
            println!("Development certificates and private keys generated");
            println!("client name to allow: {client}");
        }),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            error!(error = format!("{e:#}"), "hermitboxd failed");
            eprintln!("hermitboxd: {e:#}");
            ExitCode::FAILURE
        }
    }
}

/// Prints a doctor report; a failure in it is hermitboxd's exit status.
fn print_report(report: &doctor::Report, json: bool, preflight: bool) -> anyhow::Result<()> {
    if json {
        println!("{}", serde_json::to_string_pretty(report)?);
    } else {
        print!("{}", report.text(preflight));
    }
    anyhow::ensure!(report.ok(), "the host isn't ready (above)");
    Ok(())
}

/// What a node says about itself when it enrolls.
fn facts(config: &Config, fleet: &FleetConfig) -> hermitboxd::protocol::wire::NodeFacts {
    let host = config.host_facts();
    let memory_total_mb = host.memory_total_bytes.map_or(0, |b| b / (1024 * 1024));
    let (disk_total, disk_available) = hermitboxd::host::disk(&config.state_dir).unzip();
    let [low, high] = config.network.port_range;
    hermitboxd::protocol::wire::NodeFacts {
        hostname: host.hostname,
        boot_id: hermitboxd::host::boot_id(),
        machine_id_sha256: hermitboxd::fleet::enroll::machine_id_sha256(),
        daemon_version: hermitboxd::upgrade::daemon_version(),
        protocol: hermitboxd::protocol::ProtocolVersions::ours(),
        features: hermitboxd::protocol::features(),
        api_address: fleet.api_address.unwrap_or(config.api.listen),
        edge_ips: config.network.edge_ips.clone(),
        control_ips: config.network.control_ips.clone(),
        capacity: hermitboxd::protocol::wire::NodeCapacity {
            memory_total_mb,
            reserved_memory_mb: config.capacity.reserved_memory_mb,
            allocatable_memory_mb: config.capacity.allocatable_mb(memory_total_mb),
            cpus: host.cpus,
            reserved_cpu_millis: config.capacity.reserved_cpu_millis,
            load_average: host.load_average,
            disk_total_bytes: disk_total,
            disk_available_bytes: disk_available,
            min_free_disk_mb: config.capacity.min_free_disk_mb,
            ports_total: u32::from(high - low) + 1,
            ..Default::default()
        },
        labels: fleet.labels.clone(),
    }
}

async fn shutdown_signal() -> &'static str {
    use tokio::signal::unix::{SignalKind, signal};
    let mut term = signal(SignalKind::terminate()).expect("SIGTERM handler");
    let mut int = signal(SignalKind::interrupt()).expect("SIGINT handler");
    tokio::select! {
        _ = term.recv() => "SIGTERM",
        _ = int.recv() => "SIGINT",
    }
}

fn publish_addresses(config: &Config) -> Vec<IpAddr> {
    let mut publish: Vec<IpAddr> = config.network.edge_ips.clone();
    publish.extend(config.network.control_ips.iter().copied());
    publish.dedup();
    publish
}

fn vm_worker(path: &Path, check: bool) -> anyhow::Result<()> {
    init_tracing(LogFormat::Json);
    let config = Config::load(path)?;
    if check {
        return hermitboxd::runtime::vm::worker::service::check(&config);
    }
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?
        .block_on(hermitboxd::runtime::vm::worker::service::run(&config))
}

async fn serve(path: &Path) -> anyhow::Result<()> {
    let boot = Instant::now();
    let mut config = Config::load(path)?;
    starting(&config);
    hermitboxd::tls::install_outbound_provider();

    let store = Store::open(&config.state_dir)?;
    // Held until exit: a second hermitboxd on this state directory refuses to start.
    let _lock = store.lock()?;
    // A start on trial after an upgrade ends itself if the trial hasn't ended long after it began,
    // whatever the startup below does (upgrade/backstop.rs). Armed once the state directory is
    // this process's alone: arming drops a trial left for another version.
    let backstop = Backstop::arm(&config.state_dir, boot);
    // Every create gives a data directory to the workloads' user, which takes root (CAP_CHOWN): a
    // daemon that can't is refused here, rather than by every create that follows.
    store.check_ownable(config.data_owner_ids())?;
    // Fleet mode: the node's id and TLS material come from enrollment, before anything is served.
    let (identity, tls_material): (Option<Identity>, TlsConfig) = match config.mode()? {
        Mode::Fleet(fleet) => {
            let fleet = fleet.clone();
            let identity =
                hermitboxd::fleet::enroll::ensure_identity(&config, &fleet, facts(&config, &fleet))
                    .await?;
            config.node_id = identity.node_id().clone();
            let tls = identity.server_tls()?;
            (Some(identity), tls)
        }
        Mode::Standalone(tls) => (None, tls.clone()),
    };
    let config = Arc::new(config);
    let (tls, server_cert, client_ca) =
        api::tls::reloadable_server_config(&tls_material).context("loading TLS material")?;

    if !config.store_lease.enabled {
        hermitboxd::store_lease::check_policy(&config.state_dir, false)?;
    }
    let (runtime, tiers_off) = hermitboxd::runtime::configured::create_offering(&config).await?;
    let publish = publish_addresses(&config);
    let manager = Manager::new(
        config.clone(),
        runtime,
        store,
        Arc::new(Metrics::new()),
        ports::bind_probe(publish),
    );
    manager.set_tiers_off(tiers_off);
    manager.refresh_host_probe().await;
    if let (Some(identity), Some(fleet)) = (&identity, &config.fleet) {
        manager.set_fleet(identity.node_id(), &fleet.url);
    }

    // Rebuild everything from disk and the runtime before answering anyone. If Docker is down
    // hermitboxd still starts, knows its records, and says it is degraded until Docker is back.
    let report = manager.reconcile(Records::FromDisk).await;
    manager.stop_unleased().await?;
    // Whether each tier starts a spec's processes is asked once its tier is ready: the quick
    // host-agent tiers now, before control first reads features; the rest, and a VM's guest
    // bootstrap, beside serving until every tier has answered.
    if !manager.answer_spec_processes(false).await {
        let manager = manager.clone();
        tokio::spawn(async move {
            while !manager.answer_spec_processes(true).await {
                tokio::time::sleep(SPEC_PROCESSES_RETRY).await;
            }
        });
    }
    match &report.error {
        None => info!(
            workloads = report.workloads,
            adopted = report.adopted,
            issues = report.issues,
            took_ms = report.duration_ms,
            "reconciled with the runtime"
        ),
        Some(e) => {
            warn!(error = %e, "couldn't reconcile with the runtime; serving degraded and retrying")
        }
    }

    let cancel = CancellationToken::new();
    let api_listener = TcpListener::bind(config.api.listen)
        .await
        .with_context(|| format!("binding {}", config.api.listen))?;
    let ops_listener = TcpListener::bind(config.ops.listen)
        .await
        .with_context(|| format!("binding {}", config.ops.listen))?;
    let app = api::router(
        AppState {
            manager: manager.clone(),
        },
        config.api.max_body_bytes,
    )?;

    let ops = tokio::spawn(api::serve_ops(
        ops_listener,
        manager.clone(),
        cancel.clone(),
    ));
    let events = tokio::spawn(reconcile::follow_events(manager.clone(), cancel.clone()));
    let periodic = tokio::spawn(reconcile::periodic(manager.clone(), cancel.clone()));
    let restarts = tokio::spawn(manager.clone().restart_supervisor(cancel.clone()));
    // Heartbeats start once the node has reconciled, so the first one reports what is really there.
    let fleet = match (identity, &config.fleet) {
        (Some(identity), Some(fleet)) => Some(start_fleet(
            &manager,
            identity,
            server_cert,
            client_ca,
            fleet,
            &backstop,
            &cancel,
        )?),
        _ => None,
    };
    let api_task = tokio::spawn(api::serve_tls(
        api_listener,
        tls,
        tls_material.allowed_clients.clone(),
        app,
        manager.clone(),
        cancel.clone(),
        api::Bounds {
            grace: Duration::from_secs(config.api.shutdown_grace_seconds),
            handshakes: api::HandshakeLimits::default(),
        },
    ));
    info!(
        api = %config.api.listen,
        ops = %config.ops.listen,
        startup_ms = boot.elapsed().as_millis() as u64,
        "ready"
    );

    until_stopped(&cancel).await;
    cancel.cancel();
    let _ = api_task.await;
    let _ = tokio::join!(ops, events, periodic, restarts);
    // An upgrade on trial that was put back stops hermitboxd with an error, saying why.
    let rolled_back = match fleet {
        Some(fleet) => fleet.stopped().await,
        None => None,
    };
    info!("stopped");
    rolled_back.map_or(Ok(()), |reason| Err(anyhow::anyhow!(reason)))
}

/// What a start says before anything else: which node it is, what it worked out from the host,
/// and whether its own memory is held to memory-deny-write-execute.
fn starting(config: &Config) {
    info!(
        node = %config.node_id,
        deployment = %config.deployment_id,
        fleet = config.fleet.as_ref().map(|f| f.url.as_str()),
        version = env!("CARGO_PKG_VERSION"),
        "hermitboxd starting"
    );
    for inferred in &config.inferred {
        info!(key = inferred.key, value = %inferred.value, from = %inferred.from, "worked out from the host; set it in the configuration to override");
    }
    // This process's own memory, not its sandboxes', which start without it.
    match hermitboxd::write_execute::deny_write_execute() {
        Ok(()) => info!(on = true, "memory deny write execute"),
        Err(reason) => warn!(on = false, reason, "memory deny write execute"),
    }
}

/// Fleet mode's own tasks, and what decides how hermitboxd stops.
struct FleetTasks {
    heartbeat: tokio::task::JoinHandle<()>,
    trial: tokio::task::JoinHandle<()>,
    upgrader: Arc<Upgrader>,
}

impl FleetTasks {
    /// Once they have ended: why an upgrade on trial was put back, if it was.
    async fn stopped(self) -> Option<String> {
        let _ = tokio::join!(self.heartbeat, self.trial);
        self.upgrader.rolled_back()
    }
}

/// Until a signal, or until hermitboxd stops itself so that systemd runs the binary now in place:
/// an upgrade installed, or one on trial put back.
async fn until_stopped(cancel: &CancellationToken) {
    tokio::select! {
        signal = shutdown_signal() => info!(signal, "shutting down; workloads keep running"),
        () = cancel.cancelled() => info!("stopping to run the hermitboxd now installed; workloads keep running"),
    }
}

/// Fleet mode's own tasks: the heartbeat, and the trial a start after an upgrade is on until it
/// reconciles and a heartbeat is accepted (upgrade.rs).
fn start_fleet(
    manager: &Arc<Manager>,
    identity: Identity,
    server_cert: Arc<ServerCert>,
    client_ca: Arc<ReloadableClientVerifier>,
    fleet: &FleetConfig,
    backstop: &Backstop,
    cancel: &CancellationToken,
) -> anyhow::Result<FleetTasks> {
    let credentials =
        Credentials::new(identity, server_cert, client_ca).context("the node's identity")?;
    let upgrader = Arc::new(Upgrader::new(
        &manager.config.state_dir,
        &fleet.url,
        backstop.ended(),
        cancel.clone(),
    ));
    let trial = tokio::spawn(upgrader.clone().watch_trial());
    let heartbeat = tokio::spawn(hermitboxd::fleet::heartbeat::run(
        manager.clone(),
        credentials,
        upgrader.clone(),
        fleet.url.clone(),
        fleet.heartbeat_seconds,
        cancel.clone(),
    ));
    Ok(FleetTasks {
        heartbeat,
        trial,
        upgrader,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn join_takes_each_allowed_image_prefix() {
        let cli = Cli::try_parse_from([
            "hermitboxd",
            "join",
            "--allow-image",
            "alpine:",
            "--allow-image",
            "ghcr.io/example/",
            "--agent-public-origin",
            "http://127.0.0.1:7331",
            "--no-start",
        ])
        .unwrap();
        let Command::Join {
            allow_images,
            agent_public_origin,
            ..
        } = cli.command
        else {
            panic!("join")
        };
        assert_eq!(allow_images, ["alpine:", "ghcr.io/example/"]);
        assert_eq!(
            agent_public_origin.as_deref(),
            Some("http://127.0.0.1:7331")
        );
    }

    #[test]
    fn join_refuses_a_token_in_its_arguments() {
        assert!(Cli::try_parse_from(["hermitboxd", "join", "--no-start"]).is_ok());
        assert!(Cli::try_parse_from(["hermitboxd", "join", "bk1.e30", "--no-start"]).is_err());
    }
}
