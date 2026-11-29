// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

//! Log persistence, bounded rotation and slow-subscriber signaling use real descriptors.
use base64::{Engine, engine::general_purpose::STANDARD};
use hermitbox_agent::{
    contract::CAPTURE_BYTES,
    logbook::{Frame, LogStream, Logbook, UNNAMED_PROCESS},
    paths::DataDir,
};

#[test]
fn logs_survive_restart_and_internal_state_stays_out_of_user_lists() {
    let dir = tempfile::tempdir().unwrap();
    let book = Logbook::open(dir.path()).unwrap();
    book.record(
        "entrypoint",
        LogStream::Stdout,
        &STANDARD.encode(b"first\n"),
    )
    .unwrap();
    drop(book);
    let book = Logbook::open(dir.path()).unwrap();
    let (frames, mut live) = book.subscribe();
    let Frame::Replay { chunks } = &frames[0] else {
        panic!("replay")
    };
    assert_eq!(STANDARD.decode(&chunks[0].bytes).unwrap(), b"first\n");
    book.record(
        "entrypoint",
        LogStream::Stderr,
        &STANDARD.encode(b"second\n"),
    )
    .unwrap();
    assert!(matches!(live.try_recv().unwrap(), Frame::Chunk { .. }));
    assert!(
        DataDir::open(dir.path())
            .unwrap()
            .list(".")
            .unwrap()
            .is_empty()
    );
}

#[test]
fn rotation_bounds_memory_and_disk_and_slow_readers_observe_a_gap() {
    let dir = tempfile::tempdir().unwrap();
    let book = Logbook::open(dir.path()).unwrap();
    let (_, mut slow) = book.subscribe();
    let bytes = STANDARD.encode(vec![b'x'; 8192]);
    for _ in 0..600 {
        book.record("entrypoint", LogStream::Stdout, &bytes)
            .unwrap();
    }
    assert!(matches!(
        slow.try_recv(),
        Err(tokio::sync::broadcast::error::TryRecvError::Lagged(_))
    ));
    drop(book);
    let restored = Logbook::open(dir.path()).unwrap();
    let (frames, _) = restored.subscribe();
    let Frame::Replay { chunks } = &frames[0] else {
        panic!("replay")
    };
    assert!(!chunks.is_empty());
    assert!(chunks.iter().map(|c| c.bytes.len()).sum::<usize>() <= CAPTURE_BYTES);
    let meta =
        std::fs::metadata(dir.path().join(".hermitbox-agent/entrypoint-log.ndjson")).unwrap();
    assert!(meta.len() <= (CAPTURE_BYTES * 4) as u64);
}

#[test]
fn an_earlier_agents_chunks_without_a_process_are_read_and_kept() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join(hermitbox_agent::logbook::LOG_PATH);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let earlier = format!(
        r#"{{"at":1000,"stream":"stdout","bytes":"{}"}}"#,
        STANDARD.encode(b"before\n")
    );
    std::fs::write(&path, format!("{earlier}\n")).unwrap();
    let book = Logbook::open(dir.path()).unwrap();
    book.record("process-2", LogStream::Stdout, &STANDARD.encode(b"after\n"))
        .unwrap();
    drop(book);
    let (frames, _) = Logbook::open(dir.path()).unwrap().subscribe();
    let Frame::Replay { chunks } = &frames[0] else {
        panic!("replay")
    };
    let kept: Vec<_> = chunks
        .iter()
        .map(|c| (c.process.as_str(), STANDARD.decode(&c.bytes).unwrap()))
        .collect();
    assert_eq!(
        kept,
        [
            (UNNAMED_PROCESS, b"before\n".to_vec()),
            ("process-2", b"after\n".to_vec())
        ]
    );
}
