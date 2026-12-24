// Agent Rooms - remote Hub administration client.
//
// The panel never talks to the Hub directly. It asks this service over
// loopback, and the service adds the admin Bearer token from
// `<data dir>/hub-admin.json`. The token is never returned by any route, never
// logged, and never placed in a URL.
//
// Transport rules mirror the node client:
// - HTTPS is required except for a private-network Hub explicitly allowed with
//   `allowPrivateHttp` (loopback, RFC1918, CGNAT, IPv6 ULA/loopback);
// - redirects are never followed (a redirect away from the Hub origin would
//   carry the token as well);
// - TLS verification stays on;
// - an optional HTTP/SOCKS5 proxy is read from the node's `hub.json`, so the
//   panel does not need a second proxy setting;
// - requests time out after 10 seconds and writes are never retried here.

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { isLoopbackAddress, isPrivateAddress } from '../shared/vpn.ts';
import { parseHubProxy, proxyRequest, type HubProxy } from './hub-proxy.ts';

export const ADMIN_CONFIG_FILE = 'hub-admin.json';
export const ADMIN_TIMEOUT_MS = 10_000;
const MAX_TOKEN = 1_024;
const MAX_NAME = 80;

export type HubAdminConfig = {
  v: 1;
  url: string;
  name: string;
  token: string;
  allowPrivateHttp: boolean;
  createdAt: number;
};

export type HubAdminStatus = {
  configured: boolean;
  url?: string;
  name?: string;
  allowPrivateHttp?: boolean;
  healthy?: boolean;
  lastCheckedAt?: number;
  error?: string;
};

export type HubAdminInput = {
  url?: unknown;
  name?: unknown;
  token?: unknown;
  allowPrivateHttp?: unknown;
};

export class HubAdminError extends Error {
  status: number;
  code: string;
  constructor(status: number, message: string, code = 'hub') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// One service owns one data directory. Keeping the last probe in memory means
// `status` never has to touch the network or expose the token.
let lastCheckedAt = 0;
let lastHealthy: boolean | undefined;
let lastError = '';

function resetProbe(): void {
  lastCheckedAt = 0;
  lastHealthy = undefined;
  lastError = '';
}

function configFile(dataDir: string): string {
  return path.join(dataDir, ADMIN_CONFIG_FILE);
}

function cleanName(value: unknown, url: string): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text) return text.slice(0, MAX_NAME);
  try {
    return new URL(url).host.slice(0, MAX_NAME);
  } catch {
    return 'Remote Hub';
  }
}

function originOf(value: unknown, allowPrivateHttp: boolean): string {
  const text = String(value ?? '').trim();
  if (!text) throw new HubAdminError(400, 'Enter the Hub URL.', 'input');
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new HubAdminError(400, 'The Hub URL is not valid.', 'input');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new HubAdminError(400, 'The Hub URL must start with https:// (http:// is only allowed for a private development Hub).', 'input');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new HubAdminError(400, 'The Hub URL must be an origin without credentials, query or fragment.', 'input');
  }
  if (url.pathname !== '/' && url.pathname !== '') {
    throw new HubAdminError(400, 'The Hub URL must be an origin without a path.', 'input');
  }
  if (url.protocol === 'http:') {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const privateHost = isLoopbackAddress(host) || isPrivateAddress(host);
    if (!allowPrivateHttp) {
      throw new HubAdminError(400, 'HTTP needs "Allow private HTTP" and a private-network Hub address.', 'input');
    }
    if (!privateHost) {
      throw new HubAdminError(400, 'HTTP is only allowed for a private-network Hub address. Use HTTPS for a public Hub.', 'input');
    }
  }
  return url.origin;
}

function cleanInput(input: HubAdminInput): { url: string; name: string; token: string; allowPrivateHttp: boolean } {
  const allowPrivateHttp = input.allowPrivateHttp === true;
  const url = originOf(input.url, allowPrivateHttp);
  const token = String(input.token ?? '').trim();
  if (!token || token.length > MAX_TOKEN) {
    throw new HubAdminError(400, 'Enter the Hub admin token.', 'input');
  }
  return { url, name: cleanName(input.name, url), token, allowPrivateHttp };
}

function isTlsCode(code: string): boolean {
  return code.startsWith('CERT_') || code.startsWith('ERR_TLS_') || code.startsWith('ERR_SSL_') || code.startsWith('UNABLE_')
    || code.startsWith('DEPTH_') || code === 'EPROTO' || code === 'SELF_SIGNED_CERT_IN_CHAIN' || code === 'HOSTNAME_MISMATCH';
}

