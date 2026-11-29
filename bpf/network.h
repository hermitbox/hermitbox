// SPDX-License-Identifier: GPL-2.0-only OR BSD-2-Clause
/*
 * The maps a process sandbox's cgroup programs share with hermitboxd
 * (src/bpf/object.rs mirrors each struct). hermitboxd decides everything a rule
 * says; the programs only look it up and apply it.
 */
#ifndef HERMITBOX_NETWORK_H
#define HERMITBOX_NETWORK_H

#include <linux/types.h>

/* Port ranges one prefix carries, its own and every wider prefix's, first match
 * wins. */
#define HERMITBOX_PORT_ENTRIES 24
#define HERMITBOX_RULES 1024

/* What a destination gets. */
enum hermitbox_verdict {
    HERMITBOX_DENY = 0,
    HERMITBOX_ALLOW = 1,
    /* A host address: allowed only to a socket this sandbox's map knows. */
    HERMITBOX_OWNED = 2,
    /* Rewritten to this sandbox's gateway of that kind, allowed only if
     * hermitboxd's listener is there.
     */
    HERMITBOX_GATEWAY_HTTP = 3,
    HERMITBOX_GATEWAY_TLS = 4,
    HERMITBOX_GATEWAY_DNS = 5,
    /* An explicitly configured resolver, on its DNS port and protocol only. */
    HERMITBOX_RESOLVER = 6,
};

#define HERMITBOX_TCP 1
#define HERMITBOX_UDP 2

/* The loopback device's index in every network namespace: LOOPBACK_IFINDEX,
 * include/net/flow.h. */
#define HERMITBOX_LOOPBACK 1

/* Our bounded walk covers ordinary Hop-by-Hop, Routing and Destination option
 * chains. */
#define HERMITBOX_IPV6_OPTIONS 8
/* RFC 8200 section 4: these extension headers count 8-octet units after their
 * first unit. */
#define HERMITBOX_IPV6_OPTION_BYTES 8

struct hermitbox_ports {
    __u16 low;
    __u16 high;
    __u8 protocols;
    __u8 verdict;
    __u16 reserved;
};

struct hermitbox_rule {
    __u8 fallback;
    __u8 count;
    __u8 reserved[6];
    struct hermitbox_ports ports[HERMITBOX_PORT_ENTRIES];
};

/* An IPv6 prefix; IPv4 is written as ::ffff:a.b.c.d. */
struct hermitbox_key {
    __u32 prefixlen;
    __u8 address[16];
};

/*
 * The ports hermitboxd published for a sandbox, the only ones reached from off
 * this host: a request's own (MAX_PORTS, 8), its agent's and its spares
 * (hermitbox_agent's MAX_SPARE_PORTS, 32); src/bpf/object.rs holds this to
 * both.
 */
#define HERMITBOX_PUBLISHED_PORTS 41

/*
 * The gateway's IPv4 address and ports, in network order, the published ports,
 * in host order, and whether the sandbox runs as a UID no other owner runs as.
 */
struct hermitbox_config {
    __u32 gateway;
    __u16 http;
    __u16 tls;
    __u16 dns;
    __u16 published_count;
    __u16 published[HERMITBOX_PUBLISHED_PORTS];
    /* A reuse-port group holds sockets of one UID: with this set, a group
     * holding one of the sandbox's listeners holds only the sandbox's own
     * sockets. */
    __u8 own_uid;
    __u8 reserved;
};

enum hermitbox_role {
    HERMITBOX_ROLE_NONE = 0,
    /* Created inside the sandbox's cgroup. */
    HERMITBOX_ROLE_SANDBOX = 1,
    /* A listener hermitboxd serves for this sandbox. */
    HERMITBOX_ROLE_GATEWAY = 2,
};

struct hermitbox_socket {
    /* Ownership lives separately in the cloneable owners map. */
    __u8 reserved_role;
    __u8 redirected;
    /* The destination a DNS datagram was redirected from, in network order. */
    __u16 port;
    __u32 address[4];
    /* A TCP socket whose last connect dialled a destination off this host: what
     * arrives on it from off the host is its answer. */
    __u8 dialled;
    /* A TCP socket that connected rather than was accepted: the packet hook
     * checks where its SYN goes. */
    __u8 initiated;
    __u8 reserved[2];
};

/* The datagram peers a sandbox's UDP sockets were allowed to send to, the most
 * recent kept. */
#define HERMITBOX_PEERS 4096

/*
 * One UDP socket's peer: the socket's cookie, and the peer's address (IPv4 as
 * ::ffff:a.b.c.d) and port, both in network order. What arrives from off this
 * host for a UDP socket must come from one of its own.
 */
struct hermitbox_peer {
    __u64 cookie;
    __u32 address[4];
    __u16 port;
    __u8 reserved[6];
};

enum hermitbox_counter_index {
    HERMITBOX_INGRESS = 0,
    HERMITBOX_EGRESS = 1,
    HERMITBOX_REFUSED_ADDRESSES = 2,
    HERMITBOX_REFUSED_SOCKETS = 3,
    HERMITBOX_REFUSED_INGRESS = 4,
    HERMITBOX_COUNTERS = 5,
};

struct hermitbox_counter {
    __u64 packets;
    __u64 bytes;
};

#endif
