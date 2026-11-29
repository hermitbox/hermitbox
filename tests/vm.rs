// SPDX-License-Identifier: AGPL-3.0-only
//! Actual VM acceptance through the manager and mutual-TLS node API. The existing VM CI
//! job supplies verified archives, KVM and real OCI images; backend installation and edge
//! routing remain separate acceptance paths. No fake runtime answers a workload request.
mod support;

use hermitboxd::manager::Records;
use hermitboxd::protocol::{
    CONFIRM_DELETE_HEADER, DataDisposition, EPOCH_HEADER, Guarantee, Isolation,
};
use hermitboxd::runtime::vm::bundle::{Artifact, Bundle};
use hyper::StatusCode;
use serde_json::{Value, json};
use std::{
    fs,
    net::Ipv4Addr,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
};

fn input(name: &str) -> PathBuf {
    std::env::var_os(name)
        .unwrap_or_else(|| panic!("Stage {name}"))
        .into()
}

fn vm_settings(descriptor: &Path, agent: &Path, allowed_images: &[&str]) -> String {
    let uid = rustix::process::geteuid().as_raw().checked_add(1).unwrap();
    // A sleeping VM keeps its assigned agent port but closes its listener. These fixture
    // nodes run without the installer's host port reservation, so give them their own range.
    let [first, last] = ephemeral_ports();
    let floor: u16 = fs::read_to_string("/proc/sys/net/ipv4/ip_unprivileged_port_start")
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    let [default_low, default_high] = hermitboxd::protocol::DEFAULT_PORT_RANGE;
    let span = default_high - default_low;
    let high = if u16::MAX - last > span {
        u16::MAX
    } else {
        first.saturating_sub(1)
    };
    let low = high
        .checked_sub(span)
        .filter(|low| *low >= floor)
        .expect("Kernel port policy has no room for the VM node listener pool");
    format!(
        "runtime = 'vm'\n[vm]\nbundle = '{}'\n[workloads]\nagent_binary = '{}'\nuser = '{uid}:{uid}'\nallowed_images = {allowed_images:?}\ndefault_spare_ports = 0\n[network]\nport_range = [{low}, {high}]\n",
        descriptor.display(),
        agent.display()
    )
}

fn ephemeral_ports() -> [u16; 2] {
    let range = fs::read_to_string("/proc/sys/net/ipv4/ip_local_port_range").unwrap();
    let (first, last) = range.trim().split_once(char::is_whitespace).unwrap();
    [first.parse().unwrap(), last.trim().parse().unwrap()]
}

fn vm_reports(health: &Value, guarantee: Guarantee) -> bool {
    let feature = format!("tier-{}:{}", Isolation::Vm.as_str(), guarantee.feature());
    health["features"]
        .as_array()
        .unwrap()
        .contains(&Value::String(feature))
}

#[test]
fn vm_acceptance_reads_guarantees_for_the_vm_tier() {
    let scoped = |tier: Isolation, guarantee: Guarantee| {
        format!("tier-{}:{}", tier.as_str(), guarantee.feature())
    };
    let health = json!({"features": [
        scoped(Isolation::Vm, Guarantee::OwnKernel),
        scoped(Isolation::Vm, Guarantee::MemorySleep),
        scoped(Isolation::Process, Guarantee::CpuLimit),
        Guarantee::MemoryLimit,
    ]});
    assert!(vm_reports(&health, Guarantee::OwnKernel));
    assert!(vm_reports(&health, Guarantee::MemorySleep));
    assert!(!vm_reports(&health, Guarantee::CpuLimit));
    assert!(!vm_reports(&health, Guarantee::MemoryLimit));
}

#[test]
fn vm_node_listener_pool_excludes_outgoing_ports() {
    let root = tempfile::tempdir().unwrap();
    let settings = vm_settings(
        &root.path().join("vm-bundle.json"),
        &root.path().join("launcher"),
        &["alpine:"],
    );
    let [low, high] = support::config(root.path(), &settings).network.port_range;
    let [first, last] = ephemeral_ports();
    assert!(
        high < first || low > last,
        "VM fixture workload ports {low}-{high} overlap the kernel's outgoing ports {first}-{last}"
    );
}

