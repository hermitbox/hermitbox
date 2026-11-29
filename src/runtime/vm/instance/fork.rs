// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only
//! A fork with memory on one node. A guest asleep with its memory gives a new sandbox a copy of its
//! disk (sharing blocks where the filesystem can) and the very same memory file, linked; the fork
//! then wakes as itself: its resume, signed by the identity the guest still holds, hands it its own
//! sandbox, epoch, agent key, boot nonce and hostname, and every restore gives the guest a new VM
//! generation ID. The node's restore takes this path for a fork from a snapshot of a sleeping
//! guest (`manager/archive.rs`); across nodes a fork copies the disk, since memory never leaves
//! a node.
//!
//! Parts (`fork/`):
//! - `recovery_tests.rs`: restart tests for disk publication and the private memory image.
use super::memory::{self, Image, Source};
use super::*;
use crate::runtime::ContainerRuntime;

impl VmRuntime {
    /// Makes `spec` a fork of `source`, which must be asleep with its memory; the fork sleeps too,
    /// and a start wakes it from that memory. Everything of the spec the memory holds (image,
    /// sizes, mounts, user, network, variables, ports) must match.
    pub async fn fork_with_memory(
        &self,
        source: &str,
        spec: &ContainerSpec,
    ) -> Result<String, RuntimeError> {
        let (own, source, spec) = (self.clone(), source.to_owned(), spec.clone());
        tokio::spawn(async move { own.fork_entry(&source, &spec).await })
            .await
            .map_err(error)?
    }

    async fn fork_entry(&self, source: &str, spec: &ContainerSpec) -> Result<String, RuntimeError> {
        let id = self.create(spec).await?;
        let target_image = uuid::Uuid::new_v4().simple().to_string();
        if let Err(problem) = self.fork_into(source, &id, None, &target_image).await {
            let target = self.entry(&id)?;
            if target
                .memory
                .as_ref()
                .is_some_and(|image| image.id == target_image)
            {
                return Ok(id);
            }
            if target.started.is_none() && target.memory.is_none() {
                self.forget_entry(&id)?;
            }
            return Err(problem);
        }
        Ok(id)
    }

    /// Makes `target`, a sandbox created and never started, a fork of `source` asleep with its
    /// memory: with `image`, only while that is the memory it sleeps with.
    pub(super) async fn fork_into(
        &self,
        source: &str,
        target: &str,
        image: Option<&str>,
        target_image: &str,
    ) -> Result<(), RuntimeError> {
        if self.state.settings.monitor_owner.is_some() {
            return Err(RuntimeError::Unavailable(memory::ROOT_REFUSAL.into()));
        }
        let bundle = self.bundle().await?;
        if bundle.bootstrap().metadata.vm_sleep_version < hermitbox_agent::vm_sleep::FORK_VERSION {
            return Err(RuntimeError::Unavailable(
                "This VM bundle's guest init can't take a fork's identity".into(),
            ));
        }
        let entry = self.entry(source)?;
        let transition = self.transition(&entry.id);
        let _transition = transition.lock().await;
        let source = self.entry(&entry.id)?;
        let memory = source.memory.clone().ok_or_else(|| {
            RuntimeError::Conflict(
                "A fork with memory needs its source asleep with its memory".into(),
            )
        })?;
        if image.is_some_and(|image| image.is_empty() || image != memory.id) {
            return Err(RuntimeError::Conflict(
                "The source no longer sleeps with the memory its snapshot was taken with".into(),
            ));
        }
        let fork = self.entry(target)?;
        // A sleeping source cannot also be a fresh target. Check before taking its lock.
        fork.require_new_fork_target()?;
        let fork_transition = self.transition(&fork.id);
        let _fork_transition = fork_transition.lock().await;
        let fork = self.entry(&fork.id)?;
        fork.require_new_fork_target()?;
        same_shape(&source.spec, &fork.spec)?;
        match fs::symlink_metadata(&fork.spec.data_dir) {
            Ok(meta)
                if meta.is_dir()
                    && fs::read_dir(&fork.spec.data_dir)
                        .map_err(error)?
                        .next()
                        .is_none() => {}
            Ok(_) => {
                return Err(RuntimeError::Conflict(
                    "A fork's data directory must be new".into(),
                ));
            }
            Err(problem) if problem.kind() == std::io::ErrorKind::NotFound => (),
            Err(problem) => return Err(error(problem)),
        }
        self.fork_files(&source, &memory, &fork.id, target_image)
            .await
    }

