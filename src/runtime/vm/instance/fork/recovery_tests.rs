// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only
//! Disk publication and private memory files across a VM runtime restart, with no running monitor.
use super::*;
use crate::runtime::{ContainerStatus, vm::disk};

async fn open(root: &Path, free_floor_bytes: u64) -> VmRuntime {
    let settings = Settings {
        artifact: Artifact {
            url: String::new(),
            sha256: String::new(),
            manifest_sha256: String::new(),
            bytes: 0,
            unpacked_bytes: 0,
            entries: 0,
        },
        monitor_owner: None,
        ingress_connections: INGRESS_CONNECTIONS,
        free_floor_bytes,
        image_timeout: Duration::from_secs(1),
    };
    VmRuntime::open(root, settings, false).await.unwrap()
}

async fn sleeping_source_and_empty_target(runtime: &VmRuntime, root: &Path) -> (Entry, Entry) {
    let create = |name| {
        let directory = root.join(name).join("data");
        fs::create_dir_all(&directory).unwrap();
        super::super::tests::spec(&directory, "alpine:3.24")
    };
    let (source_spec, target_spec) = (create("source"), create("target"));
    let source_id = runtime.create(&source_spec).await.unwrap();
    let target_id = runtime.create(&target_spec).await.unwrap();
    let mut source = runtime.entry(&source_id).unwrap();

    // Two ordinary files ensure the first free-space check interrupts a partially copied tree,
    // including on a filesystem where the first file can be reflinked in full.
    fs::write(source_spec.data_dir.join(disk::FILE), b"disk contents").unwrap();
    fs::write(source_spec.data_dir.join("workload-data"), b"second file").unwrap();
    let shared = runtime.memory_directory(&source).unwrap();
    directory(&shared).unwrap();
    for file in [memory::STATE, memory::MEMORY] {
        fs::write(shared.join(file), file.as_bytes()).unwrap();
    }
    let image = Image {
        publishing_fork: false,
        id: uuid::Uuid::new_v4().simple().to_string(),
        class: memory::Class::current(&shared.join(memory::STATE)).unwrap(),
        disk: disk::Stamp::current(&source_spec.data_dir)
            .unwrap()
            .unwrap(),
        nonce: "boot".into(),
        bootstrap_sha256: super::super::super::filesystems::sha256(b"bootstrap".as_slice())
            .unwrap(),
        memory_bytes: source_spec.memory_bytes,
        nano_cpus: source_spec.nano_cpus,
        guest: None,
    };
    source.started = Some(crate::clock::now());
    source.memory = Some(image);
    runtime.save_entry(source.clone()).unwrap();
    (source, runtime.entry(&target_id).unwrap())
}

async fn assert_published(runtime: &VmRuntime, target_id: &str, target_image: &str) {
    let target = runtime.entry(target_id).unwrap();
    let image = target.memory.as_ref().unwrap();
    assert_eq!(image.id, target_image);
    assert!(!image.publishing_fork);
    assert_eq!(
        Some(image.disk),
        disk::Stamp::current(&target.spec.data_dir).unwrap()
    );
    assert!(!staging(&target).unwrap().exists());
    assert_eq!(
        runtime.inspect(target_id).await.unwrap().unwrap().status,
        ContainerStatus::Paused
    );
    assert_eq!(
        fs::read(target.spec.data_dir.join(disk::FILE)).unwrap(),
        b"disk contents"
    );
    assert_eq!(
        fs::read(target.spec.data_dir.join("workload-data")).unwrap(),
        b"second file"
    );
    for file in [memory::STATE, memory::MEMORY] {
        assert_eq!(
            fs::read(runtime.memory_directory(&target).unwrap().join(file)).unwrap(),
            file.as_bytes()
        );
    }
}

