// SPDX-FileCopyrightText: 2026 The Hermitbox Authors
//
// SPDX-License-Identifier: AGPL-3.0-only

//! The Linux route selected for the gateway's TCP flow, from RTM_GETROUTE in the daemon's
//! network namespace. This looks up the flow without sending traffic or changing routes.

use futures_util::TryStreamExt;
use rtnetlink::packet_route::{
    AddressFamily,
    route::{RouteAttribute, RouteMessage, RouteType},
};
use std::{io, net::SocketAddr, time::Duration};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Route {
    Unicast,
    Local,
    Unreachable,
}

fn request(peer: SocketAddr, source: Option<SocketAddr>) -> io::Result<RouteMessage> {
    let destination = peer.ip().to_canonical();
    let (family, width) = if destination.is_ipv4() {
        (AddressFamily::Inet, std::net::Ipv4Addr::BITS as u8)
    } else {
        (AddressFamily::Inet6, std::net::Ipv6Addr::BITS as u8)
    };
    let mut message = RouteMessage::default();
    message.header.address_family = family;
    message.header.destination_prefix_length = width;
    message.attributes.extend([
        RouteAttribute::Destination(destination.into()),
        RouteAttribute::IpProto(libc::IPPROTO_TCP as u8),
        RouteAttribute::Dport(peer.port()),
    ]);
    if let SocketAddr::V6(peer) = peer
        && destination.is_ipv6()
        && peer.scope_id() != 0
    {
        message
            .attributes
            .push(RouteAttribute::Oif(peer.scope_id()));
    }
    if let Some(source) = source {
        let address = source.ip().to_canonical();
        if address.is_ipv4() != destination.is_ipv4() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "route endpoints belong to different families",
            ));
        }
        message.header.source_prefix_length = width;
        message.attributes.extend([
            RouteAttribute::Source(address.into()),
            RouteAttribute::Sport(source.port()),
        ]);
    }
    Ok(message)
}

/// Only an answer to the route request can establish that this host has no route. Errors opening
/// or operating the netlink socket itself leave the classification unknown.
pub(super) async fn lookup(peer: SocketAddr, source: Option<SocketAddr>) -> io::Result<Route> {
    let message = request(peer, source)?;
    let family = message.header.address_family;
    let (connection, handle, _notifications) = rtnetlink::new_connection_with_strict_check()?;
    let mut routes = handle.route().get(message).execute();
    let answer = tokio::select! {
        result = routes.try_next() => result,
        () = connection => return Err(io::ErrorKind::UnexpectedEof.into()),
        () = tokio::time::sleep(Duration::from_secs(2)) => return Err(io::ErrorKind::TimedOut.into()),
    };
    classify(family, answer)
}

fn classify(
    family: AddressFamily,
    answer: Result<Option<RouteMessage>, rtnetlink::Error>,
) -> io::Result<Route> {
    match answer {
        Ok(Some(route)) if route.header.address_family == family => match route.header.kind {
            RouteType::Unicast => Ok(Route::Unicast),
            RouteType::Local => Ok(Route::Local),
            RouteType::Unreachable => Ok(Route::Unreachable),
            kind => Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!("gateway route type {kind:?}"),
            )),
        },
        Ok(_) => Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "missing route for the requested address family",
        )),
        Err(rtnetlink::Error::NetlinkError(reply)) => {
            let error = reply.to_io();
            match error.raw_os_error() {
                Some(
                    libc::ENETUNREACH
                    | libc::EHOSTUNREACH
                    | libc::ENETDOWN
                    | libc::EAFNOSUPPORT
                    | libc::EADDRNOTAVAIL,
                ) => Ok(Route::Unreachable),
                // Linux also answers EOPNOTSUPP when the IPv6 route handler is entirely absent.
                // The same error can indicate an unsupported query on a live stack.
                Some(libc::EOPNOTSUPP)
                    if family == AddressFamily::Inet6 && crate::bpf::host::ipv6_unavailable() =>
                {
                    Ok(Route::Unreachable)
                }
                _ => Err(error),
            }
        }
        Err(problem) => Err(io::Error::other(problem)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{IpAddr, Ipv4Addr};

    #[test]
    fn only_a_definite_kernel_no_route_can_be_skipped() {
        use rtnetlink::packet_core::ErrorMessage;
        let kernel = |code: i32| {
            let mut reply = ErrorMessage::default();
            reply.code = std::num::NonZeroI32::new(-code);
            classify(
                AddressFamily::Inet,
                Err(rtnetlink::Error::NetlinkError(reply)),
            )
        };
        assert_eq!(kernel(libc::ENETUNREACH).unwrap(), Route::Unreachable);
        for code in [libc::EPERM, libc::EOPNOTSUPP] {
            assert_eq!(kernel(code).unwrap_err().raw_os_error(), Some(code));
        }
    }

    #[test]
    fn local_route_type_holds_with_a_distinct_preferred_source() {
        let address = Ipv4Addr::new(192, 0, 2, 1);
        let preferred_source = Ipv4Addr::new(192, 0, 2, 2);
        let mut reply = RouteMessage::default();
        reply.header.address_family = AddressFamily::Inet;
        reply.attributes.extend([
            RouteAttribute::Destination(address.into()),
            RouteAttribute::PrefSource(preferred_source.into()),
        ]);
        reply.header.kind = RouteType::Local;
        assert_eq!(
            classify(AddressFamily::Inet, Ok(Some(reply.clone()))).unwrap(),
            Route::Local
        );
        reply.header.kind = RouteType::Unicast;
        assert_eq!(
            classify(AddressFamily::Inet, Ok(Some(reply.clone()))).unwrap(),
            Route::Unicast
        );
        assert!(classify(AddressFamily::Inet6, Ok(Some(reply))).is_err());
        assert!(classify(AddressFamily::Inet, Err(rtnetlink::Error::RequestFailed)).is_err());
    }

    #[test]
    fn a_mapped_tcp_peer_uses_the_connected_ipv4_flow() {
        let peer = Ipv4Addr::new(192, 0, 2, 1);
        let source = Ipv4Addr::new(192, 0, 2, 2);
        let message = request(
            SocketAddr::new(IpAddr::V6(peer.to_ipv6_mapped()), 443),
            Some(SocketAddr::new(IpAddr::V4(source), 50000)),
        )
        .unwrap();
        assert_eq!(message.header.address_family, AddressFamily::Inet);
        assert_eq!(
            u32::from(message.header.destination_prefix_length),
            Ipv4Addr::BITS
        );
        assert_eq!(
            u32::from(message.header.source_prefix_length),
            Ipv4Addr::BITS
        );
        for expected in [
            RouteAttribute::Destination(peer.into()),
            RouteAttribute::Source(source.into()),
            RouteAttribute::IpProto(libc::IPPROTO_TCP as u8),
            RouteAttribute::Sport(50000),
            RouteAttribute::Dport(443),
        ] {
            assert!(
                message.attributes.contains(&expected),
                "missing {expected:?}"
            );
        }
    }
}
