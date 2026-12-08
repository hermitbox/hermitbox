// SPDX-License-Identifier: AGPL-3.0-only
//! Process tier restrictions are host supplied, applied before the agent starts workers, and
//! inherited by every command. Network-off restrictions are added in a fresh command launcher,
//! leaving the trusted supervisor's preallocated listener reachable.
//!
//! Parts (`process_policy/`):
//! - `filter.rs`: deny dangerous syscalls and namespace creation.
//! - `watchdog.rs`: resident-memory sampling outside the filesystem-restricted worker threads.
/// Default host virtual-address ceiling, shared with native-tool acceptance.
pub const DEFAULT_ADDRESS_SPACE_MB: u64 = 8 * 1024 * 1024;

mod filter;
mod watchdog;
use landlock::{
    ABI, Access, AccessFs, AccessNet, BitFlags, CompatLevel, Compatible, Ruleset, RulesetAttr,
    RulesetCreatedAttr, RulesetStatus, Scope, path_beneath_rules,
};
use rustix::process::{Resource, Rlimit, setrlimit};
use serde::{Deserialize, Serialize};
use std::{
    path::PathBuf,
    sync::atomic::{AtomicBool, Ordering},
};

/// Version of the process agent's restriction on reuse-port group selection programs.
pub const REUSE_PORT_FILTER_VERSION: u16 = 1;
pub const REUSE_PORT_FILTER_REQUIRED: &str = "Kernel network policy requires a process agent with the reuse-port filter; upgrade the installed agent";

pub const POLICY_ENV: &str = "HERMITBOX_PROCESS_POLICY";
pub const NETWORK_ENV: &str = "HERMITBOX_PROCESS_NETWORK_OFF";
static IPC_SCOPED: AtomicBool = AtomicBool::new(false);

