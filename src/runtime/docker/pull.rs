// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

//! An image pull through the engine, tried again while the registry turns it away for now: it is
//! rate limited, or a blob the pinned manifest names isn't there yet (a mirror under load answers
//! both). Either lifts within seconds or minutes, so such a pull is repeated with a growing wait,
//! inside the pull's own time budget. Any other refusal is returned at once.
//! The engine's answer is classified where Docker's answers are read, `pull_refusal` in
//! `docker.rs`. Not for deciding whether to pull: `ensure_image` inspects the image first.

use std::future::Future;
use std::time::Duration;

use tokio::time::Instant;

use super::RuntimeError;

/// The wait after the first pull turned away for now. Each later wait doubles, up to `LONGEST_WAIT`.
pub(super) const FIRST_WAIT: Duration = Duration::from_secs(2);
const LONGEST_WAIT: Duration = Duration::from_secs(30);

/// Why one pull failed: the registry turned it away for now, or anything else.
pub(super) enum Refusal {
    Transient(RuntimeError),
    Other(RuntimeError),
}

impl Refusal {
    fn into_error(self) -> RuntimeError {
        match self {
            Self::Transient(error) | Self::Other(error) => error,
        }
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
    Fut: Future<Output = Result<(), Refusal>>,
{
    let deadline = Instant::now() + budget;
    let mut wait = first_wait;
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        let error = match pull(left).await {
            Ok(()) => return Ok(()),
            Err(Refusal::Transient(error)) if Instant::now() + wait < deadline => error,
            Err(refusal) => return Err(refusal.into_error()),
        };
        tracing::warn!(
            error = %error,
            wait_secs = wait.as_secs_f64(),
            "the registry turned a pull away for now; pulling again"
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
        Refusal::Transient(RuntimeError::Other("rate limited".into()))
    }

    #[tokio::test]
    async fn a_pull_turned_away_for_now_is_pulled_again_until_it_succeeds() {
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
