// SPDX-License-Identifier: AGPL-3.0-only
//! HTTP checks each request's host; TLS checks ClientHello SNI before connecting. Every
//! connection resolves once, refuses the name if any result is non-public, one of this host's
//! own addresses as it has them now, or one the sandbox's own rules refuse, and dials that
//! immutable resolution.
use super::{activity::Service, route::Route, *};
use axum::{Router, body::Body, extract::Request, http::StatusCode, response::Response};
use hyper_util::{rt::TokioIo, service::TowerToHyperService};
use std::{io, net::SocketAddr};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
};
const HEADER_BYTES: usize = 16 * 1024;
const CONNECT: Duration = Duration::from_secs(5);
fn denied() -> io::Error {
    io::ErrorKind::PermissionDenied.into()
}
#[derive(Debug, thiserror::Error)]
#[error("destination refused by gateway policy")]
struct AddressRefusal;
fn refused_address() -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, AddressRefusal)
}
fn observe_refusal(problem: &io::Error, host: &str, policy: &ObservedPolicy, service: Service) {
    if let Some(cause) = problem.get_ref()
        && cause.is::<AddressRefusal>()
    {
        policy
            .journal
            .record(host, service, activity::Outcome::Denied);
    }
}
pub(super) fn allowed(host: &str, policy: &Policy) -> bool {
    let Policy::Names(policy) = policy else {
        return true;
    };
    fn matches(host: &str, rule: &str) -> bool {
        rule.strip_prefix("*.")
            .map_or(host == rule, |suffix| host.ends_with(&format!(".{suffix}")))
    }
    !policy.deny.iter().any(|rule| matches(host, rule))
        && policy.allow.iter().any(|rule| matches(host, rule))
}
async fn resolve(
    host: &str,
    port: u16,
    policy: &ObservedPolicy,
    refused: &Refused,
) -> io::Result<Vec<SocketAddr>> {
    let service = if port == 443 {
        Service::Tls
    } else {
        Service::Http
    };
    if !policy.allows(host, service) {
        return Err(denied());
    }
    if host.parse::<IpAddr>().is_ok() {
        policy
            .journal
            .record(host, service, activity::Outcome::Denied);
        return Err(denied());
    }
    pin_routes(
        tokio::net::lookup_host((host, port)).await?,
        refused,
        route::lookup,
    )
    .await
    .inspect_err(|problem| observe_refusal(problem, host, policy, service))
}

/// Keep the DNS result immutable. A definitively unreachable answer can be omitted (e.g. AAAA
/// on an IPv4-only host). A forbidden address or an ambiguous lookup refuses the whole name.
async fn pin_routes(
    addresses: impl IntoIterator<Item = SocketAddr>,
    refused: &Refused,
    lookup: impl AsyncFn(SocketAddr, Option<SocketAddr>) -> io::Result<Route>,
) -> io::Result<Vec<SocketAddr>> {
    let mut pinned = Vec::new();
    for peer in addresses {
        if !permitted_address(peer, refused) {
            return Err(refused_address());
        }
        match lookup(peer, None).await? {
            Route::Unicast => pinned.push(peer),
            Route::Unreachable => continue,
            Route::Local => return Err(refused_address()),
        }
    }
    if pinned.is_empty() {
        Err(denied())
    } else {
        Ok(pinned)
    }
}

fn permitted_address(peer: SocketAddr, refused: &Refused) -> bool {
    hermitbox_agent::transfer_target::public_address(peer.ip().to_canonical())
        && !refused.names(peer)
}

/// Check the established TCP endpoints before HTTP or TLS writes its first byte. Query again
/// with the chosen source address and port so the kernel sees the flow that actually connected.
async fn check_connected(
    peer: SocketAddr,
    source: SocketAddr,
    refused: &Refused,
    lookup: impl AsyncFn(SocketAddr, Option<SocketAddr>) -> io::Result<Route>,
) -> io::Result<()> {
    if source.ip().to_canonical() == peer.ip().to_canonical() || !permitted_address(peer, refused) {
        return Err(refused_address());
    }
    match lookup(peer, Some(source)).await? {
        Route::Unicast => Ok(()),
        Route::Local => Err(refused_address()),
        Route::Unreachable => Err(denied()),
    }
}

