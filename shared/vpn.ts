// Hub URL and source-IP validation. HTTP is limited to loopback development;
// all network-accessible origins must use HTTPS.
import { isIP } from 'node:net';

export type AddressRange = {
  family: 4 | 6;
  bytes: Uint8Array;
  prefix: number;
};

function addressBytes(value: string): { family: 4 | 6; bytes: Uint8Array } | null {
  let ip = value.trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (isIP(ip) === 4) {
    const parts = ip.split('.').map(Number);
    return { family: 4, bytes: Uint8Array.from(parts) };
  }
  if (isIP(ip) !== 6) return null;
  // Normalize dotted IPv4 tails before expanding IPv6 words.
  if (ip.includes('.')) {
    const colon = ip.lastIndexOf(':');
    if (colon < 0 || isIP(ip.slice(colon + 1)) !== 4) return null;
    const octets = ip.slice(colon + 1).split('.').map(Number);
    ip = `${ip.slice(0, colon)}:${((octets[0]! << 8) | octets[1]!).toString(16)}:${((octets[2]! << 8) | octets[3]!).toString(16)}`;
  }
  const [left, right, ...extra] = ip.split('::');
  if (extra.length) return null;
  const parseHalf = (half: string): number[] => half ? half.split(':').map((part) => {
    if (!/^[0-9a-f]{1,4}$/.test(part)) throw new Error('Invalid IPv6 address.');
    return Number.parseInt(part, 16);
  }) : [];
  try {
    const leftWords = parseHalf(left ?? '');
    const rightWords = parseHalf(right ?? '');
    const words = ip.includes('::')
      ? [...leftWords, ...Array(8 - leftWords.length - rightWords.length).fill(0), ...rightWords]
      : [...leftWords];
    if (words.length !== 8) return null;
    const bytes = new Uint8Array(16);
    words.forEach((word, index) => {
      bytes[index * 2] = word >> 8;
      bytes[index * 2 + 1] = word & 0xff;
    });
    if (bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 255 && bytes[11] === 255) {
      return { family: 4, bytes: bytes.slice(12) };
    }
    return { family: 6, bytes };
  } catch {
    return null;
  }
}

export function isPrivateAddress(address: string): boolean {
  const parsed = addressBytes(address);
  if (!parsed) return false;
  if (parsed.family === 4) {
    const [a, b] = parsed.bytes;
    return a === 127 || a === 10 || (a === 172 && b! >= 16 && b! <= 31)
      || (a === 192 && b === 168) || (a === 100 && b! >= 64 && b! <= 127);
  }
  const first = parsed.bytes[0]!;
  const loopback = parsed.bytes.slice(0, 15).every((byte) => byte === 0) && parsed.bytes[15] === 1;
  return loopback || first === 0xfc || first === 0xfd;
}

export function isLoopbackAddress(address: string): boolean {
  const parsed = addressBytes(address);
  if (!parsed) return address.trim().toLowerCase() === 'localhost';
  if (parsed.family === 4) return parsed.bytes[0] === 127;
  return parsed.bytes.slice(0, 15).every((byte) => byte === 0) && parsed.bytes[15] === 1;
}

export function hubUrl(value: string): URL {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol)
    || (url.protocol === 'http:' && !isLoopbackAddress(url.hostname))
    || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('A public Hub URL must use HTTPS; the URL must be an origin without credentials, query, or path.');
  }
  return url;
}

// Backward-compatible name for callers in older local builds.
export const vpnUrl = hubUrl;

export function parseAddressRanges(value: string): AddressRange[] {
  const ranges: AddressRange[] = [];
  for (const raw of value.split(',').map((item) => item.trim()).filter(Boolean)) {
    const [address, prefixText, ...extra] = raw.split('/');
    if (extra.length || !address) throw new Error(`Invalid HUB_ALLOWED_CIDRS entry: ${raw}`);
    const parsed = addressBytes(address);
    if (!parsed) throw new Error(`Invalid HUB_ALLOWED_CIDRS address: ${raw}`);
    const originalAddress = address.trim().replace(/^\[|\]$/g, '').toLowerCase();
    const mappedIpv4 = isIP(originalAddress) === 6 && parsed.family === 4;
    if (prefixText !== undefined && !/^\d+$/.test(prefixText)) {
      throw new Error(`Invalid HUB_ALLOWED_CIDRS prefix: ${raw}`);
    }
    const inputPrefix = prefixText === undefined
      ? mappedIpv4 ? 128 : parsed.family === 4 ? 32 : 128
      : Number(prefixText);
    if (mappedIpv4 && prefixText !== undefined && inputPrefix < 96) {
      throw new Error(`Invalid HUB_ALLOWED_CIDRS prefix for an IPv4-mapped IPv6 address: ${raw}`);
    }
    const prefix = mappedIpv4 ? inputPrefix - 96 : inputPrefix;
    const max = parsed.family === 4 ? 32 : 128;
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > max) {
      throw new Error(`Invalid HUB_ALLOWED_CIDRS prefix: ${raw}`);
    }
    ranges.push({ family: parsed.family, bytes: parsed.bytes, prefix });
    if (ranges.length > 256) throw new Error('HUB_ALLOWED_CIDRS may contain at most 256 ranges.');
  }
  return ranges;
}

export function allowsEntireAddressFamily(ranges: AddressRange[], family: 4 | 6): boolean {
  const matching = ranges.filter((range) => range.family === family);
  if (!matching.length) return false;
  const bits = family === 4 ? 32n : 128n;
  const max = (1n << bits) - 1n;
  const intervals = matching.map((range) => {
    const value = range.bytes.reduce((result, byte) => (result << 8n) | BigInt(byte), 0n);
    const hostBits = bits - BigInt(range.prefix);
    const start = (value >> hostBits) << hostBits;
    return { start, end: start + (1n << hostBits) - 1n };
  }).sort((left, right) => left.start < right.start ? -1 : left.start > right.start ? 1 : 0);
  if (intervals[0]!.start !== 0n) return false;
  let end = intervals[0]!.end;
  for (const interval of intervals.slice(1)) {
    if (interval.start > end + 1n) return false;
    if (interval.end > end) end = interval.end;
  }
  return end === max;
}

export function addressAllowed(address: string, ranges: AddressRange[]): boolean {
  const parsed = addressBytes(address);
  if (!parsed) return false;
  return ranges.some((range) => {
    if (range.family !== parsed.family) return false;
    const fullBytes = Math.floor(range.prefix / 8);
    const remaining = range.prefix % 8;
    for (let index = 0; index < fullBytes; index += 1) {
      if (parsed.bytes[index] !== range.bytes[index]) return false;
    }
    if (remaining === 0) return true;
    const mask = 0xff << (8 - remaining) & 0xff;
    return (parsed.bytes[fullBytes]! & mask) === (range.bytes[fullBytes]! & mask);
  });
}
