// Minimal Web Push (RFC 8291 aes128gcm + RFC 8292 VAPID) for the Hub.
//
// The Hub intentionally avoids a dependency here: the extension ships without
// node_modules, and a push implementation is small enough to keep in-tree.
// Only the encrypted request body ever leaves the Hub; the plaintext JSON is
// logged (before encryption) so operators can verify the payload whitelist.

import { execFileSync } from 'node:child_process';
import {
  createCipheriv,
  createECDH,
  createHmac,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  type JsonWebKey,
} from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

export type VapidKeys = {
  publicKey: string;
  privateKeyJwk: JsonWebKey;
  subject: string;
  createdAt: number;
};

export type PushSubscription = {
  endpoint: string;
  p256dh: string;
  auth: string;
  expirationTime: number | null;
};

export type PushSendResult = {
  ok: boolean;
  status?: number;
  error?: string;
};

const PUSH_TTL_SECONDS = 60 * 60;
const PUSH_TIMEOUT_MS = 10_000;
const MAX_PUSH_BODY = 3_000;

const b64u = (value: Buffer) => value.toString('base64url');
const unb64u = (value: string) => Buffer.from(value, 'base64url');

function hkdfExpand(prk: Buffer, info: string | Buffer, length: number): Buffer {
  const infoBytes = Buffer.isBuffer(info) ? info : Buffer.from(info, 'utf8');
  const chunks: Buffer[] = [];
  let previous = Buffer.alloc(0);
  let counter = 1;
  let total = 0;
  while (total < length) {
    previous = createHmac('sha256', prk)
      .update(Buffer.concat([previous, infoBytes, Buffer.from([counter])]))
      .digest();
    chunks.push(previous);
    total += previous.length;
    counter += 1;
  }
  return Buffer.concat(chunks).subarray(0, length);
}

function isLoopbackHostname(hostname: string): boolean {
  const value = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return value === 'localhost' || value === '127.0.0.1' || value === '::1' || value.endsWith('.localhost');
}

function publicKeyFromJwk(jwk: JsonWebKey): string {
  const x = typeof jwk.x === 'string' ? unb64u(jwk.x) : Buffer.alloc(0);
  const y = typeof jwk.y === 'string' ? unb64u(jwk.y) : Buffer.alloc(0);
  if (x.length !== 32 || y.length !== 32) throw new Error('The VAPID key is not a P-256 key.');
  return b64u(Buffer.concat([Buffer.from([4]), x, y]));
}

async function restrictVapidFile(file: string): Promise<void> {
  // Node's mode bits are advisory on Windows. The ACL keeps the key readable
  // only by the account that runs the Hub there.
  await fs.chmod(file, 0o600).catch(() => undefined);
  if (process.platform !== 'win32') return;
  const user = process.env.USERNAME;
  if (!user) return;
  try {
    execFileSync('icacls', [file, '/inheritance:r', '/grant:r', `${user}:F`], { stdio: 'ignore', windowsHide: true });
  } catch {
    // Best effort; the Hub still starts. Production Linux uses chmod 0600.
  }
}

