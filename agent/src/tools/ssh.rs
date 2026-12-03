// SPDX-License-Identifier: AGPL-3.0-only
//! Each OpenSSH listener gets one client key generated in memory. Only its public key and
//! ephemeral server host key reach private runtime files; no client private key is retained.
use super::{
    command, state,
    types::{SshCreated, SshView},
};
use crate::{
    auth::Claims,
    context::{Agent, Failure},
    ports::Ports,
    process::Process,
};
use ml_dsa::pkcs8::{
    PrivateKeyInfoRef,
    der::{Decode as _, Reader as _, SliceReader, asn1::OctetStringRef},
};
use ring::rand::SystemRandom;
use ring::signature::{ECDSA_P384_SHA384_ASN1_SIGNING, EcdsaKeyPair, KeyPair as _};
use ssh_encoding::Decode as _;
use ssh_key::{
    LineEnding, PrivateKey,
    private::{EcdsaKeypair, EcdsaPrivateKey, KeypairData},
    sec1::{EncodedPoint, consts::U48},
};
use std::{
    collections::BTreeMap,
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicI64, Ordering},
    },
};

const SSH_KEY_TYPE: &str = "ecdsa-sha2-nistp384";
const P384_SCALAR_BYTES: usize = 48;
const PQ_KEX_ALGORITHMS: &[&str] = &[
    "mlkem768x25519-sha256",
    "sntrup761x25519-sha512",
    "sntrup761x25519-sha512@openssh.com",
];
const BUNDLED_PQ_KEX: &str = "sntrup761x25519-sha512@openssh.com";

