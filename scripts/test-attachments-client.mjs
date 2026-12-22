// Unit tests for the attachment data layer (contract §6). Pure Node: no
// network, no service, no browser. Run with
// `node scripts/test-attachments-client.mjs`.
//
// The fakes are deliberately dumb and recording: assertions below read the
// exact call log (order, offsets, base64 payloads, revoke counts) instead of
// only checking that something threw.
import assert from 'node:assert/strict';

import { encodeChunk, makeBlobCache, uploadOne } from '../panel/attachments-client.ts';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`ok ${passed} - ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`not ok ${passed + failed} - ${name}`);
    console.error(error);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function bytesOf(length, seed = 1) {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) out[i] = (i * 31 + seed * 7) & 0xff;
  return out;
}

// Independent base64 reference implementation so encodeChunk is never graded
// by its own alphabet table.
function base64Reference(bytes, start, size) {
  const slice = bytes.subarray(start, Math.min(bytes.length, start + size));
  return Buffer.from(slice).toString('base64');
}

function decodeBase64(text) {
  return new Uint8Array(Buffer.from(text, 'base64'));
}

function httpError(status, code) {
  const error = new Error(code ? `failed ${status} ${code}` : `failed ${status}`);
  error.status = status;
  if (code) error.code = code;
  return error;
}

/**
 * Fake transport. `plan` decides what the n-th chunk attempt does:
 *   'ok'    -> acknowledge normally (complete once total is reached)
 *   'fail'  -> throw a network error without a status
 *   <error> -> throw that error object (used for 4xx/5xx cases)
 * Every call is recorded in `log`.
 */
function fakeTransport(options = {}) {
  const total = options.total ?? 0;
  const chunkBytes = options.chunkBytes ?? 32768;
  const script = options.script ?? []; // per-attempt override, consumed in order
  const log = { create: [], chunk: [], digest: [] };
  let attempts = 0;
  const transport = {
    async create(roomId, input) {
      log.create.push({ roomId, input });
      if (options.createError) throw options.createError;
      return {
        attachment: { id: options.id ?? 'f_0123456789abcdef01234567', name: input.name, bytes: input.bytes },
        received: 0,
        chunkBytes,
      };
    },
    async chunk(roomId, id, offset, data) {
      const step = script[attempts] ?? 'ok';
      attempts += 1;
      log.chunk.push({ roomId, id, offset, data, attempt: attempts - 1, step: typeof step === 'string' ? step : 'throw' });
      if (step instanceof Error) throw step;
      if (step === 'fail') throw new Error('socket hang up');
      const received = offset + decodeBase64(data).length;
      if (options.ackAll === true) return { received, complete: false };
      return { received, complete: received >= total };
    },
  };
  return { transport, log, attempts: () => attempts };
}

function digestOf(bytes) {
  // A real SHA-256 would work here, but the digest is injected anyway; a stable
  // uppercase string proves uploadOne lowercases whatever it receives.
  const len = Buffer.from(bytes).length.toString(16).padStart(8, '0');
  return `ABCDEF${len}${'9'.repeat(50)}`.toUpperCase();
}

function deps(transport, extra = {}) {
  const progress = [];
  return {
    progress,
    deps: {
      transport,
      digest: async (bytes) => digestOf(bytes),
      onProgress: (fileId, sent, total) => progress.push({ fileId, sent, total }),
      ...extra,
    },
  };
}

// Fake Blob URL API: counts creates/revokes and tracks which URLs are still
// alive, so a double revoke or a leaked URL is observable.
function fakeBlobUrls() {
  const created = [];
  const revoked = [];
  const alive = new Set();
  let nextId = 0;
  return {
    created,
    revoked,
    alive,
    api: {
      create(bytes, mime) {
        nextId += 1;
        const url = `blob:fake/${nextId}`;
        created.push({ url, mime, length: bytes.length });
        alive.add(url);
        return url;
      },
      revoke(url) {
        revoked.push(url);
        alive.delete(url);
      },
    },
  };
}

// ---------------------------------------------------------------------------
// encodeChunk
// ---------------------------------------------------------------------------

await test('encodeChunk matches a base64 reference for lengths 1..8 and chunk edges', () => {
  const bytes = bytesOf(40);
  for (let length = 1; length <= 8; length += 1) {
    assert.equal(encodeChunk(bytes, 0, length), base64Reference(bytes, 0, length), `length ${length}`);
  }
  // Exact multiples of 3 produce no padding; the rest do.
  assert.equal(encodeChunk(bytes, 0, 3), base64Reference(bytes, 0, 3));
  assert.ok(!encodeChunk(bytes, 0, 3).includes('='));
  assert.ok(encodeChunk(bytes, 0, 4).endsWith('='));
  assert.ok(encodeChunk(bytes, 0, 5).endsWith('='));
  assert.equal(encodeChunk(bytes, 12, 9), base64Reference(bytes, 12, 9));
});

await test('encodeChunk clamps to the buffer end and returns "" past it', () => {
  const bytes = bytesOf(10);
  // A final chunk of size 5 starting at 8 has only 2 bytes left.
  assert.equal(encodeChunk(bytes, 8, 5), base64Reference(bytes, 8, 2));
  assert.equal(decodeBase64(encodeChunk(bytes, 8, 5)).length, 2);
  assert.equal(encodeChunk(bytes, 10, 5), '');
  assert.equal(encodeChunk(bytes, 40, 5), '');
  assert.equal(encodeChunk(bytes, 0, 0), '');
});

await test('encodeChunk round-trips all 256 byte values', () => {
  const all = new Uint8Array(256);
  for (let i = 0; i < 256; i += 1) all[i] = i;
  const encoded = encodeChunk(all, 0, 256);
  assert.deepEqual([...decodeBase64(encoded)], [...all]);
  assert.equal(encoded, Buffer.from(all).toString('base64'));
});

// ---------------------------------------------------------------------------
// uploadOne · invariant 1: digest before create, lowercase sha256
// ---------------------------------------------------------------------------

await test('uploadOne digests before create and sends a lowercase 64 hex sha256', async () => {
  const bytes = bytesOf(100);
  const order = [];
  const fake = fakeTransport({ total: 100 });
  const transport = {
    async create(roomId, input) {
      order.push('create');
      return fake.transport.create(roomId, input);
    },
    async chunk(roomId, id, offset, data) {
      order.push(`chunk:${offset}`);
      return fake.transport.chunk(roomId, id, offset, data);
    },
  };
  const result = await uploadOne('r_1', { name: 'shot.png', bytes }, {
    transport,
    digest: async (input) => {
      order.push('digest');
      assert.equal(input, bytes, 'digest must receive the exact local bytes');
      return 'A'.repeat(64); // uppercase on purpose
    },
  });
  assert.deepEqual(order.slice(0, 2), ['digest', 'create'], `order was ${order.join(',')}`);
  assert.equal(fake.log.create.length, 1);
  assert.equal(fake.log.create[0].input.sha256, 'a'.repeat(64));
  assert.match(fake.log.create[0].input.sha256, /^[a-f0-9]{64}$/);
  assert.equal(fake.log.create[0].input.name, 'shot.png');
  assert.equal(fake.log.create[0].input.bytes, 100);
  assert.equal(result.id, 'f_0123456789abcdef01234567');
  assert.equal(result.name, 'shot.png');
  assert.equal(result.bytes, 100);
});

await test('uploadOne trims whitespace around the digest before lowercasing', async () => {
  const bytes = bytesOf(4);
  const fake = fakeTransport({ total: 4 });
  await uploadOne('r_1', { name: 'a.png', bytes }, {
    transport: fake.transport,
    digest: async () => `  ${'B'.repeat(64)}\n`,
  });
  assert.equal(fake.log.create[0].input.sha256, 'b'.repeat(64));
});

await test('uploadOne refuses a malformed digest before calling create()', async () => {
  const bytes = bytesOf(4);
  const fake = fakeTransport({ total: 4 });
  await assert.rejects(
    () => uploadOne('r_1', { name: 'a.png', bytes }, {
      transport: fake.transport,
      digest: async () => 'not-a-sha256',
    }),
    /SHA-256 digest/,
  );
  assert.equal(fake.log.create.length, 0);
  assert.equal(fake.log.chunk.length, 0);
});

// ---------------------------------------------------------------------------
// uploadOne · invariant 2: offsets equal the bytes already sent
// ---------------------------------------------------------------------------

await test('uploadOne walks offsets by chunkBytes and the last chunk is short', async () => {
  const bytes = bytesOf(100);
  const fake = fakeTransport({ total: 100, chunkBytes: 32 });
  const { progress, deps: uploadDeps } = deps(fake.transport, { chunkBytes: 32 });
  await uploadOne('r_1', { name: 'a.png', bytes }, uploadDeps);

  assert.deepEqual(fake.log.chunk.map((call) => call.offset), [0, 32, 64, 96]);
  assert.deepEqual(
    fake.log.chunk.map((call) => decodeBase64(call.data).length),
    [32, 32, 32, 4],
    'the last chunk must be the remaining 4 bytes, not a padded 32',
  );
  // Every payload is the right slice of the file, in order.
  let seen = 0;
  for (const call of fake.log.chunk) {
    const payload = decodeBase64(call.data);
    assert.deepEqual([...payload], [...bytes.subarray(call.offset, call.offset + payload.length)]);
    assert.equal(call.offset, seen);
    seen += payload.length;
  }
  assert.equal(seen, 100);
});

await test('uploadOne defaults to 32768-byte chunks', async () => {
  const bytes = bytesOf(70_000);
  const fake = fakeTransport({ total: 70_000 });
  const { deps: uploadDeps } = deps(fake.transport);
  await uploadOne('r_1', { name: 'big.png', bytes }, uploadDeps);
  assert.deepEqual(fake.log.chunk.map((call) => call.offset), [0, 32768, 65536]);
  assert.deepEqual(
    fake.log.chunk.map((call) => decodeBase64(call.data).length),
    [32768, 32768, 4464],
  );
});

await test('uploadOne sends exactly one chunk when the file fits in one chunk', async () => {
  const bytes = bytesOf(32);
  const fake = fakeTransport({ total: 32, chunkBytes: 32 });
  const { deps: uploadDeps } = deps(fake.transport, { chunkBytes: 32 });
  await uploadOne('r_1', { name: 'a.png', bytes }, uploadDeps);
  assert.deepEqual(fake.log.chunk.map((call) => call.offset), [0]);
  assert.equal(decodeBase64(fake.log.chunk[0].data).length, 32);
});

// ---------------------------------------------------------------------------
// uploadOne · invariant 3: retries stay on the same offset; 4xx never retried
// ---------------------------------------------------------------------------

await test('uploadOne retries a network failure on the same offset', async () => {
  const bytes = bytesOf(64);
  const fake = fakeTransport({ total: 64, chunkBytes: 32, script: ['ok', 'fail', 'ok'] });
  const { deps: uploadDeps } = deps(fake.transport, { chunkBytes: 32 });
  await uploadOne('r_1', { name: 'a.png', bytes }, uploadDeps);

  const offsets = fake.log.chunk.map((call) => call.offset);
  assert.deepEqual(offsets, [0, 32, 32], `unexpected offsets ${offsets.join(',')}`);
  // The retried payload is byte-identical: no skip, no reorder, no truncation.
  assert.equal(fake.log.chunk[1].data, fake.log.chunk[2].data);
  assert.deepEqual(decodeBase64(fake.log.chunk[2].data).length, 32);
});

await test('uploadOne retries a 5xx twice by default and then gives up', async () => {
  const bytes = bytesOf(32);
  const fake = fakeTransport({
    total: 32,
    chunkBytes: 32,
    script: [httpError(503, 'AR_ATTACHMENT_INCOMPLETE'), httpError(503, 'AR_ATTACHMENT_INCOMPLETE'), httpError(503, 'AR_ATTACHMENT_INCOMPLETE')],
  });
  const { deps: uploadDeps } = deps(fake.transport, { chunkBytes: 32 });
  await assert.rejects(
    () => uploadOne('r_1', { name: 'a.png', bytes }, uploadDeps),
    (error) => {
      assert.equal(error.status, 503);
      assert.equal(error.code, 'AR_ATTACHMENT_INCOMPLETE');
      return true;
    },
  );
  // 1 attempt + 2 retries = 3 calls, all at offset 0.
  assert.deepEqual(fake.log.chunk.map((call) => call.offset), [0, 0, 0]);
});

await test('uploadOne never retries 4xx and surfaces status + code', async () => {
  for (const status of [400, 404, 409, 410, 413, 422]) {
    const bytes = bytesOf(32);
    const code = `AR_ATTACHMENT_CODE_${status}`;
    const fake = fakeTransport({ total: 32, chunkBytes: 32, script: [httpError(status, code)] });
    const { deps: uploadDeps } = deps(fake.transport, { chunkBytes: 32 });
    await assert.rejects(
      () => uploadOne('r_1', { name: 'a.png', bytes }, uploadDeps),
      (error) => {
        assert.equal(error.status, status, `status for ${status}`);
        assert.equal(error.code, code, `code for ${status}`);
        return true;
      },
    );
    assert.equal(fake.log.chunk.length, 1, `${status} must not be retried`);
  }
});

await test('uploadOne honours an explicit retries: 0', async () => {
  const bytes = bytesOf(32);
  const fake = fakeTransport({ total: 32, chunkBytes: 32, script: ['fail'] });
  const { deps: uploadDeps } = deps(fake.transport, { chunkBytes: 32, retries: 0 });
  await assert.rejects(() => uploadOne('r_1', { name: 'a.png', bytes }, uploadDeps), /socket hang up/);
  assert.equal(fake.log.chunk.length, 1);
});

await test('uploadOne honours an explicit retries: 3', async () => {
  const bytes = bytesOf(32);
  const fake = fakeTransport({ total: 32, chunkBytes: 32, script: ['fail', 'fail', 'fail', 'ok'] });
  const { deps: uploadDeps } = deps(fake.transport, { chunkBytes: 32, retries: 3 });
  await uploadOne('r_1', { name: 'a.png', bytes }, uploadDeps);
  assert.deepEqual(fake.log.chunk.map((call) => call.offset), [0, 0, 0, 0]);
});

// ---------------------------------------------------------------------------
// uploadOne · invariant 4: complete: true stops immediately
// ---------------------------------------------------------------------------

await test('uploadOne stops on complete: true and sends no extra chunks', async () => {
  const bytes = bytesOf(96);
  // The service claims completion after the FIRST chunk even though bytes are
  // still outstanding; the client must obey and stop.
  const fake = fakeTransport({ total: 32, chunkBytes: 32 });
  const { progress, deps: uploadDeps } = deps(fake.transport, { chunkBytes: 32 });
  const result = await uploadOne('r_1', { name: 'a.png', bytes }, uploadDeps);
  assert.deepEqual(fake.log.chunk.map((call) => call.offset), [0]);
  assert.equal(progress.length, 1);
  assert.equal(result.id, 'f_0123456789abcdef01234567');
});

await test('uploadOne stops after the acknowledged final chunk', async () => {
  const bytes = bytesOf(64);
  const fake = fakeTransport({ total: 64, chunkBytes: 32 });
  const { deps: uploadDeps } = deps(fake.transport, { chunkBytes: 32 });
  await uploadOne('r_1', { name: 'a.png', bytes }, uploadDeps);
  assert.deepEqual(fake.log.chunk.map((call) => call.offset), [0, 32]);
  assert.equal(fake.log.chunk.length, 2);
});

// ---------------------------------------------------------------------------
// uploadOne · invariant 5: create failures and empty files
// ---------------------------------------------------------------------------

await test('uploadOne surfaces create() status + code and sends no chunks', async () => {
  const bytes = bytesOf(32);
  const fake = fakeTransport({ total: 32, createError: httpError(413, 'AR_ATTACHMENT_TOO_LARGE') });
  const { deps: uploadDeps } = deps(fake.transport, { chunkBytes: 32 });
  await assert.rejects(
    () => uploadOne('r_1', { name: 'a.png', bytes }, uploadDeps),
    (error) => {
      assert.equal(error.status, 413);
      assert.equal(error.code, 'AR_ATTACHMENT_TOO_LARGE');
      return true;
    },
  );
  assert.equal(fake.log.chunk.length, 0);
});

await test('uploadOne rejects an empty file without touching the transport', async () => {
  const fake = fakeTransport({ total: 0 });
  let digested = 0;
  await assert.rejects(
    () => uploadOne('r_1', { name: 'empty.png', bytes: new Uint8Array(0) }, {
      transport: fake.transport,
      digest: async () => {
        digested += 1;
        return 'a'.repeat(64);
      },
    }),
    /empty file/i,
  );
  assert.equal(digested, 0, 'no digest for a file we refuse');
  assert.equal(fake.log.create.length, 0);
  assert.equal(fake.log.chunk.length, 0);
});

// ---------------------------------------------------------------------------
// uploadOne · invariant 6: progress after each chunk, never before create
// ---------------------------------------------------------------------------

await test('uploadOne reports progress after every chunk and only then', async () => {
  const bytes = bytesOf(100);
  const fake = fakeTransport({ total: 100, chunkBytes: 32 });
  const progress = [];
  let created = false;
  const transport = {
    async create(roomId, input) {
      const answer = await fake.transport.create(roomId, input);
      created = true;
      return answer;
    },
    async chunk(roomId, id, offset, data) {
      // onProgress must not fire before a create answer exists.
      if (!created) throw new Error('progress fired before create');
      return fake.transport.chunk(roomId, id, offset, data);
    },
  };
  await uploadOne('r_1', { name: 'a.png', bytes }, {
    transport,
    digest: async () => 'c'.repeat(64),
    chunkBytes: 32,
    onProgress: (fileId, sent, total) => {
      assert.equal(created, true, 'onProgress before create');
      progress.push({ fileId, sent, total });
    },
  });

  assert.deepEqual(
    progress.map((entry) => [entry.sent, entry.total]),
    [[32, 100], [64, 100], [96, 100], [100, 100]],
  );
  // The fileId is the one create() returned, on every call.
  for (const entry of progress) assert.equal(entry.fileId, 'f_0123456789abcdef01234567');
});

await test('uploadOne works without onProgress', async () => {
  const bytes = bytesOf(32);
  const fake = fakeTransport({ total: 32, chunkBytes: 32 });
  await uploadOne('r_1', { name: 'a.png', bytes }, {
    transport: fake.transport,
    digest: async () => 'd'.repeat(64),
    chunkBytes: 32,
  });
  assert.equal(fake.log.chunk.length, 1);
});

// ---------------------------------------------------------------------------
// makeBlobCache · invariant 1: a hit never creates twice
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// G4 · resume: continue from the bytes the service already holds
// ---------------------------------------------------------------------------

await test('uploadOne with a resume point skips create() and starts at that offset', async () => {
  const bytes = bytesOf(100);
  const fake = fakeTransport({ total: 100, chunkBytes: 32 });
  const { deps: uploadDeps } = deps(fake.transport, { chunkBytes: 32 });
  const result = await uploadOne('r_1', { name: 'big.png', bytes }, {
    ...uploadDeps,
    resume: { id: 'f_existing', offset: 64 },
  });

  // create() would reserve a second pending record for the same bytes.
  assert.equal(fake.log.create.length, 0, 'a resume must not call create()');
  assert.deepEqual(fake.log.chunk.map((call) => call.offset), [64, 96]);
  assert.equal(result.id, 'f_existing', 'the resumed upload keeps the service id');
  assert.deepEqual(
    fake.log.chunk.map((call) => decodeBase64(call.data).length),
    [32, 4],
  );
  // The resumed payloads are still the right slices.
  for (const call of fake.log.chunk) {
    const payload = decodeBase64(call.data);
    assert.deepEqual([...payload], [...bytes.subarray(call.offset, call.offset + payload.length)]);
  }
});

await test('uploadOne reports the resume offset as progress before any chunk', async () => {
  const bytes = bytesOf(100);
  const fake = fakeTransport({ total: 100, chunkBytes: 32 });
  const seen = [];
  const { deps: uploadDeps } = deps(fake.transport, {
    chunkBytes: 32,
    onProgress: (_id, sent, total) => seen.push([sent, total]),
  });
  await uploadOne('r_1', { name: 'a.png', bytes }, {
    ...uploadDeps,
    resume: { id: 'f_1', offset: 64 },
  });
  assert.deepEqual(seen, [[64, 100], [96, 100], [100, 100]]);
});

await test('uploadOne ignores a resume point that carries no offset', async () => {
  const bytes = bytesOf(64);
  const fake = fakeTransport({ total: 64, chunkBytes: 32 });
  const { deps: uploadDeps } = deps(fake.transport, { chunkBytes: 32 });
  await uploadOne('r_1', { name: 'a.png', bytes }, {
    ...uploadDeps,
    resume: { id: 'f_1', offset: 0 },
  });
  // offset 0 is not a resume: create() must still run, or the service has no
  // record to append to.
  assert.equal(fake.log.create.length, 1);
  assert.deepEqual(fake.log.chunk.map((call) => call.offset), [0, 32]);
});

// ---------------------------------------------------------------------------

await test('makeBlobCache reuses the URL for a repeated key', () => {
  const urls = fakeBlobUrls();
  const cache = makeBlobCache(urls.api, 4);
  const first = cache.acquire('f_a', { data: bytesOf(4), mime: 'image/png' });
  const second = cache.acquire('f_a', { data: bytesOf(4), mime: 'image/png' });
  assert.equal(typeof first, 'string');
  assert.equal(first, second);
  assert.equal(urls.created.length, 1, `create ran ${urls.created.length} times`);
  assert.equal(urls.created[0].mime, 'image/png');
  assert.equal(cache.size, 1);
});

// ---------------------------------------------------------------------------
// makeBlobCache · invariant 2: LRU eviction revokes exactly once
// ---------------------------------------------------------------------------

await test('makeBlobCache evicts the least recently used URL and revokes it once', () => {
  const urls = fakeBlobUrls();
  const cache = makeBlobCache(urls.api, 2);
  const a = cache.acquire('f_a', { data: bytesOf(1), mime: 'image/png' });
  const b = cache.acquire('f_b', { data: bytesOf(1), mime: 'image/png' });
  // Touch f_a so f_b becomes the least recently used entry.
  assert.equal(cache.acquire('f_a', { data: bytesOf(1), mime: 'image/png' }), a);
  const c = cache.acquire('f_c', { data: bytesOf(1), mime: 'image/png' });

  assert.equal(cache.size, 2);
  assert.deepEqual(urls.revoked, [b], 'only the LRU url is revoked');
  assert.ok(urls.alive.has(a) && urls.alive.has(c));
  assert.ok(!urls.alive.has(b));
  assert.equal(urls.created.length, 3);
});

await test('makeBlobCache evicting beyond limit revokes each victim exactly once', () => {
  const urls = fakeBlobUrls();
  const cache = makeBlobCache(urls.api, 2);
  const createdUrls = [];
  for (const key of ['f_a', 'f_b', 'f_c', 'f_d']) {
    createdUrls.push(cache.acquire(key, { data: bytesOf(1), mime: 'image/jpeg' }));
  }
  assert.equal(cache.size, 2);
  assert.deepEqual(urls.revoked, [createdUrls[0], createdUrls[1]]);
  // No URL is revoked twice.
  assert.equal(new Set(urls.revoked).size, urls.revoked.length);
  assert.equal(urls.alive.size, 2);
});

// ---------------------------------------------------------------------------
// makeBlobCache · invariant 3: clear() only touches its own URLs
// ---------------------------------------------------------------------------

await test('makeBlobCache clear() revokes only URLs this cache created', () => {
  const urls = fakeBlobUrls();
  const outer = makeBlobCache(urls.api, 4);
  const inner = makeBlobCache(urls.api, 4);
  const kept = outer.acquire('f_keep', { data: bytesOf(2), mime: 'image/png' });
  const dropped1 = inner.acquire('f_x', { data: bytesOf(2), mime: 'image/png' });
  const dropped2 = inner.acquire('f_y', { data: bytesOf(2), mime: 'image/png' });

  inner.clear();
  assert.deepEqual(urls.revoked.sort(), [dropped1, dropped2].sort());
  assert.equal(inner.size, 0);
  // The other cache instance is untouched and still holds a live URL.
  assert.equal(outer.size, 1);
  assert.ok(urls.alive.has(kept), 'clear() revoked a URL owned by another cache');
  assert.equal(outer.acquire('f_keep'), kept);

  outer.clear();
  assert.deepEqual(urls.revoked.sort(), [dropped1, dropped2, kept].sort());
  assert.equal(urls.alive.size, 0);
});

// ---------------------------------------------------------------------------
// makeBlobCache · invariant 4: reference counting
// ---------------------------------------------------------------------------

await test('makeBlobCache release() revokes only at zero references', () => {
  const urls = fakeBlobUrls();
  const cache = makeBlobCache(urls.api, 4);
  const url = cache.acquire('f_a', { data: bytesOf(3), mime: 'image/gif' });
  cache.acquire('f_a');

  cache.release('f_a');
  assert.deepEqual(urls.revoked, [], 'revoked while one reference remained');
  assert.equal(cache.size, 1);
  assert.equal(cache.acquire('f_a'), url, 'the URL must survive a partial release');

  cache.release('f_a');
  cache.release('f_a');
  assert.deepEqual(urls.revoked, [url]);
  assert.equal(cache.size, 0);
  assert.equal(urls.alive.size, 0);
});

await test('makeBlobCache release() past zero is a safe no-op', () => {
  const urls = fakeBlobUrls();
  const cache = makeBlobCache(urls.api, 4);
  const url = cache.acquire('f_a', { data: bytesOf(3), mime: 'image/gif' });
  cache.release('f_a');
  cache.release('f_a');
  cache.release('f_a');
  assert.deepEqual(urls.revoked, [url], 'a double release must not revoke twice');
});

await test('makeBlobCache acquire() without bytes returns null on a miss', () => {
  const urls = fakeBlobUrls();
  const cache = makeBlobCache(urls.api, 4);
  assert.equal(cache.acquire('f_missing'), null);
  assert.equal(urls.created.length, 0, 'a miss without bytes must not create');
  assert.equal(cache.size, 0);

  const url = cache.acquire('f_present', { data: bytesOf(1), mime: 'image/webp' });
  assert.equal(cache.acquire('f_present'), url);
  assert.equal(urls.created.length, 1);
});

// ---------------------------------------------------------------------------
// makeBlobCache · invariant 5: drop(unknownKey) is a safe no-op
// ---------------------------------------------------------------------------

await test('makeBlobCache drop() removes and revokes a known key once', () => {
  const urls = fakeBlobUrls();
  const cache = makeBlobCache(urls.api, 4);
  const url = cache.acquire('f_a', { data: bytesOf(1), mime: 'image/png' });
  assert.equal(cache.drop('f_a'), true);
  assert.deepEqual(urls.revoked, [url]);
  assert.equal(cache.size, 0);
  // Dropping again, or releasing after a drop, cannot revoke the URL twice.
  assert.equal(cache.drop('f_a'), false);
  cache.release('f_a');
  assert.deepEqual(urls.revoked, [url]);
});

await test('makeBlobCache drop(unknownKey) is a safe no-op', () => {
  const urls = fakeBlobUrls();
  const cache = makeBlobCache(urls.api, 4);
  const url = cache.acquire('f_a', { data: bytesOf(1), mime: 'image/png' });
  assert.equal(cache.drop('f_nope'), false);
  assert.deepEqual(urls.revoked, [], 'drop of an unknown key revoked something');
  assert.equal(cache.size, 1);
  assert.ok(urls.alive.has(url));
  cache.clear();
  assert.deepEqual(urls.revoked, [url]);
});

await test('makeBlobCache default limit is 24', () => {
  const urls = fakeBlobUrls();
  const cache = makeBlobCache(urls.api);
  const urlsByKey = [];
  for (let i = 0; i < 25; i += 1) {
    urlsByKey.push(cache.acquire(`f_${i}`, { data: bytesOf(1), mime: 'image/png' }));
  }
  assert.equal(cache.size, 24);
  assert.deepEqual(urls.revoked, [urlsByKey[0]]);
});

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