#[test]
fn cached_vm_bundle_verification_yields_the_node_thread() {
    use std::os::unix::fs::DirBuilderExt;

    let root = tempfile::tempdir().unwrap();
    let cache = root.path().join("cache");
    let downloads = root.path().join("downloads");
    let artifact = Artifact {
        url: "https://example.invalid/bundle".into(),
        sha256: "a".repeat(64),
        manifest_sha256: "b".repeat(64),
        bytes: 1,
        unpacked_bytes: 1,
        entries: 1,
    };
    let cached = cache.join(&artifact.sha256);
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&cached)
        .unwrap();
    fs::write(cached.join("manifest.json"), b"{}").unwrap();

    let runtime = tokio::runtime::Builder::new_current_thread()
        .max_blocking_threads(1)
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        // Occupy the disk worker so even a tiny cached manifest cannot finish before the first poll.
        let (release, held) = tokio::sync::oneshot::channel::<()>();
        let worker = tokio::task::spawn_blocking(move || held.blocking_recv());
        let acquire = Bundle::acquire(&cache, &downloads, &artifact);
        tokio::pin!(acquire);
        let pending = futures_util::poll!(acquire.as_mut()).is_pending();
        release.send(()).unwrap();
        worker.await.unwrap().unwrap();
        assert!(pending, "Cache verification completed on the node thread");
        let failure = acquire
            .await
            .err()
            .expect("The changed inventory must fail verification");
        assert!(
            failure.to_string().contains("inventory digest mismatch"),
            "{failure}"
        );
    });
}

async fn archive() -> (Artifact, tokio::task::JoinHandle<()>) {
    let mut artifact: Artifact =
        serde_json::from_slice(&fs::read(input("HERMITBOX_VM_RUNTIME_DESCRIPTOR")).unwrap())
            .unwrap();
    let file = input("HERMITBOX_VM_RUNTIME_ARCHIVE");
    let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .unwrap();
    artifact.url = format!("http://{}/runtime", listener.local_addr().unwrap());
    let router = axum::Router::new().route(
        "/runtime",
        axum::routing::get(move || {
            let file = file.clone();
            async move {
                let file = tokio::fs::File::open(file).await.unwrap();
                axum::body::Body::from_stream(tokio_util::io::ReaderStream::new(file))
            }
        }),
    );
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    (artifact, server)
}

struct Node {
    server: support::Server,
    pki: support::Pki,
    client: support::Identity,
}
impl Node {
    async fn bytes(
        &self,
        method: &str,
        path: &str,
        epoch: &str,
        body: Option<Vec<u8>>,
    ) -> support::Response {
        support::request(
            self.server.addr,
            &self.pki.ca.pem,
            Some(&self.client),
            method,
            path,
            &[(EPOCH_HEADER, epoch)],
            body,
        )
        .await
        .unwrap_or_else(|problem| panic!("{method} {path}: {problem}"))
    }
    async fn call(
        &self,
        method: &str,
        path: &str,
        body: Option<Value>,
        expected: StatusCode,
    ) -> Value {
        let response = self
            .bytes(
                method,
                path,
                "1",
                body.map(|value| serde_json::to_vec(&value).unwrap()),
            )
            .await;
        assert_eq!(
            response.status,
            expected,
            "{method} {path}: {}",
            String::from_utf8_lossy(&response.body)
        );
        response.json()
    }
    async fn wait_for_memory_sleep(&self) {
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(120);
        while !vm_reports(
            &self.call("GET", "/v1/health", None, StatusCode::OK).await,
            Guarantee::MemorySleep,
        ) {
            assert!(
                tokio::time::Instant::now() < deadline,
                "The VM tier never announced memory sleep"
            );
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        }
    }
    async fn exec(&self, path: &str, command: &[&str]) -> Value {
        self.call(
            "POST",
            &format!("{path}/exec"),
            Some(json!({"command":command,"timeoutSeconds":10})),
            StatusCode::OK,
        )
        .await
    }
    async fn content(&self, path: &str, expected: &[u8]) {
        let response = self
            .bytes(
                "GET",
                &format!("{path}/files/content?path=retained"),
                "1",
                None,
            )
            .await;
        assert_eq!(
            response.status,
            StatusCode::OK,
            "{}",
            String::from_utf8_lossy(&response.body)
        );
        assert_eq!(response.body, expected);
    }
}

