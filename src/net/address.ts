import { isIP } from "node:net";

/** Parses an IPv4 or IPv6 literal into bytes, or null when it isn't one (zone ids are refused). */
export function parseIp(address: string): Uint8Array | null {
  const kind = isIP(address);
  if (kind === 4) return Uint8Array.from(address.split(".").map(Number));
  if (kind !== 6 || address.includes("%")) return null;
  let text = address.toLowerCase();
  const tail = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (tail) {
    const v4 = tail[2]!.split(".").map(Number);
    text = `${tail[1]}${((v4[0]! << 8) | v4[1]!).toString(16)}:${((v4[2]! << 8) | v4[3]!).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 1) return null;
  const groups = [...head, ...(halves.length === 2 ? Array<string>(missing).fill("0") : []), ...rest];
  const out = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    const g = Number.parseInt(groups[i]!, 16);
    if (!Number.isInteger(g) || g < 0 || g > 0xffff) return null;
    out[i * 2] = g >> 8;
    out[i * 2 + 1] = g & 255;
  }
  return out;
}

function prefix(bytes: Uint8Array, base: Uint8Array, bits: number): boolean {
  for (let i = 0; i < bits; i += 1) {
    const b = 7 - (i % 8);
    if (((bytes[i >> 3]! >> b) & 1) !== ((base[i >> 3]! >> b) & 1)) return false;
  }
  return true;
}

const v4Blocked: readonly [string, number][] = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["192.88.99.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4], ["255.255.255.255", 32],
];
/** Inside 2000::/3 (the only IPv6 space that is public), these stay refused. */
const v6Blocked: readonly [string, number][] = [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20], ["fd00:ec2::254", 128],
];

function blockedV4(b: Uint8Array): boolean {
  return v4Blocked.some(([base, bits]) => prefix(b, parseIp(base)!, bits));
}

/** True when an address must never be connected to. Anything that isn't a clean IP literal counts as blocked. */
export function isBlockedAddress(address: string): boolean {
  const bytes = parseIp(address);
  if (!bytes) return true;
  if (bytes.length === 4) return blockedV4(bytes);
  // ::ffff:0:0/96 (mapped) is judged by the IPv4 address inside.
  if (prefix(bytes, parseIp("::ffff:0:0")!, 96)) return blockedV4(bytes.slice(12));
  // Everything else must be in 2000::/3 and outside the refused ranges: ::, ::1, ::127.0.0.1,
  // 64:ff9b::/96, 64:ff9b:1::/48, 100::/64, fc00::/7, fe80::/10, ff00::/8 and the rest are not.
  if (!prefix(bytes, parseIp("2000::")!, 3)) return true;
  return v6Blocked.some(([base, bits]) => prefix(bytes, parseIp(base)!, bits));
}

export function isLoopback(address: string): boolean {
  const bytes = parseIp(address);
  if (!bytes) return false;
  if (bytes.length === 4) return bytes[0] === 127;
  if (prefix(bytes, parseIp("::ffff:0:0")!, 96)) return bytes[12] === 127;
  return prefix(bytes, parseIp("::1")!, 128);
}
