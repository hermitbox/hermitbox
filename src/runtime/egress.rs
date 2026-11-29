// SPDX-License-Identifier: AGPL-3.0-only
//! Hostname-checked transport gateways, independent of engine network orchestration.
//! Callers supply host-owned listeners, source subnet, capacity, cancellation policy and the
//! upstream addresses a sandbox's own rules refuse.
//!
//! Parts (`egress/`):
//! - `activity.rs`: bounded per-gateway observations for the owning sandbox.
//! - `gateway.rs`: HTTP/TLS forwarding and public DNS pinning.
//! - `dns.rs`: the policy-checked resolver.
//! - `listeners.rs`: private fixed/ephemeral listener sets and their shared lifetime.
//! - `route.rs`: kernel route lookups for gateway TCP connections.
pub(crate) mod activity;
pub(crate) mod dns;
pub(crate) mod gateway;
pub(in crate::runtime) mod listeners;
mod route;
use crate::protocol::EgressPolicy;
use std::io;

// Outbound sockets stay in the gateway process's host network namespace. Even for a root VM,
// the separate scope passes only bound listeners back to the worker that owns the upstream dial.
static GATEWAY_ROUTES: tokio::sync::OnceCell<()> = tokio::sync::OnceCell::const_new();

/// Whether this daemon (or the separate VM worker) has proved it can classify a TCP route.
/// Systemd may restrict routing sockets independently of an engine's own network facilities.
pub(in crate::runtime) fn routes_available() -> bool {
    GATEWAY_ROUTES.initialized()
}

pub(in crate::runtime) async fn require_routes() -> io::Result<()> {
    GATEWAY_ROUTES
        .get_or_try_init(|| probe_routes(route::lookup))
        .await
        .copied()
}

async fn probe_routes(
    lookup: impl AsyncFn(std::net::SocketAddr, Option<std::net::SocketAddr>) -> io::Result<route::Route>,
) -> io::Result<()> {
    let loopback = std::net::Ipv4Addr::LOCALHOST;
    let peer = std::net::SocketAddr::from((loopback, 443));
    let source = std::net::SocketAddr::from((loopback, 49152));
    for from in [None, Some(source)] {
        match lookup(peer, from).await {
            Ok(route::Route::Local) => (),
            Ok(answer) => {
                return Err(io::Error::other(format!(
                    "Hostname egress needs a local TCP route to loopback, got {answer:?}"
                )));
            }
            Err(problem) => {
                return Err(io::Error::new(
                    problem.kind(),
                    format!("Hostname egress needs kernel TCP route lookups: {problem}"),
                ));
            }
        }
    }
    Ok(())
}

/// Host-selected policy; requests with explicit rules always use Names.
#[derive(Clone)]
pub(in crate::runtime) enum Policy {
    Names(EgressPolicy),
    Public,
}
impl From<EgressPolicy> for Policy {
    fn from(policy: EgressPolicy) -> Self {
        Self::Names(policy)
    }
}

#[derive(Clone)]
pub(in crate::runtime) struct ObservedPolicy {
    rules: Policy,
    journal: Arc<activity::Journal>,
}
impl From<Policy> for ObservedPolicy {
    fn from(rules: Policy) -> Self {
        Self {
            rules,
            journal: Default::default(),
        }
    }
}
impl ObservedPolicy {
    fn allows(&self, host: &str, service: activity::Service) -> bool {
        let allowed = gateway::allowed(host, &self.rules);
        if !allowed {
            self.journal
                .record(host, service, activity::Outcome::Denied);
        }
        allowed
    }
    fn reached(&self, host: &str, service: activity::Service) {
        self.journal
            .record(host, service, activity::Outcome::Reached);
    }
}

/// A sandbox's own address rules that refuse (its `egressAddresses.deny`): a gateway never dials
/// an upstream one names, whatever name it was resolved for. Every gateway also refuses
/// non-public addresses and this host's own; this is what a sandbox adds.
#[derive(Clone, Default)]
pub(in crate::runtime) struct Refused(Arc<[Destination]>);
impl Refused {
    pub(in crate::runtime) fn new(rules: &[Destination]) -> Self {
        Self(rules.into())
    }
    /// Whether a rule names `upstream`, on its port or on every port. Addresses compare as the
    /// kernel programs key them, IPv4 as IPv4-mapped IPv6, so either spelling of a rule holds.
    pub(in crate::runtime) fn names(&self, upstream: std::net::SocketAddr) -> bool {
        let address = crate::bpf::rules::mapped(ipnet::IpNet::from(upstream.ip())).network();
        self.0.iter().any(|rule| {
            crate::bpf::rules::mapped(rule.prefix).contains(&address)
                && rule
                    .ports
                    .is_none_or(|(low, high)| (low..=high).contains(&upstream.port()))
        })
    }
}
use crate::bpf::rules::Destination;
use std::{net::IpAddr, sync::Arc, time::Duration};
use tokio::{net::TcpListener, sync::Semaphore};
use tokio_util::sync::CancellationToken;

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn hostname_readiness_needs_both_tcp_lookups() {
        for fail_at in [None, Some(false), Some(true)] {
            let observed = async |peer: std::net::SocketAddr,
                                  from: Option<std::net::SocketAddr>| {
                assert!(peer.ip().is_loopback());
                if Some(from.is_some()) == fail_at {
                    Err(io::Error::from(io::ErrorKind::PermissionDenied))
                } else {
                    Ok(route::Route::Local)
                }
            };
            assert_eq!(probe_routes(observed).await.is_ok(), fail_at.is_none());
        }
        assert!(
            probe_routes(async |_, _| Ok(route::Route::Unicast))
                .await
                .is_err()
        );
    }
}
