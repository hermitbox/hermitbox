// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

//! What hermitboxd does as a one-off command rather than as the daemon: `serve` and `check-config`
//! stay in main.rs, beside the setup they share.
//!
//! Parts (`cli/`):
//! - `join.rs`: makes a host a node of the fleet a pasted token names, from the token alone.
//! - `reenroll.rs`: swaps an enrolled node's identity, and its fleet CA, for one under the same id.
//! - `port_reservation.rs`: reserves configured host ports from outgoing ephemeral allocation.
//! - `local_stop.rs`: authenticated local compute cleanup after the node stops.
//! - `service.rs`: what join asks of systemd, and of the hermitboxd it starts.
//! - `upgrade.rs`: `hermitboxd upgrade`, the control plane's hermitboxd at once; the upgrade itself is
//!   `crate::upgrade`.

pub mod join;
pub mod local_stop;
pub mod port_reservation;
pub(crate) mod reenroll;
pub(crate) mod service;
pub mod upgrade;
