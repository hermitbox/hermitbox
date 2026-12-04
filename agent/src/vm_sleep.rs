// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only
//! Memory sleep's guest half: a boot-scoped signed request asks trusted init to flush its disk
//! and hold a connection to the host; the monitor's vsock reset on restore ends that connection,
//! and init then asks the host for a signed resume: the time to step its clock to and host
//! entropy for its pool. A sleep that took no snapshot ends with the host's signed recovery
//! instead, for that boot and that sleep; with neither, the workload stays frozen. A workload
//! token, the serial log or another boot cannot ask for or answer any of them.
//! The host's pause, snapshot and restore are not here (`src/runtime/vm/instance/memory.rs`).
use crate::{
    auth::{self, SigningKey},
    process_observation::nonce_valid,
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use std::{io, time::Duration};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio_vsock::{VMADDR_CID_HOST, VsockAddr, VsockListener, VsockStream};

/// The sleep and resume exchange this init answers, as its bootstrap capabilities announce: 1 for
/// sleep and wake, 2 once a resume can also hand a fork with memory its own identity, 3 once it
/// can also hand the guest the ports of the host gateways its wake listens on, 4 once init also
/// clears restored connection tracking before it thaws the workload onto those gateways, 5 once
/// it thaws only after a verified resume or a verified recovery of the sleep it held.
pub const VERSION: u16 = 5;
/// The first version that sleeps and wakes.
pub const SLEEP_VERSION: u16 = 1;
/// The first version whose resume carries a fork's identity.
pub const FORK_VERSION: u16 = 2;
/// The first version whose resume carries the woken guest's gateway ports.
pub const GATEWAY_VERSION: u16 = 3;
/// The first version that clears connections still translated to a previous wake's gateways.
pub const CONNECTION_VERSION: u16 = 4;
/// The first version that never thaws a held workload without a verified answer: an older init
/// thaws a restored copy whose resume failed, so a host sleeps and restores only from this one.
pub const RECOVER_VERSION: u16 = 5;
/// Trusted init's sleep listener, beside the shutdown listener's port.
pub const PORT: u32 = 11831;
/// The host listener init dials once its disk is flushed; the host holds it while it snapshots.
pub const HOLD_PORT: u32 = 11832;
/// The host listener a restored guest dials for its signed resume.
pub const RESUME_PORT: u32 = 11833;
const REQUEST_CONTEXT: &str = "hermitbox VM sleep request v1";
const RESUME_CONTEXT: &str = "hermitbox VM resume v1";
const RECOVER_CONTEXT: &str = "hermitbox VM recover v1";
const MAX_BYTES: u64 = 16 * 1024;
/// Host entropy a resume carries, written into the guest's input pool.
pub const SEED_BYTES: usize = 64;
/// What init writes to the serial console once its resume hook has run.
pub const RESUMED_MARKER: &str = "HERMITBOX_VM_RESUMED";
/// How long a woken init waits for the host's resume or recovery before staying frozen.
const RESUME_WAIT: Duration = Duration::from_secs(5);
/// How often a held guest looks for its connection's reset: a woken guest notices within this.
const HOLD_CHECK: Duration = Duration::from_millis(50);

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub nonce: String,
    pub sandbox: String,
    pub epoch: u64,
    /// This sleep's own name, which a recovery after it must name; absent from an older host.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sleep: Option<String>,
    pub signature: String,
}

/// What the guest of a sleep that took no snapshot is told on the resume channel: it is still the
/// original, in the host's memory, and goes on. It names the boot and the sleep it ends.
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Recover {
    pub nonce: String,
    pub sandbox: String,
    pub epoch: u64,
    pub sleep: String,
    pub signature: String,
}

/// What a restored guest is told: the host's wall clock when it answered, and fresh entropy.
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Resume {
    pub nonce: String,
    pub sandbox: String,
    pub epoch: u64,
    /// Nanoseconds since the Unix epoch, as a decimal string so no JSON number rounds it.
    pub now_nanos: String,
    pub seed: String,
    /// A fork's own identity, taken in place of its source's; absent for a sleep's own wake.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity: Option<Identity>,
    /// The host gateways this wake listens on, which the guest's redirects then target; absent
    /// for a guest without a network.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gateways: Option<Gateways>,
    pub signature: String,
}