    /// Prepare all bytes privately before the target's journal authorizes the disk rename.
    async fn fork_files(
        &self,
        source: &Entry,
        image: &Image,
        id: &str,
        target_image: &str,
    ) -> Result<(), RuntimeError> {
        let mut fork = self.entry(id)?;
        let _source = lock(&self.lease(source)?)?;
        let _target = lock(&self.lease(&fork)?)?;
        let stage = staging(&fork)?;
        let own = self.memory_directory(&fork)?;
        // The memory directory is named by sandbox. Only clean up links that this generation made.
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&own)
            .map_err(error)?;
        let prepare = self
            .prepare_fork(source, image, &mut fork, target_image, &stage, &own)
            .await;
        if let Err(problem) = prepare {
            discard(&stage)?;
            discard(&own)?;
            return Err(problem);
        }

        // A failed journal sync can still leave the new journal visible. Keep all its inputs
        // until this process can finish publication or a restart reads the durable journal.
        let mut entries = self.state.entries.lock().unwrap();
        let entry = entries
            .get_mut(id)
            .ok_or_else(|| RuntimeError::NotFound("VM sandbox".into()))?;
        *entry = fork;
        self.publish_fork(entry)
    }

    async fn prepare_fork(
        &self,
        source: &Entry,
        image: &Image,
        fork: &mut Entry,
        target_image: &str,
        stage: &Path,
        own: &Path,
    ) -> Result<(), RuntimeError> {
        let from = source.spec.data_dir.clone();
        let to = stage.to_owned();
        let shared = self.memory_directory(source)?;
        let own = own.to_owned();
        let memory_root = self.state.root.join("memory");
        let floor = self.state.settings.free_floor_bytes;
        tokio::task::spawn_blocking(move || {
            let parent = to
                .parent()
                .ok_or_else(|| error("A fork's data directory needs a parent"))?;
            let sync = crate::durable::FilesystemSync::begin(parent).map_err(error)?;
            crate::tree::copy_tree(
                &from,
                &to,
                None,
                &[],
                &mut |_| match crate::host::disk(parent) {
                    Some((_, available)) if available >= floor => Ok(()),
                    _ => Err("A fork's disk copy would pass the host's free-space floor".into()),
                },
            )
            .map_err(error)?;
            sync.finish().map_err(error)?;
            for name in [memory::STATE, memory::MEMORY] {
                // Each restore maps these files privately. Persist their contents as well as the links.
                let link = own.join(name);
                fs::hard_link(shared.join(name), &link).map_err(error)?;
                File::open(link)
                    .and_then(|file| file.sync_all())
                    .map_err(error)?;
            }
            File::open(&own)
                .and_then(|directory| directory.sync_all())
                .map_err(error)?;
            File::open(memory_root)
                .and_then(|directory| directory.sync_all())
                .map_err(error)
        })
        .await
        .map_err(error)??;

        let boot = source
            .spec
            .agent
            .as_ref()
            .ok_or_else(|| error("VM agent bootstrap is missing"))?;
        let guest = match &image.guest {
            Some(guest) => guest.clone(),
            None => Source {
                sandbox: boot.sandbox.clone(),
                epoch: boot.epoch,
                key: memory::agent_secret(&source.spec)?,
            },
        };
        fork.memory = Some(Image {
            id: target_image.to_owned(),
            publishing_fork: true,
            disk: super::super::disk::Stamp::current(stage)?
                .ok_or_else(|| error("A fork's disk is missing after its copy"))?,
            guest: Some(guest),
            ..image.clone()
        });
        fork.image_digest = source.image_digest.clone();
        fork.started = Some(crate::clock::now());
        fork.finished = None;
        Ok(())
    }

    /// A ready journal binds both disk locations to this VM generation and its exact staged inode.
    /// Either side of the rename can survive a crash. An incomplete copy has no such journal.
    pub(super) fn publish_fork(&self, entry: &mut Entry) -> Result<(), RuntimeError> {
        let image = entry
            .memory
            .as_ref()
            .ok_or_else(|| error("A prepared VM fork lacks its memory image"))?;
        let stage = staging(entry)?;
        let staged = super::super::disk::Stamp::current(&stage)? == Some(image.disk);
        if !staged && super::super::disk::Stamp::current(&entry.spec.data_dir)? != Some(image.disk)
        {
            return Err(error("The prepared VM fork's disk is missing or changed"));
        }
        self.persist_entry(entry)?;
        if staged {
            // rename(2) may replace an empty directory, but refuses one holding any data.
            fs::rename(&stage, &entry.spec.data_dir).map_err(error)?;
        }
        File::open(stage.parent().expect("staging has a parent"))
            .and_then(|directory| directory.sync_all())
            .map_err(error)?;
        let mut published = entry.clone();
        published
            .memory
            .as_mut()
            .expect("a prepared fork has memory")
            .publishing_fork = false;
        self.persist_entry(&published)?;
        *entry = published;
        Ok(())
    }

    /// May be retried by an observation after a failed journal write or rename.
    pub(super) fn settle_fork(&self, entry: &mut Entry) -> Result<(), RuntimeError> {
        if entry.publishing_fork() {
            let _target = lock(&self.lease(entry)?)?;
            self.publish_fork(entry)?;
        }
        Ok(())
    }

    pub(super) fn recover_forks(&self) {
        for entry in self.state.entries.lock().unwrap().values_mut() {
            let result = if entry.publishing_fork() {
                self.settle_fork(entry)
            } else {
                staging(entry).and_then(|stage| discard(&stage))
            };
            if let Err(problem) = result {
                tracing::warn!(vm = %entry.id, %problem, "VM fork recovery remains pending");
            }
        }
    }
}