#[tokio::test]
#[ignore = "requires actual KVM and the verified archive; the existing optional VM CI job runs it"]
async fn actual_vm_node_tls_admission_files_epochs_and_snapshot_restore() {
    let _ = rustls::crypto::ring::default_provider().install_default();
    // The VM tier's own warnings, its memory-sleep start test's included, go to the job log.
    let _ = tracing_subscriber::fmt()
        .with_env_filter("hermitboxd::runtime::vm=info")
        .try_init();
    let root = tempfile::tempdir().unwrap();
    let (artifact, distribution) = archive().await;
    let descriptor = root.path().join("vm-bundle.json");
    fs::write(&descriptor, serde_json::to_vec(&artifact).unwrap()).unwrap();
    fs::set_permissions(&descriptor, fs::Permissions::from_mode(0o444)).unwrap();
    let extra = vm_settings(
        &descriptor,
        &input("HERMITBOX_VM_HOST_LAUNCHER"),
        &["docker.io/library/alpine@", "docker.io/library/debian@"],
    );
    let config = support::config(root.path(), &extra);
    fs::create_dir_all(&config.state_dir).unwrap();
    let runtime = hermitboxd::runtime::configured::create(&config)
        .await
        .unwrap();
    assert_eq!(runtime.isolation(), "vm");
    automatic(&config).await;
    let manager = support::manager_probed(
        root.path(),
        runtime,
        &extra,
        hermitboxd::ports::bind_probe(vec![Ipv4Addr::LOCALHOST.into()]),
    );
    let report = manager.reconcile(Records::FromDisk).await;
    assert!(report.error.is_none(), "{report:?}");
    let pki = support::pki(root.path());
    let client = support::client(&pki.ca, support::CLIENT);
    let node = Node {
        server: support::serve(manager.clone()).await,
        pki,
        client,
    };
    let health = node.call("GET", "/v1/health", None, StatusCode::OK).await;
    assert_eq!(health["status"], "ok");
    assert!(
        health["features"]
            .as_array()
            .unwrap()
            .contains(&json!(format!("tier-{}", Isolation::Vm.as_str())))
    );
    for guarantee in [
        Guarantee::OwnKernel,
        Guarantee::MemoryLimit,
        Guarantee::CpuLimit,
    ] {
        assert!(
            vm_reports(&health, guarantee),
            "Missing VM guarantee {guarantee:?}"
        );
    }
    // Memory sleep is announced only once the tier's start test, run at construction, has passed.
    node.wait_for_memory_sleep().await;
    let images: Vec<Value> =
        serde_json::from_str(include_str!("../templates/vm-tools/image-inputs.json")).unwrap();
    for (index, image) in images.iter().enumerate() {
        lifecycle(&node, index, image["reference"].as_str().unwrap()).await;
    }
    node.server.cancel.cancel();
    node.server.task.await.unwrap();
    drop(manager);
    distribution.abort();
}

async fn automatic(config: &hermitboxd::config::Config) {
    let mut automatic = config.clone();
    automatic.runtime = hermitboxd::config::RuntimeKind::Auto;
    automatic.state_dir = config.state_dir.join("automatic");
    fs::create_dir_all(&automatic.state_dir).unwrap();
    automatic.docker.enabled = false;
    automatic.wasm.distribution = automatic.state_dir.join("absent-wasm");
    let runtime = hermitboxd::runtime::configured::create(&automatic)
        .await
        .unwrap();
    assert!(runtime.multi_tier());
    assert!(runtime.backend("vm").is_some());
    assert_eq!(
        runtime.isolation(),
        "process",
        "The existing default remains first"
    );
}

