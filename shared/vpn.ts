// IP literals only: VPN deployments do not need public DNS or a public listener.
import { isIP } from 'node:net';

export function isPrivateAddress(address: string): boolean {
  const ip = address.replace(/^\[|\]$/g, '').toLowerCase();
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number);
    return a === 127 || a === 10 || (a === 172 && b! >= 16 && b! <= 31)
      || (a === 192 && b === 168) || (a === 100 && b! >= 64 && b! <= 127);
  }
  return isIP(ip) === 6 && (ip === '::1' || /^(fc|fd)/.test(ip));
}

export function vpnUrl(value: string): URL {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || !isPrivateAddress(url.hostname)
    || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Hub URL must be an http(s) VPN/private IP origin, without credentials or a path.');
  }
  return url;
}