/** Load the persistent VAPID key, creating it with mode 0600 on first start. */
export async function loadOrCreateVapidKeys(dataDir: string, subject: string): Promise<VapidKeys> {
  const file = path.join(dataDir, 'push-vapid.json');
  let existing: string | null = null;
  try {
    existing = await fs.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (existing) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existing);
    } catch {
      throw new Error('push-vapid.json is not valid JSON. Restore the file or remove it to rotate the key.');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('push-vapid.json is invalid. Restore the file or remove it to rotate the key.');
    }
    const record = parsed as Record<string, unknown>;
    const jwk = record.privateKeyJwk;
    if (!jwk || typeof jwk !== 'object' || Array.isArray(jwk) || typeof (jwk as Record<string, unknown>).d !== 'string') {
      throw new Error('push-vapid.json has no private key. Restore the file or remove it to rotate the key.');
    }
    const privateKeyJwk = jwk as JsonWebKey;
    // Prove the private key parses before the Hub starts, then derive the
    // public point from it so a hand-edited file cannot mismatch.
    createPrivateKey({ key: privateKeyJwk, format: 'jwk' });
    return {
      privateKeyJwk,
      publicKey: publicKeyFromJwk(privateKeyJwk),
      subject,
      createdAt: typeof record.createdAt === 'number' ? record.createdAt : Date.now(),
    };
  }

  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const privateKeyJwk = pair.privateKey.export({ format: 'jwk' }) as JsonWebKey;
  const publicKey = publicKeyFromJwk(privateKeyJwk);
  const record: VapidKeys = { privateKeyJwk, publicKey, subject, createdAt: Date.now() };
  try {
    await fs.writeFile(file, JSON.stringify(record, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return loadOrCreateVapidKeys(dataDir, subject);
    throw error;
  }
  await restrictVapidFile(file);
  return record;
}

export function vapidAuthorization(keys: VapidKeys, endpoint: string): string {
  const audience = new URL(endpoint).origin;
  const header = b64u(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u(Buffer.from(JSON.stringify({
    aud: audience,
    exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60,
    sub: keys.subject,
  })));
  const unsigned = `${header}.${claims}`;
  const signature = sign('sha256', Buffer.from(unsigned), {
    key: createPrivateKey({ key: keys.privateKeyJwk, format: 'jwk' }),
    dsaEncoding: 'ieee-p1363',
  });
  return `vapid t=${unsigned}.${b64u(signature)}, k=${keys.publicKey}`;
}

/** RFC 8291 aes128gcm encryption for a single small record. */
export function encryptPushBody(payload: Buffer, p256dh: string, auth: string): Buffer {
  if (payload.length > MAX_PUSH_BODY) throw new Error('The push payload is too large.');
  const userAgentPublic = unb64u(p256dh);
  const authSecret = unb64u(auth);
  if (userAgentPublic.length !== 65 || userAgentPublic[0] !== 4) throw new Error('The subscription p256dh key is invalid.');
  if (authSecret.length !== 16) throw new Error('The subscription auth secret is invalid.');

  const ephemeral = createECDH('prime256v1');
  const applicationServerPublic = ephemeral.generateKeys();
  const sharedSecret = ephemeral.computeSecret(userAgentPublic);
  const authInfo = Buffer.concat([
    Buffer.from('WebPush: info\0', 'utf8'),
    userAgentPublic,
    applicationServerPublic,
  ]);
  // PRK_key = HKDF-Extract(auth_secret, ecdh_secret)
  const prkKey = createHmac('sha256', authSecret).update(sharedSecret).digest();
  // IKM = HKDF-Expand(PRK_key, "WebPush: info\0" || ua_public || as_public, 32)
  const ikm = hkdfExpand(prkKey, authInfo, 32);

  const salt = randomBytes(16);
  // PRK = HKDF-Extract(salt, IKM)
  const prk = createHmac('sha256', salt).update(ikm).digest();
  const cek = hkdfExpand(prk, 'Content-Encoding: aes128gcm\0', 16);
  const nonce = hkdfExpand(prk, 'Content-Encoding: nonce\0', 12);

  const record = Buffer.concat([payload, Buffer.from([2])]);
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(record), cipher.final(), cipher.getAuthTag()]);

  const recordSize = Buffer.alloc(4);
  recordSize.writeUInt32BE(4_096, 0);
  return Buffer.concat([
    salt,
    recordSize,
    Buffer.from([applicationServerPublic.length]),
    applicationServerPublic,
    ciphertext,
  ]);
}

export function normalizePushSubscription(value: unknown): PushSubscription {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('A push subscription is invalid.');
  const input = value as Record<string, unknown>;
  if (typeof input.endpoint !== 'string' || input.endpoint.length < 12 || input.endpoint.length > 2_048) {
    throw new Error('The push endpoint is invalid.');
  }
  let endpoint: URL;
  try {
    endpoint = new URL(input.endpoint);
  } catch {
    throw new Error('The push endpoint is invalid.');
  }
  if (endpoint.protocol !== 'https:'
    && !(endpoint.protocol === 'http:' && isLoopbackHostname(endpoint.hostname))) {
    throw new Error('Push endpoints must use HTTPS (HTTP is allowed only for a loopback test endpoint).');
  }
  const keys = input.keys;
  if (!keys || typeof keys !== 'object' || Array.isArray(keys)) throw new Error('The push subscription keys are invalid.');
  const keyRecord = keys as Record<string, unknown>;
  if (typeof keyRecord.p256dh !== 'string' || typeof keyRecord.auth !== 'string') {
    throw new Error('The push subscription keys are invalid.');
  }
  const p256dh = unb64u(keyRecord.p256dh);
  const auth = unb64u(keyRecord.auth);
  if (p256dh.length !== 65 || p256dh[0] !== 4) throw new Error('The push p256dh key is invalid.');
  if (auth.length !== 16) throw new Error('The push auth secret is invalid.');
  const expirationTime = input.expirationTime;
  if (expirationTime !== undefined && expirationTime !== null
    && (typeof expirationTime !== 'number' || !Number.isFinite(expirationTime))) {
    throw new Error('The push expiration time is invalid.');
  }
  return {
    endpoint: endpoint.toString(),
    p256dh: keyRecord.p256dh,
    auth: keyRecord.auth,
    expirationTime: typeof expirationTime === 'number' ? expirationTime : null,
  };
}

export async function sendWebPush(subscription: PushSubscription, payload: unknown, keys: VapidKeys): Promise<PushSendResult> {
  let body: Buffer;
  try {
    body = encryptPushBody(Buffer.from(JSON.stringify(payload), 'utf8'), subscription.p256dh, subscription.auth);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  try {
    const response = await fetch(subscription.endpoint, {
      method: 'POST',
      headers: {
        authorization: vapidAuthorization(keys, subscription.endpoint),
        'content-encoding': 'aes128gcm',
        'content-type': 'application/octet-stream',
        'content-length': String(body.length),
        ttl: String(PUSH_TTL_SECONDS),
        urgency: 'high',
      },
      body,
      signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
    });
    // Drain a small error body so the connection can be reused.
    const text = await response.text().catch(() => '');
    return {
      ok: response.ok,
      status: response.status,
      ...(response.ok ? {} : { error: text.slice(0, 300) || `Push service answered ${response.status}.` }),
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