/// The host ports of a woken guest's HTTP, TLS and DNS gateways. Each wake listens anew, so they
/// are rarely the ports the guest's memory still names.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Gateways {
    pub http: u16,
    pub tls: u16,
    pub dns: u16,
}

impl Gateways {
    fn valid(&self) -> bool {
        let ports = [self.http, self.tls, self.dns];
        !ports.contains(&0) && ports[0] != ports[1] && ports[1] != ports[2] && ports[0] != ports[2]
    }
}

/// A fork with memory's identity: its sandbox, epoch and agent signing key (a secret, carried on
/// this private channel only, as the bootstrap carries the first one), a fresh boot nonce for its
/// own shutdown proofs, and its hostname.
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Identity {
    pub sandbox: String,
    pub epoch: u64,
    pub key: String,
    pub nonce: String,
    pub hostname: String,
}

impl Identity {
    fn valid(&self) -> bool {
        !self.sandbox.is_empty()
            && nonce_valid(&self.nonce)
            && !self.hostname.is_empty()
            && self.hostname.len() <= HOSTNAME_BYTES
            && self
                .hostname
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
            && SigningKey::from_encoded(&self.key).is_ok()
    }
}
// The kernel's __NEW_UTS_LEN (include/uapi/linux/utsname.h), which sethostname(2) enforces;
// libc's HOST_NAME_MAX says 255 on musl, which this init is built with.
const HOSTNAME_BYTES: usize = 64;

fn request_bytes(nonce: &str, sandbox: &str, epoch: u64, sleep: Option<&str>) -> Vec<u8> {
    // What version 1 signed stays as it was; a sleep's name is signed after the rest.
    match sleep {
        None => serde_json::to_vec(&(REQUEST_CONTEXT, nonce, sandbox, epoch)),
        Some(sleep) => serde_json::to_vec(&(REQUEST_CONTEXT, nonce, sandbox, epoch, sleep)),
    }
    .expect("fixed sleep request serializes")
}

fn recover_bytes(nonce: &str, sandbox: &str, epoch: u64, sleep: &str) -> Vec<u8> {
    serde_json::to_vec(&(RECOVER_CONTEXT, nonce, sandbox, epoch, sleep))
        .expect("fixed recovery serializes")
}

fn resume_bytes(resume: &Resume) -> Vec<u8> {
    let fields = (
        RESUME_CONTEXT,
        &resume.nonce,
        &resume.sandbox,
        resume.epoch,
        &resume.now_nanos,
        &resume.seed,
    );
    // What versions 1 and 2 signed stays as it was; gateways are signed after the rest.
    match (&resume.identity, &resume.gateways) {
        (None, None) => serde_json::to_vec(&fields),
        (Some(identity), None) => serde_json::to_vec(&(fields, identity)),
        (identity, Some(gateways)) => serde_json::to_vec(&(fields, identity, gateways)),
    }
    .expect("fixed resume serializes")
}

/// A sleep request for this boot, naming the sleep with `sleep` when the host gives it one.
pub fn request(
    key: &SigningKey,
    nonce: &str,
    sandbox: &str,
    epoch: u64,
    sleep: Option<&str>,
) -> Request {
    Request {
        nonce: nonce.into(),
        sandbox: sandbox.into(),
        epoch,
        sleep: sleep.map(Into::into),
        signature: key.sign_bytes(&request_bytes(nonce, sandbox, epoch, sleep)),
    }
}

pub fn verify(request: &Request, public_key: &str, nonce: &str, sandbox: &str, epoch: u64) -> bool {
    let sleep = request.sleep.as_deref();
    nonce_valid(nonce)
        && request.nonce == nonce
        && request.sandbox == sandbox
        && request.epoch == epoch
        && sleep.is_none_or(nonce_valid)
        && auth::verify_bytes(
            public_key,
            &request_bytes(nonce, sandbox, epoch, sleep),
            &request.signature,
        )
        .is_ok()
}