impl Entry {
    fn require_new_fork_target(&self) -> Result<(), RuntimeError> {
        if self.started.is_some() || self.memory.is_some() {
            return Err(RuntimeError::Conflict(
                "A fork with memory goes into a sandbox that never started".into(),
            ));
        }
        Ok(())
    }

    pub(super) fn publishing_fork(&self) -> bool {
        self.memory
            .as_ref()
            .is_some_and(|image| image.publishing_fork)
    }
}

fn staging(entry: &Entry) -> Result<PathBuf, RuntimeError> {
    let parent = entry
        .spec
        .data_dir
        .parent()
        .ok_or_else(|| error("A fork's data directory needs a parent"))?;
    Ok(parent.join(format!(".hermitbox-fork-{}", entry.id)))
}

fn discard(path: &Path) -> Result<(), RuntimeError> {
    match fs::remove_dir_all(path) {
        Ok(()) => Ok(()),
        Err(problem) if problem.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(problem) => Err(error(problem)),
    }
}

/// What of a spec a guest's memory holds: all of it but what is each sandbox's own (its name,
/// labels, data directory and cgroup, its ports' host side, the agent's sandbox, epoch and key,
/// which the resume hands the fork) and the host's log bounds and OOM score. A fork that differs in
/// anything else (an image, a size, a mount, a user, a network, a variable or secret, a port inside)
/// can't take the memory: it would run with its source's and drop its own in silence.
fn memory_shape(spec: &ContainerSpec) -> Result<serde_json::Value, RuntimeError> {
    let mut spec = spec.clone();
    let agent = spec
        .agent
        .as_mut()
        .ok_or_else(|| error("VM agent bootstrap is missing"))?;
    let secret = std::mem::take(&mut agent.secret_env);
    agent.sandbox.clear();
    agent.epoch = 0;
    spec.env.retain(|(name, _)| *name != secret);
    spec.env.sort();
    spec.name.clear();
    spec.labels.clear();
    spec.data_dir = PathBuf::new();
    spec.cgroup_parent = None;
    for port in &mut spec.ports {
        port.host_port = 0;
        port.host_ips.clear();
    }
    (spec.log_max_size_mb, spec.log_max_files, spec.oom_score_adj) = (0, 0, 0);
    // A serializer's error could quote a value, a secret's among them.
    serde_json::to_value(&spec).map_err(|_| error("A VM specification can't be compared"))
}

fn same_shape(source: &ContainerSpec, fork: &ContainerSpec) -> Result<(), RuntimeError> {
    if memory_shape(source)? != memory_shape(fork)? {
        return Err(RuntimeError::Conflict(
            "A fork with memory keeps its source's image, sizes, mounts, user, network, variables and ports".into(),
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_fork_with_memory_differs_from_its_source_only_in_what_is_its_own() {
        let root = tempfile::tempdir().unwrap();
        let source = super::super::tests::spec(&root.path().join("source"), "alpine:3.24");
        let fork = super::super::tests::spec(&root.path().join("fork"), "alpine:3.24");
        same_shape(&source, &fork).unwrap();
        let mut secret = fork.clone();
        secret.env.push(("API_TOKEN".into(), "new".into()));
        let mut port = fork.clone();
        port.ports[0].container_port += 1;
        let mut command = fork.clone();
        command.entrypoint = Some(vec!["/bin/true".into()]);
        let mut network = fork.clone();
        network.internal_network = false;
        for changed in [secret, port, command, network] {
            assert!(matches!(
                same_shape(&source, &changed),
                Err(RuntimeError::Conflict(_))
            ));
        }
    }
}

#[cfg(test)]
mod recovery_tests;
