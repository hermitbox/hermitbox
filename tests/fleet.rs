// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

//! The node's side of the control plane's endpoint (docs/reference/protocol.md, "The control plane's
//! endpoint"): joining with a pasted token, enrollment, and renewal when a heartbeat answer asks
//! for it. Against a control
//! plane served in-process over TLS: a fleet CA of its own vouches for it and signs the
//! certificates it answers with, for the key in the node's request.
//!
//! Parts (`fleet/`):
//! - `control_plane.rs`: that control plane, its CA and the faults a test can ask of it.

#[path = "fleet/control_plane.rs"]
mod control_plane;
mod support;

use std::future::Future;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use hermitboxd::config::{Config, FleetConfig};
use hermitboxd::fleet::enroll::ensure_identity;
use hermitboxd::fleet::heartbeat;
use hermitboxd::fleet::identity::{Credentials, Identity, IdentityFile};
use hermitboxd::manager::Records;
use hermitboxd::protocol::wire::{NodeCapacity, NodeFacts};
use hermitboxd::runtime::fake::FakeRuntime;
use hermitboxd::upgrade::Upgrader;
use rcgen::KeyPair;
use rustls_pki_types::pem::PemObject;
use rustls_pki_types::{CertificateDer, PrivateKeyDer, ServerName};
use tokio_util::sync::CancellationToken;

use control_plane::{Answer, Ca, ControlPlane, Renewal};

/// A host provisioned to join: its configuration, the fleet CA's certificate and a token.
struct Node {
    dir: tempfile::TempDir,
    config: Config,
    fleet: FleetConfig,
    token: String,
}

impl Node {
    fn new(cp: &ControlPlane) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let config = support::config(dir.path(), "");
        let token = cp.token();
        let token_file = dir.path().join("enrollment-token");
        std::fs::write(&token_file, &token).unwrap();
        let ca = dir.path().join("fleet-ca.pem");
        std::fs::write(&ca, cp.ca_pem()).unwrap();
        let fleet = FleetConfig {
            url: cp.url.clone(),
            ca,
            enrollment_token_file: Some(token_file),
            heartbeat_seconds: 1,
            api_address: None,
            labels: Default::default(),
            restart_requires_contact_seconds: 120,
        };
        Self {
            dir,
            config,
            fleet,
            token,
        }
    }

    /// One start of hermitboxd, as far as its identity: `serve` runs this before anything else.
    fn enrolling(&self) -> impl Future<Output = anyhow::Result<Identity>> + use<> {
        let (config, fleet) = (self.config.clone(), self.fleet.clone());
        async move { ensure_identity(&config, &fleet, facts()).await }
    }

    async fn enroll(&self) -> anyhow::Result<Identity> {
        tokio::time::timeout(Duration::from_secs(20), self.enrolling())
            .await
            .expect("enrollment never ended")
    }

    fn identity_dir(&self) -> PathBuf {
        Identity::dir_for(&self.config.state_dir)
    }

    fn token_file(&self) -> PathBuf {
        self.dir.path().join("enrollment-token")
    }

    /// hermitboxd serving under this identity, as `serve` sets it up: the API's TLS, and a
    /// heartbeat every second.
    async fn serve(&self, identity: Identity, cp: &ControlPlane) -> Serving {
        let (api, certificate, client_ca) =
            hermitboxd::api::tls::reloadable_server_config(&identity.server_tls().unwrap())
                .unwrap();
        let credentials = Credentials::new(identity, certificate, client_ca).unwrap();
        let manager = support::manager_on(self.dir.path(), Arc::new(FakeRuntime::new()), "");
        manager.reconcile(Records::FromDisk).await;
        let stop = CancellationToken::new();
        let upgrader = Arc::new(Upgrader::new(
            &self.config.state_dir,
            &cp.url,
            Arc::default(),
            stop.clone(),
        ));
        tokio::spawn(heartbeat::run(
            manager,
            credentials.clone(),
            upgrader,
            cp.url.clone(),
            1,
            stop.clone(),
        ));
        Serving {
            api,
            credentials,
            stop,
        }
    }
}

struct Serving {
    api: Arc<rustls::ServerConfig>,
    credentials: Arc<Credentials>,
    stop: CancellationToken,
}

