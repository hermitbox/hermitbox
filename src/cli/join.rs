// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

//! `hermitboxd join`: makes this host a node of the fleet a `bk1.` token names (fleet/token.rs), read
//! from standard input so no other account sees it in the process's arguments, with nothing else
//! to hand. `join.sh`, which the node endpoint serves, runs it
//! once Docker and the binary are in place (docs/fleet-operations.md, "Adding a node").
//!
//! 1. It fetches the fleet CA from the token's endpoint and checks it against the token's hash,
//!    the only thing that vouches for it: nothing is written if it doesn't match.
//! 2. It writes `/etc/hermitboxd/hermitboxd.toml` with only what the host can't work out (the
//!    deployment and the endpoint), `/etc/hermitboxd/fleet-ca.pem`, the token as
//!    `/var/lib/hermitboxd/enrollment-token` (0600) and the systemd unit, each whole or not at all.
//!    A configuration already there is kept: what an operator set wins.
//! 3. It runs `hermitboxd doctor --preflight`, shows what it found and stops on a failure, then
//!    enables and starts the unit. hermitboxd enrolls on its first start, as it always has.
//!
//! What `Config::load` works out from the host (infer.rs) is worked out here first, so a host
//! with two private addresses is asked which before anything is written, and it is printed with
//! how to override it. On a host already enrolled into the token's deployment it changes nothing,
//! unless the token re-enrolls the node this host is: then reenroll.rs swaps its identity, and its
//! fleet CA when the token names a new one. A token for another node, or a host enrolled in
//! another deployment, is refused.

use std::io::BufRead;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, anyhow, bail};
use hyper::StatusCode;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::CryptoProvider;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, SignatureScheme};

use super::reenroll::{Reenroll, reenroll};
use super::service::{Service, Systemd, UNIT_NAME};
use crate::config::Config;
use crate::doctor;
use crate::fleet::identity::{Identity, write_atomic};
use crate::fleet::token::JoinToken;
use crate::http_client::{self as client, CONTROL_PLANE_CALL};
use crate::infer::API_PORT;
use crate::protocol::wire::FLEET_API;

/// The paths as the host sees them; under `root` when one is given.
const CA: &str = "/etc/hermitboxd/fleet-ca.pem";
const TOKEN: &str = "/var/lib/hermitboxd/enrollment-token";
pub const UNIT: &str = "/etc/systemd/system/hermitboxd.service";

const UNIT_FILE: &str = include_str!("../../deploy/hermitboxd.service");
/// Root's VM worker, which hermitboxd's unit wants; it skips itself on a host without the tier.
pub const VM_WORKER_UNIT: &str = "/etc/systemd/system/hermitboxd-vm-worker.service";
const VM_WORKER_UNIT_FILE: &str = include_str!("../../deploy/hermitboxd-vm-worker.service");

/// How long a re-enrolling node has for its first heartbeat (reenroll.rs says what happens after):
/// enrollment retries every 30 s at most, and a heartbeat follows within seconds.
const FIRST_BEAT: Duration = Duration::from_secs(120);

/// How long a join asks the token's endpoint for the fleet CA while it refuses connections or
/// answers 5xx: an endpoint that is restarting, or a host that is up before its network is.
const CA_WAIT: Duration = Duration::from_secs(30);

pub struct Join {
    /// Image reference prefixes the host permits; an empty list denies every image.
    pub allow_images: Vec<String>,
    /// Origin the sandbox agent uses for exposed port URLs, when set by the deployment.
    pub agent_public_origin: Option<String>,
    /// The token as pasted.
    pub token: String,
    /// The address to serve the fleet on, where the host's own can't be told (infer.rs).
    pub address: Option<IpAddr>,
    /// The configuration to write, or to keep: `config::PATH`, but elsewhere in tests.
    pub config: PathBuf,
    /// Where `/` is: another directory in tests.
    pub root: PathBuf,
    /// Enables and starts the unit once everything is written.
    pub start: bool,
    /// `systemctl`, or what stands in for it in tests that run hermitboxd as a plain process.
    pub systemctl: PathBuf,
}

