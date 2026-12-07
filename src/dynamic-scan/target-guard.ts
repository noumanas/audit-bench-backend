import { isIP } from 'net';
import { promises as dns } from 'dns';

/**
 * Keeps an autonomous scan pointed only at a target the customer has proven
 * they control, and never at anything internal. Two jobs:
 *
 *  1. `pinTarget` resolves the verified hostname once, refuses it if it (or
 *     any of its addresses) points at a private/loopback/link-local/metadata
 *     range, and pins the public IP for the whole scan. Pinning plus the
 *     container's `--add-host` (see the Nuclei tool) is what stops DNS
 *     rebinding: the name can't be re-pointed at an internal host mid-scan.
 *  2. `assertUrlInScope` checks every URL a tool is about to hit: same host,
 *     http(s) only, and within the allowed path prefixes.
 *
 * The model never supplies a host — scope comes from here, injected into the
 * tools — so a prompt-injected "scan another host" has nothing to act on.
 */

export interface VerifiedTarget {
  /** A hostname the customer has verified they own, e.g. "staging.acme.io". */
  hostname: string;
  /** Allowed path prefixes. Empty or absent means the whole host ("/"). */
  allowlistPaths?: string[];
}

export interface PinnedTarget {
  hostname: string;
  /** The public IP the hostname resolved to, pinned for the run. */
  ip: string;
  baseUrl: string;
  allowlistPaths: string[];
}

export class TargetScopeError extends Error {}

/** Resolves a hostname to IP strings. Injectable so tests need no network. */
export type Resolver = (hostname: string) => Promise<string[]>;

const defaultResolver: Resolver = async (hostname) => {
  const records = await dns.lookup(hostname, { all: true });
  return records.map((r) => r.address);
};

/** Parse a dotted IPv4 string to its 32-bit number, or null. */
function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    n = n * 256 + octet;
  }
  return n >>> 0;
}

function ipv4Disallowed(ip: string): boolean {
  const n = ipv4ToInt(ip);
  if (n === null) return true; // unparseable: refuse rather than risk it
  const inRange = (base: string, bits: number) => {
    const b = ipv4ToInt(base)!;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (n & mask) === (b & mask);
  };
  return (
    inRange('0.0.0.0', 8) || // "this network"
    inRange('10.0.0.0', 8) || // private
    inRange('100.64.0.0', 10) || // carrier-grade NAT
    inRange('127.0.0.0', 8) || // loopback
    inRange('169.254.0.0', 16) || // link-local + cloud metadata (169.254.169.254)
    inRange('172.16.0.0', 12) || // private
    inRange('192.0.0.0', 24) || // IETF protocol assignments
    inRange('192.168.0.0', 16) || // private
    inRange('198.18.0.0', 15) || // benchmarking
    inRange('224.0.0.0', 4) || // multicast
    inRange('240.0.0.0', 4) // reserved + broadcast
  );
}

/**
 * Expand an IPv6 string to its 16 bytes, so the checks below judge the address
 * itself, not its spelling. Handles `::` compression and an embedded dotted
 * IPv4 tail; returns null for anything malformed (refused by the caller). This
 * is what stops hex-form IPv4-mapped addresses (e.g. ::ffff:7f00:1 for
 * 127.0.0.1) from slipping past the string-shape check they used to.
 */
