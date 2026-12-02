// SPDX-License-Identifier: Apache-2.0
//! Read the public API URL and key the installer saved for this user, so the Rust SDK connects
//! the same way as the CLI and the TypeScript and Python SDKs. Only reading lives here; the CLI's
//! installer owns writing the file.

use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Path, PathBuf};

use serde_json::Value;
use url::Url;

use crate::error::{HermitboxError, Result};

const CLIENT_FILE: &str = "hermitbox/client.json";

/// URL and API key read from `hermitbox/client.json`.
#[derive(Clone, PartialEq, Eq)]
pub struct ClientConfig {
    pub url: String,
    pub key: String,
}

impl std::fmt::Debug for ClientConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ClientConfig")
            .field("url", &self.url)
            .field("key", &"[redacted]")
            .finish()
    }
}

/// Validate a parsed JSON credential object before using it.
pub fn parse_client_config(value: &Value) -> Result<ClientConfig> {
    let Some(object) = value.as_object() else {
        return Err(HermitboxError::local(
            "invalid_config",
            "Invalid CLI credentials",
        ));
    };
    if object.len() != 2 {
        return Err(HermitboxError::local(
            "invalid_config",
            "Invalid CLI credentials",
        ));
    }
    let Some(url_raw) = object.get("url").and_then(Value::as_str) else {
        return Err(HermitboxError::local(
            "invalid_config",
            "Invalid CLI credentials",
        ));
    };
    let Some(key) = object.get("key").and_then(Value::as_str) else {
        return Err(HermitboxError::local(
            "invalid_config",
            "Invalid CLI credentials",
        ));
    };
    if key.is_empty() {
        return Err(HermitboxError::local(
            "invalid_config",
            "Invalid CLI credentials",
        ));
    }
    let parsed = Url::parse(url_raw)
        .map_err(|_| HermitboxError::local("invalid_config", "Invalid CLI API URL"))?;
    if !matches!(parsed.scheme(), "http" | "https")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err(HermitboxError::local(
            "invalid_config",
            "Invalid CLI API URL",
        ));
    }
    Ok(ClientConfig {
        url: url_raw.to_owned(),
        key: key.to_owned(),
    })
}

/// Primary path where the user's saved credentials live: `HERMITBOX_CONFIG`, else an absolute
/// `XDG_CONFIG_HOME/hermitbox/client.json`, else `~/.config/hermitbox/client.json`.
pub fn client_config_path() -> PathBuf {
    let env = current_env();
    client_config_path_with(&env, home_dir(&env).as_deref())
}

/// Primary credential path computed from explicit environment variables and home directory.
pub fn client_config_path_with(env: &BTreeMap<String, String>, home: Option<&Path>) -> PathBuf {
    if let Some(explicit) = env.get("HERMITBOX_CONFIG") {
        return PathBuf::from(explicit);
    }
    let base = env
        .get("XDG_CONFIG_HOME")
        .filter(|value| !value.is_empty() && Path::new(value).is_absolute())
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            home.map(|dir| dir.join(".config"))
                .unwrap_or_else(|| PathBuf::from(".config"))
        });
    base.join(CLIENT_FILE)
}

/// Candidate paths searched in order. `HERMITBOX_CONFIG` names the only file read; otherwise an
/// absolute `XDG_CONFIG_HOME` is tried before `~/.config` (since `sudo` usually drops XDG).
pub fn client_config_candidates_with(
    env: &BTreeMap<String, String>,
    home: Option<&Path>,
) -> Vec<PathBuf> {
    if let Some(explicit) = env.get("HERMITBOX_CONFIG") {
        return vec![PathBuf::from(explicit)];
    }
    let first = client_config_path_with(env, home);
    let fallback = home
        .map(|dir| dir.join(".config").join(CLIENT_FILE))
        .unwrap_or_else(|| PathBuf::from(".config").join(CLIENT_FILE));
    if first == fallback {
        vec![first]
    } else {
        vec![first, fallback]
    }
}

/// Read saved credentials from `path` (or the default candidate paths when `None`).
/// Refuses symlinks, non-regular files, files owned by another user or readable by group/other.
pub fn read_client_config(path: Option<&Path>) -> Result<Option<ClientConfig>> {
    let env = current_env();
    read_client_config_with(path, &env, home_dir(&env).as_deref())
}

/// Read saved credentials using explicit environment variables and home directory.
pub fn read_client_config_with(
    path: Option<&Path>,
    env: &BTreeMap<String, String>,
    home: Option<&Path>,
) -> Result<Option<ClientConfig>> {
    let candidates = match path {
        Some(explicit) => vec![explicit.to_path_buf()],
        None => client_config_candidates_with(env, home),
    };
    for candidate in candidates {
        if let Some(config) = read_client_config_file(&candidate)? {
            return Ok(Some(config));
        }
    }
    Ok(None)
}