/// The most standard input may carry for the token's line; a token is a few hundred bytes.
const TOKEN_LINE_BYTES: u64 = 16 * 1024;

/// The token from the first line of `input`, as a pipe, a private file or a terminal gives it.
pub fn read_token(input: impl BufRead) -> anyhow::Result<String> {
    let mut line = String::new();
    input
        .take(TOKEN_LINE_BYTES)
        .read_line(&mut line)
        .context("reading the join token from standard input")?;
    let token = line.trim();
    if token.is_empty() {
        bail!("hermitboxd join reads the bk1. token from standard input, and it was empty");
    }
    Ok(token.to_owned())
}

/// Does it, and returns what to tell the operator.
pub async fn join(options: Join) -> anyhow::Result<String> {
    let token = JoinToken::decode(&options.token).map_err(|e| {
        anyhow!("{e}. hermitboxd join takes the bk1. token `bun scripts/fleet.ts token` prints")
    })?;
    let root = options.root.as_path();
    if root == Path::new("/") && !rustix::process::geteuid().is_root() {
        bail!("hermitboxd join writes to /etc and installs a service: run it as root");
    }
    let config_file = options.config.as_path();
    let shown = config_file.display();
    let existing = std::fs::read_to_string(under(root, config_file)).ok();
    let text = existing.clone().unwrap_or_else(|| {
        configuration(
            &token,
            options.address,
            &options.allow_images,
            options.agent_public_origin.as_deref(),
        )
    });
    let config = Config::parse(&text, config_file, root)?;
    let state_dir = under(root, &config.state_dir);
    let enrolled = Identity::load(&state_dir)?;
    if let Some(identity) = &enrolled {
        let (node, deployment) = (identity.node_id(), &identity.file.deployment_id);
        if *deployment != token.deployment_id {
            bail!(
                "this host is already node {node} of deployment {deployment}, and the token is for {}. To move it, \
                 retire it there (`bun scripts/fleet.ts retire {node}`), remove {} and {shown}, and join again",
                token.deployment_id,
                Identity::dir_for(&config.state_dir).display()
            );
        }
        match token.node.as_deref() {
            None => {
                return Ok(format!(
                    "This host is already node {node} of deployment {deployment}: nothing changed. To enroll it \
                     again under its own id, paste the line `bun scripts/fleet.ts token --node {node}` prints.\n"
                ));
            }
            Some(other) if other != node.as_str() => bail!(
                "this host is node {node}, and the token re-enrolls node {other}: paste it on that node's host. \
                 For this one, `bun scripts/fleet.ts token --node {node}` prints the line"
            ),
            Some(_) if existing.is_none() => {
                let identity = Identity::dir_for(&config.state_dir);
                bail!(
                    "node {node} has no {shown} to start with: put it back, or remove {} and join afresh",
                    identity.display()
                )
            }
            Some(_) if !options.start => {
                bail!(
                    "re-enrolling restarts hermitboxd and waits for its first heartbeat: run it without --no-start"
                )
            }
            Some(_) => {}
        }
    }

    let Some(fleet) = &config.fleet else {
        bail!("{shown} runs hermitboxd alone, without [fleet]: remove it to join a fleet");
    };
    if config.deployment_id != token.deployment_id {
        bail!(
            "{shown} is for deployment {}, and the token for {}: remove it to join {}",
            config.deployment_id,
            token.deployment_id,
            token.deployment_id
        );
    }
    let token_file = fleet
        .enrollment_token_file
        .as_deref()
        .unwrap_or(Path::new(TOKEN));
    let ca = fetch_ca(&token).await?;
    if options.start && root == Path::new("/") {
        super::port_reservation::reserve(config.network.port_range, root)?;
    }
    let service = Systemd {
        program: options.systemctl.clone(),
    };

    if let Some(identity) = &enrolled {
        preflight(root, config_file).await?;
        let swap = Reenroll {
            node: identity.node_id().as_str(),
            state_dir,
            ca_file: under(root, &fleet.ca),
            token_file: under(root, token_file),
            ca: &ca,
            token: &options.token,
            ops: config.ops.listen,
            within: FIRST_BEAT,
        };
        return reenroll(swap, &service).await;
    }

    let mut written = Vec::new();
    for (path, contents, mode) in [
        (
            config_file,
            existing.is_none().then_some(text.as_bytes()),
            0o644,
        ),
        (fleet.ca.as_path(), Some(ca.as_slice()), 0o644),
        (token_file, Some(options.token.trim().as_bytes()), 0o600),
    ] {
        let Some(contents) = contents else { continue };
        write_whole(&under(root, path), contents, mode)?;
        written.push(path.display().to_string());
    }
    install_units(root)?;
    written.extend([UNIT, VM_WORKER_UNIT].map(str::to_owned));
    if options.start {
        start_service(root, config_file, &written, &service).await?;
    }
    Ok(report(
        &token,
        &config,
        config_file,
        existing.is_some(),
        &written,
        options.start,
    ))
}