impl Serving {
    /// The certificate the API presents to a new connection, from the control plane.
    async fn presents(&self, cp: &ControlPlane, name: &str) -> Vec<u8> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let acceptor = tokio_rustls::TlsAcceptor::from(self.api.clone());
        tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let _ = acceptor.accept(tcp).await;
        });
        let key = KeyPair::generate_for(hermitboxd::certs::FLEET_KEY_ALGORITHM).unwrap();
        let chain = vec![
            CertificateDer::from_pem_slice(
                cp.shared.ca.issue(&key, support::CLIENT, false).as_bytes(),
            )
            .unwrap(),
        ];
        let mut roots = rustls::RootCertStore::empty();
        roots
            .add(CertificateDer::from_pem_slice(cp.ca_pem().as_bytes()).unwrap())
            .unwrap();
        let config = rustls::ClientConfig::builder_with_provider(hermitboxd::tls::provider())
            .with_protocol_versions(&[&rustls::version::TLS13])
            .unwrap()
            .with_root_certificates(roots)
            .with_client_auth_cert(
                chain,
                PrivateKeyDer::from_pem_slice(key.serialize_pem().as_bytes()).unwrap(),
            )
            .unwrap();
        let tcp = tokio::net::TcpStream::connect(addr).await.unwrap();
        let name = ServerName::try_from(name.to_owned()).unwrap();
        let tls = tokio_rustls::TlsConnector::from(Arc::new(config))
            .connect(name, tcp)
            .await
            .unwrap();
        tls.get_ref().1.peer_certificates().unwrap()[0].to_vec()
    }

    /// Attempts one TLS 1.3 mTLS round trip to the serving API config with a client cert from
    /// `client_ca` and server trust roots from `server_roots_pem`, returning the presented server
    /// certificate or any TLS handshake/rejection error.
    async fn try_connect(
        &self,
        client_ca: &Ca,
        server_roots_pem: &str,
        name: &str,
    ) -> anyhow::Result<Vec<u8>> {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let acceptor = tokio_rustls::TlsAcceptor::from(self.api.clone());
        let server_task = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await?;
            let mut tls = acceptor.accept(tcp).await?;
            let _ = tls.write_all(b"ok").await;
            let _ = tls.shutdown().await;
            Ok::<_, std::io::Error>(())
        });
        let key = KeyPair::generate_for(hermitboxd::certs::FLEET_KEY_ALGORITHM)?;
        let chain = vec![CertificateDer::from_pem_slice(
            client_ca.issue(&key, support::CLIENT, false).as_bytes(),
        )?];
        let mut roots = rustls::RootCertStore::empty();
        for cert in CertificateDer::pem_slice_iter(server_roots_pem.as_bytes()) {
            roots.add(cert?)?;
        }
        let config = rustls::ClientConfig::builder_with_provider(hermitboxd::tls::provider())
            .with_protocol_versions(&[&rustls::version::TLS13])?
            .with_root_certificates(roots)
            .with_client_auth_cert(
                chain,
                PrivateKeyDer::from_pem_slice(key.serialize_pem().as_bytes())?,
            )?;
        let tcp = tokio::net::TcpStream::connect(addr).await?;
        let name = ServerName::try_from(name.to_owned())?;
        let mut tls = tokio_rustls::TlsConnector::from(Arc::new(config))
            .connect(name, tcp)
            .await?;
        let server_cert = tls
            .get_ref()
            .1
            .peer_certificates()
            .and_then(|c| c.first())
            .map(|c| c.to_vec())
            .ok_or_else(|| anyhow::anyhow!("missing server certificate"))?;
        let mut buf = Vec::new();
        tls.read_to_end(&mut buf).await?;
        let _ = server_task.await;
        anyhow::ensure!(buf == b"ok", "server rejected TLS client");
        Ok(server_cert)
    }
}

fn facts() -> NodeFacts {
    NodeFacts {
        hostname: "test-host".into(),
        boot_id: None,
        machine_id_sha256: None,
        daemon_version: env!("CARGO_PKG_VERSION").into(),
        protocol: hermitboxd::protocol::ProtocolVersions {
            current: 1,
            supported: vec![1],
        },
        features: Vec::new(),
        api_address: "127.0.0.1:7443".parse().unwrap(),
        edge_ips: Vec::new(),
        control_ips: Vec::new(),
        capacity: NodeCapacity::default(),
        labels: Default::default(),
    }
}

/// The public key of the private key in a PEM file.
fn public_key(path: &Path) -> Vec<u8> {
    hermitboxd::certs::FleetKey::from_pem(&std::fs::read_to_string(path).unwrap())
        .unwrap()
        .public_key_raw()
        .to_vec()
}

