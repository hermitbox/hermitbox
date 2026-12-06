// SPDX-License-Identifier: AGPL-3.0-only
//! Tool-family metadata is owned here and emitted into the agent schema for SDK/template use.
pub const VERSION: u16 = 1;
pub use crate::contract::TOOL_KIND_ENV as KIND_ENV;
pub const DIRECTORY_ENV: &str = "HERMITBOX_TOOL_DIRECTORY";
// Conventional noVNC/VNC/CDP ports stay inside the private sandbox network namespace.
pub const DESKTOP_PORT: u16 = 6080;
pub const VNC_PORT: u16 = 5900;
pub const CDP_PORT: u16 = 9222;
/// The browser template names its Lightpanda executable in this variable; an image without it
/// serves Chromium alone.
pub const LIGHTPANDA_ENV: &str = "HERMITBOX_LIGHTPANDA";
/// The browser template names its Kitesurf workerd in this variable.
pub const KITESURF_ENV: &str = "HERMITBOX_KITESURF";
/// Kitesurf's CDP port, on loopback inside the sandbox's private network namespace.
pub const KITESURF_PORT: u16 = 9224;
pub(crate) use crate::contract::PNG;
pub use crate::contract::{BROWSER_PORT, MAX_IMAGE_BYTES};
