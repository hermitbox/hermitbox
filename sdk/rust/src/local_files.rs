// SPDX-License-Identifier: Apache-2.0
//! Safe local filesystem transfers: descriptor-walked uploads, downloads, bounded tar archives
//! and SHA-256 syncs. Refuses symlinks, special files and archive traversal on every path.

use std::future::Future;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use bytes::Bytes;
use futures_util::StreamExt;
use http::{Method, StatusCode};
use reqwest::Body;
use sha2::{Digest, Sha256};

use crate::error::{HermitboxError, Result};
use crate::files::{Files, SyncResult};
use crate::generated::defaults::{ARCHIVE_BYTES, ARCHIVE_ENTRIES};
use crate::transport::{ByteStream, encode_query};

/// Progress callback invoked with `(transferred_bytes, optional_total_bytes)`.
pub type ProgressCallback = Arc<dyn Fn(u64, Option<u64>) + Send + Sync>;

impl Files {
    /// Upload one regular local file to `remote`, refusing symlinks.
    pub async fn upload(
        &self,
        local_path: impl AsRef<Path>,
        remote: &str,
        on_progress: Option<ProgressCallback>,
    ) -> Result<()> {
        upload(self, local_path.as_ref(), remote, on_progress).await
    }

    /// Download `remote` to a local regular file, refusing symlinks.
    pub async fn download(
        &self,
        remote: &str,
        local_path: impl AsRef<Path>,
        on_progress: Option<ProgressCallback>,
    ) -> Result<()> {
        download(self, remote, local_path.as_ref(), on_progress).await
    }

    /// Stream a local directory to `remote` as a bounded tar archive, refusing links.
    pub async fn upload_dir(
        &self,
        local_dir: impl AsRef<Path>,
        remote: &str,
        on_progress: Option<ProgressCallback>,
    ) -> Result<()> {
        self.agent().require_version().await?;
        let url = format!(
            "/_hermitbox/files/archive?{}",
            encode_query([("path", remote)])
        );
        let agent = self.agent().clone();
        upload_dir(
            local_dir.as_ref(),
            move |stream| async move {
                let _ = agent
                    .raw(
                        &url,
                        Method::PUT,
                        Some(Body::wrap_stream(stream)),
                        Vec::new(),
                        None,
                    )
                    .await?;
                Ok(())
            },
            on_progress,
        )
        .await
    }

    /// Download `remote` directory to `local_dir`, refusing symlinks and path traversal.
    pub async fn download_dir(
        &self,
        remote: &str,
        local_dir: impl AsRef<Path>,
        on_progress: Option<ProgressCallback>,
    ) -> Result<()> {
        if !self.is_running().await {
            return download_tree(self, remote, local_dir.as_ref(), on_progress).await;
        }
        self.agent().require_version().await?;
        let url = format!(
            "/_hermitbox/files/archive?{}",
            encode_query([("path", remote)])
        );
        let response = self
            .agent()
            .raw(&url, Method::GET, None, Vec::new(), None)
            .await?;
        let stream: ByteStream = Box::pin(response.bytes_stream().map(|item| {
            item.map_err(|error| HermitboxError::local("file_interrupted", error.to_string()))
        }));
        download_dir(stream, local_dir.as_ref(), on_progress).await
    }

    /// Upsert changed regular files from `local_dir` into `remote_dir` by SHA-256 without deleting.
    pub async fn sync(&self, local_dir: impl AsRef<Path>, remote_dir: &str) -> Result<SyncResult> {
        sync(self, local_dir.as_ref(), remote_dir).await
    }
}

struct LocalEntry {
    relative: String,
    local: PathBuf,
    is_dir: bool,
    size: u64,
    mode: u32,
}

#[cfg(unix)]
mod safe_fs {
    use std::fs::{File, Permissions};
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    use std::path::{Component, Path};

    use rustix::fd::{AsFd, OwnedFd};
    use rustix::fs::{Mode, OFlags, fstat, mkdirat, open, openat};
    use rustix::io::Errno;

    use crate::error::{HermitboxError, Result};

