// SPDX-License-Identifier: AGPL-3.0-only
//! Configured tier availability and actionable refusals. It reads prerequisites only;
//! runtime construction and per-workload routing remain in runtime/configured and the manager.
use super::check::Check;
use crate::config::{Config, RuntimeKind};

pub(super) async fn checks(config: &Config) -> Vec<Check> {
    let available = crate::runtime::configured::availability_with_kernel_policy(config, None).await;
    let mut checks = Vec::new();
    let mut possible = 0;
    for (tier, name, explicit) in [
        ("container", "tier.container", RuntimeKind::Container),
        // gVisor is served beside containers, so only a configuration serving every tier has it.
        ("gvisor", "tier.gvisor", RuntimeKind::Auto),
        ("process", "tier.process", RuntimeKind::Process),
        ("wasm", "tier.wasm", RuntimeKind::Wasm),
        ("vm", "tier.vm", RuntimeKind::Vm),
    ] {
        if config.runtime != RuntimeKind::Auto && config.runtime != explicit {
            checks.push(Check::warn(
                name,
                "off: this configuration selects exactly one other tier",
                "Set runtime = \"auto\" to enable every supported tier",
            ));
        } else if tier == "process"
            && available[tier].as_ref().map(|off| off.evidence.as_str())
                == Some(crate::runtime::configured::PROCESS_POLICY_UNMEASURED)
        {
            possible += 1;
            checks.push(Check::warn(name, crate::runtime::configured::PROCESS_POLICY_UNMEASURED,
                "Run hermitboxd probe with this configuration to measure kernel network policy, or upgrade the process agent"));
        } else if let Some(off) = &available[tier] {
            checks.push(Check::warn(
                name,
                format!("off: {}", off.evidence),
                off.action.clone(),
            ));
        } else {
            possible += 1;
            checks.push(Check::pass(
                name,
                "on: this tier's prerequisites are available",
            ));
        }
    }
    if possible == 0 && config.runtime == RuntimeKind::Auto {
        checks.push(
            Check::fail(
                "tiers",
                "No supported isolation tier is available",
                "Inspect the off reasons above and enable one supported host capability",
            )
            .gating(),
        );
    }
    checks
}