#[cfg(unix)]
fn read_client_config_file(path: &Path) -> Result<Option<ClientConfig>> {
    use rustix::fs::{Mode, OFlags, fstat, open};
    use rustix::io::Errno;
    use std::fs::File;
    use std::os::unix::fs::MetadataExt;

    let fd = match open(path, OFlags::RDONLY | OFlags::NOFOLLOW, Mode::empty()) {
        Ok(fd) => fd,
        Err(Errno::NOENT) => return Ok(None),
        Err(Errno::LOOP) => {
            return Err(HermitboxError::local(
                "invalid_config",
                "CLI credentials must be an owner-only regular file",
            ));
        }
        Err(error) => {
            return Err(HermitboxError::local(
                "invalid_config",
                format!("Failed to open CLI credentials: {error}"),
            ));
        }
    };
    let stat = fstat(&fd).map_err(|error| {
        HermitboxError::local(
            "invalid_config",
            format!("Failed to inspect CLI credentials: {error}"),
        )
    })?;
    let mut file = File::from(fd);
    let metadata = file.metadata().map_err(|error| {
        HermitboxError::local(
            "invalid_config",
            format!("Failed to inspect CLI credentials: {error}"),
        )
    })?;
    let expected_uid = rustix::process::getuid().as_raw();
    if !metadata.is_file() || stat.st_uid != expected_uid || (metadata.mode() & 0o077) != 0 {
        return Err(HermitboxError::local(
            "invalid_config",
            "CLI credentials must be an owner-only regular file",
        ));
    }
    let mut contents = String::new();
    file.read_to_string(&mut contents).map_err(|error| {
        HermitboxError::local(
            "invalid_config",
            format!("Failed to read CLI credentials: {error}"),
        )
    })?;
    let parsed: Value = serde_json::from_str(&contents)
        .map_err(|_| HermitboxError::local("invalid_config", "Invalid CLI credentials"))?;
    parse_client_config(&parsed).map(Some)
}

#[cfg(not(unix))]
fn read_client_config_file(path: &Path) -> Result<Option<ClientConfig>> {
    let meta = match std::fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(HermitboxError::local(
                "invalid_config",
                format!("Failed to inspect CLI credentials: {error}"),
            ));
        }
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(HermitboxError::local(
            "invalid_config",
            "CLI credentials must be an owner-only regular file",
        ));
    }
    let mut file = std::fs::File::open(path).map_err(|error| {
        HermitboxError::local(
            "invalid_config",
            format!("Failed to open CLI credentials: {error}"),
        )
    })?;
    let mut contents = String::new();
    file.read_to_string(&mut contents).map_err(|error| {
        HermitboxError::local(
            "invalid_config",
            format!("Failed to read CLI credentials: {error}"),
        )
    })?;
    let parsed: Value = serde_json::from_str(&contents)
        .map_err(|_| HermitboxError::local("invalid_config", "Invalid CLI credentials"))?;
    parse_client_config(&parsed).map(Some)
}

/// Resolve API URL and key: explicit values first, then `HERMITBOX_API_URL` and
/// `HERMITBOX_API_KEY`, then the saved credentials file. A saved key is only used for its saved
/// URL so a key is never sent to another host.
pub(crate) fn resolve_credentials(
    given_url: Option<String>,
    given_key: Option<String>,
) -> Result<(String, String)> {
    let env = current_env();
    resolve_credentials_with(given_url, given_key, &env, home_dir(&env).as_deref())
}

pub(crate) fn resolve_credentials_with(
    given_url: Option<String>,
    given_key: Option<String>,
    env: &BTreeMap<String, String>,
    home: Option<&Path>,
) -> Result<(String, String)> {
    let url = given_url.or_else(|| env.get("HERMITBOX_API_URL").cloned());
    let key = given_key.or_else(|| env.get("HERMITBOX_API_KEY").cloned());
    if let Some(key) = key.filter(|value| !value.is_empty()) {
        if let Some(url) = url.filter(|value| !value.is_empty()) {
            return Ok((url, key));
        }
        return Err(missing_credentials());
    }
    let saved = read_client_config_with(None, env, home)?;
    let saved_url = url.or_else(|| saved.as_ref().map(|cfg| cfg.url.clone()));
    let matched_key = match (&saved, &saved_url) {
        (Some(cfg), Some(target)) if cfg.url == *target => Some(cfg.key.clone()),
        _ => None,
    };
    match (saved_url.filter(|v| !v.is_empty()), matched_key) {
        (Some(url), Some(key)) => Ok((url, key)),
        _ => Err(missing_credentials()),
    }
}

fn missing_credentials() -> HermitboxError {
    HermitboxError::local(
        "missing_credentials",
        "Install Hermitbox, set HERMITBOX_API_URL and HERMITBOX_API_KEY, or pass url and key",
    )
}

fn current_env() -> BTreeMap<String, String> {
    std::env::vars().collect()
}

fn home_dir(env: &BTreeMap<String, String>) -> Option<PathBuf> {
    env.get("HOME")
        .or_else(|| env.get("USERPROFILE"))
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}