#[tokio::test]
async fn restart_waits_for_the_predecessors_last_owner_descriptor() {
    let root = tempfile::tempdir().unwrap();
    let runtime = open(root.path(), 0).await;
    let (source, target) = sleeping_source_and_empty_target(&runtime, root.path()).await;
    let journals = [&source, &target].map(|entry| {
        let path = runtime
            .state
            .root
            .join("entries")
            .join(format!("{}.json", entry.id));
        let bytes = fs::read(&path).unwrap();
        (path, bytes)
    });
    let settings = runtime.state.settings.clone();
    let last_owner = runtime.state._owner.try_clone().unwrap();
    drop(runtime);

    let mut reopening = Box::pin(VmRuntime::open(root.path(), settings, false));
    assert!(
        futures_util::poll!(reopening.as_mut()).is_pending(),
        "restart must wait for the retained owner lease"
    );
    drop(last_owner);
    let recovered = tokio::time::timeout(crate::runtime::ENGINE_PROBE_TIMEOUT, reopening)
        .await
        .unwrap()
        .unwrap();

    assert_eq!(
        recovered.inspect(&source.id).await.unwrap().unwrap().status,
        ContainerStatus::Paused
    );
    assert_eq!(
        recovered.inspect(&target.id).await.unwrap().unwrap().status,
        ContainerStatus::Created
    );
    for (path, before) in journals {
        assert!(
            fs::read(path).unwrap() == before,
            "restart changed an existing VM journal"
        );
    }
}

#[tokio::test]
async fn a_live_runtime_keeps_its_owner_lease_for_the_entire_startup_probe() {
    let root = tempfile::tempdir().unwrap();
    let owner = open(root.path(), 0).await;
    let probe = crate::runtime::ENGINE_PROBE_TIMEOUT;
    let started = tokio::time::Instant::now();
    let second = VmRuntime::open(root.path(), owner.state.settings.clone(), false);
    let result = tokio::time::timeout(probe + Duration::from_secs(2), second)
        .await
        .expect("startup probe must finish");
    assert!(
        matches!(result, Err(RuntimeError::Unavailable(_))),
        "two live runtimes must not share the owner lease"
    );
    assert!(
        started.elapsed() >= probe,
        "startup refused the live owner's lease before its probe expired"
    );
    drop(owner);
}

#[tokio::test]
async fn failed_fork_disk_copy_preserves_current_data_across_restart() {
    let root = tempfile::tempdir().unwrap();
    let runtime = open(root.path(), u64::MAX).await;
    let (source, target) = sleeping_source_and_empty_target(&runtime, root.path()).await;
    let target_image = uuid::Uuid::new_v4().simple().to_string();
    let failed = runtime
        .fork_files(
            &source,
            source.memory.as_ref().unwrap(),
            &target.id,
            &target_image,
        )
        .await
        .unwrap_err();
    assert!(failed.to_string().contains("free-space floor"), "{failed}");
    drop(runtime);

    let runtime = open(root.path(), 0).await;
    let target = runtime.entry(&target.id).unwrap();
    assert!(target.started.is_none() && target.memory.is_none());
    assert!(!runtime.memory_directory(&target).unwrap().exists());
    assert!(
        fs::read_dir(&target.spec.data_dir)
            .unwrap()
            .next()
            .is_none(),
        "Interrupted memory fork published part of the source disk tree into current data"
    );
    let source = runtime.entry(&source.id).unwrap();
    runtime
        .fork_files(
            &source,
            source.memory.as_ref().unwrap(),
            &target.id,
            &target_image,
        )
        .await
        .unwrap();
    assert_published(&runtime, &target.id, &target_image).await;
}

async fn prepare_intent(
    runtime: &VmRuntime,
    source: &Entry,
    target: &mut Entry,
    target_image: &str,
) -> PathBuf {
    let stage = staging(target).unwrap();
    let memory = runtime.memory_directory(target).unwrap();
    directory(&memory).unwrap();
    runtime
        .prepare_fork(
            source,
            source.memory.as_ref().unwrap(),
            target,
            target_image,
            &stage,
            &memory,
        )
        .await
        .unwrap();
    runtime.persist_entry(target).unwrap();
    assert!(target.memory.as_ref().unwrap().publishing_fork);
    stage
}

