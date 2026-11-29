// SPDX-License-Identifier: AGPL-3.0-only
//! Manager identity, format and policy checks with independently observable fake backends.
//! Real Docker/process/Wasm coexistence is deployment acceptance, not established by this fixture.
mod support;
use hermitboxd::manager::{Precondition, Records};
use hermitboxd::protocol::Isolation;
use hermitboxd::runtime::{ContainerRuntime, RuntimeError, fake::FakeRuntime, router::Router};
use std::sync::Arc;

fn spec(tier: Option<&str>) -> hermitboxd::protocol::WorkloadSpec {
    let mut value = support::spec_json();
    if let Some(tier) = tier {
        value["isolation"] = tier.into();
        if !matches!(tier, "container" | "gvisor" | "vm") {
            value["image"] = "".into();
        }
    }
    value["resources"] = serde_json::json!({"memoryMb": 128});
    serde_json::from_value(value).unwrap()
}

#[tokio::test]
async fn a_saved_workload_requires_the_tier_chosen_at_creation() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = Arc::new(FakeRuntime::new());
    let manager = support::manager_on(dir.path(), runtime, "runtime = 'container'");
    manager.reconcile(Records::FromDisk).await;
    let id = support::id("default-tier");
    manager
        .ensure(id.clone(), spec(None), Precondition::None, None)
        .await
        .unwrap();
    let path = manager.store.workload_dir(&id).join("workload.json");
    let mut saved: serde_json::Value =
        serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    assert_eq!(saved["isolation"], "container");
    saved.as_object_mut().unwrap().remove("isolation");
    assert!(
        serde_json::from_value::<hermitboxd::store::WorkloadRecord>(saved.clone()).is_err(),
        "missing workload tier"
    );
    saved["isolation"] = serde_json::Value::Null;
    assert!(
        serde_json::from_value::<hermitboxd::store::WorkloadRecord>(saved).is_err(),
        "null workload tier"
    );
}

#[tokio::test]
async fn tiers_share_one_manager_and_keep_their_identity_after_restart() {
    let dir = tempfile::tempdir().unwrap();
    let container = Arc::new(FakeRuntime::new());
    let process = Arc::new(FakeRuntime::new().with_isolation(Isolation::Process));
    let wasm = Arc::new(FakeRuntime::new().with_isolation(Isolation::Wasm));
    let vm = Arc::new(FakeRuntime::new().with_isolation(Isolation::Vm));
    let gvisor = Arc::new(FakeRuntime::new().with_isolation(Isolation::Gvisor));
    let router = Arc::new(
        Router::new(vec![
            container.clone(),
            gvisor.clone(),
            process.clone(),
            wasm.clone(),
            vm.clone(),
        ])
        .unwrap(),
    );
    let manager = support::manager_on(dir.path(), router, "runtime = 'auto'");
    assert!(manager.reconcile(Records::FromDisk).await.error.is_none());
    let legacy = spec(None);
    let digest = legacy.record().digest();
    manager
        .ensure(support::id("legacy"), legacy, Precondition::None, None)
        .await
        .unwrap();
    for tier in ["container", "gvisor", "process", "wasm", "vm"] {
        let id = support::id(tier);
        manager
            .ensure(id.clone(), spec(Some(tier)), Precondition::None, None)
            .await
            .unwrap();
        manager.start(id.clone(), None).await.unwrap();
        let view = serde_json::to_value(manager.view(&id).unwrap()).unwrap();
        assert_eq!(
            view["isolation"].as_str(),
            Some(tier),
            "each node view reports its persisted tier"
        );
        assert_eq!(
            view["guarantees"]["private-network"],
            tier == "container" || tier == "gvisor"
        );
        assert_eq!(view["guarantees"]["cpu-limit"], false);
    }
    assert_eq!(
        manager.view(&support::id("legacy")).unwrap().spec_digest,
        digest
    );
    assert_eq!(
        gvisor.count_calls("create "),
        1,
        "a gvisor request reaches only the gvisor backend"
    );
    assert_eq!(container.count_calls("create "), 2);
    assert_eq!(process.count_calls("create "), 1);
    assert_eq!(wasm.count_calls("create "), 1);
    assert_eq!(vm.count_calls("create "), 1);
    let refused = manager
        .ensure(
            support::id("process"),
            spec(Some("wasm")),
            Precondition::None,
            None,
        )
        .await;
    tier_refusal(refused.unwrap_err(), "process");
    assert_eq!(wasm.count_calls("create "), 1);
    drop(manager);
    let router = Arc::new(
        Router::new(vec![
            vm.clone(),
            wasm.clone(),
            process.clone(),
            container.clone(),
        ])
        .unwrap(),
    );
    let restarted = support::manager_on(dir.path(), router, "runtime = 'auto'");
    assert!(restarted.reconcile(Records::FromDisk).await.error.is_none());
    let mut no_choice = serde_json::to_value(spec(Some("process")).record()).unwrap();
    no_choice.as_object_mut().unwrap().remove("isolation");
    no_choice.as_object_mut().unwrap().remove("secretNames");
    let no_choice = serde_json::from_value(no_choice).unwrap();
    restarted
        .ensure(support::id("process"), no_choice, Precondition::None, None)
        .await
        .unwrap();
    assert_eq!(
        serde_json::to_value(restarted.view(&support::id("process")).unwrap()).unwrap()["isolation"],
        "process"
    );
    assert_eq!(
        restarted.view(&support::id("legacy")).unwrap().spec_digest,
        digest
    );
}

