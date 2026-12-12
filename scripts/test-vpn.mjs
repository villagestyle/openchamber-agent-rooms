#!/usr/bin/env node
import assert from 'node:assert/strict';
import { addressAllowed, allowsEntireAddressFamily, hubUrl, isLoopbackAddress, isPrivateAddress, parseAddressRanges } from '../shared/vpn.ts';

const office = parseAddressRanges('198.51.100.20/32,203.0.113.0/28,2001:db8:abcd::/48');
assert.equal(addressAllowed('198.51.100.20', office), true);
assert.equal(addressAllowed('198.51.100.21', office), false);
assert.equal(addressAllowed('203.0.113.14', office), true);
assert.equal(addressAllowed('203.0.113.16', office), false);
assert.equal(addressAllowed('2001:db8:abcd::8', office), true);
assert.equal(addressAllowed('2001:db8:abce::8', office), false);
assert.equal(addressAllowed('::ffff:198.51.100.20', office), true);
assert.equal(addressAllowed('::ffff:c633:6414', office), true);
assert.equal(addressAllowed('0:0:0:0:0:ffff:c633:6415', office), false);
assert.equal(addressAllowed('198.51.100.22', parseAddressRanges('::ffff:198.51.100.0/120')), true);
assert.equal(addressAllowed('198.51.101.22', parseAddressRanges('::ffff:198.51.100.0/120')), false);
assert.equal(addressAllowed('::ffff:127.0.0.1', parseAddressRanges('127.0.0.1/32')), true);
assert.equal(addressAllowed('198.51.100.20', parseAddressRanges('0.0.0.0/0')), true);
assert.equal(allowsEntireAddressFamily(parseAddressRanges('0.0.0.0/1,128.0.0.0/1'), 4), true);
assert.equal(allowsEntireAddressFamily(parseAddressRanges('::/1,8000::/1'), 6), true);
assert.equal(allowsEntireAddressFamily(office, 4), false);

for (const invalid of ['198.51.100.0/33', '198.51.100.1/24/3', 'not-an-ip/24', '2001:db8::/129', '198.51.100.0/', '198.51.100.0/0x10', '198.51.100.0/2e1', '::ffff:198.51.100.0/95']) {
  assert.throws(() => parseAddressRanges(invalid), /HUB_ALLOWED_CIDRS/);
}
assert.equal(addressAllowed('::ffff:999.1.1.1', office), false);

assert.equal(isPrivateAddress('127.0.0.1'), true);
assert.equal(isPrivateAddress('::1'), true);
assert.equal(isPrivateAddress('fc00::1'), true);
assert.equal(isPrivateAddress('::'), false);
assert.equal(isPrivateAddress('203.0.113.10'), false);
assert.equal(isLoopbackAddress('127.44.3.2'), true);
assert.equal(isLoopbackAddress('192.168.1.1'), false);
assert.equal(hubUrl('https://rooms.example.com').origin, 'https://rooms.example.com');
assert.equal(hubUrl('https://198.51.100.10').hostname, '198.51.100.10');
assert.equal(hubUrl('http://127.0.0.1:8787').protocol, 'http:');
assert.equal(hubUrl('http://localhost:8787').hostname, 'localhost');
assert.throws(() => hubUrl('http://203.0.113.10'), /must use HTTPS/);
assert.throws(() => hubUrl('http://192.168.1.10'), /must use HTTPS/);
for (const invalid of [
  'https://user:pass@rooms.example.com',
  'https://rooms.example.com/path',
  'https://rooms.example.com/?token=x',
]) assert.throws(() => hubUrl(invalid), /origin without credentials/);

console.log('Source-IP/CIDR, address-classification and HTTPS-origin checks passed.');