fn certificates(pem: &[u8]) -> Vec<CertificateDer<'static>> {
    CertificateDer::pem_slice_iter(pem)
        .map(Result::unwrap)
        .collect()
}

/// The certificate in a PEM file, as DER: what a TLS peer sees.
fn certificate(path: &Path) -> Vec<u8> {
    certificates(&std::fs::read(path).unwrap())
        .remove(0)
        .to_vec()
}

#[tokio::test]
async fn only_the_ca_a_node_was_provisioned_with_is_trusted() {
    let cp = ControlPlane::start().await;
    // An answer naming another CA: the node would trust it for the control plane, and for who may
    // call its API. Refused, and nothing written.
    let node = Node::new(&cp);
    cp.answer_next(Answer::OtherCa);
    let refused = node
        .enroll()
        .await
        .expect_err("enrolled under another CA")
        .to_string();
    assert!(refused.contains("fleet.ca"), "{refused}");
    assert!(Identity::load(&node.config.state_dir).unwrap().is_none());
    assert!(!node.identity_dir().join("ca.pem").exists());
    assert!(
        node.token_file().exists(),
        "not enrolled, so the token stays"
    );

    // The fleet CA written another way (CRLF line ends) is the same certificate.
    let other = Node::new(&cp);
    cp.answer_next(Answer::Crlf);
    let identity = other.enroll().await.unwrap();
    let written = std::fs::read(identity.dir.join("ca.pem")).unwrap();
    assert_eq!(certificates(&written), certificates(cp.ca_pem().as_bytes()));
}

#[tokio::test]
async fn an_answer_lost_on_the_way_is_asked_for_again_with_the_same_key() {
    let cp = ControlPlane::start().await;
    let node = Node::new(&cp);
    // The first attempt spends the token and its answer never comes: hermitboxd is restarted while
    // it waits.
    cp.answer_next(Answer::Never);
    tokio::select! {
        result = node.enrolling() => panic!("enrolled without an answer: {result:?}"),
        () = cp.until("the first attempt", |s| s.enrollments.len() == 1) => {}
    }
    // Its key was on disk before it was asked for, readable by root alone.
    let waiting = node.identity_dir().join("enroll-key.pem");
    assert_eq!(public_key(&waiting), cp.enrollments()[0].1);
    assert_eq!(
        std::fs::metadata(&waiting).unwrap().permissions().mode() & 0o777,
        0o600
    );
    // The next start asks again with the spent token, and loses that answer too: the connection
    // drops once the control plane has answered. It asks once more.
    cp.answer_next(Answer::Lost);
    let identity = node
        .enroll()
        .await
        .expect("enrolled with the token the first attempt spent");

    let asked = cp.enrollments();
    assert_eq!(
        asked.len(),
        3,
        "the first start's attempt, then the second start's two"
    );
    assert!(
        asked.iter().all(|request| *request == asked[0]),
        "one token, and one key, every time"
    );
    assert_eq!(
        identity.node_id().as_str(),
        cp.node_of(&node.token).unwrap(),
        "the node the first attempt made"
    );
    assert_eq!(
        public_key(&identity.key_path()),
        asked[0].1,
        "its key is the one every attempt asked with"
    );
    assert!(
        !node.identity_dir().join("enroll-key.pem").exists(),
        "it became node.key"
    );
    assert!(!node.token_file().exists(), "spent, and removed");
}

#[tokio::test]
async fn an_answer_the_node_cant_serve_with_leaves_it_unenrolled_to_ask_again() {
    let cp = ControlPlane::start().await;
    let node = Node::new(&cp);
    // A sandbox certificate for another key: it loads like any other, and the API can't use it.
    cp.answer_next(Answer::WrongKey);
    node.enroll()
        .await
        .expect_err("enrolled with a server certificate for another key");
    assert!(
        Identity::load(&node.config.state_dir).unwrap().is_none(),
        "not enrolled, so the next start asks again"
    );
    // It does, with the same key and the token the first answer spent, and can serve.
    let identity = node.enroll().await.unwrap();
    hermitboxd::api::tls::server_config(&identity.server_tls().unwrap()).unwrap();
    let asked = cp.enrollments();
    assert_eq!((asked.len(), &asked[0]), (2, &asked[1]));
}