#[tokio::test]
async fn a_missing_recorded_backend_is_refused_without_using_the_default() {
    let dir = tempfile::tempdir().unwrap();
    let process = Arc::new(FakeRuntime::new().with_isolation(Isolation::Process));
    let first = support::manager_on(dir.path(), process.clone(), "runtime = 'process'");
    first.reconcile(Records::FromDisk).await;
    first
        .ensure(
            support::id("bound"),
            spec(Some("process")),
            Precondition::None,
            None,
        )
        .await
        .unwrap();
    drop(first);
    let container = Arc::new(FakeRuntime::new());
    let router = Arc::new(Router::new(vec![container.clone()]).unwrap());
    let second = support::manager_on(dir.path(), router, "runtime = 'auto'");
    second.reconcile(Records::FromDisk).await;
    tier_refusal(
        second
            .ensure(support::id("bound"), spec(None), Precondition::None, None)
            .await
            .unwrap_err(),
        "process",
    );
    assert_eq!(container.count_calls("create "), 0);
    assert_eq!(container.count_calls("start "), 0);
}

fn tier_refusal(error: hermitboxd::manager::NodeError, tier: &str) {
    let hermitboxd::manager::NodeError::Invalid(fields) = error else {
        panic!("unexpected refusal: {error:?}");
    };
    let fields = serde_json::to_value(fields).unwrap();
    assert_eq!(fields[0]["field"], "isolation");
    assert!(fields[0]["problem"].as_str().unwrap().contains(tier));
}

#[tokio::test]
async fn explicit_process_and_container_configuration_stays_single_tier() {
    for tier in ["process", "container"] {
        let dir = tempfile::tempdir().unwrap();
        let config = support::config(dir.path(), &format!("runtime = '{tier}'"));
        std::fs::create_dir_all(&config.state_dir).unwrap();
        let runtime = hermitboxd::runtime::configured::create(&config)
            .await
            .unwrap();
        assert_eq!(runtime.isolation(), tier);
        assert_eq!(runtime.tiers(), vec![tier]);
        assert!(!runtime.multi_tier());
    }
}

#[tokio::test]
async fn a_backend_outage_and_identity_collision_cannot_redirect_a_mutation() {
    let container = Arc::new(FakeRuntime::new());
    let process = Arc::new(FakeRuntime::new().with_isolation(Isolation::Process));
    let router = Router::new(vec![container.clone(), process.clone()]).unwrap();
    assert!(router.info().await.is_ok());
    router
        .bind("bound", Some("runtime-id"), "container")
        .unwrap();
    assert!(router.bind("other", Some("runtime-id"), "process").is_err());
    assert!(router.kill("other").await.is_err());
    assert_eq!(process.count_calls("kill "), 0);
    process.set_available(false);
    assert!(
        router
            .info()
            .await
            .unwrap_err()
            .to_string()
            .contains("process")
    );
    assert!(router.kill("runtime-id").await.is_err());
    assert_eq!(container.count_calls("kill "), 1);
    assert_eq!(process.count_calls("kill "), 0);
}