/// The recovery of the sleep named `sleep` of this boot, signed.
pub fn recover(key: &SigningKey, nonce: &str, sandbox: &str, epoch: u64, sleep: &str) -> Recover {
    Recover {
        nonce: nonce.into(),
        sandbox: sandbox.into(),
        epoch,
        sleep: sleep.into(),
        signature: key.sign_bytes(&recover_bytes(nonce, sandbox, epoch, sleep)),
    }
}

pub fn verify_recover(
    recover: &Recover,
    public_key: &str,
    nonce: &str,
    sandbox: &str,
    epoch: u64,
    sleep: &str,
) -> bool {
    nonce_valid(nonce)
        && nonce_valid(sleep)
        && recover.nonce == nonce
        && recover.sandbox == sandbox
        && recover.epoch == epoch
        && recover.sleep == sleep
        && auth::verify_bytes(
            public_key,
            &recover_bytes(nonce, sandbox, epoch, sleep),
            &recover.signature,
        )
        .is_ok()
}

/// A resume for this boot, signed, at `now_nanos` with `seed`'s bytes.
pub fn resume(
    key: &SigningKey,
    nonce: &str,
    sandbox: &str,
    epoch: u64,
    now_nanos: i128,
    seed: &[u8],
) -> Resume {
    fork(
        key,
        nonce,
        sandbox,
        epoch,
        now_nanos,
        seed,
        Handed::default(),
    )
}

/// What a resume hands the guest beside the time and the seed.
#[derive(Clone, Default)]
pub struct Handed {
    /// A fork's own identity.
    pub identity: Option<Identity>,
    /// The ports of the gateways the wake listens on, for a guest with a network.
    pub gateways: Option<Gateways>,
}

/// A resume signed by the guest's current identity that hands it `handed` too.
pub fn fork(
    key: &SigningKey,
    nonce: &str,
    sandbox: &str,
    epoch: u64,
    now_nanos: i128,
    seed: &[u8],
    handed: Handed,
) -> Resume {
    let mut resume = Resume {
        nonce: nonce.into(),
        sandbox: sandbox.into(),
        epoch,
        now_nanos: now_nanos.to_string(),
        seed: URL_SAFE_NO_PAD.encode(seed),
        identity: handed.identity,
        gateways: handed.gateways,
        signature: String::new(),
    };
    resume.signature = key.sign_bytes(&resume_bytes(&resume));
    resume
}

pub fn verify_resume(
    resume: &Resume,
    public_key: &str,
    nonce: &str,
    sandbox: &str,
    epoch: u64,
) -> bool {
    nonce_valid(nonce)
        && resume.nonce == nonce
        && resume.sandbox == sandbox
        && resume.epoch == epoch
        && resume
            .now_nanos
            .parse::<i128>()
            .is_ok_and(|nanos| nanos > 0)
        && URL_SAFE_NO_PAD
            .decode(&resume.seed)
            .is_ok_and(|seed| seed.len() == SEED_BYTES)
        && resume.identity.as_ref().is_none_or(Identity::valid)
        && resume.gateways.as_ref().is_none_or(Gateways::valid)
        && auth::verify_bytes(public_key, &resume_bytes(resume), &resume.signature).is_ok()
}

/// The boot this init serves, which every request and resume must name.
pub(crate) struct Boot<'a> {
    pub(crate) public_key: &'a str,
    pub(crate) nonce: &'a str,
    pub(crate) sandbox: &'a str,
    pub(crate) epoch: u64,
}

/// An accepted, verified sleep request whose acknowledgement init sends once its disk is flushed.
pub(crate) struct Pending {
    socket: VsockStream,
    sleep: Option<String>,
}

impl Pending {
    /// The name the host gave this sleep, which only its recovery names.
    pub(crate) fn sleep(&self) -> Option<String> {
        self.sleep.clone()
    }

    pub(crate) async fn acknowledge(mut self) {
        // A lost acknowledgement leaves the host to give up; the held connection still ends.
        let _ = self.socket.write_all(b"true\n").await;
        let _ = AsyncWriteExt::shutdown(&mut self.socket).await;
    }
}

/// Init's held connection to the host; its end, at restore or when the host gives up, wakes init.
pub(crate) struct Held {
    stream: VsockStream,
    sleep: Option<String>,
}