export function ipv6ToBytes(ip: string): number[] | null {
  let s = ip.toLowerCase().split('%')[0];
  // Fold an embedded dotted IPv4 (::ffff:127.0.0.1) into two hextets.
  const v4 = /(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (v4) {
    const n = ipv4ToInt(v4[2]);
    if (n === null) return null;
    s = `${v4[1]}${((n >>> 16) & 0xffff).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  if (!s.includes(':')) return null;
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const groups = (part: string) => (part ? part.split(':') : []);
  const head = groups(halves[0]);
  const tail = halves.length === 2 ? groups(halves[1]) : null;
  const all = tail === null ? head : [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail];
  if (all.length !== 8) return null;
  const bytes: number[] = [];
  for (const g of all) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    const v = parseInt(g, 16);
    bytes.push((v >> 8) & 255, v & 255);
  }
  return bytes;
}

function ipv6Disallowed(ip: string): boolean {
  const b = ipv6ToBytes(ip);
  if (!b) return true; // unparseable: refuse rather than risk it
  const first10Zero = b.slice(0, 10).every((x) => x === 0);
  // ::ffff:0:0/96 IPv4-mapped — judge by the embedded IPv4.
  if (first10Zero && b[10] === 0xff && b[11] === 0xff) return ipv4Disallowed(b.slice(12).join('.'));
  // ::/96 — unspecified, loopback (::1) and (deprecated) IPv4-compatible.
  if (first10Zero && b[10] === 0 && b[11] === 0) {
    const v4 = b.slice(12);
    if (v4.every((x) => x === 0)) return true; // ::
    if (v4[0] === 0 && v4[1] === 0 && v4[2] === 0 && v4[3] === 1) return true; // ::1
    return ipv4Disallowed(v4.join('.'));
  }
  const first = (b[0] << 8) | b[1];
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

/** True for any address a staging scan must never touch. */
export function isDisallowedIp(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return ipv4Disallowed(ip);
  if (kind === 6) return ipv6Disallowed(ip);
  return true; // not an IP at all: refuse
}

export function normalizeHostname(hostname: string): string {
  const trimmed = hostname.trim().toLowerCase();
  if (!trimmed) throw new TargetScopeError('Target hostname is empty');
  if (trimmed.includes('/') || trimmed.includes(':') || trimmed.includes(' ')) {
    throw new TargetScopeError(`Target must be a bare hostname, not "${hostname}"`);
  }
  if (isIP(trimmed)) {
    throw new TargetScopeError('Target must be a verified hostname, not a raw IP address');
  }
  return trimmed;
}

function normalizePaths(paths: string[] | undefined): string[] {
  if (!paths || paths.length === 0) return ['/'];
  return paths.map((p) => (p.startsWith('/') ? p : `/${p}`));
}

/**
 * Resolves and vets the target, pinning its public IP for the whole scan.
 * Throws TargetScopeError if the host is malformed, doesn't resolve, or any
 * resolved address is private/loopback/link-local/metadata (refusing if
 * *any* address is internal, so a split-horizon or rebinding setup can't
 * slip one through).
 */
export async function pinTarget(target: VerifiedTarget, resolver: Resolver = defaultResolver): Promise<PinnedTarget> {
  const hostname = normalizeHostname(target.hostname);

  let addresses: string[];
  try {
    addresses = await resolver(hostname);
  } catch (err) {
    throw new TargetScopeError(`Could not resolve ${hostname}: ${(err as Error).message}`);
  }
  if (addresses.length === 0) throw new TargetScopeError(`${hostname} did not resolve to any address`);

  const publicAddresses = addresses.filter((ip) => !isDisallowedIp(ip));
  if (publicAddresses.length !== addresses.length) {
    throw new TargetScopeError(
      `${hostname} resolves to a private, loopback or metadata address — refusing to scan an internal target`,
    );
  }

  return {
    hostname,
    ip: publicAddresses[0],
    baseUrl: `https://${hostname}`,
    allowlistPaths: normalizePaths(target.allowlistPaths),
  };
}

/** Throws unless `url` is http(s), on the pinned host, and within an allowed path prefix. */
export function assertUrlInScope(target: PinnedTarget, url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new TargetScopeError(`Not a valid URL: ${url}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TargetScopeError(`Only http/https may be scanned, not ${parsed.protocol}`);
  }
  if (parsed.hostname.toLowerCase() !== target.hostname) {
    throw new TargetScopeError(`${parsed.hostname} is outside the verified target ${target.hostname}`);
  }
  const path = parsed.pathname || '/';
  const allowed = target.allowlistPaths.some((prefix) => path === prefix || path.startsWith(prefix));
  if (!allowed) {
    throw new TargetScopeError(`${path} is outside the allowed paths for ${target.hostname}`);
  }
}