#[tokio::test]
async fn changing_to_a_single_backend_cannot_redirect_saved_workloads() {
    let dir = tempfile::tempdir().unwrap();
    let process = Arc::new(FakeRuntime::new().with_isolation(Isolation::Process));
    let first = support::manager_on(dir.path(), process.clone(), "runtime = 'process'");
    first.reconcile(Records::FromDisk).await;
    let id = support::id("saved-process");
    first
        .ensure(id.clone(), spec(Some("process")), Precondition::None, None)
        .await
        .unwrap();
    first.start(id.clone(), None).await.unwrap();
    drop(first);
    let container = Arc::new(FakeRuntime::new());
    let second = support::manager_on(dir.path(), container.clone(), "runtime = 'container'");
    let report = second.reconcile(Records::FromDisk).await;
    assert!(report.error.as_deref().unwrap().contains("process"));
    assert!(second.start(id.clone(), None).await.is_err());
    assert!(second.kill(id.clone(), None).await.is_err());
    assert!(
        second
            .delete(
                id.clone(),
                hermitboxd::protocol::DataDisposition::Delete,
                Some(id.to_string()),
                None
            )
            .await
            .is_err()
    );
    tier_refusal(
        second
            .ensure(id, spec(None), Precondition::None, None)
            .await
            .unwrap_err(),
        "process",
    );
    for verb in ["create ", "start ", "kill ", "remove "] {
        assert_eq!(container.count_calls(verb), 0);
    }
    assert_eq!(process.count_calls("kill "), 0);
    assert_eq!(process.count_calls("remove "), 0);
}

struct SameName {
    _directories: [tempfile::TempDir; 2],
    container: Arc<FakeRuntime>,
    process: Arc<FakeRuntime>,
    record: hermitboxd::store::WorkloadRecord,
}

async fn same_name_backends() -> SameName {
    let directories = [tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap()];
    let container = Arc::new(FakeRuntime::new());
    let process = Arc::new(FakeRuntime::new().with_isolation(Isolation::Process));
    let first = support::manager_on(
        directories[0].path(),
        container.clone(),
        "runtime = 'container'",
    );
    let second = support::manager_on(
        directories[1].path(),
        process.clone(),
        "runtime = 'process'",
    );
    first.reconcile(Records::FromDisk).await;
    second.reconcile(Records::FromDisk).await;
    first
        .ensure(
            support::id("same-name"),
            spec(Some("container")),
            Precondition::None,
            None,
        )
        .await
        .unwrap();
    second
        .ensure(
            support::id("same-name"),
            spec(Some("process")),
            Precondition::None,
            None,
        )
        .await
        .unwrap();
    let record = first.store.load_all().unwrap().0.pop().unwrap();
    assert!(process.container(&record.container_name).is_some());
    SameName {
        _directories: directories,
        container,
        process,
        record,
    }
}

#[tokio::test]
async fn inspection_discovery_failure_cannot_publish_a_partial_route() {
    let f = same_name_backends().await;
    let router = Router::new(vec![f.container.clone(), f.process.clone()]).unwrap();
    let inspected = router.inspect(&f.record.container_name).await;
    let _ = router.start(&f.record.container_name).await;
    assert_eq!(f.container.count_calls("start "), 0);
    assert_eq!(f.process.count_calls("start "), 0);
    assert!(matches!(inspected, Err(RuntimeError::Conflict(_))));
}

#[tokio::test]
async fn list_discovery_failure_cannot_publish_a_partial_route() {
    let f = same_name_backends().await;
    let router = Router::new(vec![f.container.clone(), f.process.clone()]).unwrap();
    let listed = router.list(&[]).await;
    let _ = router.start(&f.record.container_name).await;
    assert_eq!(f.container.count_calls("start "), 0);
    assert_eq!(f.process.count_calls("start "), 0);
    assert!(matches!(listed, Err(RuntimeError::Conflict(_))));
}