/// How a held connection ended: the host closed it, or the monitor reset every vsock connection,
/// as a snapshot does (Firecracker queues the transport reset as it saves the devices' state).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum End {
    Closed,
    Reset,
}

impl Held {
    /// Dials the host's hold listener. Its peer is the host, as every vsock peer of a guest is.
    pub(crate) async fn dial(sleep: Option<String>) -> io::Result<Self> {
        let stream = tokio::time::timeout(
            RESUME_WAIT,
            VsockStream::connect(VsockAddr::new(VMADDR_CID_HOST, HOLD_PORT)),
        )
        .await
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "VM sleep hold was not accepted"))??;
        Ok(Self { stream, sleep })
    }

    /// The name of the sleep this hold served.
    pub(crate) fn into_sleep(self) -> Option<String> {
        self.sleep
    }
    /// Returns when the connection ends, whichever way: the host never sends on it. A restore's
    /// vsock transport reset leaves the socket with only an error (ECONNRESET), which epoll
    /// reports as EPOLLERR without EPOLLIN or EPOLLHUP (af_vsock's `vsock_poll`), and tokio
    /// wakes no reader on an error alone; so the error is also looked for on a short timer.
    pub(crate) async fn ended(&mut self) -> End {
        let mut byte = [0u8; 1];
        loop {
            tokio::select! {
                read = self.stream.read(&mut byte) => match read {
                    Ok(0) => return End::Closed,
                    Err(_) => return End::Reset,
                    Ok(_) => (),
                },
                () = tokio::time::sleep(HOLD_CHECK) => {
                    if !matches!(rustix::net::sockopt::socket_error(&self.stream), Ok(Ok(()))) {
                        return End::Reset;
                    }
                }
            }
        }
    }
}

pub(crate) struct Listener(VsockListener);

impl Listener {
    pub(crate) fn bind(cid: u32) -> io::Result<Self> {
        if rustix::process::getpid() != rustix::process::Pid::INIT
            || !crate::vm_boot::guest_cid(cid)
        {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "VM sleep listener requires trusted init",
            ));
        }
        VsockListener::bind(VsockAddr::new(cid, PORT)).map(Self)
    }

    /// The next verified request from the host; anything else is dropped unanswered.
    pub(crate) async fn receive(&self, boot: &Boot<'_>) -> io::Result<Pending> {
        loop {
            let (mut socket, address) = self.0.accept().await?;
            if address.cid() != VMADDR_CID_HOST {
                continue;
            }
            let received =
                tokio::time::timeout(Duration::from_secs(3), read_line(&mut socket)).await;
            if let Ok(Ok(Some(bytes))) = received
                && let Ok(request) = serde_json::from_slice::<Request>(&bytes)
                && verify(
                    &request,
                    boot.public_key,
                    boot.nonce,
                    boot.sandbox,
                    boot.epoch,
                )
            {
                return Ok(Pending {
                    socket,
                    sleep: request.sleep,
                });
            }
        }
    }
}

async fn read_line(socket: &mut (impl AsyncRead + Unpin)) -> io::Result<Option<Vec<u8>>> {
    let mut bytes = Vec::new();
    let mut reader = tokio::io::BufReader::new(socket.take(MAX_BYTES + 1));
    reader.read_until(b'\n', &mut bytes).await?;
    Ok((bytes.len() as u64 <= MAX_BYTES && bytes.last() == Some(&b'\n')).then_some(bytes))
}

/// A verified resume, whose acknowledgement init sends once it has applied it.
pub(crate) struct Resumed {
    pub(crate) resume: Resume,
    socket: VsockStream,
}

impl Resumed {
    pub(crate) async fn acknowledge(mut self) {
        acknowledge(&mut self.socket).await;
    }
}

/// A verified recovery, whose acknowledgement init sends before it lets the workload go on.
pub(crate) struct Recovered(VsockStream);

impl Recovered {
    pub(crate) async fn acknowledge(mut self) {
        acknowledge(&mut self.0).await;
    }
}

async fn acknowledge(socket: &mut VsockStream) {
    let _ = socket.write_all(b"true\n").await;
    let _ = AsyncWriteExt::shutdown(socket).await;
}