    pub(super) fn open_dir_nofollow(path: &Path, create: bool) -> Result<OwnedFd> {
        let resolved = if path.is_absolute() {
            path.to_path_buf()
        } else {
            std::env::current_dir()
                .map_err(|error| HermitboxError::local("local_fs", error.to_string()))?
                .join(path)
        };
        let mut dir = open(
            "/",
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW,
            Mode::empty(),
        )
        .map_err(|error| HermitboxError::local("local_fs", error.to_string()))?;

        for component in resolved.components() {
            match component {
                Component::RootDir | Component::CurDir => {}
                Component::ParentDir => {
                    return Err(HermitboxError::local(
                        "unsafe_path",
                        "Local transfers refuse parent traversal",
                    ));
                }
                Component::Normal(part) => {
                    if create {
                        match mkdirat(dir.as_fd(), part, Mode::from_bits_truncate(0o755)) {
                            Ok(()) | Err(Errno::EXIST) => {}
                            Err(error) => {
                                return Err(HermitboxError::local("local_fs", error.to_string()));
                            }
                        }
                    }
                    dir = match openat(
                        dir.as_fd(),
                        part,
                        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW,
                        Mode::empty(),
                    ) {
                        Ok(next) => next,
                        Err(Errno::LOOP | Errno::NOTDIR) => {
                            return Err(HermitboxError::local(
                                "unsafe_path",
                                "Local transfers refuse symlinks and non-directory parents",
                            ));
                        }
                        Err(error) => {
                            return Err(HermitboxError::local("local_fs", error.to_string()));
                        }
                    };
                }
                Component::Prefix(_) => {}
            }
        }
        Ok(dir)
    }

    pub(super) fn open_input_file(path: &Path) -> Result<(File, u64)> {
        let parent_path = path.parent().unwrap_or_else(|| Path::new("."));
        let name = path
            .file_name()
            .ok_or_else(|| HermitboxError::local("unsafe_path", "Expected a regular file path"))?;
        let parent = open_dir_nofollow(parent_path, false)?;
        let fd = openat(
            parent.as_fd(),
            name,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK,
            Mode::empty(),
        )
        .map_err(|error| match error {
            Errno::LOOP => HermitboxError::local(
                "unsafe_path",
                "Local transfers refuse symlinks and non-directory parents",
            ),
            other => HermitboxError::local("local_fs", other.to_string()),
        })?;
        let file = File::from(fd);
        let meta = file
            .metadata()
            .map_err(|error| HermitboxError::local("local_fs", error.to_string()))?;
        if !meta.is_file() {
            return Err(HermitboxError::local(
                "unsafe_path",
                "Expected a regular file",
            ));
        }
        Ok((file, meta.len()))
    }

    pub(super) fn open_output_file(path: &Path) -> Result<File> {
        let parent_path = path.parent().unwrap_or_else(|| Path::new("."));
        let name = path
            .file_name()
            .ok_or_else(|| HermitboxError::local("unsafe_path", "Expected a regular file path"))?;
        let parent = open_dir_nofollow(parent_path, true)?;
        let fd = openat(
            parent.as_fd(),
            name,
            OFlags::WRONLY | OFlags::CREATE | OFlags::NOFOLLOW | OFlags::NONBLOCK,
            Mode::from_bits_truncate(0o600),
        )
        .map_err(|error| match error {
            Errno::LOOP => HermitboxError::local(
                "unsafe_path",
                "Local transfers refuse symlinks and non-directory parents",
            ),
            other => HermitboxError::local("local_fs", other.to_string()),
        })?;
        let file = File::from(fd);
        let meta = file
            .metadata()
            .map_err(|error| HermitboxError::local("local_fs", error.to_string()))?;
        if !meta.is_file() {
            return Err(HermitboxError::local(
                "unsafe_path",
                "Expected a regular file",
            ));
        }
        file.set_len(0)
            .map_err(|error| HermitboxError::local("local_fs", error.to_string()))?;
        Ok(file)
    }

    pub(super) fn set_file_mode(file: &File, mode: u32) -> Result<()> {
        file.set_permissions(Permissions::from_mode(mode & 0o777))
            .map_err(|error| HermitboxError::local("local_fs", error.to_string()))
    }

    pub(super) fn set_dir_mode(path: &Path, mode: u32) -> Result<()> {
        let fd = open_dir_nofollow(path, false)?;
        let file = File::from(fd);
        file.set_permissions(Permissions::from_mode(mode & 0o777))
            .map_err(|error| HermitboxError::local("local_fs", error.to_string()))
    }

    pub(super) fn entry_mode(meta: &std::fs::Metadata) -> u32 {
        meta.mode() & 0o777
    }