#[tokio::test]
async fn a_handshake_cut_short_is_tried_again_and_one_a_stranger_vouches_for_is_not() {
    let cp = ControlPlane::start().await;
    // An endpoint whose certificate another CA issued: refused at the handshake, and not again.
    let node = Node::new(&cp);
    std::fs::write(&node.fleet.ca, Ca::new("another CA").pem).unwrap();
    let refused = node
        .enroll()
        .await
        .expect_err("enrolled with an endpoint it can't trust")
        .to_string();
    assert!(refused.contains("TLS"), "{refused}");
    assert!(cp.enrollments().is_empty());
    // One that closes the first connection before saying anything, as a balancer in front of a
    // restarting control plane may: asked again, and enrolled.
    let mut node = Node::new(&cp);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    node.fleet.url = format!("https://{}", listener.local_addr().unwrap());
    let upstream = cp.url.trim_start_matches("https://").to_owned();
    tokio::spawn(async move {
        drop(listener.accept().await.unwrap());
        while let Ok((mut tcp, _)) = listener.accept().await {
            let mut to = tokio::net::TcpStream::connect(&upstream).await.unwrap();
            tokio::spawn(async move { tokio::io::copy_bidirectional(&mut tcp, &mut to).await });
        }
    });
    let identity = node
        .enroll()
        .await
        .expect("enrolled once the endpoint answered");
    assert_eq!(
        identity.node_id().as_str(),
        cp.node_of(&node.token).unwrap()
    );
}

#[tokio::test]
async fn a_node_with_an_identity_never_uses_an_enrollment_key() {
    let cp = ControlPlane::start().await;
    let node = Node::new(&cp);
    let identity = node.enroll().await.unwrap();
    let key = std::fs::read(identity.key_path()).unwrap();
    // What a crash between storing the identity and removing the enrollment key leaves.
    let leftover = node.identity_dir().join("enroll-key.pem");
    std::fs::write(
        &leftover,
        KeyPair::generate_for(hermitboxd::certs::FLEET_KEY_ALGORITHM)
            .unwrap()
            .serialize_pem(),
    )
    .unwrap();

    let again = node.enroll().await.unwrap();
    assert_eq!(again.node_id(), identity.node_id());
    assert_eq!(
        std::fs::read(again.key_path()).unwrap(),
        key,
        "its own key, not the leftover"
    );
    assert!(!leftover.exists(), "removed rather than kept around");
    assert_eq!(cp.enrollments().len(), 1, "never asked to enroll again");
}

#[tokio::test]
async fn asked_to_renew_a_node_makes_a_new_key_and_switches_to_it_whole() {
    let cp = ControlPlane::start().await;
    let node = Node::new(&cp);
    let enrolled = node.enroll().await.unwrap();
    let (key, client) = (
        public_key(&enrolled.key_path()),
        certificate(&enrolled.client_cert_path()),
    );
    let replaced = [
        enrolled.key_path(),
        enrolled.server_cert_path(),
        enrolled.client_cert_path(),
    ];
    let name = format!("{}.nodes.test.fleet", enrolled.node_id());
    // Its answer writes the fleet CA another way, as a control plane upgraded since the node
    // enrolled might: the same CA all the same.
    cp.ask_to_renew(Renewal::Crlf);
    let serving = node.serve(enrolled, &cp).await;
    cp.until("a beat with a renewed certificate", |s| {
        s.beats.last().is_some_and(|c| *c != client)
    })
    .await;
    serving.stop.cancel();

    let renewals = cp.renewals();
    assert_eq!(renewals.len(), 1);
    let (asked_with, new_key) = &renewals[0];
    assert_eq!(
        *asked_with, client,
        "asked for over its current certificate"
    );
    assert_ne!(*new_key, key, "for a new key");
    // node.json names the next generation, whose key is the one asked for, and the replaced
    // generation is gone.
    let renewed = Identity::load(&node.config.state_dir)
        .unwrap()
        .expect("an identity");
    assert_eq!(renewed.file.generation, 1);
    assert_eq!(serving.credentials.generation(), 1);
    assert_eq!(public_key(&renewed.key_path()), *new_key);
    assert_eq!(
        std::fs::metadata(renewed.key_path())
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o600
    );
    for file in replaced {
        assert!(!file.exists(), "{} is still there", file.display());
    }
    // Heartbeats carry the new client certificate, and the API presents the new sandbox one.
    assert_eq!(
        cp.beats().last(),
        Some(&certificate(&renewed.client_cert_path()))
    );
    assert_eq!(
        serving.presents(&cp, &name).await,
        certificate(&renewed.server_cert_path())
    );
}