/// What the host told a guest whose hold ended, verified for its boot and sleep.
pub(crate) enum Disposition {
    /// A restored copy: its time, entropy and, for a fork, identity, to apply before it runs.
    Resume(Box<Resume>),
    /// The original, which no snapshot copied: it goes on where it was.
    Recover,
}

/// The disposition one line from the host's resume listener verifies as, if any. A recovery must
/// name the sleep the host named in its request; a sleep it named none of has no recovery.
pub(crate) fn disposition(
    bytes: &[u8],
    boot: &Boot<'_>,
    sleep: Option<&str>,
) -> Option<Disposition> {
    if let Ok(resume) = serde_json::from_slice::<Resume>(bytes) {
        return verify_resume(
            &resume,
            boot.public_key,
            boot.nonce,
            boot.sandbox,
            boot.epoch,
        )
        .then(|| Disposition::Resume(Box::new(resume)));
    }
    let recover = serde_json::from_slice::<Recover>(bytes).ok()?;
    verify_recover(
        &recover,
        boot.public_key,
        boot.nonce,
        boot.sandbox,
        boot.epoch,
        sleep?,
    )
    .then_some(Disposition::Recover)
}

/// What a guest whose hold ended may do: apply a resume, or go on as the original.
pub(crate) enum Answered {
    Resumed(Box<Resumed>),
    Recovered(Recovered),
}

/// After the held connection ended: the host's signed resume for a restored copy, or its signed
/// recovery when the sleep took no snapshot. None for anything else, and the workload stays
/// frozen: the host then retires this guest, and a wake boots the disk.
pub(crate) async fn answered(boot: &Boot<'_>, sleep: Option<&str>) -> Option<Answered> {
    let exchange = async {
        let mut socket = VsockStream::connect(VsockAddr::new(VMADDR_CID_HOST, RESUME_PORT)).await?;
        let answer = read_line(&mut socket)
            .await?
            .and_then(|bytes| disposition(&bytes, boot, sleep));
        Ok::<_, io::Error>(answer.map(|answer| match answer {
            Disposition::Resume(resume) => Answered::Resumed(Box::new(Resumed {
                resume: *resume,
                socket,
            })),
            Disposition::Recover => Answered::Recovered(Recovered(socket)),
        }))
    };
    // Said on init's console, which the host keeps with the monitor's output.
    match tokio::time::timeout(RESUME_WAIT, exchange).await {
        Ok(Ok(Some(answered))) => Some(answered),
        Ok(Ok(None)) => {
            eprintln!("VM resume refused: it did not verify for this guest and this sleep");
            None
        }
        Ok(Err(problem)) => {
            eprintln!("VM resume failed: {problem}");
            None
        }
        Err(_) => {
            eprintln!("VM resume did not come in time");
            None
        }
    }
}

/// What init tells the agent of a fork's identity, one JSON line on the agent's stdin.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Handover {
    pub(crate) sandbox: String,
    pub(crate) epoch: u64,
    pub(crate) key: String,
}

/// In the agent: takes trusted init's identity handovers from stdin, which no process the agent
/// starts inherits (stdin becomes /dev/null), and answers as each from then on.
pub(crate) fn take_handovers(agent: std::sync::Arc<crate::context::Agent>) -> io::Result<()> {
    let control = rustix::io::fcntl_dupfd_cloexec(rustix::stdio::stdin(), 3)?;
    rustix::stdio::dup2_stdin(std::fs::File::open("/dev/null")?)?;
    // Only init's pipe is a handover channel; any other stdin carries none.
    let Ok(receiver) = tokio::net::unix::pipe::Receiver::from_owned_fd(control) else {
        return Ok(());
    };
    tokio::spawn(async move {
        let mut lines = tokio::io::BufReader::new(receiver.take(MAX_BYTES * 16)).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let Ok(handover) = serde_json::from_str::<Handover>(&line) else {
                continue;
            };
            let Ok(key) = SigningKey::from_encoded(&handover.key) else {
                continue;
            };
            agent.ports.rename(handover.sandbox.clone());
            let forked = crate::context::Forked {
                public_key: key.public_key(),
                key,
                sandbox: handover.sandbox,
                epoch: handover.epoch,
            };
            *agent
                .forked
                .write()
                .unwrap_or_else(std::sync::PoisonError::into_inner) =
                Some(std::sync::Arc::new(forked));
        }
    });
    Ok(())
}