    pub(super) fn ensure_dir_no_symlink(path: &Path) -> Result<()> {
        let fd = open_dir_nofollow(path, false)?;
        let _ = fstat(&fd).map_err(|error| HermitboxError::local("local_fs", error.to_string()))?;
        Ok(())
    }
}

#[cfg(not(unix))]
mod safe_fs {
    use std::fs::{File, Metadata, OpenOptions};
    use std::io::ErrorKind;
    use std::path::{Component, Path, PathBuf};

    use crate::error::{HermitboxError, Result};

    // Win32 CreateFileW flag from Microsoft FileAPI.h documentation.
    #[cfg(windows)]
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    // Win32 file attribute constant from Microsoft winnt.h documentation.
    #[cfg(windows)]
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;

    fn is_link_or_reparse(meta: &Metadata) -> bool {
        if meta.file_type().is_symlink() {
            return true;
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return true;
            }
        }
        false
    }

    fn verify_dir_component(current: &Path, create: bool) -> Result<()> {
        match std::fs::symlink_metadata(current) {
            Ok(meta) => {
                if is_link_or_reparse(&meta) || !meta.is_dir() {
                    return Err(HermitboxError::local(
                        "unsafe_path",
                        "Local transfers refuse symlinks and non-directory parents",
                    ));
                }
                Ok(())
            }
            Err(error) if error.kind() == ErrorKind::NotFound && create => {
                match std::fs::create_dir(current) {
                    Ok(()) => {}
                    Err(create_err) if create_err.kind() == ErrorKind::AlreadyExists => {}
                    Err(create_err) => {
                        return Err(HermitboxError::local("local_fs", create_err.to_string()));
                    }
                }
                let meta = std::fs::symlink_metadata(current)
                    .map_err(|err| HermitboxError::local("local_fs", err.to_string()))?;
                if is_link_or_reparse(&meta) || !meta.is_dir() {
                    return Err(HermitboxError::local(
                        "unsafe_path",
                        "Local transfers refuse symlinks and non-directory parents",
                    ));
                }
                Ok(())
            }
            Err(error) => Err(HermitboxError::local("local_fs", error.to_string())),
        }
    }

    pub(super) fn open_dir_nofollow(path: &Path, create: bool) -> Result<PathBuf> {
        let resolved = if path.is_absolute() {
            path.to_path_buf()
        } else {
            std::env::current_dir()
                .map_err(|error| HermitboxError::local("local_fs", error.to_string()))?
                .join(path)
        };
        let mut current = PathBuf::new();
        for component in resolved.components() {
            match component {
                Component::Prefix(prefix) => current.push(prefix.as_os_str()),
                Component::RootDir => current.push(Component::RootDir.as_os_str()),
                Component::CurDir => {}
                Component::ParentDir => {
                    return Err(HermitboxError::local(
                        "unsafe_path",
                        "Local transfers refuse parent traversal",
                    ));
                }
                Component::Normal(part) => {
                    current.push(part);
                    verify_dir_component(&current, create)?;
                }
            }
        }
        Ok(current)
    }

    pub(super) fn open_input_file(path: &Path) -> Result<(File, u64)> {
        let parent_path = path.parent().unwrap_or_else(|| Path::new("."));
        let name = path
            .file_name()
            .ok_or_else(|| HermitboxError::local("unsafe_path", "Expected a regular file path"))?;
        let parent = open_dir_nofollow(parent_path, false)?;
        let target = parent.join(name);
        let leaf_meta = std::fs::symlink_metadata(&target)
            .map_err(|error| HermitboxError::local("local_fs", error.to_string()))?;
        if is_link_or_reparse(&leaf_meta) || !leaf_meta.is_file() {
            return Err(HermitboxError::local(
                "unsafe_path",
                "Expected a regular file",
            ));
        }
        let mut opts = OpenOptions::new();
        opts.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            opts.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
        }
        let file = opts
            .open(&target)
            .map_err(|error| HermitboxError::local("local_fs", error.to_string()))?;
        let meta = file
            .metadata()
            .map_err(|error| HermitboxError::local("local_fs", error.to_string()))?;
        if is_link_or_reparse(&meta) || !meta.is_file() {
            return Err(HermitboxError::local(
                "unsafe_path",
                "Expected a regular file",
            ));
        }
        Ok((file, meta.len()))
    }

    pub(super) fn open_output_file(path: &Path) -> Result<File> {
        let parent_path = path.parent().unwrap_or_else(|| Path::new("."));
        let name = path
            .file_name()
            .ok_or_else(|| HermitboxError::local("unsafe_path", "Expected a regular file path"))?;
        let parent = open_dir_nofollow(parent_path, true)?;
        let target = parent.join(name);
        if let Ok(meta) = std::fs::symlink_metadata(&target)
            && (is_link_or_reparse(&meta) || !meta.is_file())
        {
            return Err(HermitboxError::local(
                "unsafe_path",
                "Expected a regular file",
            ));
        }
        let mut opts = OpenOptions::new();
        opts.write(true).create(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            opts.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
        }
        let file = opts
            .open(&target)
            .map_err(|error| HermitboxError::local("local_fs", error.to_string()))?;
        let meta = file
            .metadata()
            .map_err(|error| HermitboxError::local("local_fs", error.to_string()))?;
        if is_link_or_reparse(&meta) || !meta.is_file() {
            return Err(HermitboxError::local(
                "unsafe_path",
                "Expected a regular file",
            ));
        }
        file.set_len(0)
            .map_err(|error| HermitboxError::local("local_fs", error.to_string()))?;
        Ok(file)
    }

    pub(super) fn set_file_mode(_file: &File, _mode: u32) -> Result<()> {
        Ok(())
    }

    pub(super) fn set_dir_mode(_path: &Path, _mode: u32) -> Result<()> {
        Ok(())
    }

    pub(super) fn entry_mode(meta: &Metadata) -> u32 {
        if meta.is_dir() { 0o755 } else { 0o644 }
    }

    pub(super) fn ensure_dir_no_symlink(path: &Path) -> Result<()> {
        let _ = open_dir_nofollow(path, false)?;
        Ok(())
    }
}

