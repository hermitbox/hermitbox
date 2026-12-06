// SPDX-License-Identifier: AGPL-3.0-only
//! Whether this host can serve the Lightpanda browser engine. It runs in the container tier's
//! browser template, whose own userland carries its glibc, so the host's C library is not asked.
//! Not for Chromium, which the browser and process tool checks already report.
use super::{Capability, State};

/// The capability `hermitbox doctor` names.
pub(crate) const LIGHTPANDA_CAPABILITY: &str = "browser-lightpanda";
/// The browser template is built from Playwright's amd64 image (`templates/browser/Dockerfile`),
/// and its Lightpanda is the upstream x86_64 release.
const TEMPLATE_ARCHITECTURE: &str = "x86_64";

pub(crate) fn lightpanda(architecture: &str, container: Option<&Capability>) -> Capability {
    if architecture != TEMPLATE_ARCHITECTURE {
        return Capability::new(
            State::Off,
            format!(
                "The browser template that carries Lightpanda is built for {TEMPLATE_ARCHITECTURE}; this host is {architecture}"
            ),
            format!("Serve Lightpanda from an {TEMPLATE_ARCHITECTURE} container host"),
        );
    }
    match container {
        Some(tier) if tier.state == State::On => Capability::on(
            "The container tier serves the browser template, which carries Lightpanda; Chromium stays the default engine",
        ),
        Some(tier) => Capability::new(
            State::Off,
            format!(
                "Lightpanda runs in the container tier's browser template, and that tier is off: {}",
                tier.evidence
            ),
            format!(
                "{}, then run `hermitbox template create browser`",
                tier.action
            ),
        ),
        None => Capability::new(
            State::Off,
            "Lightpanda runs in the container tier's browser template, and no configured container tier was checked",
            "Run `hermitbox doctor` against an installation that serves the container tier",
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lightpanda_follows_the_container_tier_and_names_what_turns_it_on() {
        let on = Capability::on("engine answers");
        assert_eq!(lightpanda("x86_64", Some(&on)).state, State::On);
        let off = Capability::new(State::Off, "no engine", "Install Docker or Podman");
        let refused = lightpanda("x86_64", Some(&off));
        assert_eq!(refused.state, State::Off);
        assert!(refused.evidence.contains("no engine"));
        assert!(refused.action.contains("Install Docker or Podman"));
        assert!(refused.action.contains("hermitbox template create browser"));
        assert_eq!(lightpanda("x86_64", None).state, State::Off);
        let arm = lightpanda("aarch64", Some(&on));
        assert_eq!(arm.state, State::Off);
        assert!(arm.evidence.contains("aarch64"));
    }
}