async fn connect(addresses: &[SocketAddr], refused: &Refused) -> io::Result<TcpStream> {
    let stream = tokio::time::timeout(CONNECT, TcpStream::connect(addresses))
        .await
        .map_err(|_| denied())??;
    check_connected(
        stream.peer_addr()?,
        stream.local_addr()?,
        refused,
        route::lookup,
    )
    .await?;
    Ok(stream)
}
pub(in crate::runtime) fn serve(
    listener: TcpListener,
    tls: bool,
    subnet: ipnet::IpNet,
    policy: ObservedPolicy,
    refused: Refused,
    capacity: Arc<Semaphore>,
    cancel: CancellationToken,
) {
    tokio::spawn(async move {
        loop {
            let accepted =
                tokio::select! {()=cancel.cancelled()=>break,result=listener.accept()=>result};
            let Ok((stream, peer)) = accepted else { break };
            if !subnet.contains(&peer.ip()) {
                continue;
            }
            let Ok(permit) = capacity.clone().try_acquire_owned() else {
                continue;
            };
            let (policy, refused) = (policy.clone(), refused.clone());
            let cancel = cancel.clone();
            tokio::spawn(async move {
                let _permit = permit;
                let work = async {
                    if tls {
                        let _ = forward_tls(stream, &policy, &refused).await;
                    } else {
                        let app = Router::new().fallback(move |request: Request| {
                            let (policy, refused) = (policy.clone(), refused.clone());
                            async move {
                                forward_http(request, &policy, &refused)
                                    .await
                                    .unwrap_or_else(|_| {
                                        Response::builder()
                                            .status(StatusCode::FORBIDDEN)
                                            .body(Body::from("Egress hostname refused"))
                                            .expect("static response")
                                    })
                            }
                        });
                        let _ = hyper::server::conn::http1::Builder::new()
                            .serve_connection(TokioIo::new(stream), TowerToHyperService::new(app))
                            .await;
                    }
                };
                tokio::select! {()=cancel.cancelled()=>{},_=tokio::time::timeout(Duration::from_secs(600),work)=>{}}
            });
        }
    });
}
async fn forward_http(
    request: Request,
    policy: &ObservedPolicy,
    refused: &Refused,
) -> io::Result<Response> {
    let fields: Vec<_> = request
        .headers()
        .get_all(hyper::header::HOST)
        .iter()
        .collect();
    if fields.len() != 1 {
        return Err(denied());
    }
    let authority = fields[0].to_str().map_err(|_| denied())?;
    let host = authority
        .strip_suffix(":80")
        .unwrap_or(authority)
        .to_ascii_lowercase();
    if host.is_empty() || host.contains([':', '/', '\\', '@']) {
        return Err(denied());
    }
    let addresses = tokio::time::timeout(CONNECT, resolve(&host, 80, policy, refused))
        .await
        .map_err(|_| denied())??;
    exchange_http(request, &addresses, refused, || {
        policy.reached(&host, Service::Http)
    })
    .await
    .inspect_err(|problem| observe_refusal(problem, &host, policy, Service::Http))
}
/// One HTTP exchange over the already checked connection, without proxy, redirect or a second
/// resolver. Hyper owns framing and streams both bodies; the gateway's lifetime still bounds it.
async fn exchange_http(
    mut request: Request,
    addresses: &[SocketAddr],
    refused: &Refused,
    on_connect: impl FnOnce(),
) -> io::Result<Response> {
    let upstream = connect(addresses, refused).await?;
    on_connect();
    let path = request
        .uri()
        .path_and_query()
        .map_or("/", |path| path.as_str())
        .parse()
        .map_err(|_| denied())?;
    *request.uri_mut() = path;
    *request.version_mut() = hyper::Version::HTTP_11;
    for name in [
        "connection",
        "proxy-authorization",
        "proxy-connection",
        "transfer-encoding",
        "upgrade",
        "keep-alive",
        "te",
        "trailer",
    ] {
        request.headers_mut().remove(name);
    }
    let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(upstream))
        .await
        .map_err(io::Error::other)?;
    tokio::spawn(async move {
        let _ = tokio::time::timeout(Duration::from_secs(600), connection).await;
    });
    let upstream = sender
        .send_request(request)
        .await
        .map_err(io::Error::other)?;
    let (mut parts, body) = upstream.into_parts();
    for name in [
        "connection",
        "transfer-encoding",
        "upgrade",
        "keep-alive",
        "trailer",
    ] {
        parts.headers.remove(name);
    }
    Ok(Response::from_parts(parts, Body::new(body)))
}
async fn forward_tls(
    mut downstream: TcpStream,
    policy: &ObservedPolicy,
    refused: &Refused,
) -> io::Result<()> {
    let mut prefix = Vec::new();
    let host = tokio::time::timeout(CONNECT, async {
        loop {
            if prefix.len() >= 5 {
                let length = u16::from_be_bytes([prefix[3], prefix[4]]) as usize + 5;
                if length > HEADER_BYTES {
                    return Err(denied());
                }
                if prefix.len() >= length {
                    return server_name(&prefix[..length]);
                }
            }
            let mut bytes = [0; 2048];
            let n = downstream.read(&mut bytes).await?;
            if n == 0 {
                return Err(denied());
            }
            prefix.extend_from_slice(&bytes[..n]);
            if prefix.len() > HEADER_BYTES {
                return Err(denied());
            }
        }
    })
    .await
    .map_err(|_| denied())??;
    let addresses = tokio::time::timeout(CONNECT, resolve(&host, 443, policy, refused))
        .await
        .map_err(|_| denied())??;
    let mut upstream = connect(&addresses, refused)
        .await
        .inspect_err(|problem| observe_refusal(problem, &host, policy, Service::Tls))?;
    policy.reached(&host, Service::Tls);
    upstream.write_all(&prefix).await?;
    tokio::io::copy_bidirectional(&mut downstream, &mut upstream).await?;
    Ok(())
}
fn server_name(bytes: &[u8]) -> io::Result<String> {
    fn take<'a>(bytes: &mut &'a [u8], n: usize) -> io::Result<&'a [u8]> {
        if bytes.len() < n {
            return Err(denied());
        }
        let (a, b) = bytes.split_at(n);
        *bytes = b;
        Ok(a)
    }
    fn u16(bytes: &mut &[u8]) -> io::Result<usize> {
        let value = take(bytes, 2)?;
        Ok(usize::from(u16::from_be_bytes([value[0], value[1]])))
    }
    if bytes.len() < 9 || bytes[0] != 22 || bytes[5] != 1 {
        return Err(denied());
    }
    let length = ((bytes[6] as usize) << 16) | ((bytes[7] as usize) << 8) | bytes[8] as usize;
    let mut hello = bytes.get(9..9 + length).ok_or_else(denied)?;
    take(&mut hello, 34)?;
    let session = take(&mut hello, 1)?[0] as usize;
    take(&mut hello, session)?;
    let ciphers = u16(&mut hello)?;
    take(&mut hello, ciphers)?;
    let compression = take(&mut hello, 1)?[0] as usize;
    take(&mut hello, compression)?;
    let extensions = u16(&mut hello)?;
    let mut extensions = take(&mut hello, extensions)?;
    let mut name = None;
    while !extensions.is_empty() {
        let kind = u16(&mut extensions)?;
        let length = u16(&mut extensions)?;
        let mut extension = take(&mut extensions, length)?;
        if kind == 0 {
            if name.is_some() {
                return Err(denied());
            }
            let length = u16(&mut extension)?;
            let mut names = take(&mut extension, length)?;
            while !names.is_empty() {
                let kind = take(&mut names, 1)?[0];
                let length = u16(&mut names)?;
                let value = take(&mut names, length)?;
                if kind == 0 {
                    if name.is_some() {
                        return Err(denied());
                    }
                    name = Some(
                        std::str::from_utf8(value)
                            .map_err(|_| denied())?
                            .to_ascii_lowercase(),
                    );
                }
            }
        }
    }
    let name = name.ok_or_else(denied)?;
    if name.is_empty()
        || name.split('.').any(|p| {
            p.is_empty()
                || p.starts_with('-')
                || p.ends_with('-')
                || !p
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
        })
    {
        return Err(denied());
    }
    Ok(name)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn deny_overrides_allow_and_wildcards_are_component_bounded() {
        let policy = Policy::Names(EgressPolicy {
            allow: vec!["*.example.com".into(), "example.org".into()],
            deny: vec!["private.example.com".into()],
        });
        assert!(allowed("www.example.com", &policy));
        assert!(!allowed("example.com", &policy));
        assert!(!allowed("otherexample.com", &policy));
        assert!(!allowed("private.example.com", &policy));
        assert!(allowed("example.org", &policy));
    }
    #[test]
    fn malformed_tls_is_refused_without_a_panic() {
        for length in 0..2048 {
            assert!(server_name(&vec![0; length]).is_err());
        }
    }
}

