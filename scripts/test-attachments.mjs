#!/usr/bin/env node
// End-to-end acceptance test for room image attachments (v1 backend + panel data layer).
//
// This test is written against the frozen contract, not against the
// implementation: it starts the built service against a throwaway store, a
// dummy host callback, and drives the real HTTP surface.
//
// Coverage maps to requirement rev4 §5:
//   1/2  three entries are panel-side; size boundary is here
//   3    type gate incl. SVG and "PNG signature + SVG body"
//   8    agent reachability: wake prompt keeps the attachment line
//   9    Hub projection carries name+bytes only
//   11   the rest of the negative matrix
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'attachment-test-token';
const HEALTH_TIMEOUT_MS = 15_000;
const CHUNK = 32 * 1024;
const MAX_FILE_BYTES = 20 * 1024 * 1024;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const listen = (server, port = 0) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, '127.0.0.1', () => resolve(server.address().port));
});

const closeServer = async (server) => {
  if (!server) return;
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
};

// ---------------------------------------------------------------------------
// Image fixtures. Built by hand so the test needs no binary files and can
// assert exact dimensions.

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const makePng = (width, height) => {
  const buf = Buffer.alloc(33);
  PNG_SIG.copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;   // bit depth
  buf[25] = 6;   // colour type RGBA
  return buf;
};

const makeGif = (width, height, version = 'GIF89a') => {
  const buf = Buffer.alloc(13);
  buf.write(version, 0, 'ascii');
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  return buf;
};

const makeJpeg = (width, height, sofMarker = 0xc0) => {
  const parts = [Buffer.from([0xff, 0xd8])];
  const app0 = Buffer.alloc(2 + 2 + 14);
  app0.writeUInt16BE(0xffe0, 0);
  app0.writeUInt16BE(16, 2);
  app0.write('JFIF\0', 4, 'ascii');
  parts.push(app0);
  const com = Buffer.alloc(2 + 2 + 5);
  com.writeUInt16BE(0xfffe, 0);
  com.writeUInt16BE(7, 2);
  com.write('note', 4, 'ascii');
  parts.push(com);
  const sof = Buffer.alloc(2 + 2 + 15);
  sof.writeUInt16BE(0xff00 | sofMarker, 0);
  sof.writeUInt16BE(17, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  parts.push(sof);
  return Buffer.concat(parts);
};

const makeWebpLossy = (width, height) => {
  const buf = Buffer.alloc(32);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(24, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8 ', 12, 'ascii');
  buf.writeUInt32LE(12, 16);
  buf[23] = 0x9d;
  buf[24] = 0x01;
  buf[25] = 0x2a;
  buf.writeUInt16LE(width, 26);
  buf.writeUInt16LE(height, 28);
  return buf;
};

const makeWebpLossless = (width, height) => {
  const buf = Buffer.alloc(26);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(18, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8L', 12, 'ascii');
  buf.writeUInt32LE(10, 16);
  buf[20] = 0x2f;
  const bits = ((width - 1) & 0x3fff) | ((((height - 1) & 0x3fff)) << 14);
  buf.writeUInt32LE(bits >>> 0, 21);
  return buf;
};

const makeWebpExtended = (width, height) => {
  const buf = Buffer.alloc(32);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(24, 4);
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8X', 12, 'ascii');
  buf.writeUInt32LE(10, 16);
  const w = width - 1;
  const h = height - 1;
  buf[24] = w & 0xff; buf[25] = (w >> 8) & 0xff; buf[26] = (w >> 16) & 0xff;
  buf[27] = h & 0xff; buf[28] = (h >> 8) & 0xff; buf[29] = (h >> 16) & 0xff;
  return buf;
};

/** Keep a header valid but pad the body so the file exercises chunking. */
const padTo = (header, totalBytes) => {
  if (header.length >= totalBytes) return header;
  return Buffer.concat([header, Buffer.alloc(totalBytes - header.length, 0x41)]);
};

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

// ---------------------------------------------------------------------------

const startHost = () => {
  const calls = [];
  const state = { failSend: false };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let payload = null;
      try { payload = JSON.parse(raw); } catch { /* keep null */ }
      const method = payload?.method ?? null;
      const input = payload?.input ?? null;
      calls.push({ at: Date.now(), method, input });
      const respond = (body) => {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(body));
      };
      if (method === 'sessions.status') {
        respond({ result: { status: 'idle' } });
        return;
      }
      if (method === 'sessions.send' && state.failSend) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: { code: 'HOST_UNAVAILABLE', message: 'test host refusal' } }));
        return;
      }
      if (method === 'sessions.send') {
        respond({ result: { sent: true } });
        return;
      }
      respond({ result: { delivered: true } });
    });
  });
  return { server, calls, state };
};

const createClient = (baseUrl) => async (method, pathname, options = {}) => {
  const { body, auth = true, timeout = 30_000, binary = false } = options;
  const headers = {};
  if (auth) headers.Authorization = `Bearer ${TOKEN}`;
  let payload;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json; charset=utf-8';
    payload = JSON.stringify(body);
  }
  const response = await fetch(`${baseUrl}${pathname}`, {
    method, headers, body: payload, signal: AbortSignal.timeout(timeout),
  });
  if (binary) {
    const bytes = Buffer.from(await response.arrayBuffer());
    return { status: response.status, headers: response.headers, bytes, text: bytes.toString('utf8') };
  }
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { method, path: pathname, status: response.status, text, json, headers: response.headers };
};

