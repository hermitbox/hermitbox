// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

//! A real local copy pauses after its first small file so deletion can run in the same manager.
//! A damaged source snapshot must also leave the target data intact.
//!
//! Parts (`snapshot_tests/`):
//! - `registry.rs`: workload lock identity and retention during snapshot operations.

mod registry;

use super::*;
use crate::runtime::fake::FakeRuntime;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use tokio::sync::oneshot;
use tokio::time::timeout;

const LIMIT: Duration = Duration::from_secs(30);
const SNAP: &str = "0b6f1f2e-6a47-4c9a-9a39-2f4ac7e51f10";

struct Pause {
    reached: oneshot::Sender<()>,
    resume: mpsc::Receiver<()>,
}

// Each test restores into its own temporary directory. Only its first completed file pauses.
static PAUSES: Mutex<BTreeMap<PathBuf, Pause>> = Mutex::new(BTreeMap::new());

pub(super) fn after_file(into: &Path) {
    let pause = PAUSES.lock().unwrap().remove(into);
    if let Some(pause) = pause {
        let _ = pause.reached.send(());
        // A dropped test releases the copier too. A queued but stalled test cannot hang it.
        let _ = pause.resume.recv_timeout(LIMIT);
    }
}

fn id(value: &str) -> WorkloadId {
    WorkloadId::parse(value).unwrap()
}

fn fork(source: &str) -> RestoreRequest {
    serde_json::from_value(serde_json::json!({"fork": {"workload": source, "snapshot": SNAP}}))
        .unwrap()
}

async fn fixture() -> (tempfile::TempDir, Arc<Manager>) {
    let root = tempfile::tempdir().unwrap();
    let uid = rustix::process::getuid().as_raw();
    let gid = rustix::process::getgid().as_raw();
    let owner = if uid == 0 {
        String::new()
    } else {
        format!("data_owner = '{uid}:{gid}'")
    };
    let config: Config = toml::from_str(&format!(
        "deployment_id = 'test'\nnode_id = 'node'\nstate_dir = {:?}\n[api]\nlisten = '127.0.0.1:0'\n\
         [workloads]\nallowed_images = ['alpine:']\n{owner}\n[capacity]\nmin_free_disk_mb = 1\n",
        root.path(),
    ))
    .unwrap();
    let store = Store::open(root.path()).unwrap();
    let manager = Manager::new(
        Arc::new(config),
        Arc::new(FakeRuntime::new()),
        store,
        Arc::new(Metrics::new()),
        Arc::new(|_, _| true),
    );
    assert!(manager.reconcile(Records::FromDisk).await.error.is_none());
    for workload in ["source", "target"] {
        let spec = serde_json::from_value(serde_json::json!({
            "image":"alpine:3.22", "resources":{"memoryMb":512}, "storage":{"mountPath":"/data","sizeGb":1}
        }))
        .unwrap();
        manager
            .ensure(id(workload), spec, Precondition::None, Some(1))
            .await
            .unwrap();
    }
    let data = manager.store.data_dir(&id("source"));
    fs::write(data.join("first"), b"begin").unwrap();
    fs::write(data.join("last"), b"end").unwrap();
    let snapshot = serde_json::from_value(serde_json::json!({"id":SNAP})).unwrap();
    assert_eq!(
        manager
            .snapshot(id("source"), snapshot, Some(1))
            .await
            .unwrap()
            .snapshot
            .files,
        2
    );
    fs::write(
        manager.store.data_dir(&id("target")).join("original"),
        b"old",
    )
    .unwrap();
    (root, manager)
}

async fn delete_during_copy(cancel_caller: bool) {
    let (_root, manager) = fixture().await;
    let (reached, parked) = oneshot::channel();
    let (release, resume) = mpsc::channel();
    let stage = manager.store.restoring_dir(&id("target"));
    PAUSES
        .lock()
        .unwrap()
        .insert(stage.clone(), Pause { reached, resume });
    let copy = manager.clone();
    let mut caller =
        tokio::spawn(async move { copy.restore(id("target"), fork("source"), Some(1)).await });
    parked.await.expect("restore reached the first file");
    assert_eq!(fs::read(stage.join("first")).unwrap(), b"begin");
    assert!(!stage.join("last").exists());
    if cancel_caller {
        caller.abort();
        assert!((&mut caller).await.unwrap_err().is_cancelled());
    }
    let source_locked = manager.lock_for(&id("source")).try_lock().is_err();
    let target_locked = manager.lock_for(&id("target")).try_lock().is_err();
    let mut deletion =
        Box::pin(manager.delete_snapshot(id("source"), SnapshotId::parse(SNAP).unwrap()));
    let deleted = if source_locked {
        assert!(
            futures_util::poll!(deletion.as_mut()).is_pending(),
            "deletion waits for the copying fork"
        );
        release.send(()).unwrap();
        deletion.await.unwrap()
    } else {
        // Run the previously permitted interleaving to completion before the copier continues.
        let deleted = deletion.await.unwrap();
        release.send(()).unwrap();
        deleted
    };
    assert!(deleted.existed);
    if !cancel_caller {
        let copied = caller.await.unwrap().unwrap();
        assert_eq!(
            copied.skipped, 0,
            "source deletion shortened a successful restore"
        );
    }
    assert!(
        source_locked && target_locked,
        "a copying fork must hold the source and target through publication"
    );
    let target = manager.store.data_dir(&id("target"));
    assert_eq!(fs::read(target.join("first")).unwrap(), b"begin");
    assert_eq!(fs::read(target.join("last")).unwrap(), b"end");
    assert!(!target.join("original").exists());
}