#[cfg(test)]
mod hello_tests {
    use super::*;
    #[test]
    fn reads_the_sni_of_a_real_rustls_client_hello() {
        crate::tls::install_outbound_provider();
        let config = rustls::ClientConfig::builder_with_provider(crate::tls::provider())
            .with_protocol_versions(&[&rustls::version::TLS13])
            .unwrap()
            .with_root_certificates(rustls::RootCertStore::empty())
            .with_no_client_auth();
        let mut client = rustls::ClientConnection::new(
            Arc::new(config),
            rustls::pki_types::ServerName::try_from("example.com").unwrap(),
        )
        .unwrap();
        let mut bytes = Vec::new();
        client.write_tls(&mut bytes).unwrap();
        assert_eq!(server_name(&bytes).unwrap(), "example.com");
        for at in 0..bytes.len() {
            assert!(server_name(&bytes[..at]).is_err());
        }
    }
    #[tokio::test]
    async fn raw_ip_policy_entries_cannot_bypass_hostname_enforcement() {
        let policy = Policy::Names(EgressPolicy {
            allow: vec!["127.0.0.1".into()],
            deny: vec![],
        });
        assert_eq!(
            resolve("127.0.0.1", 80, &policy.into(), &Refused::default())
                .await
                .unwrap_err()
                .kind(),
            io::ErrorKind::PermissionDenied
        );
    }
    #[tokio::test]
    async fn this_hosts_own_and_refused_upstreams_are_never_dialled() {
        // Public addresses outside documentation ranges, so only the rule under test decides.
        let (public, public6): (IpAddr, IpAddr) = (
            "93.184.215.14".parse().unwrap(),
            "2606:2800::1".parse().unwrap(),
        );
        // The kernel's answer for this host's own IPv4 addresses, loopback and the rest (an IPv6
        // one may still be tentative, which no route reaches yet).
        let at = |address: IpAddr| SocketAddr::new(address, 443);
        assert_eq!(
            route::lookup(at("127.0.0.1".parse().unwrap()), None)
                .await
                .unwrap(),
            Route::Local
        );
        for own in crate::bpf::host::addresses()
            .unwrap()
            .own
            .into_iter()
            .filter(IpAddr::is_ipv4)
        {
            assert_eq!(
                route::lookup(at(own), None).await.unwrap(),
                Route::Local,
                "{own} is this host's"
            );
        }
        assert!(!matches!(
            route::lookup(at(public), None).await,
            Ok(Route::Local)
        ));
        let none = Refused::default();
        let mapped = IpAddr::V6(std::net::Ipv4Addr::new(93, 184, 215, 14).to_ipv6_mapped());
        // A sandbox's own deny holds on its ports, for IPv4 and its mapped spelling alike.
        let refused = Refused::new(&[
            Destination {
                prefix: "93.184.215.0/24".parse().unwrap(),
                ports: Some((443, 443)),
            },
            Destination {
                prefix: "2606:2800::/32".parse().unwrap(),
                ports: None,
            },
        ]);
        assert!(refused.names(SocketAddr::new(public, 443)));
        assert!(refused.names(SocketAddr::new(mapped, 443)));
        assert!(!refused.names(SocketAddr::new(public, 80)));
        assert!(refused.names(SocketAddr::new(public6, 80)));
        assert!(!none.names(SocketAddr::new(public, 443)));
        for refused_upstream in [
            SocketAddr::new(public, 443),
            SocketAddr::new(mapped, 443),
            SocketAddr::new(public6, 80),
        ] {
            assert!(
                !permitted_address(refused_upstream, &refused),
                "{refused_upstream}"
            );
        }
        // Non-public addresses stay refused whatever else holds.
        assert!(!permitted_address(
            SocketAddr::new("10.0.0.1".parse().unwrap(), 443),
            &none
        ));
        assert!(!permitted_address(
            SocketAddr::new("127.0.0.1".parse().unwrap(), 443),
            &none
        ));
    }
    #[tokio::test]
    async fn only_reachable_public_answers_are_pinned() {
        let v4 = "93.184.215.14:80".parse().unwrap();
        let v6 = "[2606:2800::1]:80".parse().unwrap();
        let classified = async |peer, source: Option<SocketAddr>| {
            assert!(source.is_none());
            Ok(if peer == v4 {
                Route::Unicast
            } else {
                Route::Unreachable
            })
        };
        let none = Refused::default();
        assert_eq!(pin_routes([v6, v4], &none, classified).await.unwrap(), [v4]);
        assert!(pin_routes([v6], &none, classified).await.is_err());
        assert!(pin_routes([], &none, classified).await.is_err());
    }