function transportError(error: unknown): HubAdminError {
  const source = error as { name?: string; code?: string; cause?: { code?: string; message?: string }; message?: string } | null;
  const code = String(source?.cause?.code ?? source?.code ?? '');
  const name = String(source?.name ?? '');
  const detail = String(source?.cause?.message ?? source?.message ?? '');
  if (detail.includes('unexpected redirect')) {
    return new HubAdminError(502, 'The Hub tried to redirect the request; redirects are not followed.', 'redirect');
  }
  if (name === 'TimeoutError' || name === 'AbortError' || code === 'ABORT_ERR' || code === 'UND_ERR_CONNECT_TIMEOUT') {
    return new HubAdminError(504, 'The Hub did not answer within 10 seconds.', 'timeout');
  }
  if (isTlsCode(code)) {
    return new HubAdminError(502, 'The Hub address or certificate is invalid.', 'tls');
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return new HubAdminError(502, 'The Hub host name could not be resolved.', 'dns');
  }
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH' || code === 'EPIPE') {
    return new HubAdminError(502, 'Cannot reach the Hub. Check the address and network.', 'network');
  }
  return new HubAdminError(502, 'Cannot reach the Hub. Check the address and network.', 'network');
}

async function proxyFromNodeConfig(dataDir: string): Promise<HubProxy | undefined> {
  let raw: Record<string, unknown> | null = null;
  try {
    raw = JSON.parse(await fs.readFile(path.join(dataDir, 'hub.json'), 'utf8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  try {
    return parseHubProxy(raw?.proxy);
  } catch (error) {
    throw new HubAdminError(500, `The Hub proxy in hub.json is invalid: ${error instanceof Error ? error.message : String(error)}`, 'config');
  }
}

type RequestAnswer = { status: number; text: string; data: any };

async function requestHub(
  config: { url: string; token: string; proxy?: HubProxy },
  method: 'GET' | 'POST',
  pathname: string,
  body?: unknown,
  timeoutMs = ADMIN_TIMEOUT_MS,
): Promise<RequestAnswer> {
  const headers: Record<string, string> = {
    accept: 'application/json',
    authorization: `Bearer ${config.token}`,
  };
  let payload: string | undefined;
  if (body !== undefined) {
    headers['content-type'] = 'application/json; charset=utf-8';
    payload = JSON.stringify(body);
  }
  const target = `${config.url}${pathname}`;
  const signal = AbortSignal.timeout(timeoutMs);
  let status: number;
  let text: string;
  try {
    if (config.proxy) {
      const answer = await proxyRequest(new URL(target), {
        method,
        headers,
        body: payload,
        signal,
        timeoutMs,
      }, config.proxy);
      status = answer.status;
      text = answer.body;
    } else {
      const response = await fetch(target, {
        method,
        headers,
        body: payload,
        redirect: 'error',
        signal,
      });
      status = response.status;
      text = await response.text();
    }
  } catch (error) {
    throw transportError(error);
  }
  if (status >= 300 && status < 400) {
    throw new HubAdminError(502, 'The Hub tried to redirect the request; redirects are not followed.', 'redirect');
  }
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  const hubMessage = data && typeof data === 'object' && typeof data.error === 'string' ? data.error : '';
  if (status === 401) throw new HubAdminError(401, 'The Hub rejected the admin token. It may have been rotated.', 'auth');
  if (status === 403) {
    throw new HubAdminError(403, hubMessage || 'The Hub refused this request (Origin or source address).', 'forbidden');
  }
  if (status === 409) {
    throw new HubAdminError(409, hubMessage || 'The Hub reported a conflicting change. Refresh and try again.', 'conflict');
  }
  if (status === 404) {
    throw new HubAdminError(404, hubMessage || 'The Hub did not find that item.', 'missing');
  }
  if (status === 400 || status === 413 || status === 415 || status === 422 || status === 429) {
    throw new HubAdminError(status, hubMessage || `The Hub rejected the request (${status}).`, 'request');
  }
  if (status < 200 || status >= 300) {
    throw new HubAdminError(502, `The Hub failed the request (${status}).`, 'hub');
  }
  if (text && data === null) {
    throw new HubAdminError(502, 'The Hub answered with a non-JSON response.', 'hub');
  }
  lastCheckedAt = Date.now();
  lastHealthy = true;
  lastError = '';
  return { status, text, data };
}

function markFailure(error: unknown): never {
  if (error instanceof HubAdminError) {
    lastCheckedAt = Date.now();
    lastHealthy = false;
    lastError = error.message;
    throw error;
  }
  throw error;
}

async function readConfig(dataDir: string): Promise<HubAdminConfig | null> {
  try {
    const raw = JSON.parse(await fs.readFile(configFile(dataDir), 'utf8')) as HubAdminConfig;
    if (!raw || typeof raw.url !== 'string' || typeof raw.token !== 'string' || !raw.token) return null;
    return {
      v: 1,
      url: raw.url,
      name: typeof raw.name === 'string' ? raw.name : '',
      token: raw.token,
      allowPrivateHttp: raw.allowPrivateHttp === true,
      createdAt: Number(raw.createdAt) || 0,
    };
  } catch {
    return null;
  }
}

function winAcl(file: string): void {
  if (process.platform !== 'win32') return;
  const user = process.env.USERNAME;
  if (!user) return;
  // Best effort: mode bits do not carry an ACL on Windows, so remove inherited
  // entries and leave full control to the account that runs the service.
  execFile('icacls', [file, '/inheritance:r', '/grant:r', `${user}:F`], { windowsHide: true }, () => undefined);
}

async function writeConfig(dataDir: string, config: HubAdminConfig): Promise<void> {
  const file = configFile(dataDir);
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(tmp, JSON.stringify(config), { encoding: 'utf8', mode: 0o600 });
  await fs.rename(tmp, file);
  if (process.platform !== 'win32') await fs.chmod(file, 0o600);
  else winAcl(file);
}

async function requireConfig(dataDir: string): Promise<HubAdminConfig> {
  const config = await readConfig(dataDir);
  if (!config) throw new HubAdminError(409, 'No remote Hub is connected. Add its URL and admin token first.', 'not-configured');
  return config;
}

async function call(
  dataDir: string,
  method: 'GET' | 'POST',
  pathname: string,
  body?: unknown,
): Promise<any> {
  const config = await requireConfig(dataDir);
  try {
    const proxy = await proxyFromNodeConfig(dataDir);
    const answer = await requestHub({ url: config.url, token: config.token, proxy }, method, pathname, body);
    return answer.data;
  } catch (error) {
    markFailure(error);
  }
}

export async function hubAdminStatus(dataDir: string): Promise<HubAdminStatus> {
  const config = await readConfig(dataDir);
  if (!config) return { configured: false };
  return {
    configured: true,
    url: config.url,
    name: config.name,
    allowPrivateHttp: config.allowPrivateHttp,
    ...(lastHealthy === undefined ? {} : { healthy: lastHealthy }),
    ...(lastCheckedAt ? { lastCheckedAt } : {}),
    ...(lastError ? { error: lastError } : {}),
  };
}

export async function hubAdminTest(dataDir: string, input: HubAdminInput): Promise<{ ok: true; nodeCount: number }> {
  const clean = cleanInput(input);
  try {
    const proxy = await proxyFromNodeConfig(dataDir);
    const answer = await requestHub({ url: clean.url, token: clean.token, proxy }, 'GET', '/v1/admin/nodes');
    return { ok: true, nodeCount: Array.isArray(answer.data?.nodes) ? answer.data.nodes.length : 0 };
  } catch (error) {
    markFailure(error);
  }
}

export async function hubAdminConnect(
  dataDir: string,
  input: HubAdminInput,
  replace = false,
): Promise<HubAdminStatus & { nodeCount: number }> {
  const clean = cleanInput(input);
  const current = await readConfig(dataDir);
  if (current && current.url !== clean.url && !replace) {
    throw new HubAdminError(409, 'Another Hub is connected. Disconnect it before switching.', 'switch-required');
  }
  let nodeCount = 0;
  try {
    const proxy = await proxyFromNodeConfig(dataDir);
    const answer = await requestHub({ url: clean.url, token: clean.token, proxy }, 'GET', '/v1/admin/nodes');
    nodeCount = Array.isArray(answer.data?.nodes) ? answer.data.nodes.length : 0;
  } catch (error) {
    // A failed probe never overwrites the saved connection.
    if (error instanceof HubAdminError) {
      lastCheckedAt = Date.now();
      lastHealthy = false;
      lastError = error.message;
    }
    throw error;
  }
  await writeConfig(dataDir, {
    v: 1,
    url: clean.url,
    name: clean.name,
    token: clean.token,
    allowPrivateHttp: clean.allowPrivateHttp,
    createdAt: Date.now(),
  });
  lastCheckedAt = Date.now();
  lastHealthy = true;
  lastError = '';
  return { ...(await hubAdminStatus(dataDir)), nodeCount };
}

export async function hubAdminDisconnect(dataDir: string): Promise<{ ok: true }> {
  await fs.rm(configFile(dataDir), { force: true });
  resetProbe();
  return { ok: true };
}

export function hubAdminNodes(dataDir: string): Promise<{ nodes: any[] }> {
  return call(dataDir, 'GET', '/v1/admin/nodes');
}

export function hubAdminRooms(dataDir: string, nodeId: string): Promise<{ rooms: any[] }> {
  const query = nodeId ? `?nodeId=${encodeURIComponent(nodeId)}` : '';
  return call(dataDir, 'GET', `/v1/admin/rooms${query}`);
}

async function hubHealthBestEffort(dataDir: string): Promise<{ capabilities: string[]; version?: string }> {
  // An older Hub may not expose /health capabilities; a failed probe only
  // means the caller cannot rely on the new capability ([] = unsupported).
  try {
    const config = await readConfig(dataDir);
    if (!config) return { capabilities: [] };
    const proxy = await proxyFromNodeConfig(dataDir);
    const answer = await requestHub({ url: config.url, token: config.token, proxy }, 'GET', '/health');
    const health = answer.data;
    const capabilities = Array.isArray(health?.capabilities)
      ? health.capabilities.filter((entry: unknown): entry is string => typeof entry === 'string').slice(0, 32)
      : [];
    const version = typeof health?.version === 'string' && health.version.trim()
      ? health.version.trim().slice(0, 40)
      : undefined;
    return { capabilities, ...(version ? { version } : {}) };
  } catch {
    return { capabilities: [] };
  }
}

export async function hubAdminRoomDetail(dataDir: string, nodeId: string, roomId: string, limit: number): Promise<any> {
  const detail = await call(dataDir, 'GET', `/v1/admin/rooms/${encodeURIComponent(nodeId)}/${encodeURIComponent(roomId)}?limit=${limit}`);
  const health = await hubHealthBestEffort(dataDir);
  return {
    ...(detail && typeof detail === 'object' ? detail : {}),
    hubCapabilities: health.capabilities,
    ...(health.version ? { hubVersion: health.version } : {}),
  };
}

export function hubAdminDocDetail(dataDir: string, nodeId: string, roomId: string, docId: string): Promise<any> {
  return call(dataDir, 'GET', `/v1/admin/rooms/${encodeURIComponent(nodeId)}/${encodeURIComponent(roomId)}/docs/${encodeURIComponent(docId)}`);
}

export function hubAdminApprovals(dataDir: string, query: string): Promise<any> {
  const suffix = query ? `?${query}` : '';
  return call(dataDir, 'GET', `/v1/admin/approvals${suffix}`);
}

export function hubAdminRoomApprovals(dataDir: string, nodeId: string, roomId: string, query: string): Promise<any> {
  const suffix = query ? `?${query}` : '';
  return call(dataDir, 'GET', `/v1/admin/rooms/${encodeURIComponent(nodeId)}/${encodeURIComponent(roomId)}/approvals${suffix}`);
}

export function hubAdminApprovalDetail(dataDir: string, nodeId: string, roomId: string, approvalId: string): Promise<any> {
  return call(dataDir, 'GET', `/v1/admin/rooms/${encodeURIComponent(nodeId)}/${encodeURIComponent(roomId)}/approvals/${encodeURIComponent(approvalId)}`);
}

export function hubAdminDecide(
  dataDir: string,
  nodeId: string,
  roomId: string,
  approvalId: string,
  body: unknown,
): Promise<any> {
  return call(
    dataDir,
    'POST',
    `/v1/admin/rooms/${encodeURIComponent(nodeId)}/${encodeURIComponent(roomId)}/approvals/${encodeURIComponent(approvalId)}/decide`,
    body,
  );
}

export function hubAdminCreateCommand(
  dataDir: string,
  nodeId: string,
  roomId: string,
  body: unknown,
): Promise<any> {
  return call(dataDir, 'POST', `/v1/admin/rooms/${encodeURIComponent(nodeId)}/${encodeURIComponent(roomId)}/commands`, body);
}

export function hubAdminCommand(dataDir: string, commandId: string): Promise<any> {
  return call(dataDir, 'GET', `/v1/admin/commands/${encodeURIComponent(commandId)}`);
}

export function hubAdminPurge(dataDir: string, nodeId: string, roomId: string, body: unknown): Promise<any> {
  return call(dataDir, 'POST', `/v1/admin/rooms/${encodeURIComponent(nodeId)}/${encodeURIComponent(roomId)}/purge`, body);
}

export function hubAdminRevoke(dataDir: string, nodeId: string): Promise<any> {
  return call(dataDir, 'POST', `/v1/admin/nodes/${encodeURIComponent(nodeId)}/revoke`, {});
}
