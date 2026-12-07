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

function ipv6Disallowed(ip: string): boolean {
  const lower = ip.toLowerCase().split('%')[0]; // drop any zone id
  if (lower === '::1' || lower === '::') return true; // loopback / unspecified
  // IPv4-mapped (::ffff:a.b.c.d) — judge by the embedded IPv4.
  const mapped = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(lower);
  if (mapped) return ipv4Disallowed(mapped[1]);
  const firstHextet = parseInt(lower.split(':')[0] || '0', 16);
  if (Number.isNaN(firstHextet)) return true;
  if ((firstHextet & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  if ((firstHextet & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((firstHextet & 0xff00) === 0xff00) return true; // ff00::/8 multicast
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