    #[tokio::test]
    async fn a_local_or_unknown_answer_refuses_the_whole_name_before_the_dial() {
        let remote = "93.184.215.14:80".parse().unwrap();
        let second = "93.184.215.15:80".parse().unwrap();
        let none = Refused::default();
        for local in [true, false] {
            let classified = async |peer, _| {
                if peer == remote {
                    Ok(Route::Unicast)
                } else if local {
                    Ok(Route::Local)
                } else {
                    Err(io::Error::from_raw_os_error(libc::EPERM))
                }
            };
            pin_routes([remote, second], &none, classified)
                .await
                .map(|_| panic!("a forbidden or unknown route reached the dialer"))
                .unwrap_err();
        }
    }

    #[tokio::test]
    async fn only_a_unicast_route_for_the_connected_flow_can_forward() {
        let peer = "93.184.215.14:443".parse().unwrap();
        let source = "192.0.2.1:52000".parse().unwrap();
        for observed in [Route::Local, Route::Unreachable, Route::Unicast] {
            let classified = async |destination, from| {
                assert_eq!(destination, peer);
                assert_eq!(from, Some(source));
                Ok(observed)
            };
            assert_eq!(
                check_connected(peer, source, &Refused::default(), classified)
                    .await
                    .is_ok(),
                observed == Route::Unicast
            );
        }
    }
    #[tokio::test]
    async fn an_allowed_public_name_resolves_through_a_gateway_without_address_rules() {
        // Where this host resolves names at all, the gateway's own resolution admits one allowed.
        let Ok(found) = tokio::net::lookup_host(("example.com", 80)).await else {
            return;
        };
        if found.count() == 0 {
            return;
        }
        let policy = Policy::Names(EgressPolicy {
            allow: vec!["example.com".into()],
            deny: vec![],
        });
        let resolved = resolve("example.com", 80, &policy.into(), &Refused::default()).await;
        assert!(resolved.is_ok_and(|addresses| !addresses.is_empty()));
    }
    #[tokio::test]
    async fn the_resolver_classifies_loopback_routes_as_local() {
        // Some hosts provision loopback as a /32. Exercise the live lookup only where the
        // local /8 exists. The typed route-reply fixture runs on either layout.
        let trie = std::fs::read_to_string("/proc/net/fib_trie").unwrap();
        let prefix = std::net::Ipv4Addr::new(127, 0, 0, 0);
        if !crate::infer::routes(&trie).any(|entry| entry == (prefix, 8, "host LOCAL")) {
            return;
        }
        let loopback: SocketAddr = "127.0.0.2:80".parse().unwrap();
        assert_eq!(
            route::lookup(loopback, None).await.unwrap(),
            Route::Local,
            "the loopback route must be classified as local"
        );
    }

