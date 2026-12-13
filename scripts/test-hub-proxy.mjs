#!/usr/bin/env node
// Tests for the optional Hub proxy: URL validation, HTTP CONNECT, SOCKS5 and
// TLS through the tunnel. The mock proxies only listen on loopback.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseHubProxy, proxyRequest } from '../service/hub-proxy.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const listen = (server) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});
const close = (server) => new Promise((resolve) => {
  server.closeAllConnections?.();
  server.close(() => resolve());
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const checks = [];
let failures = 0;
const check = async (name, fn) => {
  try {
    await fn();
    checks.push(name);
    console.log(`PASS  ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL  ${name}`);
    console.log(String(error?.stack ?? error).replace(/^/gm, '      '));
  }
};

const handler = (req, res) => {
  let body = '';
  req.setEncoding('utf8');
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      method: req.method,
      url: req.url,
      body,
      header: req.headers['x-proxy-test'] ?? null,
    }));
  });
};

const startHttpProxy = async () => {
  const state = { connects: 0 };
  const server = http.createServer((req, res) => {
    res.writeHead(405);
    res.end();
  });
  server.on('connect', (req, clientSocket, head) => {
    state.connects += 1;
    const [host, port] = String(req.url).split(':');
    const upstream = net.connect(Number(port), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });
  state.port = await listen(server);
  state.server = server;
  return state;
};

const startSocksProxy = async () => {
  const state = { connects: 0 };
  const server = net.createServer((client) => {
    let buffer = Buffer.alloc(0);
    let stage = 'greeting';
    client.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === 'greeting') {
        if (buffer.length < 2) return;
        const methods = buffer[1];
        if (buffer.length < 2 + methods) return;
        buffer = buffer.subarray(2 + methods);
        client.write(Buffer.from([5, 0]));
        stage = 'request';
      }
      if (stage === 'request') {
        if (buffer.length < 5) return;
        const atyp = buffer[3];
        if (atyp !== 3) {
          client.destroy();
          return;
        }
        const length = buffer[4];
        if (buffer.length < 5 + length + 2) return;
        const host = buffer.subarray(5, 5 + length).toString();
        const port = buffer.readUInt16BE(5 + length);
        buffer = buffer.subarray(5 + length + 2);
        stage = 'tunnel';
        state.connects += 1;
        const upstream = net.connect(port, host, () => {
          client.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
          if (buffer.length) upstream.write(buffer);
          upstream.pipe(client);
          client.pipe(upstream);
        });
        upstream.on('error', () => client.destroy());
        client.on('error', () => upstream.destroy());
      }
    });
    client.on('error', () => undefined);
  });
  state.port = await listen(server);
  state.server = server;
  return state;
};

const origin = http.createServer(handler);
const originPort = await listen(origin);
const httpProxy = await startHttpProxy();
const socksProxy = await startSocksProxy();
let tlsOrigin = null;
let tlsOriginPort = 0;
let certPath = '';
let tempDir = '';

try {
  await check('parseHubProxy validates and normalizes proxy URLs', async () => {
    assert.equal(parseHubProxy(undefined), undefined);
    assert.equal(parseHubProxy('  '), undefined);
    assert.equal(parseHubProxy(`http://127.0.0.1:${httpProxy.port}`).protocol, 'http:');
    assert.equal(parseHubProxy('socks5h://127.0.0.1').port, 1080);
    assert.throws(() => parseHubProxy('https://127.0.0.1:1080'), /http:\/\/, socks5/);
    assert.throws(() => parseHubProxy('http://127.0.0.1:10809/path'), /path/);
    assert.throws(() => parseHubProxy('http://127.0.0.1:10809?x=1'), /query/);
    assert.throws(() => parseHubProxy('socks5://u:p@127.0.0.1:1080'), /credentials/);
    assert.throws(() => parseHubProxy('ftp://127.0.0.1:21'), /http:\/\/, socks5/);
  });

  await check('an HTTP CONNECT proxy tunnels a request and response', async () => {
    const before = httpProxy.connects;
    const proxy = parseHubProxy(`http://127.0.0.1:${httpProxy.port}`);
    const answer = await proxyRequest(new URL(`http://127.0.0.1:${originPort}/echo?x=1`), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'x-proxy-test': 'http' },
      body: JSON.stringify({ hello: 'world' }),
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 5_000,
    }, proxy);
    assert.equal(answer.status, 200);
    const body = JSON.parse(answer.body);
    assert.equal(body.method, 'POST');
    assert.equal(body.url, '/echo?x=1');
    assert.equal(body.body, '{"hello":"world"}');
    assert.equal(body.header, 'http');
    assert.equal(httpProxy.connects, before + 1, 'the request did not use the proxy');
  });

  await check('a SOCKS5 proxy tunnels a request and response', async () => {
    const before = socksProxy.connects;
    const proxy = parseHubProxy(`socks5://127.0.0.1:${socksProxy.port}`);
    const answer = await proxyRequest(new URL(`http://127.0.0.1:${originPort}/socks`), {
      method: 'GET',
      headers: { accept: 'application/json', 'x-proxy-test': 'socks' },
      signal: AbortSignal.timeout(5_000),
      timeoutMs: 5_000,
    }, proxy);
    assert.equal(answer.status, 200);
    const body = JSON.parse(answer.body);
    assert.equal(body.method, 'GET');
    assert.equal(body.url, '/socks');
    assert.equal(body.header, 'socks');
    assert.equal(socksProxy.connects, before + 1, 'the request did not use the SOCKS proxy');
  });

  const openssl = spawnSync('openssl', ['version'], { encoding: 'utf8' });
  if (openssl.status !== 0) {
    console.log('SKIP  HTTPS through the tunnel (openssl is not on PATH)');
  } else {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-rooms-proxy-'));
    const keyPath = path.join(tempDir, 'key.pem');
    certPath = path.join(tempDir, 'cert.pem');
    const generated = spawnSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-keyout', keyPath, '-out', certPath,
      '-subj', '/CN=127.0.0.1',
      '-addext', 'subjectAltName=IP:127.0.0.1',
    ], { encoding: 'utf8' });
    assert.equal(generated.status, 0, generated.stderr);

    tlsOrigin = https.createServer({
      key: await fs.readFile(keyPath),
      cert: await fs.readFile(certPath),
    }, handler);
    tlsOriginPort = await listen(tlsOrigin);

    await check('HTTPS keeps certificate verification through the tunnel', async () => {
      const proxy = parseHubProxy(`http://127.0.0.1:${httpProxy.port}`);
      const answer = await proxyRequest(new URL(`https://127.0.0.1:${tlsOriginPort}/secure`), {
        method: 'GET',
        headers: { accept: 'application/json', 'x-proxy-test': 'tls' },
        signal: AbortSignal.timeout(8_000),
        timeoutMs: 8_000,
        tls: { ca: await fs.readFile(certPath) },
      }, proxy);
      assert.equal(answer.status, 200);
      const body = JSON.parse(answer.body);
      assert.equal(body.url, '/secure');
      assert.equal(body.header, 'tls');
    });
  }
} finally {
  await close(origin);
  await close(httpProxy.server);
  await close(socksProxy.server);
  if (tlsOrigin) await close(tlsOrigin);
  if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
  await sleep(50);
  console.log(`\n${checks.length} checks, ${failures} failed.`);
  if (failures) process.exitCode = 1;
}