fn collect_entries(
    root: &Path,
    prefix: &str,
    out: &mut Vec<LocalEntry>,
    max_entries: Option<usize>,
) -> Result<()> {
    let dir_path = if prefix.is_empty() {
        root.to_path_buf()
    } else {
        root.join(prefix)
    };
    safe_fs::ensure_dir_no_symlink(&dir_path)?;
    let mut names = Vec::new();
    for entry in std::fs::read_dir(&dir_path)
        .map_err(|error| HermitboxError::local("local_fs", error.to_string()))?
    {
        let entry = entry.map_err(|error| HermitboxError::local("local_fs", error.to_string()))?;
        names.push(entry.file_name());
    }
    names.sort();
    for name in names {
        let name_str = name.to_string_lossy();
        let rel = if prefix.is_empty() {
            name_str.into_owned()
        } else {
            format!("{prefix}/{name_str}")
        };
        let local = root.join(&rel);
        let meta = std::fs::symlink_metadata(&local)
            .map_err(|error| HermitboxError::local("local_fs", error.to_string()))?;
        let ft = meta.file_type();
        if ft.is_symlink() || (!ft.is_dir() && !ft.is_file()) {
            return Err(HermitboxError::local(
                "unsafe_path",
                "Directory transfers refuse links and special files",
            ));
        }
        if let Some(limit) = max_entries
            && out.len() >= limit
        {
            return Err(HermitboxError::local(
                "archive_limit",
                "Archive exceeds entry budget",
            ));
        }
        let is_dir = ft.is_dir();
        out.push(LocalEntry {
            relative: rel.clone(),
            local,
            is_dir,
            size: if is_dir { 0 } else { meta.len() },
            mode: safe_fs::entry_mode(&meta),
        });
        if is_dir {
            collect_entries(root, &rel, out, max_entries)?;
        }
    }
    Ok(())
}

struct BoundedArchiveWriter {
    buf: Vec<u8>,
    limit: u64,
    overflowed: bool,
}

impl BoundedArchiveWriter {
    fn new(limit: u64) -> Self {
        Self {
            buf: Vec::new(),
            limit,
            overflowed: false,
        }
    }
}