#[tokio::test]
async fn source_deletion_waits_for_the_whole_disk_fork() {
    timeout(LIMIT, delete_during_copy(false))
        .await
        .expect("local fork and source deletion finished");
}

#[tokio::test]
async fn cancelled_disk_fork_keeps_its_source_and_target_through_publication() {
    timeout(LIMIT, delete_during_copy(true))
        .await
        .expect("cancelled fork and source deletion finished");
}

async fn refuse_damaged_snapshot(change: impl FnOnce(&Path)) {
    let (_root, manager) = fixture().await;
    let source = manager
        .store
        .snapshot_dir(&id("source"), &SnapshotId::parse(SNAP).unwrap())
        .join("data");
    change(&source);
    let result = manager.restore(id("target"), fork("source"), Some(1)).await;
    assert!(result.is_err(), "incomplete snapshot published: {result:?}");
    let data = manager.store.data_dir(&id("target"));
    assert_eq!(fs::read(data.join("original")).unwrap(), b"old");
    assert!(!data.join("first").exists());
    assert!(!manager.store.restoring_dir(&id("target")).exists());
}

#[tokio::test]
async fn a_skipped_snapshot_entry_keeps_the_old_target() {
    use std::os::unix::net::UnixListener;
    refuse_damaged_snapshot(|source| {
        UnixListener::bind(source.join("socket")).unwrap();
    })
    .await;
}

#[tokio::test]
async fn a_snapshot_file_missing_before_the_walk_keeps_the_old_target() {
    refuse_damaged_snapshot(|source| fs::remove_file(source.join("last")).unwrap()).await;
}

#[tokio::test]
async fn a_changed_snapshot_file_size_keeps_the_old_target() {
    refuse_damaged_snapshot(|source| fs::write(source.join("last"), b"e").unwrap()).await;
}

#[tokio::test]
async fn a_disk_fork_from_the_same_workload_can_finish() {
    let (_root, manager) = fixture().await;
    let data = manager.store.data_dir(&id("source"));
    fs::write(data.join("last"), b"changed").unwrap();
    let restored = timeout(
        LIMIT,
        manager.restore(id("source"), fork("source"), Some(1)),
    )
    .await
    .expect("same-workload fork finished")
    .unwrap();
    assert_eq!(restored.skipped, 0);
    assert_eq!(fs::read(data.join("last")).unwrap(), b"end");
}

#[tokio::test]
async fn opposing_disk_forks_wait_for_the_lower_workload_first() {
    let (_root, manager) = fixture().await;
    let snapshot = serde_json::from_value(serde_json::json!({"id":SNAP})).unwrap();
    manager
        .snapshot(id("target"), snapshot, Some(1))
        .await
        .unwrap();
    let lower = manager.lock_for(&id("source")).lock_owned().await;
    let mut to_source = Box::pin(manager.restore(id("source"), fork("target"), Some(1)));
    let mut to_target = Box::pin(manager.restore(id("target"), fork("source"), Some(1)));
    assert!(futures_util::poll!(to_source.as_mut()).is_pending());
    assert!(futures_util::poll!(to_target.as_mut()).is_pending());
    assert!(
        manager.lock_for(&id("target")).try_lock().is_ok(),
        "both forks wait for the lower workload before taking the higher one"
    );
    drop(lower);
    let (first, second) = timeout(LIMIT, async { tokio::join!(to_source, to_target) })
        .await
        .expect("opposing forks finished");
    first.unwrap();
    second.unwrap();
    assert_eq!(
        fs::read(manager.store.data_dir(&id("source")).join("original")).unwrap(),
        b"old"
    );
    assert_eq!(
        fs::read(manager.store.data_dir(&id("target")).join("last")).unwrap(),
        b"end"
    );
}

#[test]
fn a_cancelled_snapshot_deletion_keeps_the_source_until_removal_finishes() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .max_blocking_threads(1)
        .build()
        .unwrap();
    runtime.block_on(async {
        timeout(LIMIT, async {
            let (_root, manager) = fixture().await;
            let (occupied, parked) = oneshot::channel();
            let (release, resume) = mpsc::channel();
            let slot = tokio::task::spawn_blocking(move || {
                occupied.send(()).unwrap();
                let _ = resume.recv_timeout(LIMIT);
            });
            parked.await.unwrap();
            let snap = SnapshotId::parse(SNAP).unwrap();
            let mut deletion = Box::pin(manager.delete_snapshot(id("source"), snap.clone()));
            assert!(futures_util::poll!(deletion.as_mut()).is_pending());
            drop(deletion); // The removal is queued on the occupied blocking pool.
            let source_locked = manager.lock_for(&id("source")).try_lock().is_err();
            let mut restore = Box::pin(manager.restore(id("target"), fork("source"), Some(1)));
            assert!(futures_util::poll!(restore.as_mut()).is_pending());
            release.send(()).unwrap();
            slot.await.unwrap();
            assert!(matches!(restore.await, Err(NodeError::SnapshotNotFound(_))));
            assert!(!manager.store.snapshot_dir(&id("source"), &snap).exists());
            assert_eq!(
                fs::read(manager.store.data_dir(&id("target")).join("original")).unwrap(),
                b"old"
            );
            assert!(
                source_locked,
                "cancelling the caller released the source with deletion still queued"
            );
        })
        .await
        .expect("queued deletion and following restore finished");
    });
}
