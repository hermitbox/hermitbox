// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

//! An image pull through the engine, tried again while the registry says it is rate limited.
//! A registry's rate limit lifts within seconds or minutes, so a pull it refused is repeated with
//! a growing wait, inside the pull's own time budget. Any other refusal is returned at once.
//! The engine's answer is classified here, as it arrives and before the image's name is added to
//! it. Not for deciding whether to pull: `ensure_image` inspects the image first.

use std::future::Future;
use std::time::Duration;

use bollard::errors::Error as BollardError;
use hyper::StatusCode;
use tokio::time::Instant;

use super::{RuntimeError, map_err};

/// The error code a registry answers a rate-limited request with: the OCI distribution
/// specification's `TOOMANYREQUESTS`, which Docker's own image store puts in a pull's error
/// lowercased, "toomanyrequests: …" (distribution's `errcode.ErrorCode.Error`).
const RATE_LIMITED_CODE: &str = "toomanyrequests";

/// The wait after the first rate-limited pull. Each later wait doubles, up to `LONGEST_WAIT`.
pub(super) const FIRST_WAIT: Duration = Duration::from_secs(2);
const LONGEST_WAIT: Duration = Duration::from_secs(30);

/// Why one pull failed: the registry rate limited it, or anything else.
pub(super) enum Refusal {
    RateLimited(RuntimeError),
    Other(RuntimeError),
}

impl Refusal {
    fn into_error(self) -> RuntimeError {
        match self {
            Self::RateLimited(error) | Self::Other(error) => error,
        }
    }
}

/// The engine's answer to a pull of `image`, whether it refused when the pull began or said so in
/// its progress stream (bollard hands an errorDetail in the stream over as a DockerStreamError).
pub(super) fn refusal(image: &str, error: BollardError) -> Refusal {
    let said = match &error {
        BollardError::DockerResponseServerError { message, .. } => Some(message.as_str()),
        BollardError::DockerStreamError { error } => Some(error.as_str()),
        _ => None,
    };
    let limited = said.is_some_and(rate_limited);
    let error = match error {
        BollardError::DockerStreamError { error } => {
            RuntimeError::Other(format!("pulling {image}: {error}"))
        }
        other => map_err(other),
    };
    if limited {
        Refusal::RateLimited(error)
    } else {
        Refusal::Other(error)
    }
}

/// Docker's own image store says the registry's error code; its containerd image store says the
/// registry's HTTP status line, "429 Too Many Requests", as Go's `http.Response.Status` spells it.
fn rate_limited(said: &str) -> bool {
    let status = StatusCode::TOO_MANY_REQUESTS;
    let line = format!(
        "{} {}",
        status.as_str(),
        status.canonical_reason().unwrap_or_default()
    );
    said.contains(RATE_LIMITED_CODE) || said.contains(&line)
}

/// Runs `pull` with the time left of `budget` until it succeeds, fails for another reason, or the
/// next wait would end past the budget, when the last refusal is returned as it was.
pub(super) async fn retried<F, Fut>(
    budget: Duration,
    first_wait: Duration,
    mut pull: F,
) -> Result<(), RuntimeError>
where
    F: FnMut(Duration) -> Fut,
    Fut: Future<Output = Result<(), Refusal>>,
{
    let deadline = Instant::now() + budget;
    let mut wait = first_wait;
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        let error = match pull(left).await {
            Ok(()) => return Ok(()),
            Err(Refusal::RateLimited(error)) if Instant::now() + wait < deadline => error,
            Err(refusal) => return Err(refusal.into_error()),
        };
        tracing::warn!(
            error = %error,
            wait_secs = wait.as_secs_f64(),
            "the registry rate limited a pull; pulling again"
        );
        tokio::time::sleep(wait).await;
        wait = (wait * 2).min(LONGEST_WAIT);
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU32, Ordering};

    use super::*;

    const WAIT: Duration = Duration::from_millis(5);

    fn limited() -> Refusal {
        Refusal::RateLimited(RuntimeError::Other("rate limited".into()))
    }

    #[tokio::test]
    async fn a_rate_limited_pull_is_pulled_again_until_it_succeeds() {
        let tries = AtomicU32::new(0);
        let result = retried(Duration::from_secs(5), WAIT, |_| {
            let n = tries.fetch_add(1, Ordering::SeqCst);
            async move { if n < 2 { Err(limited()) } else { Ok(()) } }
        })
        .await;
        assert!(result.is_ok());
        assert_eq!(tries.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn another_refusal_is_returned_at_once() {
        let tries = AtomicU32::new(0);
        let result = retried(Duration::from_secs(5), WAIT, |_| {
            tries.fetch_add(1, Ordering::SeqCst);
            async { Err(Refusal::Other(RuntimeError::NotFound("no image".into()))) }
        })
        .await;
        assert!(matches!(result, Err(RuntimeError::NotFound(_))));
        assert_eq!(tries.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn the_last_refusal_is_returned_once_the_budget_is_spent() {
        let tries = AtomicU32::new(0);
        let result = retried(WAIT * 4, WAIT, |left| {
            tries.fetch_add(1, Ordering::SeqCst);
            assert!(left <= WAIT * 4);
            async { Err(limited()) }
        })
        .await;
        assert!(matches!(result, Err(RuntimeError::Other(ref said)) if said == "rate limited"));
        // Waits of 1x and 2x fit in 4x; the next, 4x, would end past it.
        assert!((2..=3).contains(&tries.load(Ordering::SeqCst)));
    }
}
