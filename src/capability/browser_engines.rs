// SPDX-License-Identifier: AGPL-3.0-only
//! Whether this host can serve the browser template's extra engines, Lightpanda and Kitesurf.
//! Both run in the container tier's browser template, whose own userland carries their glibc, so
//! the host's C library is not asked. Not for Chromium, which the browser and process tool checks
//! already report.
use super::{Capability, State};

/// The capabilities `hermitbox doctor` names, with the engine each one reports.
pub(crate) const ENGINES: [(&str, &str); 2] = [
    ("browser-lightpanda", "Lightpanda"),
    ("browser-kitesurf", "Kitesurf"),
];
/// The browser template is built from Playwright's amd64 image (`templates/browser/Dockerfile`),
/// and its Lightpanda and Kitesurf are their upstream x86_64 builds.
const TEMPLATE_ARCHITECTURE: &str = "x86_64";

pub(crate) fn engine(name: &str, architecture: &str, container: Option<&Capability>) -> Capability {
    if architecture != TEMPLATE_ARCHITECTURE {
        return Capability::new(
            State::Off,
            format!(
                "The browser template that carries {name} is built for {TEMPLATE_ARCHITECTURE}; this host is {architecture}"
            ),
            format!("Serve {name} from an {TEMPLATE_ARCHITECTURE} container host"),
        );
    }
    match container {
        Some(tier) if tier.state == State::On => Capability::on(format!(
            "The container tier serves the browser template, which carries {name}; Chromium stays the default engine"
        )),
        Some(tier) => Capability::new(
            State::Off,
            format!(
                "{name} runs in the container tier's browser template, and that tier is off: {}",
                tier.evidence
            ),
            format!(
                "{}, then run `hermitbox template create browser`",
                tier.action
            ),
        ),
        None => Capability::new(
            State::Off,
            format!(
                "{name} runs in the container tier's browser template, and no configured container tier was checked"
            ),
            "Run `hermitbox doctor` against an installation that serves the container tier",
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn engines_follow_the_container_tier_and_name_what_turns_them_on() {
        for (_, name) in ENGINES {
            let on = Capability::on("engine answers");
            assert_eq!(engine(name, "x86_64", Some(&on)).state, State::On);
            let off = Capability::new(State::Off, "no engine", "Install Docker or Podman");
            let refused = engine(name, "x86_64", Some(&off));
            assert_eq!(refused.state, State::Off);
            assert!(refused.evidence.contains("no engine"));
            assert!(refused.evidence.contains(name));
            assert!(refused.action.contains("Install Docker or Podman"));
            assert!(refused.action.contains("hermitbox template create browser"));
            assert_eq!(engine(name, "x86_64", None).state, State::Off);
            let arm = engine(name, "aarch64", Some(&on));
            assert_eq!(arm.state, State::Off);
            assert!(arm.evidence.contains("aarch64"));
        }
    }
}
