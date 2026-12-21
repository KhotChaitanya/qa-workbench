// Host rules of the production guard (C-09c, design §3.3). Pure functions, used inside the guard worker.
//
// Host matching
// - Every host (request target and rule entry) is canonicalised with the WHATWG URL host parser:
//   lower case, IDNA (punycode), percent-decoding, and IPv4 shorthand ("127.1", "0x7f.0.0.1",
//   "2130706433") turned into dotted form; IPv6 compressed. One trailing dot is dropped.
//   Anything the parser refuses is denied.
// - An entry matches exactly, or, when written "*.example.com", matches any name ending in
//   ".example.com" (not "example.com" itself, never "evil-example.com").
// - IP-literal hosts are denied unless the same address is listed exactly (wildcards never match IPs).
// - Deny always wins; a host matching no allow entry is denied.
//
// Upstream addresses (checked after DNS, on the address the guard then connects to, so a second
// lookup cannot rebind it):
// - loopback, unspecified, multicast and reserved addresses: refused unless that address is listed;
// - private, carrier-grade NAT and link-local addresses: refused unless that address is listed, or the
//   host was allowed by an exact (non-wildcard) entry: a staging server on the office network is named
//   on purpose, while a wildcard must not reach internal machines.
// IPv4-mapped and NAT64 IPv6 addresses are judged by the IPv4 address inside them.
import net from 'node:net';

export type AddressClass = 'public' | 'loopback' | 'unspecified' | 'private' | 'link-local' | 'multicast' | 'reserved';

/** Canonical host, or null when it is not a valid host. */
export function normalizeHost(raw: string): string | null {
  let h = raw.trim();
  if (!h || h.length > 300) return null;
  if (h.startsWith('[') !== h.endsWith(']')) return null;
  if (!h.startsWith('[') && h.includes(':')) h = `[${h}]`; // bare IPv6
  let hostname: string;
  try {
    const u = new URL(`http://${h}/`);
    if (u.port || u.username || u.password || u.pathname !== '/') return null;
    hostname = u.hostname;
  } catch {
    return null;
  }
  if (hostname.startsWith('[')) return hostname.slice(1, -1);
  if (hostname.endsWith('.')) hostname = hostname.slice(0, -1);
  if (!hostname || net.isIP(hostname)) return hostname || null;
  // DNS names: no empty labels, 1-63 characters each, no leading or trailing hyphen.
  if (hostname.length > 253) return null;
  for (const label of hostname.split('.')) if (!/^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/.test(label)) return null;
  return hostname;
}

interface Entry {
  host: string;
  wildcard: boolean;
}

/** Canonical rule entry; invalid entries are dropped (they can never match). */
export function parseEntry(raw: string): Entry | null {
  const wildcard = raw.trim().startsWith('*.');
  const host = normalizeHost(wildcard ? raw.trim().slice(2) : raw);
  if (!host) return null;
  if (wildcard && net.isIP(host)) return null; // "*.10.0.0.1" means nothing
  return { host, wildcard };
}

function matches(host: string, e: Entry): boolean {
  if (!e.wildcard) return host === e.host;
  return !net.isIP(host) && host.endsWith(`.${e.host}`);
}

export interface Rules {
  allow: string[];
  deny: string[];
}

export interface HostVerdict {
  allow: boolean;
  reason?: string;
  /** The allow entry was exact (not a wildcard). */
  exact?: boolean;
}

/** Decide a canonical host against the rules. */
export function decideHost(host: string, rules: Rules): HostVerdict {
  const canon = normalizeHost(host);
  if (!canon) return { allow: false, reason: 'invalid host' };
  const deny = rules.deny.map(parseEntry).filter((e): e is Entry => e !== null);
  if (deny.some((e) => matches(canon, e))) return { allow: false, reason: 'denied' };
  const allow = rules.allow.map(parseEntry).filter((e): e is Entry => e !== null);
  if (net.isIP(canon)) {
    return allow.some((e) => !e.wildcard && e.host === canon) ? { allow: true, exact: true } : { allow: false, reason: 'IP address not listed' };
  }
  if (allow.some((e) => !e.wildcard && e.host === canon)) return { allow: true, exact: true };
  if (allow.some((e) => matches(canon, e))) return { allow: true, exact: false };
  return { allow: false, reason: 'not allowed' };
}