#[tokio::test]
async fn a_renewal_that_fails_leaves_the_node_on_its_current_identity() {
    let cp = ControlPlane::start().await;
    let node = Node::new(&cp);
    let enrolled = node.enroll().await.unwrap();
    let client = certificate(&enrolled.client_cert_path());
    let files = ["node.json", "node.key", "node.pem", "client.pem", "ca.pem"]
        .map(|f| node.identity_dir().join(f));
    let on_disk = || {
        files
            .iter()
            .map(|f| std::fs::read(f).ok())
            .collect::<Vec<_>>()
    };
    let before = on_disk();

    // Refused: the node beats on with its current certificate, and doesn't ask again at once,
    // however often the control plane asks it to renew.
    cp.ask_to_renew(Renewal::Refuse);
    let serving = node.serve(enrolled, &cp).await;
    cp.until("three beats", |s| s.beats.len() >= 3).await;
    serving.stop.cancel();
    assert_eq!(cp.renewals().len(), 1);
    assert!(
        cp.beats().iter().all(|c| *c == client),
        "every beat came with the current certificate"
    );
    assert_eq!(on_disk(), before);

    // Answers the node can't use: another CA, or a sandbox certificate for another key.
    for answer in [Renewal::OtherCa, Renewal::WrongKey] {
        cp.ask_to_renew(answer);
        serving
            .credentials
            .renew(&cp.url)
            .await
            .expect_err("renewed with an answer it can't use");
        assert_eq!(serving.credentials.generation(), 0);
        assert_eq!(on_disk(), before, "{answer:?} changed the identity on disk");
    }
    // A restart finds the identity it had, and can serve with it.
    let identity = Identity::load(&node.config.state_dir)
        .unwrap()
        .expect("an identity");
    assert_eq!(identity.file.generation, 0);
    hermitboxd::api::tls::server_config(&identity.server_tls().unwrap()).unwrap();
    identity.client_tls().unwrap();
}

/// A token as `scripts/fleet.ts token` prints it, for this control plane's secret; with
/// `--node`, it names the node it re-enrolls.
fn pasted(
    cp: &ControlPlane,
    secret: &str,
    deployment: &str,
    ca_pem: &str,
    node: Option<&str>,
) -> String {
    use base64::Engine;
    use sha2::Digest;
    let json = serde_json::json!({
        "u": cp.url,
        "h": hex::encode(sha2::Sha256::digest(ca_pem.as_bytes())),
        "d": deployment,
        "s": secret,
        "n": node,
    });
    format!(
        "bk1.{}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(json.to_string())
    )
}

#[tokio::test]
async fn a_pasted_token_sends_only_its_secret_once_it_names_this_deployment_and_ca() {
    let cp = ControlPlane::start().await;
    let node = Node::new(&cp);
    let write = |deployment: &str, ca_pem: &str| {
        std::fs::write(
            node.token_file(),
            pasted(&cp, &node.token, deployment, ca_pem, None),
        )
        .unwrap();
    };
    write("production", cp.ca_pem());
    let refused = format!(
        "{:#}",
        node.enroll()
            .await
            .expect_err("enrolled into another deployment")
    );
    assert!(refused.contains("deployment production"), "{refused}");
    write("test", &Ca::new("another CA").pem);
    let refused = format!(
        "{:#}",
        node.enroll().await.expect_err("enrolled under another CA")
    );
    assert!(refused.contains("different control planes"), "{refused}");
    assert!(
        cp.enrollments().is_empty(),
        "nothing is sent for a token this node can't use"
    );

    write("test", cp.ca_pem());
    let identity = node.enroll().await.unwrap();
    assert_eq!(
        cp.enrollments()[0].0,
        node.token,
        "the secret alone, as a bare token is sent"
    );
    assert_eq!(
        identity.node_id().as_str(),
        cp.node_of(&node.token).unwrap()
    );
    assert!(!node.token_file().exists(), "spent, and removed");
}

/// A host's /proc and /sys under `root`, as far as `join` reads them: one address per interface,
/// on its own /16, and 8 GB of memory.
fn host(root: &Path, addresses: &[(&str, [u8; 4])]) {
    let (mut trie, mut route) = (
        String::from("Main:\n"),
        String::from("Iface\tDestination\tGateway\tFlags\n"),
    );
    for (interface, ip) in addresses {
        trie += &format!(
            "     |-- {}\n        /32 host LOCAL\n",
            std::net::Ipv4Addr::from(*ip)
        );
        let network = u32::from_ne_bytes([ip[0], ip[1], 0, 0]);
        let mask = u32::from_ne_bytes([255, 255, 0, 0]);
        route +=
            &format!("{interface}\t{network:08X}\t00000000\t0001\t0\t0\t0\t{mask:08X}\t0\t0\t0\n");
        std::fs::create_dir_all(root.join("sys/class/net").join(interface)).unwrap();
    }
    std::fs::create_dir_all(root.join("proc/net")).unwrap();
    std::fs::write(root.join("proc/net/fib_trie"), trie).unwrap();
    std::fs::write(root.join("proc/net/route"), route).unwrap();
    std::fs::write(root.join("proc/meminfo"), "MemTotal:        8388608 kB\n").unwrap();
}

