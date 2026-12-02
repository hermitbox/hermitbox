// SPDX-License-Identifier: Apache-2.0
//! Verify credential resolution order, saved client.json permission checks, and secret redaction.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use hermitbox::{
    ClientConfig, Hermitbox, HermitboxOptions, client_config_candidates_with,
    client_config_path_with, parse_client_config, read_client_config_with,
};
use serde_json::json;
use tempfile::TempDir;

#[cfg(unix)]
fn write_saved(dir: &Path, contents: &serde_json::Value, mode: u32) -> std::path::PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let path = dir.join("client.json");
    fs::write(&path, contents.to_string()).expect("write client.json");
    fs::set_permissions(&path, fs::Permissions::from_mode(mode)).expect("chmod");
    path
}

#[test]
fn parse_validates_shape_and_url() {
    let ok = parse_client_config(&json!({
        "url": "http://127.0.0.1:8082",
        "key": "hermitbox_secret"
    }))
    .expect("valid config");
    assert_eq!(ok.url, "http://127.0.0.1:8082");
    assert_eq!(ok.key, "hermitbox_secret");
    assert!(!format!("{ok:?}").contains("hermitbox_secret"));

    for bad in [
        json!({ "url": "http://127.0.0.1:8082" }),
        json!({ "url": "http://127.0.0.1:8082", "key": "" }),
        json!({ "url": "http://127.0.0.1:8082", "key": "k", "extra": 1 }),
        json!({ "url": "ftp://example.com", "key": "k" }),
        json!({ "url": "https://user:pass@example.com", "key": "k" }),
    ] {
        assert!(parse_client_config(&bad).is_err());
    }
}

#[test]
fn candidate_paths_prefer_explicit_config_then_xdg_then_home() {
    let home = Path::new("/home/alice");
    let mut env = BTreeMap::new();
    env.insert(
        "HERMITBOX_CONFIG".to_owned(),
        "/custom/client.json".to_owned(),
    );
    assert_eq!(
        client_config_path_with(&env, Some(home)),
        Path::new("/custom/client.json")
    );
    assert_eq!(
        client_config_candidates_with(&env, Some(home)),
        vec![Path::new("/custom/client.json")]
    );

    env.clear();
    env.insert("XDG_CONFIG_HOME".to_owned(), "/xdg".to_owned());
    assert_eq!(
        client_config_candidates_with(&env, Some(home)),
        vec![
            Path::new("/xdg/hermitbox/client.json"),
            Path::new("/home/alice/.config/hermitbox/client.json"),
        ]
    );

    env.insert("XDG_CONFIG_HOME".to_owned(), "relative/xdg".to_owned());
    assert_eq!(
        client_config_candidates_with(&env, Some(home)),
        vec![Path::new("/home/alice/.config/hermitbox/client.json")]
    );
}

#[cfg(unix)]
#[test]
fn saved_file_reads_owner_only_and_refuses_loose_or_symlinked_files() {
    let dir = TempDir::new().expect("tempdir");
    let path = write_saved(
        dir.path(),
        &json!({ "url": "http://127.0.0.1:8082", "key": "hermitbox_saved" }),
        0o600,
    );
    let mut env = BTreeMap::new();
    env.insert(
        "HERMITBOX_CONFIG".to_owned(),
        path.to_string_lossy().into_owned(),
    );
    let loaded = read_client_config_with(None, &env, Some(dir.path()))
        .expect("read ok")
        .expect("some config");
    assert_eq!(
        loaded,
        ClientConfig {
            url: "http://127.0.0.1:8082".to_owned(),
            key: "hermitbox_saved".to_owned(),
        }
    );

    // Loose permissions must be refused.
    let loose = write_saved(
        dir.path(),
        &json!({ "url": "http://127.0.0.1:8082", "key": "hermitbox_saved" }),
        0o644,
    );
    let err =
        read_client_config_with(Some(&loose), &env, Some(dir.path())).expect_err("0o644 must fail");
    assert!(err.message.contains("owner-only"));

    // Symlinks must be refused.
    let target = write_saved(
        dir.path(),
        &json!({ "url": "http://127.0.0.1:8082", "key": "hermitbox_saved" }),
        0o600,
    );
    let link = dir.path().join("linked.json");
    std::os::unix::fs::symlink(&target, &link).expect("symlink");
    let err = read_client_config_with(Some(&link), &env, Some(dir.path()))
        .expect_err("symlink must fail");
    assert!(err.message.contains("owner-only"));
}

#[test]
fn debug_output_never_prints_api_key() {
    let opts = HermitboxOptions::new()
        .url("https://sandboxes.example.com")
        .key("hermitbox_super_secret");
    assert!(!format!("{opts:?}").contains("hermitbox_super_secret"));

    let client =
        Hermitbox::connect("https://sandboxes.example.com", "hermitbox_super_secret").expect("ok");
    assert!(!format!("{client:?}").contains("hermitbox_super_secret"));
}