function v4ToInt(a: string): number {
  return a.split('.').reduce((n, x) => n * 256 + Number(x), 0);
}

function inV4(ip: number, base: string, bits: number): boolean {
  const size = 2 ** (32 - bits);
  return Math.floor(ip / size) === Math.floor(v4ToInt(base) / size);
}

function classifyV4(a: string): AddressClass {
  const ip = v4ToInt(a);
  if (inV4(ip, '0.0.0.0', 8)) return 'unspecified';
  if (inV4(ip, '127.0.0.0', 8)) return 'loopback';
  if (inV4(ip, '10.0.0.0', 8) || inV4(ip, '172.16.0.0', 12) || inV4(ip, '192.168.0.0', 16) || inV4(ip, '100.64.0.0', 10)) return 'private';
  if (inV4(ip, '169.254.0.0', 16)) return 'link-local';
  if (inV4(ip, '224.0.0.0', 4)) return 'multicast';
  if (inV4(ip, '240.0.0.0', 4) || inV4(ip, '192.0.0.0', 24) || inV4(ip, '198.18.0.0', 15)) return 'reserved';
  return 'public';
}

/** Expand an IPv6 address to 8 groups of numbers; null if it is not one. */
function v6Groups(a: string): number[] | null {
  if (net.isIPv6(a) === false) return null;
  let s = a.toLowerCase();
  const pct = s.indexOf('%');
  if (pct >= 0) s = s.slice(0, pct);
  // Trailing dotted IPv4 ("::ffff:1.2.3.4") -> two groups.
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (v4) {
    const n = v4ToInt(v4[1]!);
    s = `${s.slice(0, -v4[1]!.length)}${Math.floor(n / 65536).toString(16)}:${(n % 65536).toString(16)}`;
  }
  const [head, tail] = s.includes('::') ? s.split('::') : [s, undefined];
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const fill = tail === undefined ? [] : new Array<string>(8 - h.length - t.length).fill('0');
  const all = [...h, ...fill, ...t];
  return all.length === 8 ? all.map((g) => parseInt(g, 16)) : null;
}

export function classifyAddress(address: string): AddressClass {
  if (net.isIPv4(address)) return classifyV4(address);
  const g = v6Groups(address);
  if (!g) return 'reserved';
  const v4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0, x = 0, y = 0] = g;
  // IPv4-mapped ::ffff:a.b.c.d and NAT64 64:ff9b::a.b.c.d carry an IPv4 address.
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0xffff) return classifyV4(v4(x, y));
  if (a === 0x64 && b === 0xff9b && c === 0 && d === 0 && e === 0 && f === 0) return classifyV4(v4(x, y));
  if (g.every((n) => n === 0)) return 'unspecified';
  if (g.slice(0, 7).every((n) => n === 0) && y === 1) return 'loopback';
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0) return 'reserved'; // IPv4-compatible (deprecated)
  if ((a & 0xfe00) === 0xfc00) return 'private';
  if ((a & 0xffc0) === 0xfe80) return 'link-local';
  if ((a & 0xff00) === 0xff00) return 'multicast';
  return 'public';
}

/** Refuse a resolved upstream address; returns the reason, or null to connect. */
export function checkUpstream(address: string, host: string, rules: Rules): string | null {
  const cls = classifyAddress(address);
  if (cls === 'public') return null;
  const canon = normalizeHost(address);
  const listed = rules.allow.some((r) => {
    const e = parseEntry(r);
    return e !== null && !e.wildcard && e.host === canon;
  });
  if (listed) return null;
  if ((cls === 'private' || cls === 'link-local') && decideHost(host, rules).exact) return null;
  return `${cls} address ${address} refused`;
}