async fn join(
    root: &Path,
    token: String,
    address: Option<std::net::IpAddr>,
) -> anyhow::Result<String> {
    let options = hermitboxd::cli::join::Join {
        allow_images: vec!["ghcr.io/example/".into(), "alpine:".into()],
        agent_public_origin: None,
        token,
        address,
        config: hermitboxd::config::PATH.into(),
        root: root.to_owned(),
        start: false,
        systemctl: "systemctl".into(),
    };
    hermitboxd::cli::join::join(options).await
}

#[tokio::test]
async fn a_pasted_token_is_all_a_host_needs_to_join() {
    let cp = ControlPlane::start().await;
    let root = tempfile::tempdir().unwrap();
    let root = root.path();
    host(root, &[("enp7s0", [10, 0, 0, 5])]);
    let token = pasted(&cp, "secret", "production", cp.ca_pem(), None);
    let said = join(root, format!("{token}\n"), None).await.unwrap();

    let text = std::fs::read_to_string(root.join("etc/hermitboxd/hermitboxd.toml")).unwrap();
    let config = Config::parse(&text, Path::new("/etc/hermitboxd/hermitboxd.toml"), root).unwrap();
    assert_eq!(config.deployment_id, "production");
    assert!(
        text.contains("allowed_images = [\"ghcr.io/example/\", \"alpine:\"]"),
        "{text}"
    );
    assert_eq!(
        config.api.listen.to_string(),
        "10.0.0.5:7443",
        "worked out at each start, not written down"
    );
    assert!(!text.contains("10.0.0.5"), "{text}");
    let fleet = config.fleet.unwrap();
    assert_eq!(
        (fleet.url.as_str(), fleet.ca.to_str().unwrap()),
        (cp.url.as_str(), "/etc/hermitboxd/fleet-ca.pem")
    );
    assert_eq!(
        std::fs::read_to_string(root.join("etc/hermitboxd/fleet-ca.pem")).unwrap(),
        cp.ca_pem()
    );
    let written = root.join("var/lib/hermitboxd/enrollment-token");
    assert_eq!(
        std::fs::read_to_string(&written).unwrap(),
        token,
        "the whole token: enrollment checks it again"
    );
    assert_eq!(
        std::fs::metadata(&written).unwrap().permissions().mode() & 0o777,
        0o600
    );
    let unit =
        std::fs::read_to_string(root.join(hermitboxd::cli::join::UNIT.trim_start_matches('/')))
            .unwrap();
    assert!(
        unit.contains("ExecStart=/usr/local/bin/hermitboxd serve"),
        "{unit}"
    );
    assert!(
        said.contains("api.listen = \"10.0.0.5:7443\"    (the host's private address, on enp7s0)"),
        "{said}"
    );
    assert!(said.contains("systemctl enable --now hermitboxd"), "{said}");

    // Run again before enrolling, over an operator's own setting: it is kept.
    std::fs::write(
        root.join("etc/hermitboxd/hermitboxd.toml"),
        format!("{text}heartbeat_seconds = 2\n"),
    )
    .unwrap();
    let said = join(root, token.clone(), None).await.unwrap();
    assert!(
        said.contains("Kept /etc/hermitboxd/hermitboxd.toml"),
        "{said}"
    );
    assert!(
        std::fs::read_to_string(root.join("etc/hermitboxd/hermitboxd.toml"))
            .unwrap()
            .contains("heartbeat_seconds = 2")
    );

    // Enrolled, it changes nothing; a token for another deployment is refused.
    let key = KeyPair::generate_for(hermitboxd::certs::FLEET_KEY_ALGORITHM).unwrap();
    let name = "n1.nodes.production.fleet";
    let file = IdentityFile {
        node_id: "n1".into(),
        deployment_id: "production".into(),
        control_plane: cp.url.clone(),
        allowed_clients: vec![support::CLIENT.into()],
        enrolled_at: "2026-10-06T00:00:00Z".into(),
        generation: 0,
        ca_generation: 0,
    };
    let (server, client) = (
        cp.shared.ca.issue(&key, name, true),
        cp.shared.ca.issue(&key, name, false),
    );
    Identity::save(
        &root.join("var/lib/hermitboxd"),
        file,
        &key.serialize_pem(),
        &server,
        &client,
        cp.ca_pem(),
    )
    .unwrap();
    let said = join(root, token, None).await.unwrap();
    assert!(
        said.contains("already node n1 of deployment production: nothing changed"),
        "{said}"
    );
    let refused = join(
        root,
        pasted(&cp, "secret", "staging", cp.ca_pem(), None),
        None,
    )
    .await
    .unwrap_err()
    .to_string();
    assert!(
        refused.contains("already node n1 of deployment production, and the token is for staging"),
        "{refused}"
    );

    // A token that re-enrolls another node is refused; one for this node restarts hermitboxd.
    let refused = join(
        root,
        pasted(&cp, "again", "production", cp.ca_pem(), Some("n2")),
        None,
    )
    .await
    .unwrap_err();
    assert!(
        refused
            .to_string()
            .contains("this host is node n1, and the token re-enrolls node n2"),
        "{refused}"
    );
    let refused = join(
        root,
        pasted(&cp, "again", "production", cp.ca_pem(), Some("n1")),
        None,
    )
    .await
    .unwrap_err();
    assert!(
        refused.to_string().contains("without --no-start"),
        "{refused}"
    );
}