impl Write for BoundedArchiveWriter {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        let next = (self.buf.len() as u64).saturating_add(data.len() as u64);
        if next > self.limit {
            self.overflowed = true;
            return Err(std::io::Error::other("Archive exceeds byte budget"));
        }
        self.buf.extend_from_slice(data);
        Ok(data.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

pub(crate) async fn upload(
    files: &Files,
    local: &Path,
    remote: &str,
    on_progress: Option<ProgressCallback>,
) -> Result<()> {
    let (file, total) = safe_fs::open_input_file(local)?;
    let stream = file_byte_stream(file, total, on_progress);
    files
        .write(remote, crate::files::FileData::Stream(stream))
        .await
}

fn file_byte_stream(
    mut file: std::fs::File,
    total: u64,
    on_progress: Option<ProgressCallback>,
) -> ByteStream {
    let (tx, rx) = tokio::sync::mpsc::channel::<Result<Bytes>>(4);
    tokio::task::spawn_blocking(move || {
        let mut chunk = [0u8; 32 * 1024];
        let mut sent = 0u64;
        loop {
            match file.read(&mut chunk) {
                Ok(0) => break,
                Ok(read) => {
                    sent += read as u64;
                    if tx
                        .blocking_send(Ok(Bytes::copy_from_slice(&chunk[..read])))
                        .is_err()
                    {
                        return;
                    }
                    if let Some(cb) = &on_progress {
                        cb(sent, Some(total));
                    }
                }
                Err(error) => {
                    let _ =
                        tx.blocking_send(Err(HermitboxError::local("local_fs", error.to_string())));
                    return;
                }
            }
        }
    });
    Box::pin(crate::transport::ReceiverStream(rx))
}

pub(crate) async fn download(
    files: &Files,
    remote: &str,
    local: &Path,
    on_progress: Option<ProgressCallback>,
) -> Result<()> {
    let info = files.stat(remote).await?;
    let mut file = safe_fs::open_output_file(local)?;
    let mut stream = files.read_stream(remote).await?;
    let mut written = 0u64;
    while let Some(chunk) = stream.next().await {
        let bytes = chunk?;
        file.write_all(&bytes)
            .map_err(|error| HermitboxError::local("local_fs", error.to_string()))?;
        written += bytes.len() as u64;
        if let Some(cb) = &on_progress {
            cb(written, Some(info.size));
        }
    }
    Ok(())
}

pub(crate) async fn download_tree(
    files: &Files,
    remote: &str,
    local: &Path,
    on_progress: Option<ProgressCallback>,
) -> Result<()> {
    let mut count = 0usize;
    let mut bytes = 0u64;
    let mut stack = vec![(remote.to_owned(), local.to_path_buf())];
    while let Some((source, destination)) = stack.pop() {
        let _ = safe_fs::open_dir_nofollow(&destination, true)?;
        for entry in files.list(&source).await? {
            count += 1;
            if count > ARCHIVE_ENTRIES {
                return Err(HermitboxError::local(
                    "archive_limit",
                    "Archive exceeds entry budget",
                ));
            }
            validate_remote_entry_name(&entry.name)?;
            let child_remote = format!("{source}/{}", entry.name);
            let child_local = destination.join(&entry.name);
            match entry.kind.as_str() {
                "directory" => stack.push((child_remote, child_local)),
                "file" => {
                    let mut file = safe_fs::open_output_file(&child_local)?;
                    let mut stream = files.read_stream(&child_remote).await?;
                    while let Some(chunk) = stream.next().await {
                        let data = chunk?;
                        bytes += data.len() as u64;
                        if bytes > ARCHIVE_BYTES {
                            return Err(HermitboxError::local(
                                "archive_limit",
                                "Archive exceeds byte budget",
                            ));
                        }
                        file.write_all(&data).map_err(|error| {
                            HermitboxError::local("local_fs", error.to_string())
                        })?;
                        if let Some(cb) = &on_progress {
                            cb(bytes, None);
                        }
                    }
                }
                _ => {
                    return Err(HermitboxError::local(
                        "unsafe_path",
                        "Directory transfers refuse links and special files",
                    ));
                }
            }
        }
    }
    Ok(())
}

fn build_bounded_archive(local: &Path, max_bytes: u64, max_entries: usize) -> Result<Vec<u8>> {
    let mut entries = Vec::new();
    collect_entries(local, "", &mut entries, Some(max_entries))?;
    let mut estimated_bytes = 0u64;
    for entry in &entries {
        estimated_bytes = estimated_bytes.saturating_add(entry.size);
        if estimated_bytes > max_bytes {
            return Err(HermitboxError::local(
                "archive_limit",
                "Archive exceeds byte budget",
            ));
        }
    }
    let mut writer = BoundedArchiveWriter::new(max_bytes);
    let write_outcome: std::io::Result<()> = (|| {
        let mut builder = tar::Builder::new(&mut writer);
        for entry in entries {
            let mut header = tar::Header::new_gnu();
            header.set_mode(entry.mode);
            if entry.is_dir {
                header.set_size(0);
                header.set_entry_type(tar::EntryType::Directory);
                header.set_cksum();
                builder.append_data(&mut header, &entry.relative, std::io::empty())?;
            } else {
                let (mut file, actual_size) = safe_fs::open_input_file(&entry.local)
                    .map_err(|error| std::io::Error::other(error.message))?;
                header.set_size(actual_size);
                header.set_entry_type(tar::EntryType::Regular);
                header.set_cksum();
                builder.append_data(&mut header, &entry.relative, &mut file)?;
            }
        }
        builder.finish()
    })();
    if let Err(error) = write_outcome {
        if writer.overflowed {
            return Err(HermitboxError::local(
                "archive_limit",
                "Archive exceeds byte budget",
            ));
        }
        return Err(HermitboxError::local("archive_error", error.to_string()));
    }
    Ok(writer.buf)
}

pub(crate) async fn upload_dir<F, Fut>(
    local: &Path,
    send: F,
    on_progress: Option<ProgressCallback>,
) -> Result<()>
where
    F: FnOnce(ByteStream) -> Fut,
    Fut: Future<Output = Result<()>>,
{
    let tar_bytes = build_bounded_archive(local, ARCHIVE_BYTES, ARCHIVE_ENTRIES)?;
    let total = tar_bytes.len() as u64;
    if let Some(cb) = &on_progress {
        cb(total, Some(total));
    }
    let stream: ByteStream = Box::pin(futures_util::stream::once(async move {
        Ok(Bytes::from(tar_bytes))
    }));
    send(stream).await
}

pub(crate) async fn download_dir(
    mut stream: ByteStream,
    local: &Path,
    on_progress: Option<ProgressCallback>,
) -> Result<()> {
    let _ = safe_fs::open_dir_nofollow(local, true)?;
    let mut raw = Vec::new();
    let mut total = 0u64;
    while let Some(chunk) = stream.next().await {
        let data = chunk?;
        total += data.len() as u64;
        if total > ARCHIVE_BYTES {
            return Err(HermitboxError::local(
                "archive_limit",
                "Archive exceeds byte budget",
            ));
        }
        raw.extend_from_slice(&data);
        if let Some(cb) = &on_progress {
            cb(total, None);
        }
    }
    let mut archive = tar::Archive::new(std::io::Cursor::new(raw));
    let mut count = 0usize;
    let mut dir_modes: Vec<(PathBuf, u32)> = Vec::new();
    let entries = archive
        .entries()
        .map_err(|error| HermitboxError::local("archive_error", error.to_string()))?;
    for entry in entries {
        count += 1;
        if count > ARCHIVE_ENTRIES {
            return Err(HermitboxError::local(
                "archive_limit",
                "Archive exceeds entry budget",
            ));
        }
        let mut entry =
            entry.map_err(|error| HermitboxError::local("archive_error", error.to_string()))?;
        let path = entry
            .path()
            .map_err(|error| HermitboxError::local("archive_error", error.to_string()))?
            .into_owned();
        validate_archive_path(&path)?;
        let target = local.join(&path);
        let entry_type = entry.header().entry_type();
        let mode = entry.header().mode().unwrap_or(0o600);
        if entry_type.is_dir() {
            let _ = safe_fs::open_dir_nofollow(&target, true)?;
            dir_modes.push((target, mode & 0o777));
        } else if entry_type.is_file() {
            let mut file = safe_fs::open_output_file(&target)?;
            std::io::copy(&mut entry, &mut file)
                .map_err(|error| HermitboxError::local("local_fs", error.to_string()))?;
            safe_fs::set_file_mode(&file, mode)?;
        } else {
            return Err(HermitboxError::local(
                "unsafe_path",
                "Archive links and special files are refused",
            ));
        }
    }
    for (dir, mode) in dir_modes.into_iter().rev() {
        safe_fs::set_dir_mode(&dir, mode)?;
    }
    Ok(())
}

fn has_drive_prefix(segment: &str) -> bool {
    let bytes = segment.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn validate_remote_entry_name(name: &str) -> Result<()> {
    if name.is_empty()
        || matches!(name, "." | "..")
        || name.contains('/')
        || name.contains('\\')
        || name.contains('\0')
        || has_drive_prefix(name)
    {
        return Err(HermitboxError::local(
            "unsafe_path",
            "Unsafe remote directory entry",
        ));
    }
    let mut components = Path::new(name).components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(_)), None) => Ok(()),
        _ => Err(HermitboxError::local(
            "unsafe_path",
            "Unsafe remote directory entry",
        )),
    }
}