enum Service {
    Container(Arc<Process>),
    Native(Arc<crate::process_tools::Ssh>),
}
impl Service {
    fn running(&self) -> bool {
        match self {
            Self::Container(process) => process.view().running,
            Self::Native(ssh) => ssh.running(),
        }
    }
    fn kill(&self) {
        match self {
            Self::Container(process) => {
                let _ = process.signal(libc::SIGKILL);
            }
            Self::Native(ssh) => ssh.stop(),
        }
    }
    async fn stop(&self) {
        self.kill();
        if let Self::Container(process) = self {
            process.wait().await;
        }
    }
}
impl Drop for Service {
    fn drop(&mut self) {
        if self.running() {
            self.kill();
        }
    }
}
pub(crate) struct SshSession {
    id: String,
    process: Service,
    ports: Arc<Ports>,
    directory: tempfile::TempDir,
    port: u16,
    slot: u16,
    user: String,
    host_key: String,
    public_key: String,
    expires: AtomicI64,
    authorized: crate::paths::DataDir,
    authorized_path: String,
}
struct PendingAuthorization {
    data: Option<crate::paths::DataDir>,
    path: String,
}
impl Drop for PendingAuthorization {
    fn drop(&mut self) {
        if let Some(data) = &self.data {
            let _ = data.delete(&self.path);
        }
    }
}
impl SshSession {
    fn view(&self) -> SshView {
        SshView {
            id: self.id.clone(),
            port: self.port,
            slot: self.slot,
            user: self.user.clone(),
            host_key: self.host_key.clone(),
            expires_at: self.expires.load(Ordering::Acquire),
            running: self.process.running(),
            web_socket: true,
        }
    }
    fn authorize(&self, expires: i64) -> Result<(), Failure> {
        let time = chrono::DateTime::<chrono::Utc>::from_timestamp(expires, 0)
            .ok_or_else(|| state::failure("invalid_request", "Invalid SSH expiry"))?
            .format("%Y%m%d%H%M%SZ");
        let keys = format!(
            "expiry-time=\"{time}\",no-agent-forwarding,no-port-forwarding,no-X11-forwarding {}\n",
            self.public_key
        );
        self.authorized
            .write_atomic(&self.authorized_path, keys.as_bytes(), false)?;
        Ok(())
    }
    async fn stop(&self) -> Result<(), Failure> {
        self.ports.unexpose_ssh(&self.id).await?;
        if self.process.running() {
            self.process.stop().await;
        }
        let _ = self.authorized.delete(&self.authorized_path);
        let _ = std::fs::remove_dir_all(self.directory.path());
        Ok(())
    }
}
pub fn generate_p384_key() -> Result<PrivateKey, &'static str> {
    let err = "Cannot generate SSH key";
    let rng = SystemRandom::new();
    let pkcs8 =
        EcdsaKeyPair::generate_pkcs8(&ECDSA_P384_SHA384_ASN1_SIGNING, &rng).map_err(|_| err)?;
    let pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P384_SHA384_ASN1_SIGNING, pkcs8.as_ref(), &rng)
        .map_err(|_| err)?;
    let public = EncodedPoint::<U48>::from_bytes(pair.public_key().as_ref()).map_err(|_| err)?;
    let pki = PrivateKeyInfoRef::from_der(pkcs8.as_ref()).map_err(|_| err)?;
    // RFC 5915 ECPrivateKey ::= SEQUENCE { version INTEGER (1), privateKey OCTET STRING, ... }
    let mut seq = SliceReader::new(pki.private_key.as_bytes()).map_err(|_| err)?;
    let mut scalar: [u8; P384_SCALAR_BYTES] = seq
        .sequence(|reader| {
            let version: u8 = reader.decode()?;
            if version != 1 {
                return Err(ml_dsa::pkcs8::der::ErrorKind::Value {
                    tag: ml_dsa::pkcs8::der::Tag::Integer,
                }
                .into());
            }
            let raw: &OctetStringRef = reader.decode()?;
            let out: [u8; P384_SCALAR_BYTES] = raw.as_bytes().try_into().map_err(|_| {
                ml_dsa::pkcs8::der::Error::from(ml_dsa::pkcs8::der::ErrorKind::Length {
                    tag: ml_dsa::pkcs8::der::Tag::OctetString,
                })
            })?;
            reader.drain(reader.remaining_len())?;
            Ok(out)
        })
        .map_err(|_: ml_dsa::pkcs8::der::Error| err)?;
    let mut framed = [0u8; 4 + P384_SCALAR_BYTES];
    framed[..4].copy_from_slice(&(P384_SCALAR_BYTES as u32).to_be_bytes());
    framed[4..].copy_from_slice(&scalar);
    let private = EcdsaPrivateKey::<P384_SCALAR_BYTES>::decode(&mut framed.as_slice());
    scalar.fill(0);
    framed.fill(0);
    let private = private.map_err(|_| err)?;
    let keypair = EcdsaKeypair::NistP384 { public, private };
    PrivateKey::new(KeypairData::Ecdsa(keypair), "").map_err(|_| err)
}

fn key() -> Result<PrivateKey, Failure> {
    generate_p384_key().map_err(|msg| state::failure("key_generation", msg))
}

/// Filter `sshd -T` KEX output to hybrid post-quantum algorithms only; refuse classical-only sshd.
fn select_pq_kex(sshd_test_output: &str) -> Result<String, Failure> {
    let advertised: Vec<&str> = sshd_test_output
        .lines()
        .find_map(|line| {
            let mut parts = line.split_whitespace();
            (parts.next() == Some("kexalgorithms")).then(|| parts.next().unwrap_or(""))
        })
        .unwrap_or("")
        .split(',')
        .filter(|entry| !entry.is_empty())
        .collect();
    let selected: Vec<&str> = PQ_KEX_ALGORITHMS
        .iter()
        .copied()
        .filter(|alg| advertised.contains(alg))
        .collect();
    if selected.is_empty() {
        return Err(state::failure(
            "unsupported",
            "OpenSSH server supports no post-quantum key exchange",
        ));
    }
    Ok(selected.join(","))
}