/// Steps the wall clock to the host's and mixes the host's entropy into the guest's pool. The
/// monotonic clock goes on from the snapshot, as it does across any suspend.
pub(crate) fn apply(resume: &Resume) -> io::Result<()> {
    let nanos: i128 = resume
        .now_nanos
        .parse()
        .map_err(|_| io::Error::other("Invalid resume time"))?;
    const NANOS: i128 = 1_000_000_000;
    let now = rustix::time::Timespec {
        tv_sec: i64::try_from(nanos.div_euclid(NANOS))
            .map_err(|_| io::Error::other("Invalid resume time"))?,
        tv_nsec: i64::try_from(nanos.rem_euclid(NANOS))
            .map_err(|_| io::Error::other("Invalid resume time"))?,
    };
    rustix::time::clock_settime(rustix::time::ClockId::Realtime, now)?;
    let seed = URL_SAFE_NO_PAD
        .decode(&resume.seed)
        .map_err(|_| io::Error::other("Invalid resume seed"))?;
    // random(4): writing to /dev/urandom mixes the bytes into the input pool.
    std::fs::write("/dev/urandom", seed)?;
    reseed()
}

/// Has the kernel rekey its random generator from its pool, which now holds the host's entropy,
/// so each fork of one memory draws bytes of its own at once. Writing to the pool alone doesn't
/// rekey it, and the pinned guest kernel has no VM generation ID driver, which would on restore.
#[cfg(target_arch = "x86_64")]
#[expect(
    unsafe_code,
    reason = "random(4)'s RNDRESEEDCRNG request has no safe wrapper in libc, rustix or nix"
)]
fn reseed() -> io::Result<()> {
    use std::os::fd::AsRawFd;
    let random = std::fs::File::open("/dev/urandom")?;
    // SAFETY: RNDRESEEDCRNG takes no argument, and the descriptor stays open for the whole call.
    let answer = unsafe {
        libc::ioctl(
            random.as_raw_fd(),
            linux_raw_sys::ioctl::RNDRESEEDCRNG as libc::Ioctl,
        )
    };
    if answer < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// The VM tier is x86-64 only; no other guest takes a resume.
#[cfg(not(target_arch = "x86_64"))]
fn reseed() -> io::Result<()> {
    Err(io::Error::other("VM resume is x86-64 only"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn nonce() -> String {
        let random = ring::rand::SystemRandom::new();
        URL_SAFE_NO_PAD.encode(ring::rand::generate::<[u8; 32]>(&random).unwrap().expose())
    }

    #[test]
    fn a_sleep_request_names_its_boot_and_cannot_be_reused() {
        let (key, _) = SigningKey::generate().unwrap();
        let (nonce, next) = (nonce(), nonce());
        let message = request(&key, &nonce, "one", 3, None);
        assert!(verify(&message, &key.public_key(), &nonce, "one", 3));
        assert!(!verify(&message, &key.public_key(), &next, "one", 3));
        assert!(!verify(&message, &key.public_key(), &nonce, "other", 3));
        assert!(!verify(&message, &key.public_key(), &nonce, "one", 4));
        let (other, _) = SigningKey::generate().unwrap();
        assert!(!verify(&message, &other.public_key(), &nonce, "one", 3));
        // A shutdown request for the same boot is not a sleep request.
        let shutdown = crate::vm_shutdown::request(&key, &nonce, "one", 3);
        let forged = Request {
            signature: shutdown.signature,
            ..message
        };
        assert!(!verify(&forged, &key.public_key(), &nonce, "one", 3));
    }

    #[test]
    fn a_resume_is_signed_whole() {
        let (key, _) = SigningKey::generate().unwrap();
        let nonce = nonce();
        let seed = [7u8; SEED_BYTES];
        let message = resume(&key, &nonce, "one", 3, 1_800_000_000_123_456_789, &seed);
        assert!(verify_resume(&message, &key.public_key(), &nonce, "one", 3));
        let mut later = message.clone();
        later.now_nanos = "1900000000000000000".into();
        assert!(!verify_resume(&later, &key.public_key(), &nonce, "one", 3));
        let mut reseeded = message.clone();
        reseeded.seed = URL_SAFE_NO_PAD.encode([8u8; SEED_BYTES]);
        assert!(!verify_resume(
            &reseeded,
            &key.public_key(),
            &nonce,
            "one",
            3
        ));
        let short = resume(&key, &nonce, "one", 3, 1, &[1u8; 8]);
        assert!(
            !verify_resume(&short, &key.public_key(), &nonce, "one", 3),
            "a seed has its fixed size"
        );
        assert!(!verify_resume(
            &message,
            &key.public_key(),
            &nonce,
            "one",
            4
        ));
    }

    #[test]
    fn a_resume_signs_its_gateways_and_keeps_what_older_ones_signed() {
        let (key, _) = SigningKey::generate().unwrap();
        let nonce = nonce();
        let seed = [7u8; SEED_BYTES];
        let gateways = Gateways {
            http: 41001,
            tls: 41002,
            dns: 41003,
        };
        let handed = Handed {
            identity: None,
            gateways: Some(gateways),
        };
        let message = fork(
            &key,
            &nonce,
            "one",
            3,
            1_800_000_000_123_456_789,
            &seed,
            handed,
        );
        assert!(verify_resume(&message, &key.public_key(), &nonce, "one", 3));
        let mut moved = message.clone();
        moved.gateways = Some(Gateways {
            dns: 41004,
            ..gateways
        });
        assert!(
            !verify_resume(&moved, &key.public_key(), &nonce, "one", 3),
            "the ports are signed"
        );
        let mut dropped = message.clone();
        dropped.gateways = None;
        assert!(!verify_resume(
            &dropped,
            &key.public_key(),
            &nonce,
            "one",
            3
        ));
        let repeated = Handed {
            identity: None,
            gateways: Some(Gateways {
                tls: 41001,
                ..gateways
            }),
        };
        let repeated = fork(&key, &nonce, "one", 3, 1, &seed, repeated);
        assert!(
            !verify_resume(&repeated, &key.public_key(), &nonce, "one", 3),
            "three distinct ports"
        );
        // A resume without gateways is signed exactly as version 2 signed it.
        let plain = resume(&key, &nonce, "one", 3, 1, &seed);
        let fields = (
            RESUME_CONTEXT,
            &plain.nonce,
            &plain.sandbox,
            plain.epoch,
            &plain.now_nanos,
            &plain.seed,
        );
        assert!(
            auth::verify_bytes(
                &key.public_key(),
                &serde_json::to_vec(&fields).unwrap(),
                &plain.signature
            )
            .is_ok()
        );
        assert!(!serde_json::to_string(&plain).unwrap().contains("gateways"));
    }

    #[test]
    fn a_sleep_request_signs_the_sleep_it_names() {
        let (key, _) = SigningKey::generate().unwrap();
        let (nonce, sleep) = (nonce(), nonce());
        let named = request(&key, &nonce, "one", 3, Some(&sleep));
        assert!(verify(&named, &key.public_key(), &nonce, "one", 3));
        let renamed = Request {
            sleep: Some(self::nonce()),
            ..named.clone()
        };
        assert!(
            !verify(&renamed, &key.public_key(), &nonce, "one", 3),
            "the sleep's name is signed"
        );
        let unnamed = Request {
            sleep: None,
            ..named
        };
        assert!(!verify(&unnamed, &key.public_key(), &nonce, "one", 3));
        // A request that names no sleep is signed exactly as version 1 signed it.
        let plain = request(&key, &nonce, "one", 3, None);
        let fields = (REQUEST_CONTEXT, &nonce, "one", 3u64);
        assert!(
            auth::verify_bytes(
                &key.public_key(),
                &serde_json::to_vec(&fields).unwrap(),
                &plain.signature
            )
            .is_ok()
        );
        assert!(!serde_json::to_string(&plain).unwrap().contains("sleep"));
    }

    #[test]
    fn a_recovery_names_its_boot_and_its_sleep() {
        let (key, _) = SigningKey::generate().unwrap();
        let public = key.public_key();
        let (nonce, sleep, other) = (nonce(), nonce(), nonce());
        let message = recover(&key, &nonce, "one", 3, &sleep);
        assert!(verify_recover(&message, &public, &nonce, "one", 3, &sleep));
        assert!(
            !verify_recover(&message, &public, &nonce, "one", 3, &other),
            "another sleep's recovery"
        );
        assert!(
            !verify_recover(&message, &public, &other, "one", 3, &sleep),
            "another boot's recovery"
        );
        assert!(!verify_recover(&message, &public, &nonce, "two", 3, &sleep));
        assert!(!verify_recover(&message, &public, &nonce, "one", 4, &sleep));
        let (stranger, _) = SigningKey::generate().unwrap();
        assert!(!verify_recover(
            &message,
            &stranger.public_key(),
            &nonce,
            "one",
            3,
            &sleep
        ));
        // The sleep request for the same boot and sleep is not a recovery.
        let asked = request(&key, &nonce, "one", 3, Some(&sleep));
        let forged = Recover {
            signature: asked.signature,
            ..message
        };
        assert!(!verify_recover(&forged, &public, &nonce, "one", 3, &sleep));
    }

    #[test]
    fn a_held_guest_is_released_only_by_a_verified_answer_for_its_boot_and_sleep() {
        let (key, _) = SigningKey::generate().unwrap();
        let public = key.public_key();
        let (nonce, sleep, other) = (nonce(), nonce(), nonce());
        let boot = Boot {
            public_key: &public,
            nonce: &nonce,
            sandbox: "one",
            epoch: 3,
        };
        let resumed = resume(
            &key,
            &nonce,
            "one",
            3,
            1_800_000_000_123_456_789,
            &[7u8; SEED_BYTES],
        );
        assert!(matches!(
            disposition(&line(&resumed), &boot, Some(&sleep)),
            Some(Disposition::Resume(_))
        ));
        assert!(matches!(
            disposition(&line(&resumed), &boot, None),
            Some(Disposition::Resume(_))
        ));
        let recovered = recover(&key, &nonce, "one", 3, &sleep);
        assert!(matches!(
            disposition(&line(&recovered), &boot, Some(&sleep)),
            Some(Disposition::Recover)
        ));
        // Nothing else lets the workload run: no answer, another sleep's or boot's, another key's,
        // a resume whose signature doesn't hold, or a recovery for a sleep the host never named.
        assert!(disposition(b"", &boot, Some(&sleep)).is_none());
        assert!(disposition(b"true\n", &boot, Some(&sleep)).is_none());
        assert!(disposition(&line(&recovered), &boot, Some(&other)).is_none());
        assert!(disposition(&line(&recovered), &boot, None).is_none());
        let elsewhere = recover(&key, &other, "one", 3, &sleep);
        assert!(disposition(&line(&elsewhere), &boot, Some(&sleep)).is_none());
        let (stranger, _) = SigningKey::generate().unwrap();
        let forged = recover(&stranger, &nonce, "one", 3, &sleep);
        assert!(disposition(&line(&forged), &boot, Some(&sleep)).is_none());
        let mut later = resumed.clone();
        later.now_nanos = "1900000000000000000".into();
        assert!(disposition(&line(&later), &boot, Some(&sleep)).is_none());
        // A resume's signature never makes a recovery, nor a recovery's a resume.
        let swapped = Recover {
            signature: resumed.signature.clone(),
            ..recover(&key, &nonce, "one", 3, &sleep)
        };
        assert!(disposition(&line(&swapped), &boot, Some(&sleep)).is_none());
    }

    /// One JSON line, as the host's resume listener sends it.
    fn line(value: &impl Serialize) -> Vec<u8> {
        let mut bytes = serde_json::to_vec(value).unwrap();
        bytes.push(b'\n');
        bytes
    }

    #[tokio::test]
    async fn the_sleep_listener_refuses_an_ordinary_process() {
        assert!(Listener::bind(VMADDR_CID_HOST + 1).is_err());
    }
}