fn validate_archive_path(path: &Path) -> Result<()> {
    let raw = path.to_string_lossy();
    if raw.starts_with('/') || raw.contains('\\') || raw.contains('\0') {
        return Err(HermitboxError::local("unsafe_path", "Unsafe archive path"));
    }
    for component in path.components() {
        match component {
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(HermitboxError::local("unsafe_path", "Unsafe archive path"));
            }
            Component::Normal(part) if has_drive_prefix(&part.to_string_lossy()) => {
                return Err(HermitboxError::local("unsafe_path", "Unsafe archive path"));
            }
            Component::CurDir | Component::Normal(_) => {}
        }
    }
    Ok(())
}

pub(crate) async fn sync(files: &Files, local: &Path, remote: &str) -> Result<SyncResult> {
    files.mkdir(remote).await?;
    let mut entries = Vec::new();
    collect_entries(local, "", &mut entries, None)?;
    let mut result = SyncResult::default();
    for entry in entries {
        let remote_path = format!("{remote}/{}", entry.relative);
        if entry.is_dir {
            files.mkdir(&remote_path).await?;
            continue;
        }
        let local_hash = hash_local_file(&entry.local)?;
        let same = match files.read_stream(&remote_path).await {
            Ok(mut stream) => {
                let mut hasher = Sha256::new();
                while let Some(chunk) = stream.next().await {
                    hasher.update(&chunk?);
                }
                hex::encode(hasher.finalize()) == local_hash
            }
            Err(error) if error.status == Some(StatusCode::NOT_FOUND) => false,
            Err(error) => return Err(error),
        };
        if same {
            result.unchanged.push(entry.relative);
        } else {
            upload(files, &entry.local, &remote_path, None).await?;
            result.uploaded.push(entry.relative);
        }
    }
    Ok(result)
}

