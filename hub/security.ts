import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

const COOKIE = 'agent_rooms_session';
const SESSION_MS = 12 * 60 * 60 * 1000;
const digest = (value: string) => createHash('sha256').update(value).digest();
const equal = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));

export function createBrowserAuth(adminToken: string, origin: string) {
  const sessions = new Map<string, { csrf: string; expires: number }>();
  const attempts = new Map<string, { count: number; until: number }>();
  const cookie = (value: string, age: number) => `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${origin.startsWith('https:') ? '; Secure' : ''}`;
  const sessionId = (req: IncomingMessage) => {
    const match = (req.headers.cookie ?? '').split(';').map((item) => item.trim())
      .find((item) => item.startsWith(COOKIE + '='));
    return match?.slice(COOKIE.length + 1) ?? '';
  };
  const read = (req: IncomingMessage) => {
    const id = sessionId(req);
    const entry = sessions.get(digest(id).toString('hex'));
    return entry && entry.expires > Date.now() ? entry : null;
  };
  const csrfAllowed = (req: IncomingMessage) => {
    const entry = read(req);
    return Boolean(entry && req.headers.origin === origin
      && typeof req.headers['x-hub-csrf'] === 'string' && equal(req.headers['x-hub-csrf'], entry.csrf));
  };
  return {
    read,
    csrfAllowed,
    authenticate(req: IncomingMessage): boolean {
      const authorization = req.headers.authorization ?? '';
      if (authorization.startsWith('Bearer ')) return equal(authorization.slice(7), adminToken);
      return Boolean(read(req)) && (['GET', 'HEAD'].includes(req.method ?? '') || csrfAllowed(req));
    },
    login(req: IncomingMessage, res: ServerResponse, value: unknown): { status: number; body: unknown } {
      if (req.headers.origin !== origin) return { status: 403, body: { error: 'Same-origin login is required.' } };
      const now = Date.now();
      for (const [key, entry] of attempts) if (entry.until <= now) attempts.delete(key);
      for (const [key, entry] of sessions) if (entry.expires <= now) sessions.delete(key);
      const key = req.socket.remoteAddress ?? 'unknown';
      const rate = attempts.get(key) ?? { count: 0, until: now + 15 * 60_000 };
      if (rate.count >= 10 || attempts.size > 4096) return { status: 429, body: { error: 'Too many login attempts. Try again later.' } };
      if (typeof value !== 'string' || !equal(value, adminToken)) {
        rate.count += 1;
        attempts.set(key, rate);
        return { status: 401, body: { error: 'Invalid admin credential.' } };
      }
      attempts.delete(key);
      if (sessions.size >= 100) return { status: 429, body: { error: 'Too many active sessions.' } };
      // Logging in replaces this browser's previous session.
      sessions.delete(digest(sessionId(req)).toString('hex'));
      const id = randomBytes(32).toString('base64url');
      const csrf = randomBytes(32).toString('base64url');
      sessions.set(digest(id).toString('hex'), { csrf, expires: now + SESSION_MS });
      res.setHeader('Set-Cookie', cookie(id, SESSION_MS / 1000));
      return { status: 200, body: { csrf, expiresAt: now + SESSION_MS } };
    },
    logout(req: IncomingMessage, res: ServerResponse): void {
      sessions.delete(digest(sessionId(req)).toString('hex'));
      res.setHeader('Set-Cookie', cookie('', 0));
    },
  };
}
