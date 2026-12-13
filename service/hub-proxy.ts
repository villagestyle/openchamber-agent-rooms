// Agent Rooms - optional outbound proxy for the Hub connection.
//
// A node normally reaches the Hub directly. On networks where the Hub origin is
// only reachable through a local proxy, `hub.json` can name one:
//
//   "proxy": "http://127.0.0.1:10809"
//   "proxy": "socks5://127.0.0.1:1080"
//
// Only the Hub connection uses it; room traffic stays on loopback. The proxy is
// configured by the machine owner, like the Hub URL itself. Credentials are
// supported for HTTP proxies (Basic auth) and are never logged. SOCKS5 auth is
// rejected rather than half-implemented.
//
// The tunnel is built from node:net/node:tls and handed to node:http(s), so
// certificate verification, redirect handling and response parsing keep using
// Node's own HTTP client.

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

export type HubProxy = {
  protocol: 'http:' | 'socks5:';
  host: string;
  port: number;
  label: string;
};

export type ProxyRequestInit = {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  timeoutMs: number;
  /** Test-only TLS overrides; configuration never exposes these. */
  tls?: tls.ConnectionOptions;
};

const PROXY_PROTOCOLS = new Set(['http:', 'socks5:', 'socks5h:']);

export function parseHubProxy(raw: unknown): HubProxy | undefined {
  const text = String(raw ?? '').trim();
  if (!text) return undefined;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error('proxy must be a URL such as http://127.0.0.1:10809.');
  }
  if (!PROXY_PROTOCOLS.has(url.protocol)) {
    throw new Error('proxy must use http://, socks5:// or socks5h://.');
  }
  if (url.pathname !== '' && url.pathname !== '/') {
    throw new Error('proxy must not include a path.');
  }
  if (url.search || url.hash) {
    throw new Error('proxy must not include a query or fragment.');
  }
  const protocol: HubProxy['protocol'] = url.protocol === 'http:' ? 'http:' : 'socks5:';
  const port = Number(url.port || (protocol === 'http:' ? 80 : 1080));
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('proxy port is invalid.');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host) throw new Error('proxy needs a host.');
  if (url.username || /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(url.href)) {
    throw new Error('proxy credentials are not supported; use a local proxy without authentication.');
  }
  return {
    protocol,
    host,
    port,
    label: `${protocol}//${host}:${port}`,
  };
}

// Reads exactly the bytes a handshake needs, then hands the socket to Node's
// HTTP client with any already-buffered bytes pushed back.
class ByteReader {
  buffer = Buffer.alloc(0);
  socket: net.Socket;
  waiters: Array<{ length: number; resolve: (value: Buffer) => void; reject: (error: Error) => void }> = [];
  error: Error | null = null;
  ended = false;

  constructor(socket: net.Socket) {
    this.socket = socket;
    socket.on('data', this.onData);
    socket.on('error', this.onError);
    socket.on('end', this.onEnd);
    socket.on('close', this.onClose);
  }

  onData = (chunk: Buffer): void => {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    this.flush();
  };

  onError = (error: Error): void => {
    this.error = error;
    this.rejectWaiters(error);
  };

  onEnd = (): void => {
    this.ended = true;
    this.rejectWaiters(new Error('Proxy closed the connection.'));
  };

  onClose = (): void => {
    this.ended = true;
    this.rejectWaiters(new Error('Proxy connection closed.'));
  };

  read(length: number): Promise<Buffer> {
    if (this.error) return Promise.reject(this.error);
    return new Promise((resolve, reject) => {
      this.waiters.push({ length, resolve, reject });
      this.flush();
    });
  }

  flush(): void {
    while (this.waiters.length) {
      const waiter = this.waiters[0]!;
      if (this.buffer.length < waiter.length) return;
      this.waiters.shift();
      const value = this.buffer.subarray(0, waiter.length);
      this.buffer = this.buffer.subarray(waiter.length);
      waiter.resolve(value);
    }
  }

  rejectWaiters(error: Error): void {
    while (this.waiters.length) this.waiters.shift()!.reject(error);
  }

  detach(): void {
    if (this.error) throw this.error;
    this.socket.off('data', this.onData);
    this.socket.off('error', this.onError);
    this.socket.off('end', this.onEnd);
    this.socket.off('close', this.onClose);
    if (this.buffer.length) this.socket.unshift(this.buffer);
    this.buffer = Buffer.alloc(0);
  }
}

async function readHttpHead(reader: ByteReader, max = 8_192): Promise<string> {
  let text = '';
  while (text.length <= max) {
    text += (await reader.read(1)).toString('latin1');
    if (text.endsWith('\r\n\r\n')) return text;
  }
  throw new Error('Proxy response is too large.');
}

function authorityFor(host: string, port: number): string {
  return `${host.includes(':') ? `[${host}]` : host}:${port}`;
}

