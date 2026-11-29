// SPDX-License-Identifier: AGPL-3.0-only
//! Manager copy coordination against its in-memory runtime and a real stalled HTTP sink.
//! This proves cancellation, locking and resume behavior; real disk leases and KVM are CI's.
mod support;
use axum::{Router, extract::State, http::StatusCode, routing::put};
use hermitboxd::{
    manager::Precondition,
    protocol::{IssueCode, WorkloadState},
    runtime::{ContainerStatus, DataCopyLease, RuntimeError},
};
use std::{
    sync::{Arc, Mutex, atomic::Ordering},
    time::Duration,
};
use support::{fixture, id, spec};

type Gate = Arc<
    Mutex<
        Option<(
            tokio::sync::oneshot::Sender<()>,
            tokio::sync::oneshot::Receiver<()>,
        )>,
    >,
>;

struct Export {
    fixture: support::Fixture,
    caller: tokio::task::JoinHandle<
        Result<hermitboxd::protocol::ExportResponse, hermitboxd::manager::NodeError>,
    >,
    release: tokio::sync::oneshot::Sender<()>,
    server: tokio::task::JoinHandle<()>,
}
async fn stalled_export(copy_lease: Option<DataCopyLease>) -> Export {
    let f = fixture("").await;
    f.fake.cold_data_copy.store(true, Ordering::SeqCst);
    *f.fake.copy_lease.lock().unwrap() = copy_lease;
    f.manager
        .ensure(id("w"), spec(), Precondition::None, Some(1))
        .await
        .unwrap();
    f.manager.start(id("w"), Some(1)).await.unwrap();
    let (held_tx, held_rx) = tokio::sync::oneshot::channel();
    let (release_tx, release_rx) = tokio::sync::oneshot::channel();
    let state = Arc::new(Mutex::new(Some((held_tx, release_rx))));
    let app = Router::new()
        .route(
            "/archive",
            put(|State(state): State<Gate>| async move {
                let (held, release) = state.lock().unwrap().take().unwrap();
                held.send(()).unwrap();
                release.await.unwrap();
                StatusCode::INTERNAL_SERVER_ERROR
            }),
        )
        .with_state(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/archive", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let request = serde_json::from_value(serde_json::json!({"url":url,"quiesced":true})).unwrap();
    let manager = f.manager.clone();
    let caller = tokio::spawn(async move { manager.export(id("w"), request, Some(1)).await });
    tokio::time::timeout(Duration::from_secs(5), held_rx)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        f.fake.container("blockly-test-w").unwrap().status,
        ContainerStatus::Exited
    );
    Export {
        fixture: f,
        caller,
        release: release_tx,
        server,
    }
}

#[tokio::test]
async fn cancelled_cold_export_keeps_its_lock_and_resumes_after_upload_failure() {
    let (closing, began_close) = tokio::sync::oneshot::channel();
    let (confirm, acknowledged) = tokio::sync::oneshot::channel();
    let lease = DataCopyLease::new(async move {
        closing.send(()).unwrap();
        acknowledged.await.unwrap();
        Ok(())
    });
    let Export {
        fixture: f,
        caller,
        release,
        server,
    } = stalled_export(Some(lease)).await;
    let reserved = f.manager.capacity().running_memory_mb;
    f.manager.stats(&id("w")).await.unwrap();
    assert!(reserved > 0);
    assert_eq!(
        f.manager.capacity().running_memory_mb,
        reserved,
        "Stopped copy retains its resume reservation"
    );
    caller.abort();
    assert!(caller.await.unwrap_err().is_cancelled());
    assert!(
        tokio::time::timeout(Duration::from_millis(50), f.manager.start(id("w"), Some(1)))
            .await
            .is_err(),
        "Caller cancellation must not release the copy's workload lock"
    );
    assert_eq!(f.fake.count_calls("start blockly-test-w"), 1);
    release.send(()).unwrap();
    tokio::time::timeout(Duration::from_secs(5), began_close)
        .await
        .unwrap()
        .expect("Copy must close its lease");
    assert_eq!(
        f.fake.container("blockly-test-w").unwrap().status,
        ContainerStatus::Exited
    );
    assert_eq!(
        f.fake.count_calls("start blockly-test-w"),
        1,
        "Resume waits for release confirmation"
    );
    confirm.send(()).unwrap();
    support::until(&f.manager, "w", "cold resume after failed export", |view| {
        view.state == WorkloadState::Running
    })
    .await;
    assert_eq!(f.fake.count_calls("start blockly-test-w"), 2);
    server.abort();
}

#[tokio::test]
async fn a_fence_during_a_cold_export_forbids_its_resume() {
    let Export {
        fixture: f,
        caller,
        release,
        server,
    } = stalled_export(None).await;
    f.manager.fence_soon(id("w"), 2);
    release.send(()).unwrap();
    assert!(caller.await.unwrap().is_err());
    support::until(&f.manager, "w", "fence after copy", |view| {
        view.state == WorkloadState::Fenced
    })
    .await;
    assert_eq!(
        f.fake.count_calls("start blockly-test-w"),
        1,
        "Copy completion must not restart a fenced guest"
    );
    assert_eq!(f.manager.capacity().running_memory_mb, 0);
    server.abort();
}

#[tokio::test]
async fn unconfirmed_lease_release_leaves_compute_stopped_after_a_snapshot_copy() {
    let f = fixture("").await;
    f.fake.cold_data_copy.store(true, Ordering::SeqCst);
    let problem = "Disk lease release could not be confirmed";
    *f.fake.copy_lease.lock().unwrap() = Some(DataCopyLease::new(async move {
        Err(RuntimeError::Unavailable(problem.into()))
    }));
    f.manager
        .ensure(id("w"), spec(), Precondition::None, Some(1))
        .await
        .unwrap();
    f.manager.start(id("w"), Some(1)).await.unwrap();

    let request = serde_json::from_value(serde_json::json!({"id":"one", "quiesced":true})).unwrap();
    let error = f
        .manager
        .snapshot(id("w"), request, Some(1))
        .await
        .unwrap_err();
    assert!(error.to_string().contains(problem), "{error}");
    assert_eq!(
        f.fake.container("blockly-test-w").unwrap().status,
        ContainerStatus::Exited
    );
    assert_eq!(f.fake.count_calls("start blockly-test-w"), 1);
    let issues = f.manager.view(&id("w")).unwrap().issues;
    assert!(
        issues
            .iter()
            .any(|issue| issue.code == IssueCode::RuntimeUnavailable
                && issue.detail.contains(problem))
    );
}