/// hermitboxd's systemd units as this release ships them, under `root`: each written whole where what
/// is there differs, and the paths written returned. Join writes them with a node's other files;
/// `hermitboxd install-units` again on a host already enrolled, where join changes nothing, so `hermitbox up`
/// on an installed server restarts hermitboxd under the unit it shipped with (cli/src/up-server.ts).
pub fn install_units(root: &Path) -> anyhow::Result<Vec<&'static str>> {
    if root == Path::new("/") && !rustix::process::geteuid().is_root() {
        bail!("hermitboxd install-units writes to /etc/systemd/system: run it as root");
    }
    let mut written = Vec::new();
    for (path, contents) in [(UNIT, UNIT_FILE), (VM_WORKER_UNIT, VM_WORKER_UNIT_FILE)] {
        let target = under(root, Path::new(path));
        if std::fs::read(&target).is_ok_and(|now| now == contents.as_bytes()) {
            continue;
        }
        write_whole(&target, contents.as_bytes(), 0o644)?;
        written.push(path);
    }
    Ok(written)
}

fn write_whole(target: &Path, contents: &[u8], mode: u32) -> anyhow::Result<()> {
    let dir = target.parent().context("a path with a directory")?;
    std::fs::create_dir_all(dir).with_context(|| format!("making {}", dir.display()))?;
    write_atomic(target, contents, mode)?;
    Ok(())
}

async fn start_service(
    root: &Path,
    config_file: &Path,
    written: &[String],
    service: &Systemd,
) -> anyhow::Result<()> {
    preflight(root, config_file)
        .await
        .with_context(|| format!("wrote {}, and left hermitboxd stopped", written.join(", ")))?;
    service.systemctl(&["daemon-reload"])?;
    service.systemctl(&["enable", UNIT_NAME])?;
    // A start that failed before this join (an old token) is retried with the new one.
    service.systemctl(&["restart", UNIT_NAME])?;
    Ok(())
}

/// `hermitboxd doctor --preflight`, as the unit runs it before each start: what it finds is shown
/// now, and a failure stops the join before hermitboxd is started.
async fn preflight(root: &Path, config_file: &Path) -> anyhow::Result<()> {
    let report = doctor::run(&doctor::Options {
        config: under(root, config_file),
        preflight: true,
        fix: false,
    })
    .await;
    print!("{}", report.text(true));
    anyhow::ensure!(
        report.ok(),
        "doctor found what keeps hermitboxd from starting (above): fix it, and run the line again"
    );
    Ok(())
}

fn under(root: &Path, path: &Path) -> PathBuf {
    root.join(path.strip_prefix("/").unwrap_or(path))
}