async fn lifecycle(node: &Node, index: usize, image: &str) {
    let path = format!("/v1/workloads/vm-api-{index}");
    let mut spec = support::spec_json();
    spec["isolation"] = "vm".into();
    spec["image"] = image.into();
    spec["ports"] = json!([]);
    spec["resources"] = json!({"memoryMb":256,"cpuMillis":1000,"pidsLimit":128});
    spec["network"] = "none".into();
    spec["agent"] = json!({"domain":"vm.hermitbox.invalid","keepAlive":true});
    let secret = uuid::Uuid::new_v4().simple().to_string();
    spec["secrets"] = json!({"APP_TOKEN":secret});
    let created = node
        .call("PUT", &path, Some(spec.clone()), StatusCode::CREATED)
        .await;
    assert_eq!(created["workload"]["isolation"], "vm");
    assert!(!created.to_string().contains(&secret));
    let duplicate = node.call("PUT", &path, Some(spec), StatusCode::OK).await;
    assert_eq!(duplicate["outcome"], "unchanged");
    let old = node
        .bytes("POST", &format!("{path}/start"), "0", None)
        .await;
    assert_eq!(old.status, StatusCode::CONFLICT);
    node.call("POST", &format!("{path}/start"), None, StatusCode::OK)
        .await;
    let result = node
        .exec(
            &path,
            &[
                "/bin/sh",
                "-c",
                "printf retained > /data/retained; printf api-vm",
            ],
        )
        .await;
    assert_eq!(result["exitCode"], 0);
    assert_eq!(result["stdout"], "api-vm");
    node.content(&path, b"retained").await;
    memory_sleep(node, &path).await;
    node.call(
        "POST",
        &format!("{path}/stop"),
        Some(json!({})),
        StatusCode::OK,
    )
    .await;
    node.content(&path, b"retained").await;
    snapshot_restore(node, &path).await;
    node.call("POST", &format!("{path}/start"), None, StatusCode::OK)
        .await;
    node.content(&path, b"retained").await;
    node.call(
        "POST",
        &format!("{path}/stop"),
        Some(json!({})),
        StatusCode::OK,
    )
    .await;
    let keep = serde_json::to_value(DataDisposition::Keep).unwrap();
    node.call(
        "DELETE",
        &format!("{path}?data={}", keep.as_str().unwrap()),
        None,
        StatusCode::OK,
    )
    .await;
    node.content(&path, b"retained").await;
    let deleted = support::request(
        node.server.addr,
        &node.pki.ca.pem,
        Some(&node.client),
        "DELETE",
        &format!("{path}?data=delete"),
        &[
            (EPOCH_HEADER, "1"),
            (CONFIRM_DELETE_HEADER, path.rsplit('/').next().unwrap()),
        ],
        None,
    )
    .await
    .unwrap();
    assert_eq!(
        deleted.status,
        StatusCode::OK,
        "{}",
        String::from_utf8_lossy(&deleted.body)
    );
    node.call("GET", &path, None, StatusCode::NOT_FOUND).await;
}

/// A suspend keeps the guest's memory, here a file on its tmpfs, and a start resumes it. A
/// snapshot of the sleeping guest copies its disk and leaves it asleep with that memory.
async fn memory_sleep(node: &Node, path: &str) {
    assert_eq!(
        node.exec(path, &["/bin/sh", "-c", "printf kept > /tmp/marker"])
            .await["exitCode"],
        0
    );
    let suspended = node
        .call("POST", &format!("{path}/suspend"), None, StatusCode::OK)
        .await;
    assert_eq!(suspended["workload"]["state"], "suspended");
    let snapshot = json!({"id":"asleep","quiesced":true});
    node.call(
        "POST",
        &format!("{path}/snapshots"),
        Some(snapshot),
        StatusCode::CREATED,
    )
    .await;
    let after = node.call("GET", path, None, StatusCode::OK).await;
    assert_eq!(
        after["state"], "suspended",
        "A snapshot leaves a sleeping guest asleep: {after}"
    );
    let woken = node
        .call("POST", &format!("{path}/start"), None, StatusCode::OK)
        .await;
    assert_eq!(woken["resumed"], true, "{woken}");
    assert_eq!(
        node.exec(path, &["/bin/cat", "/tmp/marker"]).await["stdout"],
        "kept"
    );
}

