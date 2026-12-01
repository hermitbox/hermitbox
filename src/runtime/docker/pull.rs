// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

//! An image pull through the engine, tried again while the registry says it is rate limited.
//! A registry's rate limit lifts within seconds or minutes, so a pull it refused is repeated with
//! a growing wait, inside the pull's own time budget. Any other refusal is returned at once.
//! Not for deciding whether to pull: `ensure_image` inspects the image first.

use std::future::Future;
use std::time::Duration;

use tokio::time::Instant;

use super::RuntimeError;

/// The error code a registry answers a rate-limited request with: the OCI distribution
/// specification's `TOOMANYREQUESTS`, which Docker and Podman put in a pull's error lowercased,
/// "toomanyrequests: …" (distribution's `errcode.ErrorCode.Error`).
const RATE_LIMITED: &str = "toomanyrequests";

/// The wait after the first rate-limited pull. Each later wait doubles, up to `LONGEST_WAIT`.
pub(super) const FIRST_WAIT: Duration = Duration::from_secs(2);
const LONGEST_WAIT: Duration = Duration::from_secs(30);

/// Whether the engine refused a pull because the registry rate limited it, whether it said so
/// when the pull began (a refusal) or while it streamed (its progress stream's error).
fn rate_limited(error: &RuntimeError) -> bool {
    match error {
        RuntimeError::Rejected { message, .. } | RuntimeError::Other(message) => {
            message.contains(RATE_LIMITED)
        }
        _ => false,
    }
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
    Fut: Future<Output = Result<(), RuntimeError>>,
{
    let deadline = Instant::now() + budget;
    let mut wait = first_wait;
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        let error = match pull(left).await {
            Ok(()) => return Ok(()),
            Err(error) => error,
        };
        if !rate_limited(&error) || Instant::now() + wait >= deadline {
            return Err(error);
        }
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

    /// Docker's refusal of a pull that mirror.gcr.io rate limited, as a CI host's engine said it.
    fn refused() -> RuntimeError {
        RuntimeError::Rejected {
            status: hyper::StatusCode::INTERNAL_SERVER_ERROR.as_u16(),
            message: "Get \"https://mirror.gcr.io/v2/library/python/manifests/sha256:392307d22300de8b5986851a12d9176dfc0fc073e65bf6523ebd7dcbeb23564e\": toomanyrequests: Quota exceeded for quota metric 'Requests per project in the US multi-region' and limit 'Requests per project in the US multi-region per minute' of service 'artifactregistry.googleapis.com' for consumer 'project_number:342927644502'.".into(),
        }
    }

    #[tokio::test]
    async fn a_rate_limited_pull_is_pulled_again_until_it_succeeds() {
        let tries = AtomicU32::new(0);
        let result = retried(Duration::from_secs(5), WAIT, |_| {
            let n = tries.fetch_add(1, Ordering::SeqCst);
            async move { if n < 2 { Err(refused()) } else { Ok(()) } }
        })
        .await;
        assert!(result.is_ok());
        assert_eq!(tries.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn a_rate_limit_in_the_progress_stream_is_pulled_again() {
        let tries = AtomicU32::new(0);
        let result = retried(Duration::from_secs(5), WAIT, |_| {
            let n = tries.fetch_add(1, Ordering::SeqCst);
            async move {
                if n == 0 {
                    Err(RuntimeError::Other(format!(
                        "pulling x: {RATE_LIMITED}: slow down"
                    )))
                } else {
                    Ok(())
                }
            }
        })
        .await;
        assert!(result.is_ok());
        assert_eq!(tries.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn another_refusal_is_returned_at_once() {
        let tries = AtomicU32::new(0);
        let result = retried(Duration::from_secs(5), WAIT, |_| {
            tries.fetch_add(1, Ordering::SeqCst);
            async { Err(RuntimeError::NotFound("manifest unknown".into())) }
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
            async { Err(refused()) }
        })
        .await;
        assert!(
            matches!(result, Err(RuntimeError::Rejected { ref message, .. }) if message.contains(RATE_LIMITED))
        );
        // Waits of 1x and 2x fit in 4x; the next, 4x, would end past it.
        assert!((2..=3).contains(&tries.load(Ordering::SeqCst)));
    }
}