async function httpHandshake(
  socket: net.Socket,
  reader: ByteReader,
  host: string,
  port: number,
): Promise<void> {
  const authority = authorityFor(host, port);
  const lines = [
    `CONNECT ${authority} HTTP/1.1`,
    `Host: ${authority}`,
    'Proxy-Connection: Keep-Alive',
  ];
  socket.write(`${lines.join('\r\n')}\r\n\r\n`);
  const head = await readHttpHead(reader);
  const status = head.split('\r\n', 1)[0] ?? '';
  const match = /^HTTP\/\d\.\d\s+(\d{3})/.exec(status);
  if (!match || Number(match[1]) !== 200) {
    throw new Error(`Proxy refused the tunnel (${status || 'no status'}).`);
  }
}

async function socksHandshake(
  socket: net.Socket,
  reader: ByteReader,
  host: string,
  port: number,
): Promise<void> {
  socket.write(Buffer.from([5, 1, 0]));
  const greeting = await reader.read(2);
  if (greeting[0] !== 5 || greeting[1] !== 0) {
    throw new Error('SOCKS5 proxy requires authentication or is not SOCKS5.');
  }
  const hostBytes = Buffer.from(host);
  if (!hostBytes.length || hostBytes.length > 255) throw new Error('SOCKS5 target name is invalid.');
  socket.write(Buffer.concat([
    Buffer.from([5, 1, 0, 3, hostBytes.length]),
    hostBytes,
    Buffer.from([port >> 8, port & 0xff]),
  ]));
  const reply = await reader.read(4);
  if (reply[0] !== 5 || reply[1] !== 0) {
    throw new Error(`SOCKS5 proxy refused the connection (code ${reply[1]}).`);
  }
  const addressType = reply[3];
  if (addressType === 1) await reader.read(4);
  else if (addressType === 4) await reader.read(16);
  else if (addressType === 3) {
    const length = (await reader.read(1))[0]!;
    await reader.read(length);
  } else {
    throw new Error('SOCKS5 proxy returned an unsupported address type.');
  }
  await reader.read(2);
}

async function connectTunnel(
  proxy: HubProxy,
  host: string,
  port: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<net.Socket> {
  if (signal?.aborted) throw new Error('The request was aborted.');
  const socket = net.connect({ host: proxy.host, port: proxy.port });
  const reader = new ByteReader(socket);
  const timer = setTimeout(() => socket.destroy(new Error('Proxy connection timed out.')), timeoutMs);
  const onAbort = () => socket.destroy(new Error('The request was aborted.'));
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    if (proxy.protocol === 'http:') await httpHandshake(socket, reader, host, port);
    else await socksHandshake(socket, reader, host, port);
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    reader.detach();
    return socket;
  } catch (error) {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    socket.destroy();
    throw error;
  }
}

function createTunnelAgent(
  proxy: HubProxy,
  secure: boolean,
  timeoutMs: number,
  tlsOptions: tls.ConnectionOptions | undefined,
  signal: AbortSignal | undefined,
): http.Agent | https.Agent {
  type CreateConnection = (options: Record<string, unknown>, callback: (error: Error | null, socket?: net.Socket) => void) => void;

  const connect = (host: string, port: number, servername: string) => connectTunnel(proxy, host, port, timeoutMs, signal).then((socket) => {
    if (!secure) return socket;
    return new Promise<net.Socket>((resolve, reject) => {
      const identity = servername || host;
      const secureSocket = tls.connect({
        ...tlsOptions,
        socket,
        host: identity,
        servername: net.isIP(identity) ? undefined : identity,
      });
      const onError = (error: Error) => reject(error);
      secureSocket.once('error', onError);
      secureSocket.once('secureConnect', () => {
        secureSocket.off('error', onError);
        resolve(secureSocket);
      });
    });
  });

  if (secure) {
    const agent = new https.Agent({ keepAlive: false, maxSockets: 1 });
    (agent as unknown as { createConnection: CreateConnection }).createConnection = (options, callback) => {
      const host = String(options.host ?? '');
      const port = Number(options.port);
      const servername = String(options.servername ?? host);
      connect(host, port, servername).then((socket) => callback(null, socket), (error) => callback(error));
    };
    return agent;
  }

  const agent = new http.Agent({ keepAlive: false, maxSockets: 1 });
  (agent as unknown as { createConnection: CreateConnection }).createConnection = (options, callback) => {
    const host = String(options.host ?? '');
    const port = Number(options.port);
    connect(host, port, host).then((socket) => callback(null, socket), (error) => callback(error));
  };
  return agent;
}

export function proxyRequest(
  url: URL,
  init: ProxyRequestInit,
  proxy: HubProxy,
): Promise<{ status: number; body: string }> {
  const secure = url.protocol === 'https:';
  const agent = createTunnelAgent(proxy, secure, init.timeoutMs, init.tls, init.signal);
  const requestOptions: http.RequestOptions = {
    method: init.method,
    headers: init.headers,
    agent,
    signal: init.signal,
  };
  return new Promise((resolve, reject) => {
    const handler = (response: http.IncomingMessage) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body }));
      response.on('error', reject);
    };
    const request = secure
      ? https.request(url, requestOptions, handler)
      : http.request(url, requestOptions, handler);
    request.on('error', reject);
    request.end(init.body);
  });
}