/// An installed supervisor restriction, distinct from the disposable capability probe.
pub fn ipc_scoped() -> bool {
    IPC_SCOPED.load(Ordering::Acquire)
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Policy {
    pub data: PathBuf,
    pub memory_bytes: u64,
    pub address_space_bytes: u64,
    pub open_files: u64,
    pub processes: u64,
    pub cpu_seconds: u64,
    pub nice: i32,
    pub network_off: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tools: Option<crate::process_tool_policy::Policy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub require_ipc_scope: Option<bool>,
    /// Set by the node only for a supervisor it started in its own namespaces (PID 1 of its own
    /// PID namespace, with a private `/tmp` mount), where `/tmp` is this sandbox's alone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub private_tmp: Option<bool>,
}

/// A trusted tool worker and its supervisor must inherit the same private abstract-socket domain.
pub fn scope() -> Result<(), Box<dyn std::error::Error>> {
    if ipc_scoped() {
        return Ok(());
    }
    if !crate::process_capabilities::private_ipc_probe().supported() {
        return Err(
            "Native process tools require enforced Landlock abstract-socket isolation".into(),
        );
    }
    let status = Ruleset::default()
        .set_compatibility(CompatLevel::HardRequirement)
        .scope(Scope::AbstractUnixSocket)?
        .create()?
        .restrict_self()?;
    if status.ruleset != RulesetStatus::FullyEnforced {
        return Err(
            "Native process tools require enforced Landlock abstract-socket isolation".into(),
        );
    }
    IPC_SCOPED.store(true, Ordering::Release);
    Ok(())
}

/// The monitor uses an exact filesystem policy, then inherits the ordinary dangerous-syscall denials.
pub(crate) fn monitor() -> Result<(), Box<dyn std::error::Error>> {
    filter::apply(false)
}

pub fn enter(policy: &Policy) -> Result<(), Box<dyn std::error::Error>> {
    enter_variant(policy, false, false, false)
}

/// The fixed helper has already installed private user, mount, PID and proc namespaces.
pub fn browser(policy: &Policy) -> Result<(), Box<dyn std::error::Error>> {
    enter_variant(policy, true, false, true)
}

/// The fixed desktop helper has a private temporary mount and inherits its supervisor's IPC scope.
pub fn desktop(policy: &Policy) -> Result<(), Box<dyn std::error::Error>> {
    enter_variant(policy, false, true, true)
}

/// The closed desktop supervisor also launches sandboxed Chromium in its private proc/root.
pub fn desktop_browser(policy: &Policy) -> Result<(), Box<dyn std::error::Error>> {
    enter_variant(policy, true, true, true)
}

/// A closed tool child inherits its supervisor's scope and keeps every ordinary guest rule.
pub fn inherited(policy: &Policy) -> Result<(), Box<dyn std::error::Error>> {
    enter_variant(policy, false, false, true)
}

fn enter_variant(
    policy: &Policy,
    browser: bool,
    desktop: bool,
    inherited: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    if !crate::process_capabilities::probe().filesystem {
        return Err(crate::process_capabilities::FILESYSTEM_UNAVAILABLE.into());
    }
    watchdog::start(policy.memory_bytes)?;
    for (resource, value) in [
        (Resource::As, policy.address_space_bytes),
        (Resource::Nofile, policy.open_files),
        (Resource::Nproc, policy.processes),
        (Resource::Cpu, policy.cpu_seconds),
        (Resource::Core, 0),
    ] {
        setrlimit(
            resource,
            Rlimit {
                current: Some(value),
                maximum: Some(value),
            },
        )?;
    }
    rustix::process::setpriority_process(None, policy.nice)?;
    let variant = Variant {
        browser,
        desktop,
        inherited,
    };
    let scoped = inherited
        || browser
        || desktop
        || ipc_scoped()
        || crate::process_capabilities::private_ipc_probe().supported();
    if policy.require_ipc_scope == Some(true) && !scoped {
        return Err("This process requires enforced private IPC before guest execution".into());
    }
    let plan = rules(
        policy,
        variant,
        crate::process_capabilities::unix_socket_scope(),
    )?;
    let mut ruleset = Ruleset::default()
        .set_compatibility(CompatLevel::HardRequirement)
        .handle_access(plan.handled)?;
    if scoped && !inherited && !browser && !desktop && !ipc_scoped() {
        ruleset = ruleset.scope(Scope::AbstractUnixSocket)?;
    }
    let mut created = ruleset.create()?;
    for (path, access) in plan.grants {
        created = created.add_rules(path_beneath_rules([path], access))?;
    }
    let status = created.restrict_self()?;
    if status.ruleset != RulesetStatus::FullyEnforced {
        return Err("Landlock filesystem policy is unavailable".into());
    }
    if browser {
        filter::browser()?;
    } else if desktop {
        filter::desktop()?;
    } else {
        filter::apply(false)?;
    }
    IPC_SCOPED.store(scoped, Ordering::Release);
    Ok(())
}

/// Which of the agent's restricted processes a ruleset is for.
#[derive(Clone, Copy, Default)]
struct Variant {
    browser: bool,
    desktop: bool,
    inherited: bool,
}

/// The paths every process sandbox may read, where the host has them.
pub const READ: &[&str] = &[
    "/usr",
    "/bin",
    "/sbin",
    "/lib",
    "/lib64",
    "/etc/ssl/certs",
    "/etc/ld.so.cache",
    "/etc/passwd",
    "/etc/group",
    "/etc/resolv.conf",
    "/etc/nsswitch.conf",
    "/etc/mime.types",
    "/etc/debian_version",
    "/etc/hosts",
    "/etc/ssl/openssl.cnf",
    "/dev/urandom",
    "/dev/zero",
];

/// A variant's Landlock rules before they are installed: what the ruleset handles and what each
/// path grants. Built apart from installing them, so the rules for a kernel this host lacks are
/// tested anywhere.
struct Rules {
    handled: BitFlags<AccessFs>,
    grants: Vec<(PathBuf, BitFlags<AccessFs>)>,
}

/// The rules for `policy`. With `resolve_unix` (Landlock ABI 9), connect(2) to a pathname Unix
/// socket is handled too and granted only below the paths the sandbox may write, which are its
/// own: elsewhere the kernel refuses it, whatever the socket file's owner and mode allow.
fn rules(
    policy: &Policy,
    variant: Variant,
    resolve_unix: bool,
) -> Result<Rules, Box<dyn std::error::Error>> {
    let abi = ABI::V3;
    let unix = if resolve_unix {
        BitFlags::from(AccessFs::ResolveUnix)
    } else {
        BitFlags::EMPTY
    };
    let mut read: Vec<PathBuf> = READ
        .iter()
        .map(PathBuf::from)
        .filter(|p| p.exists())
        .collect();
    read.push(std::env::current_exe()?);
    read.push(PathBuf::from(format!("/proc/{}/task", std::process::id())));
    if let Some(tools) = &policy.tools
        && tools.unavailable.is_none()
    {
        read.push(tools.cache.clone());
    }
    if variant.inherited {
        read.push(PathBuf::from(
            crate::process_tool_policy::SSH_AUTH_DIRECTORY,
        ));
    }
    if variant.browser {
        read.extend([
            PathBuf::from("/proc"),
            PathBuf::from("/sys/devices/system/cpu"),
        ]);
    }
    let mut write = vec![
        policy.data.clone(),
        PathBuf::from("/dev/null"),
        PathBuf::from("/dev/pts"),
        PathBuf::from("/dev/ptmx"),
    ];
    if let Some(tools) = &policy.tools
        && tools.unavailable.is_none()
    {
        write.push(tools.scratch.clone());
    }
    if variant.browser {
        write.extend([PathBuf::from("/proc"), PathBuf::from("/dev/shm")]);
    }
    if variant.desktop {
        write.extend([PathBuf::from("/tmp"), PathBuf::from("/dev/shm")]);
    }
    if policy.private_tmp == Some(true) {
        // The supervisor is PID 1 only in a PID namespace of its own, which the node creates
        // together with the private /tmp mount; anywhere else /tmp may be shared, so refuse.
        if !variant.inherited && !variant.browser && !variant.desktop && std::process::id() != 1 {
            return Err("A private /tmp needs the supervisor's own namespaces".into());
        }
        write.push(PathBuf::from("/tmp"));
    }
    let mut grants: Vec<(PathBuf, BitFlags<AccessFs>)> = read
        .into_iter()
        .map(|path| (path, AccessFs::from_read(abi)))
        .chain(
            write
                .into_iter()
                .map(|path| (path, AccessFs::from_all(abi) | unix)),
        )
        .collect();
    if variant.inherited && resolve_unix {
        // The SSH worker's own server socket, in the private /tmp its helper mounted for it.
        grants.push((
            PathBuf::from(crate::process_tool_policy::SSH_PRIVATE_DIRECTORY),
            unix,
        ));
    }
    Ok(Rules {
        handled: AccessFs::from_all(abi) | unix,
        grants,
    })
}

pub fn network_off() -> Result<(), Box<dyn std::error::Error>> {
    // Landlock network filtering covers TCP; seccomp also denies datagram/Unix egress.
    let status = Ruleset::default()
        .handle_access(AccessNet::ConnectTcp)?
        .create()?
        .restrict_self()?;
    let _landlock = status.ruleset == RulesetStatus::FullyEnforced;
    filter::apply(true)?;
    Ok(())
}

pub fn child(supervisor: u32, network: bool) -> Result<(), Box<dyn std::error::Error>> {
    if rustix::process::getpgrp().as_raw_nonzero().get() as u32 == supervisor {
        return Err("Guest must have a separate process group".into());
    }
    filter::child(supervisor)?;
    if network {
        network_off()?;
    }
    Ok(())
}

pub fn wrap(argv: Vec<String>) -> std::io::Result<Vec<String>> {
    if crate::process_environment::var_os(POLICY_ENV).is_some() {
        let mut wrapped = vec![
            std::env::current_exe()?.to_string_lossy().into_owned(),
            crate::process_environment::CHILD_MODE.into(),
            std::process::id().to_string(),
            crate::process_environment::var_os(NETWORK_ENV)
                .is_some()
                .to_string(),
        ];
        wrapped.extend(argv);
        return Ok(wrapped);
    }
    if crate::process_environment::var_os(NETWORK_ENV).is_none() {
        return Ok(argv);
    }
    let mut wrapped = vec![
        std::env::current_exe()?.to_string_lossy().into_owned(),
        "network-off".into(),
    ];
    wrapped.extend(argv);
    Ok(wrapped)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn policy(root: &std::path::Path) -> Policy {
        Policy {
            data: root.join("data"),
            memory_bytes: 1 << 30,
            address_space_bytes: 1 << 40,
            open_files: 1024,
            processes: 4096,
            cpu_seconds: 3600,
            nice: 0,
            network_off: false,
            tools: Some(crate::process_tool_policy::Policy {
                cache: root.join("cache"),
                downloads: root.join("downloads"),
                scratch: root.join("scratch"),
                artifact: None,
                unavailable: None,
                browser_on: false,
                desktop_on: None,
                desktop_unavailable: None,
            }),
            require_ipc_scope: None,
            private_tmp: None,
        }
    }

    fn connectable(rules: &Rules) -> Vec<PathBuf> {
        rules
            .grants
            .iter()
            .filter(|(_, access)| access.contains(AccessFs::ResolveUnix))
            .map(|(path, _)| path.clone())
            .collect()
    }

    #[test]
    fn with_abi_9_a_sandbox_connects_only_to_sockets_below_its_own_directories() {
        let root = tempfile::tempdir().unwrap();
        let policy = policy(root.path());
        let plain = rules(&policy, Variant::default(), true).unwrap();
        assert!(plain.handled.contains(AccessFs::ResolveUnix));
        assert_eq!(
            connectable(&plain),
            [
                policy.data.clone(),
                "/dev/null".into(),
                "/dev/pts".into(),
                "/dev/ptmx".into(),
                root.path().join("scratch"),
            ]
        );
        for (path, access) in &plain.grants {
            if READ.iter().any(|read| path == std::path::Path::new(read)) {
                assert_eq!(*access, AccessFs::from_read(ABI::V3), "{path:?}");
            }
        }
        let tools = rules(
            &policy,
            Variant {
                inherited: true,
                ..Variant::default()
            },
            true,
        )
        .unwrap();
        assert!(
            connectable(&tools).contains(&crate::process_tool_policy::SSH_PRIVATE_DIRECTORY.into()),
            "the SSH worker reaches its own server socket"
        );
        let desktop = rules(
            &policy,
            Variant {
                desktop: true,
                ..Variant::default()
            },
            true,
        )
        .unwrap();
        assert!(
            connectable(&desktop).contains(&"/tmp".into()),
            "the desktop reaches its display in its private /tmp"
        );
    }

    #[test]
    fn below_abi_9_the_rules_are_exactly_abi_3s() {
        let root = tempfile::tempdir().unwrap();
        for variant in [
            Variant::default(),
            Variant {
                inherited: true,
                ..Variant::default()
            },
            Variant {
                browser: true,
                desktop: true,
                inherited: true,
            },
        ] {
            let older = rules(&policy(root.path()), variant, false).unwrap();
            assert_eq!(older.handled, AccessFs::from_all(ABI::V3));
            assert!(connectable(&older).is_empty());
            assert!(
                older
                    .grants
                    .iter()
                    .all(|(_, access)| AccessFs::from_all(ABI::V3).contains(*access))
            );
        }
    }

    #[test]
    fn the_scope_is_claimed_only_where_the_kernel_takes_the_rules_that_need_it() {
        // Required as a launch requires it: a kernel below ABI 9 refuses the ruleset outright,
        // so a launch can never install one that leaves sockets open while claiming the scope.
        let root = tempfile::tempdir().unwrap();
        let scoped = rules(&policy(root.path()), Variant::default(), true).unwrap();
        let created = Ruleset::default()
            .set_compatibility(CompatLevel::HardRequirement)
            .handle_access(scoped.handled)
            .and_then(|ruleset| ruleset.create());
        assert_eq!(
            created.is_ok(),
            crate::process_capabilities::unix_socket_scope()
        );
    }
}
