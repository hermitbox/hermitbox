// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

//! Workload locks shared by deletion, recreation and local snapshot operations.

use super::*;

#[tokio::test]
async fn a_recreated_snapshot_source_shares_the_lock_from_before_deletion() {
    let (_root, manager) = fixture().await;
    let source = id("source");
    let old = manager.lock_for(&source);
    let spec = manager
        .record(&source)
        .unwrap()
        .spec
        .with_secrets(&BTreeMap::new(), None)
        .unwrap();
    let deleted = manager
        .delete(
            source.clone(),
            DataDisposition::Delete,
            Some(source.to_string()),
            Some(1),
        )
        .await;
    assert!(deleted.unwrap().existed);
    manager
        .ensure(source.clone(), spec, Precondition::None, Some(2))
        .await
        .unwrap();
    let snapshot = serde_json::from_value(serde_json::json!({"id": SNAP})).unwrap();
    manager
        .snapshot(source.clone(), snapshot, Some(2))
        .await
        .unwrap();

    // An older caller can still enter the mutex it obtained before deletion.
    let held = old.lock_owned().await;
    assert!(
        manager.lock_for(&source).try_lock().is_err(),
        "deletion replaced a live workload mutex"
    );
    let mut remove = Box::pin(manager.delete_snapshot(source, SnapshotId::parse(SNAP).unwrap()));
    assert!(futures_util::poll!(remove.as_mut()).is_pending());
    drop(held);
    assert!(
        timeout(LIMIT, remove)
            .await
            .expect("released snapshot deletion finishes")
            .unwrap()
            .existed
    );
}

#[tokio::test]
async fn missing_snapshot_sources_reclaim_idle_locks_without_splitting_a_waiter() {
    let (_root, manager) = fixture().await;
    let existing = manager.lock_for(&id("source"));
    let held = existing.clone().lock_owned().await;
    let mut waiter = Box::pin(existing.lock_owned());
    assert!(futures_util::poll!(waiter.as_mut()).is_pending());

    let mut capacities = Vec::new();
    for batch in 0..2 {
        for index in 0..32 {
            let missing = format!("missing-{batch}-{index}");
            let restore = manager.restore(id("target"), fork(&missing), Some(1)).await;
            assert!(
                matches!(restore, Err(NodeError::SnapshotNotFound(_))),
                "{restore:?}"
            );
            let absent = manager
                .delete_snapshot(id(&missing), SnapshotId::parse(SNAP).unwrap())
                .await
                .unwrap();
            assert!(!absent.existed);
        }
        capacities.push(manager.locks.lock().unwrap().capacity());
    }
    assert!(
        capacities[1] <= capacities[0],
        "idle snapshot sources kept growing the lock table: {capacities:?}"
    );
    drop(held);
    let _guard = timeout(LIMIT, waiter)
        .await
        .expect("queued caller acquires the lock");
    assert!(
        manager.lock_for(&id("source")).try_lock().is_err(),
        "reclamation split a queued caller's mutex"
    );
}
