// SPDX-License-Identifier: AGPL-3.0-only
//! The dedicated sampler reads procfs but never executes requests or untrusted code. It is
//! created before Landlock, so command workers need no procfs access to enforce a sampled budget.
//!
//! Each sample sums the tree's RSS, which is cheap but counts a page shared by several processes
//! once in each: a browser's processes share most of theirs. Only when that sum is over the budget
//! does it read each process's proportional share (`Pss` in `smaps_rollup`), and the tree is killed
//! only when that is over the budget too. It is not for limiting memory where a cgroup can.
use std::{collections::HashSet, fs, io, time::Duration};

/// The kilobyte, as `smaps_rollup` counts its fields (proc(5)).
const SMAPS_KB: u64 = 1024;

pub(super) fn start(budget: u64) -> io::Result<()> {
    let root = std::process::id();
    std::thread::Builder::new()
        .name("memory-watchdog".into())
        .spawn(move || {
            loop {
                let tree = descendants(root);
                if charged(&tree, budget) > budget {
                    for (pid, _) in tree.iter().filter(|(pid, _)| *pid != root) {
                        if let Some(pid) = rustix::process::Pid::from_raw(*pid as i32) {
                            let _ =
                                rustix::process::kill_process(pid, rustix::process::Signal::KILL);
                        }
                    }
                    let _ = rustix::process::kill_process(
                        rustix::process::getpid(),
                        rustix::process::Signal::KILL,
                    );
                    std::process::abort();
                }
                std::thread::sleep(Duration::from_millis(100));
            }
        })?;
    Ok(())
}

/// `root` and every process descended from it, each with its RSS in bytes.
fn descendants(root: u32) -> Vec<(u32, u64)> {
    let mut processes = Vec::new();
    if let Ok(entries) = fs::read_dir("/proc") {
        for entry in entries.flatten() {
            let Ok(pid) = entry.file_name().to_string_lossy().parse::<u32>() else {
                continue;
            };
            let Ok(stat) = fs::read_to_string(entry.path().join("stat")) else {
                continue;
            };
            let Some((_, fields)) = stat.rsplit_once(") ") else {
                continue;
            };
            let fields: Vec<_> = fields.split_whitespace().collect();
            let Some(parent) = fields.get(1).and_then(|s| s.parse::<u32>().ok()) else {
                continue;
            };
            let rss = fields
                .get(21)
                .and_then(|s| s.parse::<u64>().ok())
                .unwrap_or_default();
            processes.push((
                pid,
                parent,
                rss.saturating_mul(rustix::param::page_size() as u64),
            ));
        }
    }
    let mut tree = HashSet::from([root]);
    loop {
        let before = tree.len();
        for (pid, parent, _) in &processes {
            if tree.contains(parent) {
                tree.insert(*pid);
            }
        }
        if before == tree.len() {
            break;
        }
    }
    processes
        .into_iter()
        .filter(|(pid, _, _)| tree.contains(pid))
        .map(|(pid, _, rss)| (pid, rss))
        .collect()
}

/// What the tree is charged: its summed RSS while that is within `budget`, and otherwise each
/// process's proportional share of what it maps, or its RSS where that can't be read.
fn charged(tree: &[(u32, u64)], budget: u64) -> u64 {
    let rss: u64 = tree.iter().map(|(_, rss)| rss).sum();
    if rss <= budget {
        return rss;
    }
    tree.iter()
        .map(|(pid, rss)| proportional(*pid).unwrap_or(*rss))
        .sum()
}

/// A process's proportional set size in bytes: each page it maps, divided by how many map it.
fn proportional(pid: u32) -> Option<u64> {
    let rollup = fs::read_to_string(format!("/proc/{pid}/smaps_rollup")).ok()?;
    let kb = rollup
        .lines()
        .find_map(|line| line.strip_prefix("Pss:"))?
        .trim()
        .strip_suffix("kB")?
        .trim()
        .parse::<u64>()
        .ok()?;
    Some(kb.saturating_mul(SMAPS_KB))
}

#[cfg(test)]
mod tests {
    use std::{process::Command, thread::sleep, time::Duration};

    use super::{charged, descendants};

    #[test]
    fn processes_sharing_their_pages_are_charged_each_page_once() {
        // Sixteen copies of one program share its code and libraries, as a browser's processes do.
        let mut shell = Command::new("sh")
            .args(["-c", "for i in $(seq 16); do sleep 30 & done; wait"])
            .spawn()
            .unwrap();
        let mut tree = Vec::new();
        for _ in 0..50 {
            tree = descendants(shell.id());
            if tree.len() > 16 {
                break;
            }
            sleep(Duration::from_millis(20));
        }
        let rss: u64 = tree.iter().map(|(_, rss)| rss).sum();
        let within = charged(&tree, u64::MAX);
        let over = charged(&tree, 0);
        for (pid, _) in &tree {
            if let Some(pid) = rustix::process::Pid::from_raw(*pid as i32) {
                let _ = rustix::process::kill_process(pid, rustix::process::Signal::KILL);
            }
        }
        let _ = shell.wait();
        assert_eq!(tree.len(), 17, "{tree:?}");
        assert_eq!(within, rss);
        assert!(
            over > 0 && over * 2 < rss,
            "charged {over} bytes for {rss} of summed RSS"
        );
    }
}
