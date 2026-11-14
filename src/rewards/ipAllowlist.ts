/**
 * Match a callback's source address against a network's published list.
 *
 * Offerwall networks ask publishers to accept postbacks only from their own
 * servers — CPX says so in its dashboard, and publishes the addresses to use.
 * This is a second lock beside the signed hash: the hash proves the caller holds
 * the secret, the address proves the call came from the network rather than from
 * a replayed URL. Neither replaces the other, and both fail closed.
 *
 * `node:net`'s BlockList does the CIDR arithmetic, the same tool the Cloudflare
 * ranges use — no dependency, and it handles the IPv6 /64 CPX publishes as a
 * single address, which a literal string comparison would miss.
 */
import { BlockList } from "node:net";

export interface IpMatcher {
  /** True when `ip` is one of the listed addresses or inside one of the ranges. */
  check(ip: string | null | undefined): boolean;
}

/** Build a matcher from a list of bare IPv4/IPv6 addresses or CIDR ranges. */
export function buildIpMatcher(ranges: string[]): IpMatcher {
  const list = new BlockList();
  let hasV4 = false;
  let hasV6 = false;
  for (const entry of ranges) {
    const [net, prefix] = entry.trim().split("/");
    const isV6 = net.includes(":");
    const bits = prefix === undefined ? (isV6 ? 128 : 32) : Number(prefix);
    if (!Number.isInteger(bits)) continue;
    try {
      list.addSubnet(net, bits, isV6 ? "ipv6" : "ipv4");
      if (isV6) hasV6 = true;
      else hasV4 = true;
    } catch {
      // A malformed entry would otherwise take the whole matcher down; skip it
      // and let the remaining ranges do the work.
    }
  }

  return {
    check(ip) {
      if (!ip) return false;
      let value = ip.trim();
      // A trusted proxy may hand us `host:port` or a bracketed IPv6.
      const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(value);
      if (bracketed) value = bracketed[1];
      else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(value)) value = value.replace(/:\d+$/, "");
      // Node reports a dual-stack peer as `::ffff:a.b.c.d`; the list holds plain
      // IPv4, so unwrap before comparing.
      const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(value);
      if (mapped) value = mapped[1];
      const family = value.includes(":") ? "ipv6" : "ipv4";
      if (family === "ipv4" && !hasV4) return false;
      if (family === "ipv6" && !hasV6) return false;
      try {
        return list.check(value, family);
      } catch {
        return false;
      }
    },
  };
}