#[tokio::test]
async fn a_prepared_fork_finishes_on_restart_on_either_side_of_its_disk_rename() {
    for already_renamed in [false, true] {
        let root = tempfile::tempdir().unwrap();
        let runtime = open(root.path(), 0).await;
        let (source, mut target) = sleeping_source_and_empty_target(&runtime, root.path()).await;
        let target_image = uuid::Uuid::new_v4().simple().to_string();
        let stage = prepare_intent(&runtime, &source, &mut target, &target_image).await;
        assert!(
            fs::read_dir(&target.spec.data_dir)
                .unwrap()
                .next()
                .is_none()
        );
        if already_renamed {
            fs::rename(&stage, &target.spec.data_dir).unwrap();
        }
        // The runtime ends before clearing the durable publication intent.
        drop(runtime);
        for _ in 0..2 {
            let recovered = open(root.path(), 0).await;
            assert_published(&recovered, &target.id, &target_image).await;
        }
    }
}

#[tokio::test]
async fn an_interrupted_stage_without_a_fork_journal_is_discarded_on_restart() {
    let root = tempfile::tempdir().unwrap();
    let runtime = open(root.path(), 0).await;
    let (_, target) = sleeping_source_and_empty_target(&runtime, root.path()).await;
    let stage = staging(&target).unwrap();
    let memory = runtime.memory_directory(&target).unwrap();
    directory(&stage).unwrap();
    fs::write(stage.join(disk::FILE), b"partial disk").unwrap();
    directory(&memory).unwrap();
    fs::write(memory.join(memory::STATE), b"partial memory").unwrap();
    drop(runtime);

    let recovered = open(root.path(), 0).await;
    assert!(!stage.exists() && !memory.exists());
    assert!(
        fs::read_dir(&target.spec.data_dir)
            .unwrap()
            .next()
            .is_none()
    );
    assert_eq!(
        recovered.inspect(&target.id).await.unwrap().unwrap().status,
        ContainerStatus::Created
    );
}

#[tokio::test]
async fn a_changed_fork_disk_preserves_its_journal_and_other_vms_after_restart() {
    let root = tempfile::tempdir().unwrap();
    let runtime = open(root.path(), 0).await;
    let (source, mut target) = sleeping_source_and_empty_target(&runtime, root.path()).await;
    let target_image = uuid::Uuid::new_v4().simple().to_string();
    let stage = prepare_intent(&runtime, &source, &mut target, &target_image).await;
    fs::write(stage.join(disk::FILE), b"changed staged disk").unwrap();
    // This current disk also differs from the generation recorded in the private journal.
    fs::write(
        target.spec.data_dir.join(disk::FILE),
        b"existing current disk",
    )
    .unwrap();
    drop(runtime);

    let recovered = open(root.path(), 0).await;
    assert!(recovered.inspect(&target.id).await.is_err());
    assert_eq!(
        recovered.inspect(&source.id).await.unwrap().unwrap().status,
        ContainerStatus::Paused
    );
    let inventory = recovered.list(&[]).await.unwrap();
    assert!(
        inventory
            .iter()
            .any(|entry| entry.id == source.id && entry.status == ContainerStatus::Paused)
    );
    assert!(
        inventory
            .iter()
            .any(|entry| entry.id == target.id && entry.status == ContainerStatus::Unknown)
    );

    let entry = journal::load(&recovered.state.root)
        .unwrap()
        .remove(&target.id)
        .unwrap();
    let image = entry.memory.unwrap();
    assert!(image.publishing_fork);
    assert_eq!(image.id, target_image);
    assert_eq!(
        fs::read(stage.join(disk::FILE)).unwrap(),
        b"changed staged disk"
    );
    assert_eq!(
        fs::read(target.spec.data_dir.join(disk::FILE)).unwrap(),
        b"existing current disk"
    );
}