#[tokio::test]
async fn a_join_waits_for_an_endpoint_that_is_still_coming_up() {
    let cp = ControlPlane::start_after(Duration::from_secs(2)).await;
    let root = tempfile::tempdir().unwrap();
    host(root.path(), &[("enp7s0", [10, 0, 0, 5])]);
    join(
        root.path(),
        pasted(&cp, "secret", "production", cp.ca_pem(), None),
        None,
    )
    .await
    .unwrap();
    assert_eq!(
        std::fs::read_to_string(root.path().join("etc/hermitboxd/fleet-ca.pem")).unwrap(),
        cp.ca_pem()
    );
}

#[tokio::test]
async fn nothing_is_written_until_the_ca_and_the_address_are_certain() {
    let cp = ControlPlane::start().await;
    let root = tempfile::tempdir().unwrap();
    let root = root.path();
    host(
        root,
        &[("enp7s0", [10, 0, 0, 5]), ("enp8s0", [10, 1, 0, 5])],
    );
    let refused = join(root, "c2VjcmV0".into(), None)
        .await
        .unwrap_err()
        .to_string();
    assert!(
        refused.contains("bare token") && refused.contains("bk1."),
        "{refused}"
    );
    // Two private addresses: which one is the operator's to say.
    let token = pasted(&cp, "secret", "production", cp.ca_pem(), None);
    let refused = join(root, token.clone(), None)
        .await
        .unwrap_err()
        .to_string();
    assert!(
        refused.contains("10.0.0.5 (enp7s0), 10.1.0.5 (enp8s0)") && refused.contains("--address"),
        "{refused}"
    );
    // A token whose CA isn't the one the endpoint serves.
    let other = pasted(
        &cp,
        "secret",
        "production",
        &Ca::new("another CA").pem,
        None,
    );
    let refused = join(root, other, Some("10.1.0.5".parse().unwrap()))
        .await
        .unwrap_err()
        .to_string();
    assert!(refused.contains("not the one the token names"), "{refused}");
    assert!(
        !root.join("etc").exists() && !root.join("var").exists(),
        "nothing written"
    );

    join(root, token, Some("10.1.0.5".parse().unwrap()))
        .await
        .unwrap();
    let text = std::fs::read_to_string(root.join("etc/hermitboxd/hermitboxd.toml")).unwrap();
    let config = Config::parse(&text, Path::new("/etc/hermitboxd/hermitboxd.toml"), root).unwrap();
    assert_eq!(config.api.listen.to_string(), "10.1.0.5:7443");
    assert_eq!(
        config.network.edge_ips,
        vec!["10.1.0.5".parse::<std::net::IpAddr>().unwrap()]
    );
    assert!(
        config
            .inferred
            .iter()
            .all(|i| i.key == "capacity.reserved_memory_mb"),
        "{:?}",
        config.inferred
    );
}