#[tokio::test]
async fn list_discovery_cannot_redirect_a_recorded_tier_to_another_backend() {
    let f = same_name_backends().await;
    f.container.vanish(&f.record.container_name);
    let router = Router::new(vec![f.container.clone(), f.process.clone()]).unwrap();
    router
        .bind(
            &f.record.container_name,
            f.record.container_id.as_deref(),
            "container",
        )
        .unwrap();
    let listed = router.list(&[]).await;
    let _ = router.start(&f.record.container_name).await;
    assert_eq!(f.process.count_calls("start "), 0);
    assert!(matches!(listed, Err(RuntimeError::Conflict(_))));
    assert_eq!(
        router.bound_isolation(&f.record.container_name),
        Some("container")
    );
}

#[tokio::test]
async fn an_engine_outage_leaves_other_tiers_serving_and_preserves_saved_compute() {
    use hermitboxd::protocol::WorkloadState;
    let dir = tempfile::tempdir().unwrap();
    let container = Arc::new(FakeRuntime::new());
    let process = Arc::new(FakeRuntime::new().with_isolation(Isolation::Process));
    let wasm = Arc::new(FakeRuntime::new().with_isolation(Isolation::Wasm));
    let router =
        Arc::new(Router::new(vec![container.clone(), process.clone(), wasm.clone()]).unwrap());
    let manager = support::manager_on(dir.path(), router.clone(), "runtime = 'auto'");
    assert!(manager.reconcile(Records::FromDisk).await.error.is_none());
    for tier in ["container", "process", "wasm"] {
        manager
            .ensure(
                support::id(tier),
                spec(Some(tier)),
                Precondition::None,
                None,
            )
            .await
            .unwrap();
        manager.start(support::id(tier), None).await.unwrap();
    }
    let before = manager.view(&support::id("container")).unwrap();
    container.set_available(false);
    let health = manager.health().await;
    assert_eq!(health.status, "ok");
    assert!(!manager.features().contains(&"tier-container".into()));
    assert!(manager.features().contains(&"tier-process".into()));
    assert!(manager.features().contains(&"tier-wasm".into()));
    assert_eq!(
        manager.view(&support::id("container")).unwrap().state,
        WorkloadState::Unknown
    );
    assert!(manager.reconcile(Records::InMemory).await.error.is_none());
    assert!(manager.start(support::id("container"), None).await.is_err());
    for tier in ["process", "wasm"] {
        assert_eq!(
            manager.view(&support::id(tier)).unwrap().state,
            WorkloadState::Running
        );
        manager.stop(support::id(tier), None, None).await.unwrap();
        manager.start(support::id(tier), None).await.unwrap();
        assert_eq!(
            manager.view(&support::id(tier)).unwrap().state,
            WorkloadState::Running
        );
    }
    let during = manager.view(&support::id("container")).unwrap();
    assert_eq!(during.locate.container_id, before.locate.container_id);
    assert!(during.guarantees.values().all(|on| !on));
    assert_eq!(during.generation, before.generation);
    assert_eq!(during.spec_digest, before.spec_digest);
    assert!(
        !during
            .issues
            .iter()
            .any(|issue| issue.code == hermitboxd::protocol::IssueCode::ContainerMissing)
    );
    container.set_available(true);
    assert!(
        !manager.features().contains(&"tier-container".into()),
        "health alone cannot publish stale observations"
    );
    assert_eq!(
        manager.view(&support::id("container")).unwrap().state,
        WorkloadState::Unknown
    );
    assert!(manager.reconcile(Records::InMemory).await.error.is_none());
    assert_eq!(
        manager.view(&support::id("container")).unwrap().state,
        WorkloadState::Running
    );
    assert!(manager.features().contains(&"tier-container".into()));
    assert_eq!(container.count_calls("create "), 1);
    assert_eq!(process.count_calls("create "), 1);
    assert_eq!(wasm.count_calls("create "), 1);
}