/// The configuration `join` writes: the deployment and where its control plane is, and the
/// address only when the operator named it. Everything else is a default or worked out.
fn configuration(
    token: &JoinToken,
    address: Option<IpAddr>,
    allow_images: &[String],
    agent_public_origin: Option<&str>,
) -> String {
    let quoted = |text: &str| toml::Value::String(text.to_owned()).to_string();
    let mut text = format!(
        "# Written by `hermitboxd join`. Every key left out has a default or is worked out from this host\n\
         # at each start, as `hermitboxd doctor` lists; a key set here wins.\n\
         # https://github.com/hermitbox/hermitbox/blob/main/examples/hermitboxd.toml lists every key.\n\
         deployment_id = {}\nruntime = \"auto\"\n",
        quoted(&token.deployment_id)
    );
    if let Some(ip) = address {
        text += &format!(
            "\n[api]\nlisten = \"{}\"\n\n[network]\nedge_ips = [\"{ip}\"]\ncontrol_ips = [\"{ip}\"]\n",
            SocketAddr::new(ip, API_PORT)
        );
    }
    text += &format!(
        "\n[workloads]\nallowed_images = {}\n",
        toml::Value::Array(
            allow_images
                .iter()
                .cloned()
                .map(toml::Value::String)
                .collect()
        )
    );
    if let Some(origin) = agent_public_origin {
        text += &format!("agent_public_origin = {}\n", quoted(origin));
    }
    text + &format!(
        "\n[fleet]\nurl = {}\nca = \"{CA}\"\nenrollment_token_file = \"{TOKEN}\"\n",
        quoted(&token.url)
    )
}

fn report(
    token: &JoinToken,
    config: &Config,
    file: &Path,
    kept: bool,
    written: &[String],
    started: bool,
) -> String {
    let mut out = format!(
        "Joined this host to deployment {}, at {}.\n",
        token.deployment_id, token.url
    );
    if !config.inferred.is_empty() {
        out += &format!(
            "Worked out from this host; set any of them in {} to override:\n",
            file.display()
        );
        for inferred in &config.inferred {
            out += &format!(
                "  {} = {}    ({})\n",
                inferred.key, inferred.value, inferred.from
            );
        }
    }
    if kept {
        out += &format!("Kept {} as it was.\n", file.display());
    }
    out += &format!("Wrote {}.\n", written.join(", "));
    out += if started {
        "hermitboxd is running and enrolls on its own: `bun scripts/fleet.ts nodes` shows it. Its log: journalctl -u hermitboxd\n"
    } else {
        "Start it with: systemctl enable --now hermitboxd\n"
    };
    out
}

/// The fleet CA as the token's endpoint serves it, once it is the one the token names.
async fn fetch_ca(token: &JoinToken) -> anyhow::Result<Vec<u8>> {
    let url = format!("{}{FLEET_API}/ca.pem", token.url.trim_end_matches('/'));
    let provider = crate::tls::provider();
    let mut tls = rustls::ClientConfig::builder_with_provider(provider.clone())
        .with_protocol_versions(&[&rustls::version::TLS13])?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(PinnedByHash(provider)))
        .with_no_client_auth();
    tls.alpn_protocols = vec![b"http/1.1".to_vec()];
    let tls = Arc::new(tls);
    let began = Instant::now();
    let mut wait = Duration::from_secs(1);
    let (status, body) = loop {
        let failed =
            match client::get_small(&url, Some(tls.clone()), 64 * 1024, CONTROL_PLANE_CALL).await {
                Ok((status, body)) => {
                    if !status.is_server_error() && status != StatusCode::TOO_MANY_REQUESTS {
                        break (status, body);
                    }
                    anyhow!("{url} answered HTTP {status}")
                }
                Err(client::ClientError::Body(_, e)) => return Err(anyhow!("fetching {url}: {e}")),
                Err(e) if e.is_transient() => anyhow::Error::new(e),
                Err(e) => {
                    return Err(
                        anyhow::Error::new(e).context(format!("fetching the fleet CA from {url}"))
                    );
                }
            };
        if began.elapsed() + wait >= CA_WAIT {
            return Err(failed.context(format!("fetching the fleet CA from {url}")));
        }
        println!(
            "The fleet CA's endpoint doesn't answer yet ({failed:#}): asking again in {} s.",
            wait.as_secs()
        );
        tokio::time::sleep(wait).await;
        wait = (wait * 2).min(Duration::from_secs(5));
    };
    if !status.is_success() {
        bail!("{url} answered HTTP {status}");
    }
    if !token.names_ca(&body) {
        bail!(
            "the CA at {url} is not the one the token names (sha256 {}), so nothing was written: check that the \
             token's address reaches this deployment's control plane",
            token.ca_sha256
        );
    }
    Ok(body.to_vec())
}