async fn probe_sshd_kex(sshd: &Path, probe_config: &Path) -> Result<String, Failure> {
    let output = tokio::process::Command::new(sshd)
        .args(["-T", "-f"])
        .arg(probe_config)
        .output()
        .await
        .map_err(|_| state::failure("tool_unavailable", "Cannot probe OpenSSH key exchange"))?;
    if !output.status.success() {
        return Err(state::failure(
            "unsupported",
            "OpenSSH server did not report supported key exchange algorithms",
        ));
    }
    select_pq_kex(&String::from_utf8_lossy(&output.stdout))
}

/// The listener's sshd_config, before the native tier's executable line. Paths arrive quoted.
/// Compression stays off: the bundled OpenSSH's delayed compression is an attack surface after
/// authentication, and a loopback hop gains nothing from it.
fn server_config(port: u16, user: &str, private: &str, authorized: &str, kex: &str) -> String {
    format!(
        "Port {port}\nListenAddress 127.0.0.1\nHostKey \"{private}/host_key\"\nKexAlgorithms {kex}\nHostKeyAlgorithms {SSH_KEY_TYPE}\nPubkeyAcceptedAlgorithms {SSH_KEY_TYPE}\nAuthorizedKeysFile \"{authorized}\"\nPidFile \"{private}/pid\"\nAllowUsers {user}\nUsePAM no\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nAuthenticationMethods publickey\nPubkeyAuthentication yes\nPermitRootLogin no\nPermitEmptyPasswords no\nAllowAgentForwarding no\nAllowTcpForwarding no\nX11Forwarding no\nPermitTunnel no\nPermitUserEnvironment no\nPermitUserRC no\nCompression no\nUseDNS no\nStrictModes yes\nLogLevel ERROR\nSubsystem sftp internal-sftp\n"
    )
}
pub(crate) async fn create(agent: &Agent, claims: &Claims) -> Result<SshCreated, Failure> {
    let native = crate::process_tools::configured()
        .filter(|_| agent.processes.kernel_unsupported_tier() == Some("process"));
    if let Some(tools) = native {
        tools.supported()?;
    } else {
        state::native(agent, "SSH access")?;
    }
    let state = state::get(agent)?;
    let mut sessions = state.ssh.lock().await;
    let dead: Vec<_> = sessions
        .iter()
        .filter(|(_, s)| {
            !s.downcast_ref::<SshSession>()
                .expect("SSH state")
                .process
                .running()
        })
        .map(|(id, _)| id.clone())
        .collect();
    for id in dead {
        if let Some(session) = sessions.remove(&id) {
            session
                .downcast::<SshSession>()
                .expect("SSH state")
                .stop()
                .await?
        }
    }
    if sessions.len() >= usize::from(claims.max_ports) {
        return Err(state::failure(
            "ssh_capacity",
            "No SSH listener slot is available",
        ));
    }
    let expires = state::expiry(claims)?;
    let user = if native.is_some() {
        "hermitbox".into()
    } else {
        nix::unistd::User::from_uid(nix::unistd::getuid())
            .map_err(std::io::Error::from)?
            .ok_or_else(|| {
                state::failure(
                    "tool_unavailable",
                    "OpenSSH needs a named sandbox user; use the tools template",
                )
            })?
            .name
    };
    if nix::unistd::getuid().is_root()
        || !user
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(state::failure(
            "unsupported",
            "OpenSSH requires a named non-root sandbox user",
        ));
    }
    let client = key()?;
    let host = key()?;
    let public_key = client
        .public_key()
        .to_openssh()
        .map_err(|_| state::failure("key_generation", "Cannot format SSH public key"))?;
    let host_key = host
        .public_key()
        .to_openssh()
        .map_err(|_| state::failure("key_generation", "Cannot format SSH host key"))?;
    let directory = tempfile::Builder::new()
        .prefix("ssh-")
        .tempdir_in(state.directory.path())?;
    let files = crate::paths::DataDir::open(directory.path())?;
    let host_private = host
        .to_openssh(LineEnding::LF)
        .map_err(|_| state::failure("key_generation", "Cannot format SSH host key"))?;
    files.write_atomic("host_key", host_private.as_bytes(), false)?;
    let held = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await?;
    let port = held.local_addr()?.port();
    let id = uuid::Uuid::new_v4().to_string();
    let native_root = native
        .map(|tools| {
            directory
                .path()
                .strip_prefix(&tools.policy.scratch)
                .map(|relative| {
                    std::path::Path::new(crate::process_tool_policy::SSH_AUTH_DIRECTORY)
                        .join(relative)
                })
                .map_err(|_| {
                    state::failure(
                        "unsupported",
                        "Native SSH directory escapes private scratch",
                    )
                })
        })
        .transpose()?;
    let authorized_path = if native.is_some() {
        "authorized_keys".into()
    } else {
        format!(".hermitbox-agent/ssh/{id}.pub")
    };
    let config_root = native_root.as_deref().unwrap_or(directory.path());
    let full_authorized = if native.is_some() {
        config_root.join(&authorized_path)
    } else {
        agent.processes.data.join(&authorized_path)
    }
    .to_string_lossy()
    .into_owned();
    if full_authorized.contains(['\n', '\r']) {
        return Err(state::failure(
            "unsupported",
            "SSH data path contains a line separator",
        ));
    }
    let quoted_authorized = full_authorized.replace('\\', "\\\\").replace('"', "\\\"");
    let private_path = config_root.to_string_lossy();
    if private_path.contains(['\n', '\r']) {
        return Err(state::failure(
            "unsupported",
            "SSH temporary path contains a line separator",
        ));
    }
    let quoted_private = private_path.replace('\\', "\\\\").replace('"', "\\\"");
    let kex = if native.is_some() {
        BUNDLED_PQ_KEX.to_owned()
    } else {
        files.write_atomic(
            "probe.config",
            format!("HostKey \"{quoted_private}/host_key\"\n").as_bytes(),
            false,
        )?;
        let selected = probe_sshd_kex(
            Path::new("/usr/sbin/sshd"),
            &directory.path().join("probe.config"),
        )
        .await?;
        let _ = files.delete("probe.config");
        selected
    };
    let mut config = server_config(port, &user, &quoted_private, &quoted_authorized, &kex);
    if native.is_some() {
        let executable = std::env::current_exe()?.to_string_lossy().into_owned();
        if executable.contains(['\n', '\r']) {
            return Err(state::failure(
                "unsupported",
                "SSH executable path contains a line separator",
            ));
        }
        config.push_str(&format!(
            "SetEnv HERMITBOX_SSH_EXECUTABLE=\"{}\"\n",
            executable.replace('\\', "\\\\").replace('"', "\\\"")
        ));
    }
    files.write_atomic("config", config.as_bytes(), false)?;
    // OpenSSH reads authorized_keys for every authentication, including after a pause.
    let time = chrono::DateTime::<chrono::Utc>::from_timestamp(expires, 0)
        .expect("bounded expiry")
        .format("%Y%m%d%H%M%SZ");
    let authorized = crate::paths::DataDir::open(if native.is_some() {
        directory.path()
    } else {
        &agent.processes.data
    })?;
    let mut pending = PendingAuthorization {
        data: Some(authorized),
        path: authorized_path.clone(),
    };
    pending.data.as_ref().expect("pending key").write_atomic(
        &authorized_path,
        format!("expiry-time=\"{time}\",no-agent-forwarding,no-port-forwarding,no-X11-forwarding {public_key}\n")
            .as_bytes(),
        false,
    )?;
    let process = if let Some(tools) = native {
        let launch = crate::process_tools::ssh::Launch {
            directory: directory.path().into(),
            address: format!("hermitbox-ssh-{}", uuid::Uuid::new_v4()),
        };
        Service::Native(tools.ssh(launch, held).await?)
    } else {
        drop(held);
        let process = command::start(
            agent,
            vec![
                "/usr/sbin/sshd".into(),
                "-D".into(),
                "-e".into(),
                "-f".into(),
                directory
                    .path()
                    .join("config")
                    .to_string_lossy()
                    .into_owned(),
            ],
            BTreeMap::new(),
            None,
            false,
        )?;
        let mut starting = command::Starting(Some(process.clone()));
        tokio::select! {
            result = state::ready(agent, port) => result?,
            _ = process.wait() => return Err(state::failure("tool_died", "OpenSSH exited before readiness")),
        }
        starting.0 = None;
        Service::Container(process)
    };
    let slot = match agent.ports.expose_ssh(port, &id, claims.max_ports).await {
        Ok(slot) => slot,
        Err(error) => {
            process.stop().await;
            return Err(error.into());
        }
    };
    let authorized = pending.data.take().expect("pending authorization");
    let session = Arc::new(SshSession {
        id: id.clone(),
        process,
        ports: agent.ports.clone(),
        directory,
        port,
        slot,
        user,
        host_key,
        public_key,
        expires: AtomicI64::new(expires),
        authorized,
        authorized_path,
    });
    let weak = Arc::downgrade(&session);
    tokio::spawn(async move {
        loop {
            let Some(session) = weak.upgrade() else {
                return;
            };
            let remaining = session.expires.load(Ordering::Acquire) - crate::telemetry::now();
            if remaining <= 0 || !session.process.running() {
                let _ = session.stop().await;
                return;
            }
            drop(session);
            tokio::time::sleep(std::time::Duration::from_secs((remaining as u64).min(1))).await;
        }
    });
    let view = session.view();
    sessions.insert(id, session);
    let encoded = client
        .to_openssh(LineEnding::LF)
        .map_err(|_| state::failure("key_generation", "Cannot format SSH client key"))?;
    Ok(SshCreated {
        view,
        key: encoded.to_string(),
    })
}
pub(crate) async fn view(agent: &Agent, id: &str) -> Result<SshView, Failure> {
    let state = state::get(agent)?;
    let sessions = state.ssh.lock().await;
    let session = sessions
        .get(id)
        .and_then(|s| s.downcast_ref::<SshSession>())
        .ok_or_else(|| state::failure("not_found", "SSH lease is unavailable"))?;
    if session.expires.load(Ordering::Acquire) <= crate::telemetry::now()
        || !session.process.running()
    {
        return Err(state::failure("expired", "SSH lease expired"));
    }
    Ok(session.view())
}
pub(crate) async fn expire(agent: &Agent, id: &str, expires: i64) -> Result<SshView, Failure> {
    let state = state::get(agent)?;
    let sessions = state.ssh.lock().await;
    let session = sessions
        .get(id)
        .and_then(|s| s.downcast_ref::<SshSession>())
        .ok_or_else(|| state::failure("not_found", "SSH lease is unavailable"))?;
    if expires > session.expires.load(Ordering::Acquire) || expires <= crate::telemetry::now() {
        return Err(state::failure(
            "invalid_request",
            "SSH expiry can only be shortened into the future",
        ));
    }
    session.authorize(expires)?;
    session.expires.store(expires, Ordering::Release);
    Ok(session.view())
}
pub(crate) async fn revoke(agent: &Agent, id: &str) -> Result<(), Failure> {
    let state = state::get(agent)?;
    let session = state
        .ssh
        .lock()
        .await
        .remove(id)
        .map(|s| s.downcast::<SshSession>().expect("SSH state"));
    if let Some(session) = session {
        session.stop().await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn key_generates_ecdsa_p384_not_ed25519() {
        let generated = key().map_err(|f| f.2).expect("generate SSH P-384 key");
        let public = generated.public_key().to_openssh().unwrap();
        assert!(
            public.starts_with("ecdsa-sha2-nistp384 "),
            "unexpected SSH key type: {public}"
        );
        assert!(!public.starts_with("ssh-ed25519 "));
        assert!(!public.starts_with("ecdsa-sha2-nistp256 "));
    }

    #[test]
    fn server_config_enforces_pq_kex_p384_and_no_compression() {
        let config = server_config(2222, "hermitbox", "/run/ssh", "/data/keys", BUNDLED_PQ_KEX);
        let lines = |key: &str| -> Vec<&str> {
            config
                .lines()
                .filter(|line| line.split_whitespace().next() == Some(key))
                .collect()
        };
        assert_eq!(lines("Compression"), ["Compression no"]);
        assert_eq!(
            lines("KexAlgorithms"),
            [format!("KexAlgorithms {BUNDLED_PQ_KEX}")]
        );
        assert_eq!(
            lines("HostKeyAlgorithms"),
            ["HostKeyAlgorithms ecdsa-sha2-nistp384"]
        );
        assert_eq!(
            lines("PubkeyAcceptedAlgorithms"),
            ["PubkeyAcceptedAlgorithms ecdsa-sha2-nistp384"]
        );
    }

    #[test]
    fn select_pq_kex_prefers_mlkem_and_refuses_classical_only() {
        let modern = select_pq_kex(
            "kexalgorithms mlkem768x25519-sha256,sntrup761x25519-sha512,sntrup761x25519-sha512@openssh.com,curve25519-sha256\n",
        )
        .map_err(|f| f.2)
        .unwrap();
        assert_eq!(
            modern,
            "mlkem768x25519-sha256,sntrup761x25519-sha512,sntrup761x25519-sha512@openssh.com"
        );
        let bookworm =
            select_pq_kex("kexalgorithms sntrup761x25519-sha512@openssh.com,curve25519-sha256\n")
                .map_err(|f| f.2)
                .unwrap();
        assert_eq!(bookworm, "sntrup761x25519-sha512@openssh.com");
        assert!(select_pq_kex("kexalgorithms curve25519-sha256,ecdh-sha2-nistp256\n").is_err());
    }

    #[tokio::test]
    async fn sshd_accepts_pq_p384_and_refuses_classical_kex_and_ed25519_key() {
        let sshd = Path::new("/usr/sbin/sshd");
        if !sshd.exists() || nix::unistd::getuid().is_root() {
            return;
        }
        let user = nix::unistd::User::from_uid(nix::unistd::getuid())
            .unwrap()
            .unwrap()
            .name;
        let target_dir = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .join("target");
        std::fs::create_dir_all(&target_dir).unwrap();
        let dir = tempfile::Builder::new()
            .prefix("sshd-pq-test-")
            .tempdir_in(&target_dir)
            .unwrap();
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
        let host = key().map_err(|f| f.2).unwrap();
        let client = key().map_err(|f| f.2).unwrap();
        let host_path = dir.path().join("host_key");
        let client_path = dir.path().join("client_key");
        let auth_path = dir.path().join("authorized_keys");
        let known_path = dir.path().join("known_hosts");
        let probe_path = dir.path().join("probe.config");
        let cfg_path = dir.path().join("config");

        std::fs::write(
            &host_path,
            host.to_openssh(LineEnding::LF).unwrap().as_bytes(),
        )
        .unwrap();
        std::fs::set_permissions(&host_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        std::fs::write(
            &client_path,
            client.to_openssh(LineEnding::LF).unwrap().as_bytes(),
        )
        .unwrap();
        std::fs::set_permissions(&client_path, std::fs::Permissions::from_mode(0o600)).unwrap();

        // Generate a classical Ed25519 client key and put BOTH keys in authorized_keys so only
        // sshd's PubkeyAcceptedAlgorithms ecdsa-sha2-nistp384 policy can refuse it.
        let ed_path = dir.path().join("ed_key");
        let generated = std::process::Command::new("ssh-keygen")
            .args(["-q", "-t", "ed25519", "-N", "", "-f"])
            .arg(&ed_path)
            .status()
            .unwrap();
        assert!(generated.success());
        let ed_pub = std::fs::read_to_string(dir.path().join("ed_key.pub")).unwrap();
        let client_pub = client.public_key().to_openssh().unwrap();
        std::fs::write(&auth_path, format!("{client_pub}\n{ed_pub}")).unwrap();
        std::fs::set_permissions(&auth_path, std::fs::Permissions::from_mode(0o600)).unwrap();

        std::fs::write(
            &probe_path,
            format!("HostKey \"{}\"\n", host_path.display()),
        )
        .unwrap();
        let kex = probe_sshd_kex(sshd, &probe_path)
            .await
            .map_err(|f| f.2)
            .unwrap();
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let cfg = server_config(
            port,
            &user,
            &dir.path().to_string_lossy(),
            &auth_path.to_string_lossy(),
            &kex,
        );
        std::fs::write(&cfg_path, &cfg).unwrap();
        std::fs::write(
            &known_path,
            format!(
                "[127.0.0.1]:{port} {}\n",
                host.public_key().to_openssh().unwrap()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&known_path, std::fs::Permissions::from_mode(0o600)).unwrap();

        let mut daemon = tokio::process::Command::new(sshd)
            .args(["-D", "-e", "-f"])
            .arg(&cfg_path)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();

        for _ in 0..50 {
            if tokio::net::TcpStream::connect(("127.0.0.1", port))
                .await
                .is_ok()
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }

        let run_ssh = |kex_opt: &str, key_file: &Path, pubkey_alg: &str| {
            std::process::Command::new("ssh")
                .args([
                    "-F",
                    "/dev/null",
                    "-p",
                    &port.to_string(),
                    "-o",
                    "BatchMode=yes",
                    "-o",
                    "IdentitiesOnly=yes",
                    "-o",
                    "StrictHostKeyChecking=yes",
                    "-o",
                    "GlobalKnownHostsFile=/dev/null",
                    "-o",
                    &format!("UserKnownHostsFile={}", known_path.display()),
                    "-o",
                    &format!("KexAlgorithms={kex_opt}"),
                    "-o",
                    &format!("HostKeyAlgorithms={SSH_KEY_TYPE}"),
                    "-o",
                    &format!("PubkeyAcceptedAlgorithms={pubkey_alg}"),
                    "-i",
                ])
                .arg(key_file)
                .arg(format!("{user}@127.0.0.1"))
                .arg("printf pq-ssh-ok")
                .output()
                .unwrap()
        };

        let ok = run_ssh(&kex, &client_path, SSH_KEY_TYPE);
        if !ok.status.success() {
            let _ = daemon.kill().await;
            let daemon_out = daemon.wait_with_output().await.unwrap();
            let check_pub = std::process::Command::new("ssh-keygen")
                .args(["-y", "-f"])
                .arg(&client_path)
                .output()
                .unwrap();
            panic!(
                "PQ KEX + P-384 failed:\nssh stderr: {}\nsshd stderr: {}\nssh-keygen -y: {} (err: {})\nexpected pub: {}",
                String::from_utf8_lossy(&ok.stderr),
                String::from_utf8_lossy(&daemon_out.stderr),
                String::from_utf8_lossy(&check_pub.stdout),
                String::from_utf8_lossy(&check_pub.stderr),
                client_pub,
            );
        }
        assert_eq!(String::from_utf8_lossy(&ok.stdout), "pq-ssh-ok");

        for classical_kex in ["curve25519-sha256", "ecdh-sha2-nistp256"] {
            let refused = run_ssh(classical_kex, &client_path, SSH_KEY_TYPE);
            assert!(
                !refused.status.success(),
                "classical KEX {classical_kex} must be refused"
            );
        }

        let refused_ed = run_ssh(&kex, &ed_path, "ssh-ed25519");
        assert!(
            !refused_ed.status.success(),
            "ssh-ed25519 client key must be refused"
        );

        let _ = daemon.kill().await;
    }
}