    #[tokio::test]
    async fn a_connection_to_this_host_is_seen_as_one() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let stream = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        assert!(
            check_connected(
                stream.peer_addr().unwrap(),
                stream.local_addr().unwrap(),
                &Refused::default(),
                route::lookup
            )
            .await
            .is_err()
        );
    }

    #[tokio::test]
    async fn http_writes_nothing_when_a_pinned_destination_has_become_local() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let address = listener.local_addr().unwrap();
        // Feed the immutable address list after resolution, as when its route became local
        // between that preflight and the connection. The actual HTTP path must write nothing.
        let request = Request::builder()
            .method(hyper::Method::POST)
            .uri("http://allowed.example/upload")
            .header(hyper::header::HOST, "allowed.example")
            .body(Body::from("fixture body must never leave"))
            .unwrap();
        let refused = exchange_http(request, &[address], &Refused::default(), || {
            panic!("unverified connection")
        })
        .await
        .unwrap_err();
        assert_eq!(refused.kind(), io::ErrorKind::PermissionDenied);
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut bytes = Vec::new();
        tokio::time::timeout(CONNECT, stream.read_to_end(&mut bytes))
            .await
            .unwrap()
            .unwrap();
        assert!(
            bytes.is_empty(),
            "neither HTTP headers nor body reached the host service"
        );
    }
}