#[tokio::test]
async fn three_phase_ca_rotation_over_live_mtls_keeps_service_up_and_retires_old_ca() {
    let cp = ControlPlane::start().await;
    let node = Node::new(&cp);
    let enrolled = node.enroll().await.unwrap();
    assert_eq!(enrolled.file.ca_generation, 0);
    assert_eq!(enrolled.ca_cert_path(), node.identity_dir().join("ca.pem"));

    let name = format!("{}.nodes.test.fleet", enrolled.node_id());
    let serving = node.serve(enrolled, &cp).await;

    let ca1 = cp.shared.ca.clone();
    let ca2 = Arc::new(Ca::new("rotated fleet CA"));
    let ca3 = Arc::new(Ca::new("stranger fleet CA"));

    // Phase 0: CA1 only accepts CA1 client certs and refuses CA2.
    serving.try_connect(&ca1, &ca1.pem, &name).await.unwrap();
    assert!(serving.try_connect(&ca2, &ca1.pem, &name).await.is_err());

    // Phase 1: Overlap [CA1, CA2] still issued by CA1 swaps API trust verifier live.
    let overlap12 = format!("{}\n{}", ca1.pem.trim_end(), ca2.pem);
    cp.rotate_ca(ca1.clone(), &overlap12, overlap12.clone());
    serving.credentials.renew(&cp.url).await.unwrap();

    let id1 = Identity::load(&node.config.state_dir).unwrap().unwrap();
    assert_eq!((id1.file.generation, id1.file.ca_generation), (1, 1));
    assert!(!node.identity_dir().join("ca.pem").exists());
    assert!(node.identity_dir().join("ca-1.pem").exists());
    let ca12_certs: Vec<CertificateDer<'static>> =
        CertificateDer::pem_slice_iter(overlap12.as_bytes())
            .map(Result::unwrap)
            .collect();
    assert_eq!(
        id1.ca_sha256(),
        Some(hermitboxd::fleet::identity::ca_bundle_sha256(&ca12_certs))
    );
    serving.try_connect(&ca1, &overlap12, &name).await.unwrap();
    serving.try_connect(&ca2, &overlap12, &name).await.unwrap();

    // Phase 2: Switch issuer to CA2 ([CA2, CA1]): canonical set hash unchanged -> ca_generation stays 1.
    let overlap21 = format!("{}\n{}", ca2.pem.trim_end(), ca1.pem);
    cp.rotate_ca(ca2.clone(), &overlap21, overlap21.clone());
    serving.credentials.renew(&cp.url).await.unwrap();

    let id2 = Identity::load(&node.config.state_dir).unwrap().unwrap();
    assert_eq!((id2.file.generation, id2.file.ca_generation), (2, 1));
    serving.try_connect(&ca1, &overlap21, &name).await.unwrap();
    // New server cert verifies against CA2 alone.
    serving.try_connect(&ca2, &ca2.pem, &name).await.unwrap();

    // Negative check: disjoint CA3 bundle must be refused without changing identity files.
    cp.rotate_ca(ca2.clone(), &overlap21, ca3.pem.clone());
    let err = format!(
        "{:#}",
        serving
            .credentials
            .renew(&cp.url)
            .await
            .expect_err("disjoint CA bundle must be refused")
    );
    assert!(err.contains("disjoint CA bundle"), "{err}");
    let after_refusal = Identity::load(&node.config.state_dir).unwrap().unwrap();
    assert_eq!(
        (
            after_refusal.file.generation,
            after_refusal.file.ca_generation
        ),
        (2, 1)
    );

    // Phase 3: Retire CA1 ([CA2] only) -> ca-2.pem replaces ca-1.pem and CA1 client certs fail TLS.
    cp.rotate_ca(ca2.clone(), &ca2.pem, ca2.pem.clone());
    serving.credentials.renew(&cp.url).await.unwrap();

    let id3 = Identity::load(&node.config.state_dir).unwrap().unwrap();
    assert_eq!((id3.file.generation, id3.file.ca_generation), (3, 2));
    assert!(!node.identity_dir().join("ca-1.pem").exists());
    assert!(node.identity_dir().join("ca-2.pem").exists());
    assert!(serving.try_connect(&ca1, &ca2.pem, &name).await.is_err());
    serving.try_connect(&ca2, &ca2.pem, &name).await.unwrap();

    // Verify background heartbeat loop also succeeds against the CA2-only ControlPlane.
    let final_client = certificate(&id3.client_cert_path());
    cp.until("a heartbeat under the retired CA2 client cert", |s| {
        s.beats.last().is_some_and(|c| *c == final_client)
    })
    .await;
    serving.stop.cancel();
}