const startService = ({ port, callbackUrl, dataDir }) => {
  const child = spawn(process.execPath, ['service/main.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      OPENCHAMBER_SERVICE_PORT: String(port),
      OPENCHAMBER_SERVICE_TOKEN: TOKEN,
      OPENCHAMBER_HOST_CALLBACK_URL: callbackUrl,
      OPENCHAMBER_AGENT_ROOMS_DIR: dataDir,
      OPENCHAMBER_AGENT_ROOMS_LEADS_DIR: path.join(dataDir, 'leads'),
      // Mention wakes are what the acceptance test inspects; off mode would
      // suppress the prompt entirely.
      OPENCHAMBER_AGENT_ROOMS_WAKE_AGENT_MODE: 'legacy',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const logs = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { logs.stdout += chunk; });
  child.stderr.on('data', (chunk) => { logs.stderr += chunk; });
  const state = { exited: false, code: null, signal: null };
  child.once('exit', (code, signal) => { state.exited = true; state.code = code; state.signal = signal; });
  return { child, logs, state };
};

const waitForHealth = async (api, service) => {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  let last = 'no request attempted';
  while (Date.now() < deadline) {
    if (service.state.exited) {
      throw new Error(
        `service exited before becoming healthy (code=${service.state.code})\n`
        + `--- stdout ---\n${service.logs.stdout || '(empty)'}\n--- stderr ---\n${service.logs.stderr || '(empty)'}`,
      );
    }
    try {
      const response = await api('GET', '/health', { timeout: 1_500 });
      if (response.status === 200) return response;
      last = `HTTP ${response.status} body=${response.text}`;
    } catch (error) {
      last = `${error.name}: ${error.message}`;
    }
    await sleep(100);
  }
  throw new Error(
    `service did not answer /health in ${HEALTH_TIMEOUT_MS} ms; last: ${last}\n`
    + `--- stdout ---\n${service.logs.stdout || '(empty)'}\n--- stderr ---\n${service.logs.stderr || '(empty)'}`,
  );
};

const stopService = async (service) => {
  if (!service || service.state.exited) return;
  spawnSync('taskkill', ['/pid', String(service.child.pid), '/T', '/F'], { stdio: 'ignore' });
  const deadline = Date.now() + 5_000;
  while (!service.state.exited && Date.now() < deadline) await sleep(50);
};

// ---------------------------------------------------------------------------

let failures = 0;
let passes = 0;
const pending = [];

function check(label, fn) {
  pending.push({ label, fn });
}

async function runChecks() {
  for (const { label, fn } of pending) {
    try {
      await fn();
      passes += 1;
      console.log(`PASS  ${label}`);
    } catch (error) {
      failures += 1;
      console.log(`FAIL  ${label}`);
      console.log(`      ${String(error?.message ?? error).split('\n').join('\n      ')}`);
    }
  }
}

const expectStatus = (response, status, label = '') => {
  assert.equal(
    response.status, status,
    `${label} expected HTTP ${status}, got ${response.status}: ${response.text?.slice(0, 400)}`,
  );
};

const expectCode = (response, code) => {
  assert.equal(
    response.json?.code, code,
    `expected code ${code}, got ${JSON.stringify(response.json)?.slice(0, 400)}`,
  );
};

// A helper that drives the whole chunked upload of one buffer.
const uploadAll = async (api, roomId, name, bytes) => {
  const digest = sha256(bytes);
  const created = await api('POST', `/rooms/${roomId}/attachments`, {
    body: { name, bytes: bytes.length, sha256: digest },
  });
  expectStatus(created, 201, `create ${name}`);
  const id = created.json?.attachment?.id;
  assert.ok(typeof id === 'string', `create ${name} returned no id: ${created.text.slice(0, 200)}`);
  assert.equal(created.json.chunkBytes, CHUNK, 'create must advertise the 32 KiB chunk size');

  let offset = 0;
  while (offset < bytes.length) {
    const slice = bytes.subarray(offset, Math.min(offset + CHUNK, bytes.length));
    const answer = await api('PATCH', `/rooms/${roomId}/attachments/${id}`, {
      body: { offset, data: slice.toString('base64') },
    });
    expectStatus(answer, 200, `chunk at ${offset} of ${name}`);
    offset += slice.length;
    assert.equal(answer.json.received, offset, `received must equal the bytes accepted (${name} @${offset})`);
  }
  const last = await api('PATCH', `/rooms/${roomId}/attachments/${id}`, {
    body: { offset: 0, data: bytes.subarray(0, 1).toString('base64') },
  });
  // Replaying the first byte is an exact-replay case, not an error.
  assert.ok([200, 409].includes(last.status), `replay answered ${last.status}`);
  return id;
};

// A room of its own for a check that leaves unfinished drafts behind. One room
// allows only 8 pending uploads (AR_ATTACHMENT_TOO_MANY_PENDING), so checks
// that create drafts and never publish them must not share the main room.
const draftRoom = async (api, label) => {
  const answer = await api('POST', '/rooms', { body: { name: label } });
  expectStatus(answer, 200, `create room ${label}`);
  return answer.json.room.id;
};

// ---------------------------------------------------------------------------

async function main() {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-rooms-att-e2e-'));
  const host = startHost();
  const hostPort = await listen(host.server);
  const callbackUrl = `http://127.0.0.1:${hostPort}/host`;
  const port = await (async () => {
    const probe = net.createServer();
    const p = await listen(probe);
    await new Promise((resolve) => probe.close(resolve));
    return p;
  })();

  const service = startService({ port, callbackUrl, dataDir });
  const api = createClient(`http://127.0.0.1:${port}`);

  let roomId = null;
  let agentSessionId = null;
  const uploaded = {};

  try {
    await waitForHealth(api, service);

    // -- room + agent member ------------------------------------------------
    const room = await api('POST', '/rooms', { body: { name: 'attach' } });
    expectStatus(room, 200, 'create room');
    roomId = room.json?.room?.id;
    assert.ok(typeof roomId === 'string' && roomId.startsWith('r_'), `bad room id ${roomId}`);

    agentSessionId = 'ses_attachmenttestagent01';
    const joined = await api('POST', `/rooms/${roomId}/join`, {
      body: { sessionId: agentSessionId, handle: 'shot' },
    });
    expectStatus(joined, 200, 'join agent');

    // ---------------------------------------------------------------------
    // 1. Four formats upload, get sniffed dimensions and the right extension.
    // ---------------------------------------------------------------------
    const formats = [
      ['pixel.png', padTo(makePng(1280, 720), 4096), 'image/png', 'png', 1280, 720],
      ['photo.jpg', padTo(makeJpeg(1920, 1080, 0xc0), 8192), 'image/jpeg', 'jpg', 1920, 1080],
      ['progressive.jpg', padTo(makeJpeg(800, 600, 0xc2), 4096), 'image/jpeg', 'jpg', 800, 600],
      ['anim.gif', padTo(makeGif(320, 240), 2048), 'image/gif', 'gif', 320, 240],
      ['lossy.webp', padTo(makeWebpLossy(640, 480), 4096), 'image/webp', 'webp', 640, 480],
      ['lossless.webp', padTo(makeWebpLossless(300, 200), 4096), 'image/webp', 'webp', 300, 200],
      ['extended.webp', padTo(makeWebpExtended(2048, 1536), 4096), 'image/webp', 'webp', 2048, 1536],
    ];

    for (const [name, bytes, mime, ext, width, height] of formats) {
      check(`format ${name} uploads and is sniffed as ${mime} ${width}x${height}`, async () => {
        const id = await uploadAll(api, roomId, name, bytes);
        uploaded[name] = { id, bytes, mime, ext, width, height };

        // The file lands on disk with the sniffed extension, never .bin.
        const dir = path.join(dataDir, 'attachments', roomId);
        const entries = await fs.readdir(dir);
        assert.ok(entries.includes(`${id}.${ext}`), `expected ${id}.${ext} in ${entries.join(', ')}`);
        assert.ok(!entries.some((entry) => entry.endsWith('.bin')), 'no .bin file may exist');

        // A draft is not downloadable: the contract reserves both readers for
        // sent attachments (unsent -> 404), and the panel previews its own
        // local bytes, so the service never has to serve an unpublished file.
        const draftRaw = await api('GET', `/rooms/${roomId}/attachments/${id}/raw`, { binary: true });
        expectStatus(draftRaw, 404, `draft raw ${name}`);
        const draftChunk = await api('GET', `/rooms/${roomId}/attachments/${id}?offset=0`);
        expectStatus(draftChunk, 404, `draft chunk ${name}`);
      });
    }

    // ---------------------------------------------------------------------
    // 2. Attachment-only post, then the message carries the full ref.
    // ---------------------------------------------------------------------
    check('an attachment-only post is accepted and projects mime and size', async () => {
      const png = uploaded['pixel.png'];
      const posted = await api('POST', `/rooms/${roomId}/post`, {
        body: { text: '', attachments: [png.id] },
      });
      expectStatus(posted, 200, 'attachment-only post');
      assert.equal(posted.json.message.text, '', 'text stays empty');
      assert.equal(posted.json.message.attachments.length, 1, 'one attachment projected');
      const ref = posted.json.message.attachments[0];
      assert.equal(ref.id, png.id, 'attachment id');
      assert.equal(ref.mime, 'image/png', 'attachment mime');
      assert.equal(ref.width, 1280, 'attachment width');
      assert.equal(ref.height, 720, 'attachment height');
      assert.equal(ref.name, 'pixel.png', 'attachment name');
      // The local path must never be part of the API projection.
      assert.ok(!('localPath' in ref) && !('path' in ref), 'no local path in the projection');

      // A sent attachment is readable: the raw download is byte-identical and
      // carries the safety headers, and the JSON chunk fallback serves the same
      // bytes with the same metadata.
      const raw = await api('GET', `/rooms/${roomId}/attachments/${png.id}/raw`, { binary: true });
      expectStatus(raw, 200, 'raw after send');
      assert.equal(raw.headers.get('content-type'), png.mime, 'raw content-type');
      assert.equal(raw.headers.get('content-length'), String(png.bytes.length), 'raw content-length');
      assert.equal(raw.headers.get('x-content-type-options'), 'nosniff', 'raw nosniff');
      assert.match(String(raw.headers.get('cache-control')), /immutable/, 'raw cache-control');
      assert.ok(raw.bytes.equals(png.bytes), 'raw bytes must be identical');

      const chunk = await api('GET', `/rooms/${roomId}/attachments/${png.id}?offset=0`);
      expectStatus(chunk, 200, 'chunk after send');
      assert.equal(chunk.json.attachment.mime, png.mime, 'chunk mime');
      assert.equal(chunk.json.attachment.width, png.width, 'chunk width');
      assert.equal(chunk.json.attachment.height, png.height, 'chunk height');
      assert.equal(chunk.json.offset, 0, 'chunk offset echoed');
      assert.equal(
        chunk.json.nextOffset, Math.min(CHUNK, png.bytes.length), 'chunk nextOffset',
      );
      assert.ok(
        Buffer.from(chunk.json.data, 'base64').equals(png.bytes.subarray(0, CHUNK)),
        'chunk bytes must match the first 32 KiB',
      );

      // The `?raw=1` spelling of the same route answers the identical bytes.
      const rawQuery = await api('GET', `/rooms/${roomId}/attachments/${png.id}?raw=1`, { binary: true });
      expectStatus(rawQuery, 200, 'raw via ?raw=1');
      assert.equal(rawQuery.headers.get('content-type'), png.mime, '?raw=1 content-type');
      assert.ok(rawQuery.bytes.equals(png.bytes), '?raw=1 bytes must be identical');
    });

    check('a message with neither text nor attachments is still rejected', async () => {
      const answer = await api('POST', `/rooms/${roomId}/post`, { body: { text: '' } });
      expectStatus(answer, 400, 'empty post');
    });

    // ---------------------------------------------------------------------
    // 3. Idempotent retry via clientPostId.
    // ---------------------------------------------------------------------
    check('clientPostId makes a retry idempotent and a changed payload a 409', async () => {
      const webp = uploaded['lossy.webp'];
      const body = { text: 'look', attachments: [webp.id], clientPostId: 'att-e2e-post-1' };
      const first = await api('POST', `/rooms/${roomId}/post`, { body });
      expectStatus(first, 200, 'first idempotent post');
      const second = await api('POST', `/rooms/${roomId}/post`, { body });
      expectStatus(second, 200, 'replayed post');
      assert.equal(second.json.message.id, first.json.message.id, 'replay returns the original message');

      const changed = await api('POST', `/rooms/${roomId}/post`, {
        body: { ...body, text: 'different' },
      });
      expectStatus(changed, 409, 'changed payload with the same clientPostId');
    });

    // ---------------------------------------------------------------------
    // 4. The wake prompt keeps the attachment line (requirement 8).
    // ---------------------------------------------------------------------
    check('the wake prompt carries the absolute path and survives truncation', async () => {
      // A long message pushes the prompt towards the budget; the attachment
      // block must still be present.
      const gif = uploaded['anim.gif'];
      const posted = await api('POST', `/rooms/${roomId}/post`, {
        body: {
          text: 'x'.repeat(5_000),
          attachments: [gif.id],
          mentions: ['shot'],
        },
      });
      expectStatus(posted, 200, 'mention post');

      // The service debounces agent wakes; poll the recorded host calls.
      const deadline = Date.now() + 20_000;
      let prompt = null;
      while (Date.now() < deadline && !prompt) {
        const send = host.calls.filter((call) => call.method === 'sessions.send').at(-1);
        if (send && String(send.input?.prompt ?? '').includes('[图片]')) {
          prompt = String(send.input.prompt);
        }
        if (!prompt) await sleep(250);
      }
      assert.ok(prompt, 'no wake prompt with an attachment line was sent');

      const expectedPath = path.join(dataDir, 'attachments', roomId, `${gif.id}.gif`);
      assert.ok(prompt.includes('[图片]'), 'prompt must carry the attachment marker');
      assert.ok(prompt.includes(expectedPath), `prompt must carry the absolute path ${expectedPath}`);
      assert.ok(prompt.includes('(image/gif, 320×240, 2048 B)'), 'prompt must carry mime, size and bytes');
      // Truncation must not be what removed it: the marker has to sit in the
      // part the host actually received.
      assert.ok(prompt.length <= 8_100, `prompt grew past the 8000 budget (${prompt.length})`);
      // The "read the room" instruction must survive too.
      assert.ok(prompt.includes('Read the room with room_read'), 'the read-the-room hint must survive');
    });

    // ---------------------------------------------------------------------
    // 5. Type gate: SVG, HTML, PNG-prefixed SVG, truncation.
    // ---------------------------------------------------------------------
    const rejected = [
      ['svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')],
      ['html', Buffer.from('<html><body>hello</body></html>')],
      ['png-prefixed-svg', Buffer.concat([PNG_SIG, Buffer.from('<svg><script>alert(1)</script></svg>')])],
      ['png-fake-ihdr-svg', Buffer.concat([makePng(100, 100), Buffer.from('<svg><script>alert(1)</script></svg>')])],
      // A zero-byte file is refused at create time (create requires a positive
      // image), so it never reaches the sniff gate.
      ['truncated-png', PNG_SIG],
      ['wrong-ihdr-length', (() => {
        const buf = makePng(10, 10);
        buf.writeUInt32BE(99, 8);
        return buf;
      })()],
      ['zero-width-png', makePng(0, 100)],
      ['oversize-png', makePng(70000, 100)],
      ['pdf', Buffer.from('%PDF-1.7\n')],
    ];

    for (const [label, bytes] of rejected) {
      check(`rejects ${label}`, async () => {
        const answer = await api('POST', `/rooms/${roomId}/attachments`, {
          body: { name: `${label}.png`, bytes: bytes.length, sha256: sha256(bytes) },
        });
        expectStatus(answer, 201, `create ${label}`);
        const id = answer.json.attachment.id;
        let offset = 0;
        let final = null;
        while (offset < bytes.length) {
          const slice = bytes.subarray(offset, Math.min(offset + CHUNK, bytes.length));
          final = await api('PATCH', `/rooms/${roomId}/attachments/${id}`, {
            body: { offset, data: slice.toString('base64') },
          });
          offset += slice.length;
        }
        // A zero-length declaration cannot be completed at all.
        if (!final) final = await api('PATCH', `/rooms/${roomId}/attachments/${id}`, {
          body: { offset: 0, data: 'AAAA' },
        });
        assert.equal(final.status, 400, `${label} must be refused: ${final.text.slice(0, 300)}`);
        expectCode(final, 'AR_ATTACHMENT_NOT_IMAGE');

        // The rejected .part must not linger.
        const dir = path.join(dataDir, 'attachments', roomId);
        const entries = await fs.readdir(dir);
        assert.ok(!entries.includes(`${id}.part`), `${label}: the partial file must be removed`);
      });
    }

    check('a MIME lie is ignored: the sniffed type wins', async () => {
      // Send JPEG bytes but claim the name .png. The extension must follow the
      // sniffed type, not the name.
      const jpegBytes = padTo(makeJpeg(64, 48), 2048);
      const id = await uploadAll(api, roomId, 'actually-a-jpeg.png', jpegBytes);
      const dir = path.join(dataDir, 'attachments', roomId);
      const entries = await fs.readdir(dir);
      assert.ok(entries.includes(`${id}.jpg`), `expected ${id}.jpg, got ${entries.join(', ')}`);
      assert.ok(!entries.includes(`${id}.png`), 'the claimed .png extension must not be used');
    });

    // ---------------------------------------------------------------------
    // 6. Size boundary, validation and quota.
    // ---------------------------------------------------------------------
    check('exactly 20 MiB is accepted chunk by chunk', async () => {
      // Own room: this 20 MiB file is never published, and the main room has
      // only 8 pending slots for the whole run.
      const limitRoomId = await draftRoom(api, 'attach-limit');
      const total = MAX_FILE_BYTES;
      const header = makePng(64, 64);
      const created = await api('POST', `/rooms/${limitRoomId}/attachments`, {
        body: { name: 'at-limit.png', bytes: total, sha256: (() => {
          // Compute the digest without holding two copies of 20 MiB.
          const hash = createHash('sha256');
          hash.update(header);
          hash.update(Buffer.alloc(total - header.length, 0x41));
          return hash.digest('hex');
        })() },
      });
      expectStatus(created, 201, 'create 20 MiB');
      const id = created.json.attachment.id;

      let offset = 0;
      const filler = Buffer.alloc(CHUNK, 0x41);
      while (offset < total) {
        const remaining = total - offset;
        const data = offset === 0
          ? header.subarray(0, Math.min(header.length, remaining))
          : (remaining >= CHUNK ? filler : Buffer.alloc(remaining, 0x41));
        const answer = await api('PATCH', `/rooms/${limitRoomId}/attachments/${id}`, {
          body: { offset, data: data.toString('base64') },
        });
        expectStatus(answer, 200, `20 MiB chunk at ${offset}`);
        offset += data.length;
      }
      const dir = path.join(dataDir, 'attachments', limitRoomId);
      const stat = await fs.stat(path.join(dir, `${id}.png`));
      assert.equal(stat.size, total, 'the completed file is exactly 20 MiB');
    });

    check('20 MiB + 1 is refused with a limit detail', async () => {
      const answer = await api('POST', `/rooms/${roomId}/attachments`, {
        body: { name: 'too-big.png', bytes: MAX_FILE_BYTES + 1, sha256: 'a'.repeat(64) },
      });
      expectStatus(answer, 413, 'over-limit create');
      expectCode(answer, 'AR_ATTACHMENT_TOO_LARGE');
      assert.equal(answer.json.limitBytes, MAX_FILE_BYTES, 'limitBytes detail');
    });

    check('path traversal and control characters are refused', async () => {
      for (const name of ['../../etc/passwd', '..\\..\\win.ini', 'a\u0000b.png', '.', '..', 'x'.repeat(181)]) {
        const answer = await api('POST', `/rooms/${roomId}/attachments`, {
          body: { name, bytes: 10, sha256: 'a'.repeat(64) },
        });
        assert.equal(answer.status, 400, `name ${JSON.stringify(name)} answered ${answer.status}`);
        expectCode(answer, 'AR_ATTACHMENT_INVALID_NAME');
      }
    });

    check('a malformed sha256 is refused', async () => {
      for (const digest of ['abc', 'A'.repeat(64), 'g'.repeat(64)]) {
        const answer = await api('POST', `/rooms/${roomId}/attachments`, {
          body: { name: 'x.png', bytes: 10, sha256: digest },
        });
        assert.equal(answer.status, 400, `digest ${digest} answered ${answer.status}`);
      }
    });

    check('an attachment name carrying a session id is refused', async () => {
      const answer = await api('POST', `/rooms/${roomId}/attachments`, {
        body: { name: 'shot ses_abc123def.png', bytes: 10, sha256: 'a'.repeat(64) },
      });
      expectStatus(answer, 400, 'session id in name');
    });

    check('chunk offsets must be exact and replays must match', async () => {
      const bytes = padTo(makePng(32, 32), CHUNK * 2);
      const created = await api('POST', `/rooms/${roomId}/attachments`, {
        body: { name: 'offset.png', bytes: bytes.length, sha256: sha256(bytes) },
      });
      expectStatus(created, 201, 'create offset case');
      const id = created.json.attachment.id;

      const skipped = await api('PATCH', `/rooms/${roomId}/attachments/${id}`, {
        body: { offset: CHUNK, data: bytes.subarray(CHUNK, CHUNK * 2).toString('base64') },
      });
      expectStatus(skipped, 409, 'offset jump');
      expectCode(skipped, 'AR_ATTACHMENT_OFFSET');
      assert.equal(skipped.json.expected, 0, 'expected offset detail');

      const first = await api('PATCH', `/rooms/${roomId}/attachments/${id}`, {
        body: { offset: 0, data: bytes.subarray(0, CHUNK).toString('base64') },
      });
      expectStatus(first, 200, 'first chunk');

      const replay = await api('PATCH', `/rooms/${roomId}/attachments/${id}`, {
        body: { offset: 0, data: bytes.subarray(0, CHUNK).toString('base64') },
      });
      expectStatus(replay, 200, 'exact replay');

      const conflicting = Buffer.from(bytes.subarray(0, CHUNK));
      conflicting[10] ^= 0xff;
      const conflict = await api('PATCH', `/rooms/${roomId}/attachments/${id}`, {
        body: { offset: 0, data: conflicting.toString('base64') },
      });
      expectStatus(conflict, 409, 'conflicting replay');
      expectCode(conflict, 'AR_ATTACHMENT_CONFLICT');
    });

    check('a checksum mismatch resets the upload so it can be retried', async () => {
      // Its own room: the draft is deliberately left unfinished and never
      // published, so it must not consume a main-room pending slot.
      const shaRoomId = await draftRoom(api, 'attach-checksum');
      const bytes = padTo(makePng(48, 48), 1024);
      const created = await api('POST', `/rooms/${shaRoomId}/attachments`, {
        body: { name: 'bad-sha.png', bytes: bytes.length, sha256: 'b'.repeat(64) },
      });
      expectStatus(created, 201, 'create bad sha');
      const id = created.json.attachment.id;
      const answer = await api('PATCH', `/rooms/${shaRoomId}/attachments/${id}`, {
        body: { offset: 0, data: bytes.toString('base64') },
      });
      expectStatus(answer, 422, 'checksum mismatch');
      expectCode(answer, 'AR_ATTACHMENT_CHECKSUM');

      // After the reset the same id accepts bytes from offset 0 again.
      const retry = await api('PATCH', `/rooms/${shaRoomId}/attachments/${id}`, {
        body: { offset: 0, data: bytes.subarray(0, 16).toString('base64') },
      });
      expectStatus(retry, 200, 'retry after reset');
      assert.equal(retry.json.received, 16, 'received was reset before the retry');
    });

    check('an unfinished upload cannot be posted', async () => {
      // Its own room: the draft below is never published and would otherwise
      // consume one of the main room's 8 pending slots.
      const draftRoomId = await draftRoom(api, 'attach-unfinished');
      const bytes = padTo(makePng(16, 16), 512);
      const created = await api('POST', `/rooms/${draftRoomId}/attachments`, {
        body: { name: 'half.png', bytes: bytes.length, sha256: sha256(bytes) },
      });
      expectStatus(created, 201, 'create half');
      const id = created.json.attachment.id;
      await api('PATCH', `/rooms/${draftRoomId}/attachments/${id}`, {
        body: { offset: 0, data: bytes.subarray(0, 100).toString('base64') },
      });
      const posted = await api('POST', `/rooms/${draftRoomId}/post`, {
        body: { text: '', attachments: [id] },
      });
      expectStatus(posted, 409, 'incomplete post');
      expectCode(posted, 'AR_ATTACHMENT_INCOMPLETE');
    });

    check('five attachments in one message are refused', async () => {
      const id = uploaded['progressive.jpg'].id;
      const posted = await api('POST', `/rooms/${roomId}/post`, {
        body: { text: 'five', attachments: [id, id, id, id, id] },
      });
      expectStatus(posted, 400, 'five attachments');
    });

    check('an unknown attachment id is refused, and a cross-room id is a 404', async () => {
      const bogus = await api('GET', '/rooms/r_nosuchroom/attachments/f_000000000000000000000000/raw', { binary: true });
      assert.ok([400, 404].includes(bogus.status), `unknown room answered ${bogus.status}`);

      const other = await api('POST', '/rooms', { body: { name: 'other' } });
      const otherId = other.json.room.id;
      const png = uploaded['pixel.png'];
      const cross = await api('GET', `/rooms/${otherId}/attachments/${png.id}/raw`, { binary: true });
      expectStatus(cross, 404, 'cross-room raw');
    });

    check('a sent attachment cannot be deleted or patched', async () => {
      const png = uploaded['pixel.png'];
      const removed = await api('DELETE', `/rooms/${roomId}/attachments/${png.id}`);
      expectStatus(removed, 409, 'delete a sent attachment');
      const patched = await api('PATCH', `/rooms/${roomId}/attachments/${png.id}`, {
        body: { offset: 0, data: 'AAAA' },
      });
      expectStatus(patched, 409, 'patch a sent attachment');
    });

    check('every attachment route requires the service token', async () => {
      const png = uploaded['pixel.png'];
      const routes = [
        ['GET', `/rooms/${roomId}/attachments/${png.id}/raw`],
        ['GET', `/rooms/${roomId}/attachments/${png.id}?offset=0`],
        ['POST', `/rooms/${roomId}/attachments`],
        ['DELETE', `/rooms/${roomId}/attachments/${png.id}`],
      ];
      for (const [method, route] of routes) {
        const answer = await api(method, route, { auth: false });
        expectStatus(answer, 401, `${method} ${route} without a token`);
      }
    });

    // ---------------------------------------------------------------------
    // 7. Hub projection: name + bytes only, never a path.
    // ---------------------------------------------------------------------
    check('hub sync projects attachments to name and bytes only', async () => {
      const shared = await api('PATCH', `/rooms/${roomId}`, { body: { remote: true } });
      expectStatus(shared, 200, 'share room');

      const sync = await api('GET', `/sync/rooms/${roomId}/messages?limit=200`);
      expectStatus(sync, 200, 'hub sync');
      const withAttachment = sync.json.messages.find((message) => Array.isArray(message.attachments));
      assert.ok(withAttachment, 'the sync must carry a message with attachments');

      for (const message of sync.json.messages) {
        if (!Array.isArray(message.attachments)) continue;
        for (const attachment of message.attachments) {
          const keys = Object.keys(attachment).sort();
          assert.deepEqual(keys, ['bytes', 'name'], `hub attachment keys ${keys.join(',')}`);
        }
      }
      // Nothing anywhere in the payload may contain the store path.
      assert.ok(!sync.text.includes(dataDir), 'the sync payload must not contain the data directory');
      assert.ok(!/localPath|rawPath|"path"/.test(sync.text), 'the sync payload must not contain a path field');
    });

    check('a remote post carrying attachments is refused', async () => {
      // The Hub drives `POST /sync/rooms/:id/message` with a commandId. It must
      // reject attachments before the idempotency lookup so a replayed remote
      // command cannot smuggle one in either.
      const png = uploaded['pixel.png'];
      const remoteBody = {
        commandId: 'cmd_att_remote_1',
        expiresAt: Date.now() + 60_000,
        text: 'from the hub',
        attachments: [png.id],
      };
      const answer = await api('POST', `/sync/rooms/${roomId}/message`, { body: remoteBody });
      expectStatus(answer, 400, 'remote attachment post');

      // Same command without attachments must still work, and re-sending it
      // without attachments must stay idempotent (proves the guard is about
      // attachments, not about remote posts in general).
      const plainBody = { ...remoteBody, attachments: undefined };
      const plain = await api('POST', `/sync/rooms/${roomId}/message`, { body: plainBody });
      expectStatus(plain, 200, 'remote text-only post');
      const replay = await api('POST', `/sync/rooms/${roomId}/message`, { body: plainBody });
      expectStatus(replay, 200, 'remote text-only replay');
      assert.equal(replay.json.message.id, plain.json.message.id, 'remote replay is idempotent');

      // And the same command id carrying attachments is still refused.
      const smuggle = await api('POST', `/sync/rooms/${roomId}/message`, {
        body: { ...plainBody, attachments: [png.id] },
      });
      expectStatus(smuggle, 400, 'remote replay with attachments');
    });

    check('D6: a Chinese attachment name survives being split across TCP chunks', async () => {
      // The name is what the old `body += chunk` reader corrupted: each Chinese
      // character is 3 UTF-8 bytes, so a chunk boundary inside one decoded to
      // U+FFFD. Send the JSON body in two writes split inside the first
      // character and require the stored name to be byte-exact.
      const bytes = padTo(makePng(20, 20), 256);
      const body = JSON.stringify({
        name: '报告截图.png', bytes: bytes.length, sha256: sha256(bytes),
      });
      const splitAt = body.indexOf('报') + 1; // inside the 3-byte sequence
      assert.ok(splitAt > 1 && splitAt < body.length, 'the split point must be inside the name');

      const answer = await new Promise((resolve, reject) => {
        const request = http.request({
          host: '127.0.0.1',
          port,
          path: `/rooms/${roomId}/attachments`,
          method: 'POST',
          headers: {
            Authorization: `Bearer ${TOKEN}`,
            'Content-Type': 'application/json; charset=utf-8',
            // A byte length is required, so the two halves must be written as
            // raw UTF-8 buffers rather than a re-encoded string.
            'Content-Length': Buffer.byteLength(body, 'utf8'),
          },
        }, (response) => {
          const parts = [];
          response.on('data', (chunk) => parts.push(chunk));
          response.on('end', () => {
            const text = Buffer.concat(parts).toString('utf8');
            let json;
            try { json = JSON.parse(text); } catch { json = undefined; }
            resolve({ status: response.statusCode, text, json });
          });
        });
        request.on('error', reject);
        const raw = Buffer.from(body, 'utf8');
        request.write(raw.subarray(0, splitAt));
        setTimeout(() => {
          request.write(raw.subarray(splitAt));
          request.end();
        }, 60);
      });

      expectStatus(answer, 201, 'chunk-split create');
      assert.equal(answer.json.attachment.name, '报告截图.png', 'the name must be stored byte-exact');
      assert.ok(!answer.text.includes('\uFFFD'), `the response must not contain U+FFFD: ${answer.text}`);

      // And the name survives the round trip through the message log.
      const created = answer.json.attachment.id;
      let offset = 0;
      while (offset < bytes.length) {
        const slice = bytes.subarray(offset, Math.min(offset + CHUNK, bytes.length));
        const chunk = await api('PATCH', `/rooms/${roomId}/attachments/${created}`, {
          body: { offset, data: slice.toString('base64') },
        });
        expectStatus(chunk, 200, `chunk-split upload @${offset}`);
        offset += slice.length;
      }
      const posted = await api('POST', `/rooms/${roomId}/post`, {
        body: { text: '', attachments: [created] },
      });
      expectStatus(posted, 200, 'chunk-split post');
      assert.equal(posted.json.message.attachments[0].name, '报告截图.png', 'the posted name must be byte-exact');
    });

    check('backup and restore carry the attachment store', async () => {
      // Requirement §5.4: whatever the documented backup covers must include
      // <dataDir>/attachments, so a restored data directory still serves a
      // previously sent image. This copies the tree the way a backup would,
      // then reads the file back from the copy and compares the bytes.
      const png = uploaded['pixel.png'];
      const sourceDir = path.join(dataDir, 'attachments', roomId);
      const backupDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-rooms-att-backup-'));
      try {
        const restoredDir = path.join(backupDir, 'attachments', roomId);
        await fs.mkdir(restoredDir, { recursive: true });
        for (const entry of await fs.readdir(sourceDir)) {
          await fs.copyFile(path.join(sourceDir, entry), path.join(restoredDir, entry));
        }
        // The index must still parse under the store's strict rules.
        const index = JSON.parse(await fs.readFile(path.join(restoredDir, 'index.json'), 'utf8'));
        assert.equal(index.v, 1, 'the backed-up index keeps its version');
        const stored = index.files.find((file) => file.id === png.id);
        assert.ok(stored, 'the sent attachment is in the backed-up index');
        assert.equal(stored.messageId !== undefined, true, 'the sent attachment keeps its message id');
        assert.equal(stored.ext, 'png', 'the backed-up entry keeps the sniffed extension');
        const restoredBytes = await fs.readFile(path.join(restoredDir, `${png.id}.png`));
        assert.ok(restoredBytes.equals(png.bytes), 'the backed-up bytes are identical');
        // The completed attachment itself must not still be a .part draft. The
        // room may legitimately hold other unfinished drafts, so the assertion
        // is scoped to this file rather than to the whole directory.
        assert.ok(
          !(await fs.readdir(restoredDir)).includes(`${png.id}.part`),
          'the completed attachment is not left behind as a .part draft',
        );
      } finally {
        await fs.rm(backupDir, { recursive: true, force: true });
      }
    });

    // ---------------------------------------------------------------------
    // 8. Per-room pending cap.
    // ---------------------------------------------------------------------
    check('the ninth pending upload in one room is refused', async () => {
      const fresh = await api('POST', '/rooms', { body: { name: 'pending' } });
      const freshId = fresh.json.room.id;
      const bytes = padTo(makePng(8, 8), 64);
      const digest = sha256(bytes);
      for (let index = 0; index < 8; index += 1) {
        const created = await api('POST', `/rooms/${freshId}/attachments`, {
          body: { name: `p${index}.png`, bytes: bytes.length, sha256: digest },
        });
        expectStatus(created, 201, `pending create ${index}`);
      }
      const ninth = await api('POST', `/rooms/${freshId}/attachments`, {
        body: { name: 'p8.png', bytes: bytes.length, sha256: digest },
      });
      expectStatus(ninth, 409, 'ninth pending');
      expectCode(ninth, 'AR_ATTACHMENT_TOO_MANY_PENDING');
    });

    // ---------------------------------------------------------------------
    // 9. Restart durability.
    // ---------------------------------------------------------------------
    check('a partially uploaded file resumes after a service restart', async () => {
      // Its own room: the resumed upload stays a draft whenever the restart
      // check fails, and it must not eat the main room's pending budget.
      const resumeRoomId = await draftRoom(api, 'attach-resume');
      const bytes = padTo(makePng(96, 96), CHUNK * 2 + 100);
      const created = await api('POST', `/rooms/${resumeRoomId}/attachments`, {
        body: { name: 'resume.png', bytes: bytes.length, sha256: sha256(bytes) },
      });
      expectStatus(created, 201, 'create resume');
      const id = created.json.attachment.id;
      const firstChunk = await api('PATCH', `/rooms/${resumeRoomId}/attachments/${id}`, {
        body: { offset: 0, data: bytes.subarray(0, CHUNK).toString('base64') },
      });
      expectStatus(firstChunk, 200, 'first resume chunk');
      assert.equal(firstChunk.json.received, CHUNK, 'received after the first chunk');

      await stopService(service);
      service.child = startService({ port, callbackUrl, dataDir }).child;
      service.state.exited = false;
      await waitForHealth(api, service);

      // The restart must not have truncated the received bytes.
      let offset = CHUNK;
      while (offset < bytes.length) {
        const slice = bytes.subarray(offset, Math.min(offset + CHUNK, bytes.length));
        const answer = await api('PATCH', `/rooms/${resumeRoomId}/attachments/${id}`, {
          body: { offset, data: slice.toString('base64') },
        });
        expectStatus(answer, 200, `resume chunk at ${offset}`);
        offset += slice.length;
      }
      const dir = path.join(dataDir, 'attachments', resumeRoomId);
      const stat = await fs.stat(path.join(dir, `${id}.png`));
      assert.equal(stat.size, bytes.length, 'the resumed file is complete');
    });
  } finally {
    await runChecks();
    await stopService(service);
    await closeServer(host.server);
    try {
      await fs.rm(dataDir, { recursive: true, force: true });
    } catch { /* best effort on Windows */ }
    console.log('');
    console.log(`${passes} passed, ${failures} failed`);
    if (failures) {
      console.error(`FAILURES: ${failures}`);
      process.exit(1);
    }
    console.log('attachment acceptance tests passed');
    process.exit(0);
  }
}

main().catch((error) => {
  console.error('attachment acceptance test crashed:');
  console.error(error);
  process.exit(1);
});