fn hash_local_file(path: &Path) -> Result<String> {
    let (mut file, _) = safe_fs::open_input_file(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 32 * 1024];
    loop {
        let read = file
            .read(&mut buf)
            .map_err(|error| HermitboxError::local("local_fs", error.to_string()))?;
        if read == 0 {
            break;
        }
        hasher.update(&buf[..read]);
    }
    Ok(hex::encode(hasher.finalize()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_and_archive_paths_refuse_windows_drive_prefixes() {
        for bad in [
            "",
            ".",
            "..",
            "C:target.txt",
            "c:foo",
            "a/b",
            "a\\b",
            "a\0b",
        ] {
            assert!(
                validate_remote_entry_name(bad).is_err(),
                "remote entry {bad:?} must fail"
            );
        }
        assert!(validate_remote_entry_name("normal.txt").is_ok());

        for bad in ["C:target.txt", "sub/C:target.txt", "../escape", "/abs"] {
            assert!(
                validate_archive_path(Path::new(bad)).is_err(),
                "archive path {bad:?} must fail"
            );
        }
        assert!(validate_archive_path(Path::new("sub/normal.txt")).is_ok());
    }

    #[test]
    fn build_bounded_archive_enforces_byte_and_entry_limits() {
        let dir = tempfile::TempDir::new().expect("tempdir");
        std::fs::write(dir.path().join("a.bin"), vec![b'x'; 2048]).expect("write a");
        std::fs::write(dir.path().join("b.bin"), vec![b'y'; 2048]).expect("write b");

        let too_many = build_bounded_archive(dir.path(), 1024 * 1024, 1)
            .expect_err("entry limit must trigger");
        assert_eq!(too_many.code, "archive_limit");

        // Total file size (4096) fits under 5000, but tar headers + padding push it past 5000,
        // verifying BoundedArchiveWriter rejects overflow during archive writes.
        let too_large_headers = build_bounded_archive(dir.path(), 5000, 10)
            .expect_err("writer byte limit must trigger");
        assert_eq!(too_large_headers.code, "archive_limit");

        let too_large_raw =
            build_bounded_archive(dir.path(), 1000, 10).expect_err("raw byte limit must trigger");
        assert_eq!(too_large_raw.code, "archive_limit");

        let ok = build_bounded_archive(dir.path(), 64 * 1024, 10).expect("within budget");
        assert!(!ok.is_empty());
    }
}
