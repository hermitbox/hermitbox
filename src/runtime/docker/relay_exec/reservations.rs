// SPDX-License-Identifier: AGPL-3.0-only
//! Relay slots retained while the engine cannot confirm retirement. Normal inspection and a
//! read-only poll of each immutable container generation can both return its slots.
use crate::runtime::{RuntimeError, docker::quick};
use bollard::{Docker, models::ContainerInspectResponse};
use std::{
    collections::{HashMap, hash_map::Entry},
    sync::{Arc, Mutex},
    time::Duration,
};
use time::OffsetDateTime;
use tokio::sync::OwnedSemaphorePermit;

#[derive(PartialEq, Eq, Hash)]
struct Generation {
    container: String,
    start: OffsetDateTime,
}

type Held = HashMap<Arc<Generation>, OwnedSemaphorePermit>;

impl Generation {
    fn registered(self: &Arc<Self>, held: &Held) -> bool {
        held.get_key_value(self)
            .is_some_and(|(current, _)| Arc::ptr_eq(current, self))
    }

    fn retired(&self, name: &str, result: &Result<ContainerInspectResponse, RuntimeError>) -> bool {
        match result {
            Ok(info) => retired_generation(info, &self.container, self.start),
            Err(RuntimeError::NotFound(_)) => name == self.container,
            Err(_) => false,
        }
    }
}

fn retired_generation(
    info: &ContainerInspectResponse,
    container: &str,
    start: OffsetDateTime,
) -> bool {
    use bollard::models::ContainerStateStatusEnum::{DEAD, EXITED};
    if info.id.as_deref() != Some(container) {
        return false;
    }
    let Some(state) = &info.state else {
        return false;
    };
    let Some(observed) = crate::runtime::parse_time(state.started_at.as_deref()) else {
        return false;
    };
    observed != start || matches!(state.status, Some(EXITED | DEAD))
}

#[derive(Clone, Default)]
pub(in crate::runtime::docker) struct Reservations(Arc<Mutex<Held>>);

impl Reservations {
    pub(in crate::runtime::docker) fn clear(&self) {
        self.0.lock().unwrap().clear();
    }

    pub(in crate::runtime::docker) async fn inspect(
        &self,
        docker: &Docker,
        name: &str,
    ) -> Result<ContainerInspectResponse, RuntimeError> {
        // A lookup by name can return any immutable ID. Capture the reservations it can
        // settle before the request, since a newer start might register during the read.
        let pending: Vec<_> = self.0.lock().unwrap().keys().cloned().collect();
        let result = quick("inspect", docker.inspect_container(name, None)).await;
        for generation in pending {
            if generation.retired(name, &result) {
                self.release(&generation);
            }
        }
        result
    }

    fn release(&self, generation: &Arc<Generation>) {
        let mut held = self.0.lock().unwrap();
        if generation.registered(&held) {
            held.remove(generation);
        }
    }

    pub(super) async fn hold(
        &self,
        docker: &Docker,
        container: String,
        start: OffsetDateTime,
        permit: OwnedSemaphorePermit,
    ) {
        let generation = Arc::new(Generation { container, start });
        {
            let mut held = self.0.lock().unwrap();
            if permit.semaphore().is_closed() {
                return;
            }
            match held.entry(generation.clone()) {
                Entry::Occupied(mut entry) => {
                    entry.get_mut().merge(permit);
                    return;
                }
                Entry::Vacant(entry) => {
                    entry.insert(permit);
                }
            }
        }

        let mut delay = Duration::from_secs(1);
        loop {
            tokio::time::sleep(delay).await;
            if !generation.registered(&self.0.lock().unwrap()) {
                return;
            }
            let id = &generation.container;
            let result = quick(
                "inspect private ingress retirement",
                docker.inspect_container(id, None),
            )
            .await;
            if generation.retired(id, &result) {
                self.release(&generation);
                return;
            }
            delay = (delay * 2).min(Duration::from_secs(60));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retirement_requires_a_conclusive_observation_of_the_container() {
        use bollard::models::{ContainerState, ContainerStateStatusEnum as Status};

        let original = "2026-11-20T00:00:00Z";
        let replacement = "2026-11-20T00:00:01Z";
        let start = crate::runtime::parse_time(Some(original)).unwrap();
        let observation = |id: &str, status: Status, started_at: &str| ContainerInspectResponse {
            id: Some(id.into()),
            state: Some(ContainerState {
                status: Some(status),
                started_at: Some(started_at.into()),
                ..Default::default()
            }),
            ..Default::default()
        };
        let id = "fixture-container";
        let missing_state = ContainerInspectResponse {
            id: Some(id.into()),
            ..Default::default()
        };
        assert!(!retired_generation(
            &observation(id, Status::RUNNING, original),
            id,
            start
        ));
        assert!(!retired_generation(&missing_state, id, start));
        assert!(!retired_generation(
            &observation(id, Status::RUNNING, "unknown"),
            id,
            start
        ));
        assert!(!retired_generation(
            &observation("another-container", Status::EXITED, original),
            id,
            start
        ));
        assert!(retired_generation(
            &observation(id, Status::EXITED, original),
            id,
            start
        ));
        assert!(retired_generation(
            &observation(id, Status::DEAD, original),
            id,
            start
        ));
        assert!(retired_generation(
            &observation(id, Status::RUNNING, replacement),
            id,
            start
        ));
    }
}
