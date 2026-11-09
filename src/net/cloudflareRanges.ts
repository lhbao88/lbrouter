import { BlockList } from "node:net";

/**
 * Cloudflare's published edge ranges, so an IP can be recognised as a Cloudflare
 * address rather than a user's own.
 *
 * Two different things put a Cloudflare IP in front of a request, and both
 * matter here:
 *
 *  - **Cloudflare proxy** ("orange cloud"): Cloudflare's edge connects to the
 *    origin, so the socket peer (or the nearest `X-Forwarded-For` hop) is a
 *    Cloudflare IP, and the real client is in `CF-Connecting-IP`.
 *  - **The user on Cloudflare WARP / a Cloudflare Worker they run**: nothing of
 *    ours proxies anything, but the user's packets leave through Cloudflare, so
 *    the address we see *is* a Cloudflare IP — and WARP rotates it every few
 *    minutes.
 *
 * Either way, a Cloudflare IP is not a stable identity for a person, so the
 * Usage tab should say so instead of treating it like a home connection. The
 * list is Cloudflare's official `ips-v4`/`ips-v6` (they publish it for exactly
 * this kind of allow-list check); it changes rarely, and a stale entry can only
 * under-label an IP, never mislabel a non-Cloudflare one.
 */
const CLOUDFLARE_V4 = [
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
];

const CLOUDFLARE_V6 = [
  "2400:cb00::/32",
  "2606:4700::/32",
  "2803:f800::/32",
  "2405:b500::/32",
  "2405:8100::/32",
  "2a06:98c0::/29",
  "2c0f:f248::/32",
];

const ranges = new BlockList();
for (const cidr of CLOUDFLARE_V4) {
  const [net, prefix] = cidr.split("/");
  ranges.addSubnet(net, Number(prefix), "ipv4");
}
for (const cidr of CLOUDFLARE_V6) {
  const [net, prefix] = cidr.split("/");
  ranges.addSubnet(net, Number(prefix), "ipv6");
}

/**
 * Whether `ip` is a Cloudflare address. Tolerates a port suffix (`1.2.3.4:443`),
 * an IPv4-mapped IPv6 form (`::ffff:1.2.3.4`), and anything unparseable (null,
 * empty, a hostname) — all of which simply read as "not Cloudflare".
 */
export function isCloudflareIp(ip: string | null | undefined): boolean {
  if (!ip) return false;
  let value = ip.trim();
  // A trusted proxy may hand us `host:port`, or a bare IPv6 in brackets.
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(value);
  if (bracketed) value = bracketed[1];
  else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(value)) value = value.replace(/:\d+$/, "");
  // Node's BlockList only understands `::ffff:a.b.c.d` for a mapped address.
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(value);
  if (mapped) value = mapped[1];

  const family = value.includes(":") ? "ipv6" : "ipv4";
  try {
    return ranges.check(value, family as "ipv4" | "ipv6");
  } catch {
    return false;
  }
}

/** A bare IP with no port/brackets, or null when the input is not one. */
export function normaliseIp(ip: string | null | undefined): string | null {
  if (!ip) return null;
  let value = ip.trim();
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(value);
  if (bracketed) value = bracketed[1];
  else if (isIPv4(value.replace(/:\d+$/, "")) && /:\d+$/.test(value)) value = value.replace(/:\d+$/, "");
  // Unwrap Node's IPv4-mapped IPv6 form to the plain IPv4 the UI expects.
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(value);
  if (mapped) value = mapped[1];
  if (isIPv4(value) || isIPv6(value)) return value;
  return null;
}

function isIPv4(value: string): boolean {
  const parts = value.split(".");
  return parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

function isIPv6(value: string): boolean {
  if (!value.includes(":") || !/^[0-9a-f:.]+$/i.test(value)) return false;
  return value.split("::").length <= 2;
}