async fn snapshot_restore(node: &Node, path: &str) {
    let snapshot = node
        .call(
            "POST",
            &format!("{path}/snapshots"),
            Some(json!({"id":"one"})),
            StatusCode::CREATED,
        )
        .await;
    assert_eq!(snapshot["snapshot"]["id"], "one");
    let response = node
        .bytes(
            "PUT",
            &format!("{path}/files/content?path=retained"),
            "1",
            Some(b"changed".to_vec()),
        )
        .await;
    assert_eq!(
        response.status,
        StatusCode::NO_CONTENT,
        "{}",
        String::from_utf8_lossy(&response.body)
    );
    node.content(path, b"changed").await;
    node.call(
        "POST",
        &format!("{path}/restore"),
        Some(json!({"snapshot":"one"})),
        StatusCode::OK,
    )
    .await;
    node.content(path, b"retained").await;
}

/// A node restarted onto another host class (here, its journal says the memory was taken under
/// another kernel) never restores that memory: the start boots the disk and says so.
#[tokio::test]
#[ignore = "requires actual KVM and the verified archive; the existing optional VM CI job runs it"]
async fn actual_vm_memory_wake_on_another_class_boots_the_disk() {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let _ = tracing_subscriber::fmt()
        .with_env_filter("hermitboxd::runtime::vm=info")
        .try_init();
    let root = tempfile::tempdir().unwrap();
    let (artifact, distribution) = archive().await;
    let descriptor = root.path().join("vm-bundle.json");
    fs::write(&descriptor, serde_json::to_vec(&artifact).unwrap()).unwrap();
    fs::set_permissions(&descriptor, fs::Permissions::from_mode(0o444)).unwrap();
    let extra = vm_settings(
        &descriptor,
        &input("HERMITBOX_VM_HOST_LAUNCHER"),
        &["docker.io/library/alpine@"],
    );
    let config = support::config(root.path(), &extra);
    fs::create_dir_all(&config.state_dir).unwrap();
    let pki = support::pki(root.path());
    let client = support::client(&pki.ca, support::CLIENT);
    let start = |pki: support::Pki, client: support::Identity| {
        let (config, extra, root) = (config.clone(), extra.clone(), root.path().to_owned());
        async move {
            // The previous runtime's journal lease is released once its last task has ended.
            let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(30);
            let runtime = loop {
                match hermitboxd::runtime::configured::create(&config).await {
                    Ok(runtime) => break runtime,
                    Err(problem) if tokio::time::Instant::now() < deadline => {
                        eprintln!("VM runtime not yet free: {problem}");
                        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                    }
                    Err(problem) => panic!("{problem}"),
                }
            };
            let manager = support::manager_probed(
                &root,
                runtime,
                &extra,
                hermitboxd::ports::bind_probe(vec![Ipv4Addr::LOCALHOST.into()]),
            );
            let report = manager.reconcile(Records::FromDisk).await;
            assert!(report.error.is_none(), "{report:?}");
            let node = Node {
                server: support::serve(manager.clone()).await,
                pki,
                client,
            };
            node.wait_for_memory_sleep().await;
            (manager, node)
        }
    };
    let (manager, node) = start(pki, client).await;
    let images: Vec<Value> =
        serde_json::from_str(include_str!("../templates/vm-tools/image-inputs.json")).unwrap();
    let path = "/v1/workloads/vm-class";
    let mut spec = support::spec_json();
    spec["isolation"] = "vm".into();
    spec["image"] = images[0]["reference"].clone();
    spec["ports"] = json!([]);
    spec["resources"] = json!({"memoryMb":256,"cpuMillis":1000,"pidsLimit":128});
    spec["network"] = "none".into();
    spec["agent"] = json!({"domain":"vm.hermitbox.invalid","keepAlive":true});
    node.call("PUT", path, Some(spec), StatusCode::CREATED)
        .await;
    node.call("POST", &format!("{path}/start"), None, StatusCode::OK)
        .await;
    let marked = node
        .exec(
            path,
            &[
                "/bin/sh",
                "-c",
                "printf retained > /data/retained; printf kept > /tmp/marker",
            ],
        )
        .await;
    assert_eq!(marked["exitCode"], 0);
    node.call("POST", &format!("{path}/suspend"), None, StatusCode::OK)
        .await;
    let Node {
        server,
        pki,
        client,
    } = node;
    server.cancel.cancel();
    server.task.await.unwrap();
    drop(manager);
    let entries = config.state_dir.join("vm-runtime/entries");
    let journal = fs::read_dir(&entries)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .next()
        .unwrap();
    let mut entry: Value = serde_json::from_slice(&fs::read(&journal).unwrap()).unwrap();
    let kernel = entry["memory"]["class"]["kernel"]
        .as_str()
        .expect("The sleep recorded its host class")
        .to_owned();
    entry["memory"]["class"]["kernel"] = format!("{kernel}-another").into();
    fs::write(&journal, serde_json::to_vec(&entry).unwrap()).unwrap();
    let (manager, node) = start(pki, client).await;
    let woken = node
        .call("POST", &format!("{path}/start"), None, StatusCode::OK)
        .await;
    assert_eq!(woken["resumed"], false, "{woken}");
    assert_eq!(woken["workload"]["state"], "running", "{woken}");
    node.content(path, b"retained").await;
    let cold = node
        .exec(
            path,
            &[
                "/bin/sh",
                "-c",
                "test -e /tmp/marker && echo memory || echo cold",
            ],
        )
        .await;
    assert_eq!(cold["stdout"], "cold\n");
    node.call(
        "POST",
        &format!("{path}/stop"),
        Some(json!({})),
        StatusCode::OK,
    )
    .await;
    node.server.cancel.cancel();
    node.server.task.await.unwrap();
    drop(manager);
    distribution.abort();
}

