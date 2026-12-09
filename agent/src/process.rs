// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
// SPDX-License-Identifier: AGPL-3.0-only

//! Processes belong to the agent, not an HTTP connection. Output is bounded when detached and
//! applies backpressure to attached readers. Commands, environment and tokens never enter views.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{Mutex as AsyncMutex, mpsc, watch};

use crate::pty::Terminal;

pub const MAX_PROCESSES: usize = 256;
pub use crate::contract::CAPTURE_BYTES;
const SUBSCRIBER_CHUNKS: usize = 32;
const RETAIN: Duration = Duration::from_secs(5 * 60);

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(untagged)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub enum Command {
    Shell(String),
    Argv(Vec<String>),
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct Start {
    pub command: Command,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    pub cwd: Option<String>,
    #[serde(default)]
    pub stdin: bool,
    #[serde(default)]
    pub pty: bool,
    pub cols: Option<u16>,
    pub rows: Option<u16>,
    pub timeout: Option<u32>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct View {
    pub id: String,
    pub pid: u32,
    pub running: bool,
    pub result: Option<ResultView>,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct ResultView {
    pub code: Option<i32>,
    pub timed_out: bool,
    pub killed: bool,
    pub duration_ms: u64,
    pub stdout_truncated: bool,
    pub stderr_truncated: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub enum Event {
    Output { stream: &'static str, bytes: String },
    Truncated,
    Exit { result: ResultView },
}

#[derive(Debug, thiserror::Error)]
pub enum ProcessError {
    #[error("Invalid process request: {0}")]
    Invalid(&'static str),
    #[error("Process not found")]
    NotFound,
    #[error("Process capacity reached")]
    Full,
    #[error("Idempotency key was used for a different request")]
    KeyConflict,
    #[error("Process operation failed: {0}")]
    Io(#[from] std::io::Error),
}

pub trait Backend: Send + Sync {
    fn spawn(&self, request: Start, timeout: Option<u32>) -> Result<Arc<Process>, ProcessError>;
}

#[async_trait]
pub trait Control: Send + Sync {
    async fn write(&self, bytes: &[u8]) -> Result<(), ProcessError>;
    async fn close(&self) -> Result<(), ProcessError>;
    async fn signal(&self, signal: i32) -> Result<(), ProcessError>;
    async fn resize(&self, cols: u16, rows: u16) -> Result<(), ProcessError>;
}

type Input = Box<dyn AsyncWrite + Unpin + Send>;
/// Keep control messages, input and environments outside the application journal.
fn record_log_event(journal: &crate::logbook::Logbook, process: &str, event: &Event) {
    use crate::logbook::LogStream;
    let (stream, bytes) = match event {
        Event::Output {
            stream: "stdout",
            bytes,
        } => (LogStream::Stdout, bytes.as_str()),
        Event::Output {
            stream: "stderr",
            bytes,
        } => (LogStream::Stderr, bytes.as_str()),
        Event::Exit { .. } => (LogStream::End, ""),
        Event::Truncated | Event::Output { .. } => (LogStream::Gap, ""),
    };
    journal.append(process, stream, bytes);
}

struct Output {
    journal: Option<Arc<crate::logbook::Logbook>>,
    replay: VecDeque<Event>,
    bytes: usize,
    dropped: bool,
    subscribers: Vec<mpsc::Sender<Event>>,
}

pub struct Process {
    pub id: String,
    pub pid: u32,
    pub(crate) input: AsyncMutex<Option<Input>>,
    pub(crate) terminal: Option<Terminal>,
    output: AsyncMutex<Output>,
    ended: watch::Sender<Option<ResultView>>,
    started: Instant,
    remote: Option<Arc<dyn Control>>,
}

impl Process {
    pub fn view(&self) -> View {
        let result = self.ended.borrow().clone();
        View {
            id: self.id.clone(),
            pid: self.pid,
            running: result.is_none(),
            result,
        }
    }

    pub async fn wait(&self) -> ResultView {
        let mut ended = self.ended.subscribe();
        loop {
            if let Some(result) = ended.borrow_and_update().clone() {
                return result;
            }
            if ended.changed().await.is_err() {
                unreachable!("a Process owns its completion sender");
            }
        }
    }

    pub async fn write(&self, bytes: &[u8]) -> Result<(), ProcessError> {
        if let Some(remote) = &self.remote {
            return remote.write(bytes).await;
        }
        let mut input = self.input.lock().await;
        input
            .as_mut()
            .ok_or(ProcessError::Invalid("stdin is closed"))?
            .write_all(bytes)
            .await?;
        Ok(())
    }

    pub async fn close_input(&self) {
        self.input.lock().await.take();
    }

    pub fn signal(&self, signal: i32) -> Result<(), ProcessError> {
        if self.remote.is_some() {
            return Err(ProcessError::Invalid(
                "virtual processes require awaited signals",
            ));
        }
        if self.ended.borrow().is_some() {
            return Err(ProcessError::Invalid("process already exited"));
        }
        let pid = rustix::process::Pid::from_raw(self.pid as i32).ok_or(ProcessError::NotFound)?;
        let signal = rustix::process::Signal::from_named_raw(signal)
            .ok_or(ProcessError::Invalid("signal"))?;
        rustix::process::kill_process_group(pid, signal).map_err(std::io::Error::from)?;
        Ok(())
    }

    pub async fn subscribe(&self) -> (Vec<Event>, mpsc::Receiver<Event>) {
        let (tx, rx) = mpsc::channel(SUBSCRIBER_CHUNKS);
        let mut output = self.output.lock().await;
        let mut replay = Vec::new();
        if output.dropped {
            replay.push(Event::Truncated);
        }
        replay.extend(output.replay.iter().cloned());
        if self.ended.borrow().is_none() {
            output.subscribers.push(tx);
        }
        (replay, rx)
    }

    /// A command may already have produced output before start returns. Attach and replay under
    /// the same lock as emit so that a concurrent write or an idempotent retry cannot duplicate it.
    pub async fn attach_log(&self, journal: Arc<crate::logbook::Logbook>) {
        let mut output = self.output.lock().await;
        if output.journal.is_none() {
            if output.dropped {
                record_log_event(&journal, &self.id, &Event::Truncated);
            }
            for event in &output.replay {
                record_log_event(&journal, &self.id, event);
            }
            output.journal = Some(journal);
        }
    }

    async fn emit(&self, event: Event, bytes: usize) {
        let mut output = self.output.lock().await;
        if let Some(journal) = &output.journal {
            record_log_event(journal, &self.id, &event);
        }
        output.bytes += bytes;
        output.replay.push_back(event.clone());
        while output.bytes > CAPTURE_BYTES {
            if let Some(Event::Output { bytes, .. }) = output.replay.pop_front() {
                output.bytes = output.bytes.saturating_sub(bytes.len());
                output.dropped = true;
            }
        }
        // Holding the lock orders stdout, stderr, subscription and exit consistently.
        let mut live = Vec::new();
        for subscriber in output.subscribers.drain(..) {
            if matches!(
                tokio::time::timeout(Duration::from_secs(5), subscriber.send(event.clone())).await,
                Ok(Ok(()))
            ) {
                live.push(subscriber);
            }
        }
        output.subscribers = live;
    }

    async fn pump(self: Arc<Self>, mut reader: impl AsyncRead + Unpin, stream: &'static str) {
        let mut buffer = vec![0; 8192];
        loop {
            match reader.read(&mut buffer).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let bytes = STANDARD.encode(&buffer[..n]);
                    let size = bytes.len();
                    self.emit(Event::Output { stream, bytes }, size).await;
                }
            }
        }
    }

    async fn finish(&self, code: Option<i32>, timed_out: bool) {
        // A retained completion must not keep a PTY stdin bridge waiting through runtime shutdown.
        self.close_input().await;
        let dropped = self.output.lock().await.dropped;
        let result = ResultView {
            code,
            timed_out,
            killed: timed_out,
            duration_ms: self.started.elapsed().as_millis() as u64,
            stdout_truncated: dropped,
            stderr_truncated: dropped,
        };
        self.emit(
            Event::Exit {
                result: result.clone(),
            },
            0,
        )
        .await;
        let mut output = self.output.lock().await;
        self.ended.send_replace(Some(result));
        output.subscribers.clear();
    }
}

struct Entry {
    process: Arc<Process>,
    key: String,
    fingerprint: Vec<u8>,
}

/// How long a child stays exited before the reaper takes it as an orphan: long past the moment
/// the agent's own wait on a child it spawned reaps it.
const ORPHAN_GRACE: std::time::Duration = std::time::Duration::from_secs(1);

/// Whether `pid`, a child of this process, has exited and waits to be reaped. Asked of the
/// kernel with `waitid(WNOWAIT)`, which leaves the exit for whoever waits on it, rather than read
/// from `/proc/<pid>/stat`: the process tier's Landlock lets the agent read only its own
/// `/proc/<pid>/task`, so a child's procfs is closed to it.
fn exited_child(pid: i32) -> bool {
    use rustix::process::{Pid, WaitId, WaitIdOptions, waitid};
    Pid::from_raw(pid).is_some_and(|pid| {
        waitid(
            WaitId::Pid(pid),
            WaitIdOptions::EXITED | WaitIdOptions::NOHANG | WaitIdOptions::NOWAIT,
        )
        .is_ok_and(|status| status.is_some())
    })
}

pub struct Processes {
    held: Mutex<HashMap<String, Entry>>,
    closed: AtomicBool,
    pub data: PathBuf,
    pub secret_env: String,
    backend: Option<Arc<dyn Backend>>,
    /// Children the reaper has seen exited but not reaped, and since when (`reap_orphans`).
    exited: Mutex<HashMap<i32, std::time::Instant>>,
    pub(crate) kernels: crate::kernel_slots::KernelSlots,
    pub(crate) tools: crate::tool_slots::ToolSlots,
}

impl Processes {
    pub fn new(data: PathBuf, secret_env: String) -> Self {
        Self {
            held: Mutex::new(HashMap::new()),
            closed: AtomicBool::new(false),
            data,
            secret_env,
            backend: None,
            exited: Default::default(),
            kernels: Default::default(),
            tools: Default::default(),
        }
    }

    pub(crate) fn kernel_unsupported_tier(&self) -> Option<&'static str> {
        if self.backend.is_some() {
            Some("wasm")
        } else if crate::process_environment::var_os(crate::process_policy::POLICY_ENV).is_some() {
            Some("process")
        } else {
            None
        }
    }

    pub fn get(&self, id: &str) -> Result<Arc<Process>, ProcessError> {
        self.held
            .lock()
            .unwrap()
            .get(id)
            .map(|e| e.process.clone())
            .ok_or(ProcessError::NotFound)
    }

    /// Once termination starts, no request or warming task may admit another command. The
    /// table lock waits for every already-admitted spawn to finish inserting its process.
    pub fn close(&self) {
        let _held = self.held.lock().unwrap();
        self.closed.store(true, Ordering::Release);
    }

    /// Whether `close` has stopped new processes: the sandbox is going down.
    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }

    pub fn list(&self) -> Vec<View> {
        self.held
            .lock()
            .unwrap()
            .values()
            .map(|e| e.process.view())
            .collect()
    }

    /// Drops a finished process from the table at once rather than after RETAIN. Internal tool
    /// invocations have no caller to replay to, so a desktop session's clicks and screenshots
    /// would otherwise fill MAX_PROCESSES within the retention window. A running process stays.
    pub fn release(&self, id: &str) {
        let mut held = self.held.lock().unwrap();
        if held.get(id).is_some_and(|e| !e.process.view().running) {
            held.remove(id);
        }
    }

    pub fn reap_orphans(&self) {
        if self.backend.is_some() {
            return;
        }
        // start holds this same lock from spawn through insertion, so a new managed child
        // cannot be mistaken for an orphan between those operations.
        let held = self.held.lock().unwrap();
        let Ok(tasks) = std::fs::read_dir("/proc/self/task") else {
            return;
        };
        // A child the agent spawned for itself (a tool's helper, `sshd -T`) is waited on by
        // whoever spawned it, and taking its exit first would leave that wait with nothing. So
        // only a child that has stayed exited for ORPHAN_GRACE, which no such wait leaves, is
        // reaped here: an orphan handed to this PID 1.
        let now = std::time::Instant::now();
        let mut exited = self.exited.lock().unwrap();
        let mut still = HashMap::new();
        for task in tasks.flatten() {
            let Ok(children) = std::fs::read_to_string(task.path().join("children")) else {
                continue;
            };
            for pid in children
                .split_whitespace()
                .filter_map(|s| s.parse::<i32>().ok())
            {
                if held.values().any(|e| e.process.pid == pid as u32) || !exited_child(pid) {
                    continue;
                }
                let since = exited.get(&pid).copied().unwrap_or(now);
                if now.duration_since(since) < ORPHAN_GRACE {
                    still.insert(pid, since);
                } else if let Some(pid) = rustix::process::Pid::from_raw(pid) {
                    let _ =
                        rustix::process::waitpid(Some(pid), rustix::process::WaitOptions::NOHANG);
                }
            }
        }
        *exited = still;
    }

    pub fn start(
        &self,
        request: Start,
        key: &str,
        max_timeout: Option<u32>,
    ) -> Result<Arc<Process>, ProcessError> {
        self.start_with(request, key, max_timeout, false)
    }

    pub(crate) fn start_mount(
        &self,
        request: Start,
        key: &str,
        max_timeout: Option<u32>,
    ) -> Result<Arc<Process>, ProcessError> {
        self.start_with(request, key, max_timeout, true)
    }

    fn start_with(
        &self,
        request: Start,
        key: &str,
        max_timeout: Option<u32>,
        mount: bool,
    ) -> Result<Arc<Process>, ProcessError> {
        let fingerprint = serde_json::to_vec(&(mount, &request)).expect("Start serializes");
        if key.is_empty()
            || key.len() > 128
            || fingerprint.len() > crate::contract::MAX_REQUEST_BYTES
        {
            return Err(ProcessError::Invalid("idempotency key or request size"));
        }
        let mut held = self.held.lock().unwrap();
        held.retain(|_, entry| {
            entry.process.view().running || entry.process.started.elapsed() < RETAIN
        });
        if let Some(entry) = held.values().find(|e| e.key == key) {
            return if entry.fingerprint == fingerprint {
                Ok(entry.process.clone())
            } else {
                Err(ProcessError::KeyConflict)
            };
        }
        if self.closed.load(Ordering::Acquire) {
            return Err(ProcessError::Invalid("The supervisor is stopping"));
        }
        if held.len() >= MAX_PROCESSES {
            return Err(ProcessError::Full);
        }
        let timeout = request.timeout.or(max_timeout);
        if timeout == Some(0) || max_timeout.is_some_and(|max| timeout.is_some_and(|t| t > max)) {
            return Err(ProcessError::Invalid("exec timeout exceeds token policy"));
        }
        let process = self.spawn(request, timeout, mount)?;
        held.insert(
            process.id.clone(),
            Entry {
                process: process.clone(),
                key: key.into(),
                fingerprint,
            },
        );
        Ok(process)
    }

    fn command_environment(&self, supplied: BTreeMap<String, String>) -> BTreeMap<String, String> {
        let private = [
            self.secret_env.as_str(),
            crate::contract::MOUNTS_ENV,
            crate::process_policy::POLICY_ENV,
            crate::process_policy::NETWORK_ENV,
            crate::process_listeners::LISTENERS_ENV,
        ];
        let mut env = crate::process_environment::workload(&private);
        env.extend(self.tools.environment.read().unwrap().clone());
        env.extend(supplied);
        env.retain(|name, _| crate::process_environment::allowed_for_workload(name, &private));
        env
    }

    fn spawn(
        &self,
        mut request: Start,
        timeout: Option<u32>,
        mount: bool,
    ) -> Result<Arc<Process>, ProcessError> {
        request.env = self.command_environment(request.env);
        if let Some(backend) = &self.backend {
            return backend.spawn(request, timeout);
        }
        let mut argv = crate::process_policy::wrap(argv(&request.command)?)?;
        // A mount worker's environment holds bucket credentials, so it is exec'd from a sealed,
        // execute-only copy and is never dumpable. The copy is held until the spawn below returns,
        // after the child's exec has resolved it; mounts never use a pty, but it is held across
        // that branch too. There is no fallback to the readable file: the mount fails instead.
        let mut _sealed = None;
        if crate::fuse_namespace::enabled() {
            let executable = if mount {
                let fd = crate::fuse_namespace::sealed_executable()?;
                let path = format!("/proc/self/fd/{}", std::os::fd::AsRawFd::as_raw_fd(&fd));
                _sealed = Some(fd);
                path
            } else {
                crate::fuse_namespace::executable()?
                    .to_string_lossy()
                    .into_owned()
            };
            let mut wrapped = vec![
                executable,
                if mount {
                    "mount-child".into()
                } else {
                    "tool-child".into()
                },
            ];
            wrapped.extend(argv);
            argv = wrapped;
        } else if mount {
            return Err(ProcessError::Invalid("Host-approved FUSE is unavailable"));
        }
        let environment = crate::process_environment::prepare_workload(&mut argv, &request.env)?;
        let cwd = request
            .cwd
            .as_ref()
            .map(PathBuf::from)
            .unwrap_or_else(|| self.data.clone());
        if request.pty {
            let spawned = crate::pty::spawn(
                &argv,
                &cwd,
                &request.env,
                &self.secret_env,
                environment.as_ref(),
                request.cols.unwrap_or(80),
                request.rows.unwrap_or(24),
            )?;
            return Ok(supervise_terminal(spawned, timeout));
        }
        let mut command = tokio::process::Command::new(&argv[0]);
        command
            .args(&argv[1..])
            .envs(&request.env)
            .env_remove(&self.secret_env)
            .env_remove(crate::contract::MOUNTS_ENV)
            .env_remove(crate::process_policy::POLICY_ENV)
            .env_remove(crate::process_policy::NETWORK_ENV)
            .env_remove(crate::process_listeners::LISTENERS_ENV)
            .current_dir(cwd);
        command.stdin(if request.stdin {
            Stdio::piped()
        } else {
            Stdio::null()
        });
        command
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .process_group(0);
        if let Some(socket) = &environment {
            command
                .env_clear()
                .envs(crate::process_environment::loader());
            crate::process_environment::inherit(command.as_std_mut(), socket);
        }
        let mut child = command.spawn()?;
        drop(environment);
        let process = Arc::new(Process::new(
            child.id().ok_or(ProcessError::NotFound)?,
            child.stdin.take().map(|s| Box::new(s) as Input),
            None,
        ));
        let stdout = tokio::spawn(process.clone().pump(child.stdout.take().unwrap(), "stdout"));
        let stderr = tokio::spawn(process.clone().pump(child.stderr.take().unwrap(), "stderr"));
        let own = process.clone();
        tokio::spawn(async move {
            let limit = async {
                match timeout {
                    Some(seconds) => tokio::time::sleep(Duration::from_secs(seconds.into())).await,
                    None => std::future::pending().await,
                }
            };
            let (status, timed_out) = tokio::select! {
                status = child.wait() => (status, false),
                () = limit => {
                    let _ = own.signal(libc::SIGKILL);
                    (child.wait().await, true)
                }
            };
            // Descendants cannot hold the command's pipes forever after its leader exits.
            let _ = own.signal(libc::SIGKILL);
            let _ = stdout.await;
            let _ = stderr.await;
            own.finish(status.ok().map(exit_code), timed_out).await;
        });
        Ok(process)
    }
}

impl Process {
    pub(crate) fn new(pid: u32, input: Option<Input>, terminal: Option<Terminal>) -> Self {
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            pid,
            input: AsyncMutex::new(input),
            terminal,
            output: AsyncMutex::new(Output {
                journal: None,
                replay: VecDeque::new(),
                bytes: 0,
                dropped: false,
                subscribers: Vec::new(),
            }),
            ended: watch::channel(None).0,
            started: Instant::now(),
            remote: None,
        }
    }
    pub(crate) async fn terminal_output(self: Arc<Self>, reader: impl AsyncRead + Unpin) {
        self.pump(reader, "stdout").await;
    }
    pub(crate) async fn terminal_exit(&self, code: i32, timed_out: bool) {
        self.finish(Some(code), timed_out).await;
    }
}

pub fn argv(command: &Command) -> Result<Vec<String>, ProcessError> {
    match command {
        Command::Argv(argv) if !argv.is_empty() && !argv[0].is_empty() => Ok(argv.clone()),
        Command::Shell(script) => {
            if PathBuf::from("/bin/sh").is_file() {
                Ok(vec!["/bin/sh".into(), "-c".into(), script.clone()])
            } else {
                Ok(vec![
                    crate::fuse_namespace::executable()?
                        .to_string_lossy()
                        .into(),
                    "shell".into(),
                    script.clone(),
                ])
            }
        }
        _ => Err(ProcessError::Invalid("empty command")),
    }
}

fn exit_code(status: std::process::ExitStatus) -> i32 {
    use std::os::unix::process::ExitStatusExt;
    status
        .code()
        .unwrap_or_else(|| 128 + status.signal().unwrap_or(libc::SIGKILL))
}

fn supervise_terminal(spawned: crate::pty::Spawned, timeout: Option<u32>) -> Arc<Process> {
    let crate::pty::Spawned {
        pid,
        terminal,
        input,
        output,
        mut child,
    } = spawned;
    let process = Arc::new(Process::new(pid, Some(Box::new(input)), Some(terminal)));
    let drained = tokio::spawn(process.clone().terminal_output(output));
    let own = process.clone();
    let waited = tokio::task::spawn_blocking(move || child.wait());
    tokio::spawn(async move {
        let limit = async {
            match timeout {
                Some(seconds) => tokio::time::sleep(Duration::from_secs(seconds.into())).await,
                None => std::future::pending().await,
            }
        };
        tokio::pin!(waited);
        let (status, timed_out) = tokio::select! {
            status = &mut waited => (status, false),
            () = limit => {
                let _ = own.signal(libc::SIGKILL);
                (waited.await, true)
            }
        };
        let _ = own.signal(libc::SIGKILL);
        let _ = drained.await;
        let code = status
            .ok()
            .and_then(Result::ok)
            .map(|s| s.exit_code() as i32)
            .unwrap_or(128 + libc::SIGKILL);
        own.terminal_exit(code, timed_out).await;
    });
    process
}

impl Processes {
    pub fn embedded(data: PathBuf, backend: Arc<dyn Backend>) -> Self {
        Self {
            backend: Some(backend),
            ..Self::new(data, String::new())
        }
    }

    pub fn shell(&self) -> Result<Command, ProcessError> {
        if self.backend.is_some() {
            Ok(Command::Argv(vec!["sh".into()]))
        } else if PathBuf::from("/bin/sh").is_file() {
            Ok(Command::Argv(vec!["/bin/sh".into()]))
        } else {
            Ok(Command::Argv(vec![
                crate::fuse_namespace::executable()?
                    .to_string_lossy()
                    .into(),
                "shell".into(),
            ]))
        }
    }
}

impl Process {
    pub fn guest(pid: u32, control: Arc<dyn Control>) -> Arc<Self> {
        let mut process = Self::new(pid, None, None);
        process.remote = Some(control);
        Arc::new(process)
    }

    pub async fn signal_awaited(&self, signal: i32) -> Result<(), ProcessError> {
        if let Some(remote) = &self.remote {
            remote.signal(signal).await
        } else {
            self.signal(signal)
        }
    }

    pub async fn resize_awaited(&self, cols: u16, rows: u16) -> Result<(), ProcessError> {
        if let Some(remote) = &self.remote {
            remote.resize(cols, rows).await
        } else {
            Ok(self
                .terminal
                .as_ref()
                .ok_or(ProcessError::Invalid("process has no terminal"))?
                .resize(cols, rows)?)
        }
    }

    pub async fn close_input_awaited(&self) -> Result<(), ProcessError> {
        if let Some(remote) = &self.remote {
            remote.close().await
        } else {
            self.close_input().await;
            Ok(())
        }
    }

    pub async fn guest_output(&self, bytes: &[u8], stream: &'static str) {
        let bytes = STANDARD.encode(bytes);
        let length = bytes.len();
        self.emit(Event::Output { stream, bytes }, length).await;
    }

    pub async fn guest_truncated(&self) {
        self.output.lock().await.dropped = true;
        self.emit(Event::Truncated, 0).await;
    }

    pub async fn guest_finished(&self, code: Option<i32>, timed_out: bool) {
        self.finish(code, timed_out).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Waits up to a second for `pid` to have exited.
    fn until_exited(pid: i32) {
        for _ in 0..100 {
            if exited_child(pid) {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        panic!("{pid} never exited");
    }

    #[test]
    fn a_child_its_spawner_waits_on_keeps_its_exit_and_an_orphan_is_reaped_after_the_grace() {
        let processes = Processes::new(std::env::temp_dir(), String::new());
        // Spawned and waited on by its own spawner, as a tool's `sshd -T` is.
        let mut own = std::process::Command::new("sh")
            .args(["-c", "exit 3"])
            .spawn()
            .unwrap();
        until_exited(own.id() as i32);
        processes.reap_orphans();
        assert_eq!(own.wait().unwrap().code(), Some(3));
        // Never waited on: taken once it has stayed exited past the grace.
        let orphan = std::process::Command::new("true").spawn().unwrap();
        let pid = orphan.id() as i32;
        std::mem::forget(orphan);
        until_exited(pid);
        processes.reap_orphans();
        assert!(exited_child(pid), "reaped before the grace");
        std::thread::sleep(ORPHAN_GRACE);
        processes.reap_orphans();
        assert!(!exited_child(pid), "still unreaped after the grace");
    }

    /// The process tier's Landlock leaves the agent only its own `/proc/<pid>/task` of procfs
    /// (`process_policy`'s rules), and its reaper still sees and takes an orphan under it.
    #[test]
    fn an_orphan_is_reaped_under_the_process_tiers_procfs_restriction() {
        use landlock::{
            ABI, Access, AccessFs, Ruleset, RulesetAttr, RulesetCreatedAttr, RulesetStatus,
            path_beneath_rules,
        };
        let orphan = std::process::Command::new("true").spawn().unwrap();
        let pid = orphan.id() as i32;
        std::mem::forget(orphan);
        until_exited(pid);
        // Landlock binds only the thread that restricts itself: the test runner's others go on.
        std::thread::spawn(move || {
            let own = format!("/proc/{}/task", std::process::id());
            let status = Ruleset::default()
                .handle_access(AccessFs::from_all(ABI::V3))
                .unwrap()
                .create()
                .unwrap()
                .add_rules(path_beneath_rules([own], AccessFs::from_read(ABI::V3)))
                .unwrap()
                .restrict_self()
                .unwrap();
            if status.ruleset == RulesetStatus::FullyEnforced {
                assert!(
                    std::fs::read_to_string(format!("/proc/{pid}/stat")).is_err(),
                    "the child's procfs is open"
                );
            }
            assert!(
                exited_child(pid),
                "the restricted agent can't tell it exited"
            );
            let processes = Processes::new(std::env::temp_dir(), String::new());
            processes.reap_orphans();
            std::thread::sleep(ORPHAN_GRACE);
            processes.reap_orphans();
        })
        .join()
        .unwrap();
        assert!(!exited_child(pid), "the restricted reaper left the orphan");
    }
}
