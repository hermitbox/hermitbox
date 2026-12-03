// SPDX-License-Identifier: Apache-2.0
//! Parse and validate SDK durations against the generated control contract units (`s`, `m`, `h`,
//! `d`). Not for wall-clock timestamps or HTTP date formatting.

use std::time::Duration;

use crate::error::{HermitboxError, Result};
use crate::generated::defaults::DURATION_UNITS;

/// Positive duration accepted by SDK timeouts, TTLs and idle settings.
#[derive(Debug, Clone, PartialEq)]
pub enum DurationSpec {
    /// Positive number of seconds.
    Seconds(f64),
    /// String form such as `"30s"`, `"10m"`, `"1.5m"`, `"2h"` or `"1d"`.
    Text(String),
}

impl DurationSpec {
    /// Convert to positive finite seconds using the generated unit multipliers.
    pub fn to_seconds(&self) -> Result<f64> {
        let value = match self {
            Self::Seconds(seconds) => *seconds,
            Self::Text(text) => parse_duration_text(text)?,
        };
        if !value.is_finite() || value <= 0.0 {
            return Err(invalid_duration());
        }
        Ok(value)
    }

    /// Convert to a whole positive number of seconds (required for process timeouts).
    pub fn to_whole_seconds(&self) -> Result<u64> {
        let secs = self.to_seconds()?;
        if secs.fract() != 0.0 || secs > u64::MAX as f64 {
            return Err(HermitboxError::local(
                "invalid_duration",
                "Process timeout is a whole number of seconds",
            ));
        }
        Ok(secs as u64)
    }

    /// Convert to a standard library `Duration`.
    pub fn to_std(&self) -> Result<Duration> {
        Ok(Duration::from_secs_f64(self.to_seconds()?))
    }
}

/// Convert any `DurationSpec`-compatible value into positive seconds.
pub fn seconds(value: impl Into<DurationSpec>) -> Result<f64> {
    value.into().to_seconds()
}

fn parse_duration_text(text: &str) -> Result<f64> {
    let Some(unit) = text.chars().last() else {
        return Err(invalid_duration());
    };
    let unit_str = &text[text.len() - unit.len_utf8()..];
    let number = &text[..text.len() - unit.len_utf8()];
    if number.is_empty()
        || !number
            .bytes()
            .all(|byte| byte.is_ascii_digit() || byte == b'.')
        || number.starts_with('.')
        || number.ends_with('.')
        || number.bytes().filter(|&byte| byte == b'.').count() > 1
    {
        return Err(invalid_duration());
    }
    let Some((_, unit_duration)) = DURATION_UNITS.iter().find(|(name, _)| *name == unit_str) else {
        return Err(invalid_duration());
    };
    let amount: f64 = number.parse().map_err(|_| invalid_duration())?;
    Ok(amount * unit_duration.as_secs_f64())
}

fn invalid_duration() -> HermitboxError {
    HermitboxError::local(
        "invalid_duration",
        "Duration is positive seconds or a number followed by s, m, h or d",
    )
}

impl From<Duration> for DurationSpec {
    fn from(value: Duration) -> Self {
        Self::Seconds(value.as_secs_f64())
    }
}

impl From<u64> for DurationSpec {
    fn from(value: u64) -> Self {
        Self::Seconds(value as f64)
    }
}

impl From<u32> for DurationSpec {
    fn from(value: u32) -> Self {
        Self::Seconds(f64::from(value))
    }
}

impl From<i64> for DurationSpec {
    fn from(value: i64) -> Self {
        Self::Seconds(value as f64)
    }
}

impl From<i32> for DurationSpec {
    fn from(value: i32) -> Self {
        Self::Seconds(f64::from(value))
    }
}

impl From<f64> for DurationSpec {
    fn from(value: f64) -> Self {
        Self::Seconds(value)
    }
}

impl From<&str> for DurationSpec {
    fn from(value: &str) -> Self {
        Self::Text(value.to_owned())
    }
}

impl From<String> for DurationSpec {
    fn from(value: String) -> Self {
        Self::Text(value)
    }
}