/// A fork with memory through the node API: a snapshot of a sleeping VM names its memory, a fork
/// restored from it on this node takes that memory and its start resumes the source's processes
/// under the fork's own identity; a fork whose spec adds a secret copies the disk alone and boots
/// it, and the source still wakes with its memory.
#[tokio::test]
#[ignore = "requires actual KVM and the verified archive; the existing optional VM CI job runs it"]
async fn actual_vm_fork_with_memory_through_the_node_api() {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let _ = tracing_subscriber::fmt()
        .with_env_filter("hermitboxd::runtime::vm=info,hermitboxd::manager=info")
        .try_init();
    let root = tempfile::tempdir().unwrap();
    let (artifact, distribution) = archive().await;
    let descriptor = root.path().join("vm-bundle.json");
    fs::write(&descriptor, serde_json::to_vec(&artifact).unwrap()).unwrap();
    fs::set_permissions(&descriptor, fs::Permissions::from_mode(0o444)).unwrap();
    let extra = vm_settings(
        &descriptor,
        &input("HERMITBOX_VM_HOST_LAUNCHER"),
        &["docker.io/library/alpine@"],
    );
    let config = support::config(root.path(), &extra);
    fs::create_dir_all(&config.state_dir).unwrap();
    let runtime = hermitboxd::runtime::configured::create(&config)
        .await
        .unwrap();
    let manager = support::manager_probed(
        root.path(),
        runtime,
        &extra,
        hermitboxd::ports::bind_probe(vec![Ipv4Addr::LOCALHOST.into()]),
    );
    let report = manager.reconcile(Records::FromDisk).await;
    assert!(report.error.is_none(), "{report:?}");
    let pki = support::pki(root.path());
    let client = support::client(&pki.ca, support::CLIENT);
    let node = Node {
        server: support::serve(manager.clone()).await,
        pki,
        client,
    };
    let health = node.call("GET", "/v1/health", None, StatusCode::OK).await;
    assert!(
        health["features"]
            .as_array()
            .unwrap()
            .contains(&json!("local-forks"))
    );
    node.wait_for_memory_sleep().await;
    let images: Vec<Value> =
        serde_json::from_str(include_str!("../templates/vm-tools/image-inputs.json")).unwrap();
    let mut spec = support::spec_json();
    spec["isolation"] = "vm".into();
    spec["image"] = images[0]["reference"].clone();
    spec["ports"] = json!([]);
    spec["resources"] = json!({"memoryMb":256,"cpuMillis":1000,"pidsLimit":128});
    spec["network"] = "none".into();
    spec["agent"] = json!({"domain":"vm.hermitbox.invalid","keepAlive":true});
    let source = "/v1/workloads/vm-fork-source";
    node.call("PUT", source, Some(spec.clone()), StatusCode::CREATED)
        .await;
    node.call("POST", &format!("{source}/start"), None, StatusCode::OK)
        .await;
    let marked = node
        .exec(
            source,
            &[
                "/bin/sh",
                "-c",
                "printf retained > /data/retained; printf kept > /tmp/marker; hostname",
            ],
        )
        .await;
    assert_eq!(marked["exitCode"], 0);
    let source_host = marked["stdout"].as_str().unwrap().to_owned();
    node.call("POST", &format!("{source}/suspend"), None, StatusCode::OK)
        .await;
    let snapshot = node
        .call(
            "POST",
            &format!("{source}/snapshots"),
            Some(json!({"id":"forked","quiesced":true})),
            StatusCode::CREATED,
        )
        .await;
    assert!(
        snapshot["snapshot"]["memory"].is_string(),
        "A sleeping VM's snapshot names its memory: {snapshot}"
    );
    let from = json!({"fork": {"workload": "vm-fork-source", "snapshot": "forked"}});

    // The same spec: the fork takes the memory, and its start resumes it as the fork.
    let fork = "/v1/workloads/vm-fork-memory";
    node.call("PUT", fork, Some(spec.clone()), StatusCode::CREATED)
        .await;
    node.call(
        "POST",
        &format!("{fork}/restore"),
        Some(from.clone()),
        StatusCode::OK,
    )
    .await;
    assert_eq!(
        node.call("GET", fork, None, StatusCode::OK).await["state"],
        "suspended"
    );
    let woken = node
        .call("POST", &format!("{fork}/start"), None, StatusCode::OK)
        .await;
    assert_eq!(woken["resumed"], true, "{woken}");
    let inside = node
        .exec(
            fork,
            &[
                "/bin/sh",
                "-c",
                "cat /tmp/marker /data/retained; echo; hostname",
            ],
        )
        .await;
    let stdout = inside["stdout"].as_str().unwrap();
    assert!(
        stdout.starts_with("keptretained\n"),
        "The fork runs from the source's memory: {stdout}"
    );
    assert_ne!(
        stdout.lines().nth(1).unwrap_or_default(),
        source_host.trim(),
        "The fork has its own hostname"
    );

    // A spec with a secret the source never had: the disk alone, booted.
    let mut secret = spec.clone();
    secret["secrets"] = json!({"FORK_ONLY":"new"});
    let cold = "/v1/workloads/vm-fork-cold";
    node.call("PUT", cold, Some(secret), StatusCode::CREATED)
        .await;
    node.call(
        "POST",
        &format!("{cold}/restore"),
        Some(from),
        StatusCode::OK,
    )
    .await;
    assert_ne!(
        node.call("GET", cold, None, StatusCode::OK).await["state"],
        "suspended"
    );
    let booted = node
        .call("POST", &format!("{cold}/start"), None, StatusCode::OK)
        .await;
    assert_ne!(booted["resumed"], true, "{booted}");
    let inside = node
        .exec(
            cold,
            &["/bin/sh", "-c", "cat /data/retained; test -e /tmp/marker && echo memory || echo cold; echo $FORK_ONLY"],
        )
        .await;
    assert_eq!(inside["stdout"], "retainedcold\nnew\n");

    // Forked twice, the source still sleeps with its memory and wakes with it.
    let woken = node
        .call("POST", &format!("{source}/start"), None, StatusCode::OK)
        .await;
    assert_eq!(woken["resumed"], true, "{woken}");
    assert_eq!(
        node.exec(source, &["/bin/cat", "/tmp/marker"]).await["stdout"],
        "kept"
    );
    for path in [fork, cold, source] {
        node.call(
            "POST",
            &format!("{path}/stop"),
            Some(json!({})),
            StatusCode::OK,
        )
        .await;
    }
    node.server.cancel.cancel();
    node.server.task.await.unwrap();
    drop(manager);
    distribution.abort();
}
