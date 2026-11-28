// SPDX-License-Identifier: AGPL-3.0-only
//! The independent VM image helper wraps the maintained registry client and filesystem tools.
//! It does not register compute or change the daemon's dependency features and logging behavior.
//!
//! Parts (`src/`):
//! - `image.rs`: verified streaming OCI acquisition and immutable EROFS publication.
//! - `main.rs`: bounded single-request command for the daemon’s private pipe contract.
pub use hermitboxd::runtime::vm::{error, filesystems};
pub mod image;