/// Takes whatever certificate the endpoint shows, for the one request that fetches the CA: what
/// it answers is trusted only once its sha256 is the token's (`fetch_ca`). The handshake's own
/// signatures are still checked.
#[derive(Debug)]
struct PinnedByHash(Arc<CryptoProvider>);

impl ServerCertVerifier for PinnedByHash {
    fn verify_server_cert(
        &self,
        _: &CertificateDer<'_>,
        _: &[CertificateDer<'_>],
        _: &ServerName<'_>,
        _: &[u8],
        _: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Err(rustls::Error::PeerIncompatible(
            rustls::PeerIncompatible::Tls12NotOffered,
        ))
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.0.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_token_is_the_first_line_of_standard_input() {
        assert_eq!(
            super::read_token(&b"bk1.e30\nignored\n"[..]).unwrap(),
            "bk1.e30"
        );
        assert_eq!(super::read_token(&b"  bk1.e30"[..]).unwrap(), "bk1.e30");
        assert!(super::read_token(&b"\n"[..]).is_err());
    }

    #[test]
    fn the_units_are_rewritten_only_where_they_differ_from_the_shipped_ones() {
        let root = tempfile::tempdir().unwrap();
        let path = |unit: &str| root.path().join(unit.trim_start_matches('/'));
        assert_eq!(
            super::install_units(root.path()).unwrap(),
            [super::UNIT, super::VM_WORKER_UNIT]
        );
        assert_eq!(
            std::fs::read_to_string(path(super::UNIT)).unwrap(),
            super::UNIT_FILE
        );
        assert_eq!(
            std::fs::read_to_string(path(super::VM_WORKER_UNIT)).unwrap(),
            super::VM_WORKER_UNIT_FILE
        );
        assert!(super::install_units(root.path()).unwrap().is_empty());
        // A unit an earlier release wrote, before the namespaces the helper takes were allowed.
        let earlier = super::UNIT_FILE.replace(
            "RestrictNamespaces=user mnt pid ipc net",
            "RestrictNamespaces=yes",
        );
        assert_ne!(earlier, super::UNIT_FILE);
        std::fs::write(path(super::UNIT), earlier).unwrap();
        assert_eq!(super::install_units(root.path()).unwrap(), [super::UNIT]);
        assert_eq!(
            std::fs::read_to_string(path(super::UNIT)).unwrap(),
            super::UNIT_FILE
        );
    }

    #[test]
    fn configuration_writes_agent_public_origin_under_workloads_when_set() {
        let token = super::JoinToken {
            version: Some(crate::fleet::token::VERSION),
            ca_hash_alg: Some(crate::fleet::token::CA_HASH_ALG.into()),
            url: "https://127.0.0.1:8443".into(),
            deployment_id: "hermitbox".into(),
            ca_sha256: "0".repeat(64),
            secret: "s".into(),
            node: None,
        };
        let without = super::configuration(&token, None, &["alpine:".into()], None);
        assert!(!without.contains("agent_public_origin"));
        let with = super::configuration(
            &token,
            Some(std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST)),
            &["alpine:".into()],
            Some("http://127.0.0.1:7331"),
        );
        let parsed: toml::Value = toml::from_str(&with).unwrap();
        assert_eq!(
            parsed["workloads"]["agent_public_origin"].as_str(),
            Some("http://127.0.0.1:7331")
        );
    }
}