#[tokio::test]
async fn stalled_metrics_do_not_delay_a_tiers_withdrawal_or_background_shutdown() {
    use hermitboxd::protocol::{Guarantee, WorkloadState};
    use std::time::Duration;
    use tokio::time::{sleep, timeout};
    use tokio_util::sync::CancellationToken;

    let dir = tempfile::tempdir().unwrap();
    let container = Arc::new(FakeRuntime::new());
    let process = Arc::new(FakeRuntime::new().with_isolation(Isolation::Process));
    let router = Arc::new(Router::new(vec![container.clone(), process]).unwrap());
    let manager = support::manager_on(
        dir.path(),
        router,
        "runtime = 'auto'\n[intervals]\nresync_seconds = 5\nstats_seconds = 5\n",
    );
    assert!(manager.reconcile(Records::FromDisk).await.error.is_none());
    for tier in ["container", "process"] {
        manager
            .ensure(
                support::id(tier),
                spec(Some(tier)),
                Precondition::None,
                None,
            )
            .await
            .unwrap();
        manager.start(support::id(tier), None).await.unwrap();
    }
    let id = support::id("container");
    let before = manager.view(&id).unwrap();
    let gate = container.stats_gate.write().await;
    let cancel = CancellationToken::new();
    let _cancel_on_drop = cancel.clone().drop_guard();
    let mut periodic = tokio::spawn(hermitboxd::reconcile::periodic(
        manager.clone(),
        cancel.clone(),
    ));
    let entered = timeout(Duration::from_secs(15), async {
        while container.count_calls("stats ") == 0 {
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await;
    container.set_available(false);
    // The real periodic loop must make its next health observation while the metrics call
    // remains blocked, rather than waiting for one or more engine stats deadlines.
    let withdrawn = timeout(Duration::from_secs(15), async {
        while manager.features().contains(&"tier-container".into()) {
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await;
    let during = manager.view(&id).unwrap();
    let process_serving = manager.features().contains(&"tier-process".into())
        && manager.view(&support::id("process")).unwrap().state == WorkloadState::Running;
    cancel.cancel();
    let stopped = match timeout(Duration::from_secs(1), &mut periodic).await {
        Ok(result) => result.is_ok(),
        Err(_) => {
            periodic.abort();
            let _ = periodic.await;
            false
        }
    };
    drop(gate);
    assert!(
        entered.is_ok(),
        "The metrics call entered before the engine outage"
    );
    assert!(
        withdrawn.is_ok(),
        "Health reconciliation is independent of a blocked metrics call"
    );
    assert!(!during.guarantees[&Guarantee::PrivatePids]);
    assert_eq!(during.state, WorkloadState::Unknown);
    assert_eq!(during.locate.container_id, before.locate.container_id);
    assert!(
        process_serving,
        "The healthy tier remains available during the engine outage"
    );
    assert!(
        stopped,
        "Cancellation drops the blocked background measurement"
    );
}

#[tokio::test]
async fn all_tiers_down_degrades_the_node_and_one_recovered_tier_can_reconcile() {
    let dir = tempfile::tempdir().unwrap();
    let container = Arc::new(FakeRuntime::new());
    let process = Arc::new(FakeRuntime::new().with_isolation(Isolation::Process));
    let router = Arc::new(Router::new(vec![container.clone(), process.clone()]).unwrap());
    let manager = support::manager_on(dir.path(), router, "runtime = 'auto'");
    assert!(manager.reconcile(Records::FromDisk).await.error.is_none());
    container.set_available(false);
    process.set_available(false);
    assert_eq!(manager.health().await.status, "degraded");
    assert!(manager.reconcile(Records::InMemory).await.error.is_some());
    process.set_available(true);
    assert!(manager.reconcile(Records::InMemory).await.error.is_none());
    assert_eq!(manager.health().await.status, "ok");
    manager
        .ensure(
            support::id("new-process"),
            spec(Some("process")),
            Precondition::None,
            None,
        )
        .await
        .unwrap();
    manager
        .start(support::id("new-process"), None)
        .await
        .unwrap();
    assert_eq!(container.count_calls("create "), 0);
    assert_eq!(process.count_calls("create "), 1);
}

#[tokio::test]
async fn successful_inventory_on_an_unready_tier_preserves_its_saved_record() {
    let dir = tempfile::tempdir().unwrap();
    let process = Arc::new(FakeRuntime::new().with_isolation(Isolation::Process));
    let router =
        Arc::new(Router::new(vec![Arc::new(FakeRuntime::new()), process.clone()]).unwrap());
    let manager = support::manager_on(dir.path(), router, "runtime = 'auto'");
    assert!(manager.reconcile(Records::FromDisk).await.error.is_none());
    let id = support::id("saved-process");
    manager
        .ensure(id.clone(), spec(Some("process")), Precondition::None, None)
        .await
        .unwrap();
    manager.start(id.clone(), None).await.unwrap();
    manager.stop(id.clone(), None, None).await.unwrap();
    let path = manager.store.workload_dir(&id).join("workload.json");
    let before = std::fs::read(&path).unwrap();

    process
        .info_unavailable
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let report = manager.reconcile(Records::InMemory).await;
    assert_eq!(report.error, None);
    assert!(
        !manager
            .features()
            .iter()
            .any(|feature| feature == "tier-process")
    );
    assert_eq!(
        report.adopted, 0,
        "the listed process workload already has a saved record"
    );
    assert_eq!(std::fs::read(path).unwrap(), before);
}

#[tokio::test]
async fn restarting_with_an_unreadable_engine_keeps_its_record_bytes_and_route() {
    let dir = tempfile::tempdir().unwrap();
    let container = Arc::new(FakeRuntime::new());
    let process = Arc::new(FakeRuntime::new().with_isolation(Isolation::Process));
    let router = Arc::new(Router::new(vec![container.clone(), process.clone()]).unwrap());
    let manager = support::manager_on(dir.path(), router, "runtime = 'auto'");
    assert!(manager.reconcile(Records::FromDisk).await.error.is_none());
    let id = support::id("saved");
    manager
        .ensure(
            id.clone(),
            spec(Some("container")),
            Precondition::None,
            None,
        )
        .await
        .unwrap();
    manager.start(id.clone(), None).await.unwrap();
    let path = manager.store.workload_dir(&id).join("workload.json");
    let before = std::fs::read(&path).unwrap();
    drop(manager);
    container.set_available(false);
    let router = Arc::new(Router::new(vec![process.clone(), container.clone()]).unwrap());
    let manager = support::manager_on(dir.path(), router, "runtime = 'auto'");
    assert!(manager.reconcile(Records::FromDisk).await.error.is_none());
    assert_eq!(std::fs::read(path).unwrap(), before);
    assert_eq!(
        manager.view(&id).unwrap().state,
        hermitboxd::protocol::WorkloadState::Unknown
    );
    assert!(manager.start(id.clone(), None).await.is_err());
    assert_eq!(process.count_calls("start "), 0);
    assert_eq!(process.count_calls("create "), 0);
    container.set_available(true);
    assert!(manager.reconcile(Records::InMemory).await.error.is_none());
    assert_eq!(
        manager.view(&id).unwrap().state,
        hermitboxd::protocol::WorkloadState::Running
    );
    assert_eq!(container.count_calls("create "), 1);
}

#[tokio::test]
async fn a_crash_discovered_after_an_engine_outage_is_not_a_watched_failure() {
    let dir = tempfile::tempdir().unwrap();
    let container = Arc::new(FakeRuntime::new());
    let process = Arc::new(FakeRuntime::new().with_isolation(Isolation::Process));
    let router = Arc::new(Router::new(vec![container.clone(), process]).unwrap());
    let manager = support::manager_on(dir.path(), router, "runtime = 'auto'");
    assert!(manager.reconcile(Records::FromDisk).await.error.is_none());
    let mut value = support::spec_json();
    value["isolation"] = "container".into();
    value["restart"] = serde_json::json!({"policy": "on-failure", "maxRetries": 3});
    let id = support::id("unwatched");
    manager
        .ensure(
            id.clone(),
            serde_json::from_value(value).unwrap(),
            Precondition::None,
            None,
        )
        .await
        .unwrap();
    manager.start(id.clone(), None).await.unwrap();
    let name = manager.view(&id).unwrap().locate.container_name;
    container.set_available(false);
    assert_eq!(manager.health().await.status, "ok");
    container.crash(&name, 1, false);
    container.set_available(true);
    assert!(manager.reconcile(Records::InMemory).await.error.is_none());
    let view = manager.view(&id).unwrap();
    assert_eq!(view.state, hermitboxd::protocol::WorkloadState::Crashed);
    assert_eq!(view.last_failure_at, None);
    assert_eq!(view.restart_count, 0);
}

#[tokio::test]
async fn mixed_health_requires_one_tier_with_both_info_and_inventory() {
    let dir = tempfile::tempdir().unwrap();
    let process = Arc::new(FakeRuntime::new().with_isolation(Isolation::Process));
    let wasm = Arc::new(FakeRuntime::new().with_isolation(Isolation::Wasm));
    let router = Arc::new(Router::new(vec![process.clone(), wasm.clone()]).unwrap());
    let manager = support::manager_on(dir.path(), router, "runtime = 'auto'");
    assert!(manager.reconcile(Records::FromDisk).await.error.is_none());
    wasm.set_available(false);
    let health = manager.health().await;
    let features = manager.features();
    assert!(health.docker && features.iter().any(|f| f == "tier-process"));
    assert!(!features.iter().any(|f| f == "tier-wasm"));

    wasm.set_available(true);
    process
        .info_unavailable
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let health = manager.health().await;
    let features = manager.features();
    assert!(health.reconciled && features.iter().any(|f| f == "default-tier-process"));
    assert!(
        !features
            .iter()
            .any(|f| f == "tier-process" || f == "tier-wasm")
    );
    assert!(
        !health.docker,
        "a tier with info but no current inventory cannot admit placement"
    );
    let heartbeat = || {
        let report = hermitboxd::fleet::heartbeat::heartbeat_report(
            &manager,
            &manager.config.node_id,
            "session",
            None,
            1,
        );
        serde_json::to_value(report).unwrap()
    };
    assert_eq!(heartbeat()["runtimeUp"], false);

    assert!(manager.reconcile(Records::InMemory).await.error.is_none());
    let health = manager.health().await;
    assert!(health.docker && manager.features().iter().any(|f| f == "tier-wasm"));
    assert_eq!(heartbeat()["runtimeUp"], true);
}

#[tokio::test]
async fn mixed_restart_accounts_for_compute_on_a_readable_unready_tier() {
    let dir = tempfile::tempdir().unwrap();
    let process = Arc::new(FakeRuntime::new().with_isolation(Isolation::Process));
    let container = Arc::new(FakeRuntime::new());
    let node = || {
        let router = Arc::new(Router::new(vec![container.clone(), process.clone()]).unwrap());
        support::manager_on(
            dir.path(),
            router,
            "runtime = 'auto'\n[capacity]\nallocatable_memory_mb = 256\nreserved_memory_mb = 0\n[intervals]\nresync_seconds = 5",
        )
    };
    let first = node();
    assert_eq!(first.reconcile(Records::FromDisk).await.error, None);
    let other = support::id("other");
    first
        .ensure(
            other.clone(),
            spec(Some("container")),
            Precondition::None,
            None,
        )
        .await
        .unwrap();
    for name in ["live", "paused"] {
        let id = support::id(name);
        first
            .ensure(id.clone(), spec(Some("process")), Precondition::None, None)
            .await
            .unwrap();
        first.start(id, None).await.unwrap();
    }
    let paused = support::id("paused");
    let name = first.view(&paused).unwrap().locate.container_name;
    process.pause(&name).await.unwrap();
    process.mark_private_network(&name);
    assert_eq!(first.reconcile(Records::InMemory).await.error, None);
    assert!(
        first.view(&paused).unwrap().guarantees[&hermitboxd::protocol::Guarantee::PrivateNetwork]
    );
    let path = first.store.workload_dir(&paused).join("workload.json");
    let before = std::fs::read(&path).unwrap();
    let live = support::id("live");
    let live_name = first.view(&live).unwrap().locate.container_name;
    process.set_available(false);
    assert!(first.fence(live.clone(), 2).await.is_err());
    assert_eq!(first.view(&live).unwrap().superseded_by, Some(2));
    process.set_available(true);
    drop(first);

    process
        .info_unavailable
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let restarted = node();
    let report = restarted.reconcile(Records::FromDisk).await;
    assert_eq!(report.error, None);
    assert_eq!(report.adopted, 0);
    assert!(
        !restarted
            .features()
            .iter()
            .any(|feature| feature == "tier-process")
    );
    assert!(
        !restarted.view(&paused).unwrap().guarantees
            [&hermitboxd::protocol::Guarantee::PrivateNetwork]
    );
    assert_eq!(
        restarted.capacity().running_memory_mb,
        256,
        "readable running and paused workloads retain their capacity"
    );
    assert!(matches!(
        restarted.start(other.clone(), None).await,
        Err(hermitboxd::manager::NodeError::InsufficientCapacity(_))
    ));
    process.set_available(false);
    assert_eq!(restarted.reconcile(Records::InMemory).await.error, None);
    assert_eq!(
        restarted.capacity().running_memory_mb,
        256,
        "unreadable inventory cannot release the last observation"
    );

    process.set_available(true);
    process.kill(&name).await.unwrap();
    assert_eq!(restarted.reconcile(Records::InMemory).await.error, None);
    assert_eq!(
        restarted.capacity().running_memory_mb,
        128,
        "confirmed exit releases only that workload's memory"
    );
    assert!(restarted.start(other, None).await.unwrap().changed);
    assert_eq!(std::fs::read(path).unwrap(), before);

    // Periodic reconciliation must still finish the fence that was persisted before restart.
    let cancel = tokio_util::sync::CancellationToken::new();
    let _cancel_on_drop = cancel.clone().drop_guard();
    let periodic = tokio::spawn(hermitboxd::reconcile::periodic(restarted, cancel.clone()));
    support::eventually(
        "saved fence stops the unready tier's live copy",
        async || {
            let status = process.container(&live_name).unwrap().status;
            (
                status == hermitboxd::runtime::ContainerStatus::Exited,
                status,
            )
        },
    )
    .await;
    cancel.cancel();
    periodic.await.unwrap();
}

#[tokio::test]
async fn readable_unready_inventory_resolves_only_finished_start_reservations() {
    let dir = tempfile::tempdir().unwrap();
    let process = Arc::new(FakeRuntime::new().with_isolation(Isolation::Process));
    let router =
        Arc::new(Router::new(vec![Arc::new(FakeRuntime::new()), process.clone()]).unwrap());
    let manager = support::manager_on(dir.path(), router, "runtime = 'auto'");
    assert_eq!(manager.reconcile(Records::FromDisk).await.error, None);
    let id = support::id("starting");
    manager
        .ensure(id.clone(), spec(Some("process")), Precondition::None, None)
        .await
        .unwrap();
    let name = manager.view(&id).unwrap().locate.container_name;
    let gate = process.start_gate.write().await;
    let starting = manager.clone();
    let start = tokio::spawn(async move { starting.start(id, None).await });
    support::eventually("fake process start is in flight", async || {
        let calls = process.count_calls("start ");
        (calls == 1, calls)
    })
    .await;
    process
        .info_unavailable
        .store(true, std::sync::atomic::Ordering::SeqCst);
    assert_eq!(manager.reconcile(Records::InMemory).await.error, None);
    assert_eq!(
        manager.capacity().running_memory_mb,
        128,
        "a listed Created cannot release an active reservation"
    );

    process.set_available(false);
    drop(gate);
    assert!(matches!(
        start.await.unwrap(),
        Err(hermitboxd::manager::NodeError::RuntimeUnavailable(_))
    ));
    assert_eq!(manager.reconcile(Records::InMemory).await.error, None);
    assert_eq!(
        manager.capacity().running_memory_mb,
        128,
        "an unknown outcome remains charged"
    );
    process.set_available(true);
    process.kill(&name).await.unwrap();
    assert_eq!(manager.reconcile(Records::InMemory).await.error, None);
    assert_eq!(
        manager.capacity().running_memory_mb,
        0,
        "freshly confirmed exit must settle the abandoned start ticket"
    );
}
