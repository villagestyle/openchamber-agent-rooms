#!/usr/bin/env node
// Unit tests for the attachment store and image sniffing (v1 backend).
//
// These run against the modules directly: no service process, no HTTP, no
// network, and every fixture is a throwaway directory under os.tmpdir(). They
// complement scripts/test-attachments.mjs (owned by lead), which drives the
// real HTTP surface; the crash-window cases here cannot be reached over HTTP
// without killing a process mid-request.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { attachmentStore, MAX_FILE_BYTES } from '../service/attachments.ts';
import { detectImageMeta, IMAGE_SNIFF_BYTES } from '../service/image-meta.ts';

const CHUNK = 32 * 1024;
let passed = 0;
const failures = [];

const check = async (label, task) => {
  try {
    await task();
    passed += 1;
    console.log(`PASS ${label}`);
  } catch (error) {
    failures.push({ label, error });
    console.log(`FAIL ${label}\n     ${error?.message ?? error}`);
  }
};

// Every case gets its own store so nothing leaks between them.
const withStore = async (task) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-rooms-attach-'));
  try {
    return await task({ root, dataDir: path.join(root, 'data'), store: attachmentStore(path.join(root, 'data')) });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
};

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

// ---------------------------------------------------------------------------
// Image fixtures. Same wire layouts the real formats use, built by hand so the
// test needs no binary files and can assert exact dimensions.

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const makePng = (width, height) => {
  const buf = Buffer.alloc(33);
  PNG_SIG.copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 6;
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
  const app0 = Buffer.alloc(18);
  app0.writeUInt16BE(0xffe0, 0);
  app0.writeUInt16BE(16, 2);
  app0.write('JFIF\0', 4, 'ascii');
  parts.push(app0);
  const sof = Buffer.alloc(19);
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
  buf[23] = 0x9d; buf[24] = 0x01; buf[25] = 0x2a;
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
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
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

const padTo = (header, totalBytes) => (header.length >= totalBytes
  ? header
  : Buffer.concat([header, Buffer.alloc(totalBytes - header.length, 0x41)]));

// ---------------------------------------------------------------------------

const expectError = async (task, status, code, label = '') => {
  await assert.rejects(task, (error) => {
    assert.equal(error.status, status, `${label}: expected status ${status}, got ${error.status} (${error.message})`);
    assert.equal(error.code, code, `${label}: expected code ${code}, got ${error.code} (${error.message})`);
    return true;
  }, `${label}: expected an AttachmentError`);
};

const create = async (store, roomId, bytes) => {
  const answer = await store.create(roomId, { name: 'shot.png', bytes: bytes.length, sha256: sha256(bytes) });
  return answer.attachment.id;
};

// Upload in 32 KiB chunks, asserting the running offset each time. `from` is
// the offset of bytes[0], so a remainder can be sent after a partial upload.
const uploadAll = async (store, roomId, id, bytes, from = 0) => {
  let offset = from;
  let last = null;
  while (offset < bytes.length + from) {
    const index = offset - from;
    const slice = bytes.subarray(index, Math.min(index + CHUNK, bytes.length));
    last = await store.upload(roomId, id, { offset, data: slice.toString('base64') });
    offset += slice.length;
    assert.equal(last.received, offset, `received must track accepted bytes (${offset})`);
  }
  return last;
};

const readIndexFile = async (dataDir, roomId) =>
  JSON.parse(await fs.readFile(path.join(dataDir, 'attachments', roomId, 'index.json'), 'utf8'));

const roomDir = (dataDir, roomId) => path.join(dataDir, 'attachments', roomId);

// ---------------------------------------------------------------------------
// detectImageMeta positives

await check('detectImageMeta reads a 1280x720 PNG', () => {
  assert.deepEqual(detectImageMeta(makePng(1280, 720)), {
    mime: 'image/png', ext: 'png', width: 1280, height: 720,
  });
});

await check('detectImageMeta reads a 1x1 PNG', () => {
  assert.deepEqual(detectImageMeta(makePng(1, 1)), {
    mime: 'image/png', ext: 'png', width: 1, height: 1,
  });
});

await check('detectImageMeta reads a 65535x65535 PNG', () => {
  assert.deepEqual(detectImageMeta(makePng(65535, 65535)), {
    mime: 'image/png', ext: 'png', width: 65535, height: 65535,
  });
});

await check('detectImageMeta reads GIF87a', () => {
  assert.deepEqual(detectImageMeta(makeGif(160, 120, 'GIF87a')), {
    mime: 'image/gif', ext: 'gif', width: 160, height: 120,
  });
});

await check('detectImageMeta reads GIF89a', () => {
  assert.deepEqual(detectImageMeta(makeGif(160, 120, 'GIF89a')), {
    mime: 'image/gif', ext: 'gif', width: 160, height: 120,
  });
});

await check('detectImageMeta reads a baseline JPEG (SOF0)', () => {
  assert.deepEqual(detectImageMeta(makeJpeg(640, 480, 0xc0)), {
    mime: 'image/jpeg', ext: 'jpg', width: 640, height: 480,
  });
});

await check('detectImageMeta reads a progressive JPEG (SOF2)', () => {
  assert.deepEqual(detectImageMeta(makeJpeg(800, 600, 0xc2)), {
    mime: 'image/jpeg', ext: 'jpg', width: 800, height: 600,
  });
});

await check('detectImageMeta reads a lossy WebP', () => {
  assert.deepEqual(detectImageMeta(makeWebpLossy(512, 256)), {
    mime: 'image/webp', ext: 'webp', width: 512, height: 256,
  });
});

await check('detectImageMeta reads a lossless WebP', () => {
  assert.deepEqual(detectImageMeta(makeWebpLossless(300, 200)), {
    mime: 'image/webp', ext: 'webp', width: 300, height: 200,
  });
});

await check('detectImageMeta reads an extended WebP', () => {
  assert.deepEqual(detectImageMeta(makeWebpExtended(1000, 500)), {
    mime: 'image/webp', ext: 'webp', width: 1000, height: 500,
  });
});

// ---------------------------------------------------------------------------
// detectImageMeta negatives

await check('detectImageMeta rejects an SVG document', () => {
  assert.equal(detectImageMeta(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null);
});

await check('detectImageMeta rejects an HTML document', () => {
  assert.equal(detectImageMeta(Buffer.from('<!doctype html><html><body>x</body></html>')), null);
});

await check('detectImageMeta rejects a PNG signature with an SVG body', () => {
  assert.equal(detectImageMeta(Buffer.concat([PNG_SIG, Buffer.from('<svg><script>x</script></svg>')])), null);
});

await check('detectImageMeta rejects a full fake IHDR with an SVG body', () => {
  assert.equal(detectImageMeta(Buffer.concat([makePng(100, 100), Buffer.from('<svg><script>x</script></svg>')])), null);
});

await check('detectImageMeta rejects a PNG with the wrong IHDR length', () => {
  const buf = makePng(10, 10);
  buf.writeUInt32BE(99, 8);
  assert.equal(detectImageMeta(buf), null);
});

await check('detectImageMeta rejects a zero-width PNG', () => {
  assert.equal(detectImageMeta(makePng(0, 100)), null);
});

await check('detectImageMeta rejects a zero-height PNG', () => {
  assert.equal(detectImageMeta(makePng(100, 0)), null);
});

await check('detectImageMeta rejects a 70000px PNG', () => {
  assert.equal(detectImageMeta(makePng(70000, 100)), null);
});

await check('detectImageMeta rejects a zero-width GIF', () => {
  assert.equal(detectImageMeta(makeGif(0, 100)), null);
});

await check('detectImageMeta rejects an empty buffer', () => {
  assert.equal(detectImageMeta(Buffer.alloc(0)), null);
});

await check('detectImageMeta rejects an 8-byte PNG signature', () => {
  assert.equal(detectImageMeta(PNG_SIG), null);
});

// ---------------------------------------------------------------------------
// create: validation

await check('create refuses a path-traversal name', async () => {
  await withStore(async ({ store }) => {
    for (const name of ['../../etc/passwd', '..\\..\\win.ini', '/etc/passwd']) {
      await expectError(
        () => store.create('r_room1', { name, bytes: 10, sha256: 'a'.repeat(64) }),
        400, 'AR_ATTACHMENT_INVALID_NAME', name,
      );
    }
  });
});

await check('create refuses control characters and dot names', async () => {
  await withStore(async ({ store }) => {
    for (const name of ['a\u0000b.png', 'a\u001fb.png', '.', '..', 'x'.repeat(181)]) {
      await expectError(
        () => store.create('r_room1', { name, bytes: 10, sha256: 'a'.repeat(64) }),
        400, 'AR_ATTACHMENT_INVALID_NAME', JSON.stringify(name),
      );
    }
  });
});

await check('create refuses a name carrying a session id', async () => {
  await withStore(async ({ store }) => {
    await expectError(
      () => store.create('r_room1', { name: 'shot ses_abc123def.png', bytes: 10, sha256: 'a'.repeat(64) }),
      400, 'AR_ATTACHMENT_INVALID_NAME', 'ses_ token',
    );
  });
});

await check('create refuses a file above 20 MiB', async () => {
  await withStore(async ({ store }) => {
    await assert.rejects(
      () => store.create('r_room1', { name: 'big.png', bytes: MAX_FILE_BYTES + 1, sha256: 'a'.repeat(64) }),
      (error) => {
        assert.equal(error.status, 413);
        assert.equal(error.code, 'AR_ATTACHMENT_TOO_LARGE');
        assert.equal(error.details.limitBytes, MAX_FILE_BYTES);
        return true;
      },
    );
    // The exact limit is accepted.
    await store.create('r_room1', { name: 'edge.png', bytes: MAX_FILE_BYTES, sha256: 'a'.repeat(64) });
  });
});

await check('create refuses a malformed sha256', async () => {
  await withStore(async ({ store }) => {
    for (const digest of ['abc', 'A'.repeat(64), 'g'.repeat(64), '']) {
      await assert.rejects(
        () => store.create('r_room1', { name: 'x.png', bytes: 10, sha256: digest }),
        (error) => {
          assert.equal(error.status, 400, `digest ${JSON.stringify(digest)}`);
          return true;
        },
      );
    }
  });
});

await check('create refuses a negative or fractional size', async () => {
  await withStore(async ({ store }) => {
    for (const bytes of [-1, 1.5, '10', null]) {
      await assert.rejects(
        () => store.create('r_room1', { name: 'x.png', bytes, sha256: 'a'.repeat(64) }),
        (error) => {
          assert.equal(error.status, 400, `bytes ${JSON.stringify(bytes)}`);
          return true;
        },
      );
    }
  });
});

await check('create refuses a ninth pending file in one room', async () => {
  await withStore(async ({ store }) => {
    const png = makePng(4, 4);
    for (let index = 0; index < 8; index += 1) {
      await store.create('r_room1', { name: `p${index}.png`, bytes: png.length, sha256: sha256(png) });
    }
    await expectError(
      () => store.create('r_room1', { name: 'p9.png', bytes: png.length, sha256: sha256(png) }),
      409, 'AR_ATTACHMENT_TOO_MANY_PENDING', 'ninth',
    );
  });
});

// ---------------------------------------------------------------------------
// upload: ordering, replay, checksum

await check('create then chunked upload completes and derives the extension from the bytes', async () => {
  await withStore(async ({ store, dataDir }) => {
    const png = padTo(makePng(1280, 720), CHUNK * 2 + 7);
    const created = await store.create('r_room1', { name: 'claim.jpg', bytes: png.length, sha256: sha256(png) });
    assert.equal(created.received, 0);
    assert.equal(created.chunkBytes, CHUNK);
    const id = created.attachment.id;

    // The on-disk name starts as .part regardless of the claimed extension.
    assert.ok((await fs.readdir(roomDir(dataDir, 'r_room1'))).includes(`${id}.part`));

    const final = await uploadAll(store, 'r_room1', id, png);
    assert.equal(final.complete, true);

    const entries = await fs.readdir(roomDir(dataDir, 'r_room1'));
    assert.ok(entries.includes(`${id}.png`), `expected ${id}.png, got ${entries.join(', ')}`);
    assert.ok(!entries.includes(`${id}.part`), 'the .part must be gone once complete');
    assert.ok(!entries.includes(`${id}.jpg`), 'the claimed extension must not be used');
    assert.ok(!entries.some((entry) => entry.endsWith('.bin')), 'a .bin file must never be written');

    const index = await readIndexFile(dataDir, 'r_room1');
    assert.equal(index.files[0].mime, 'image/png');
    assert.equal(index.files[0].ext, 'png');
    assert.equal(index.files[0].width, 1280);
    assert.equal(index.files[0].height, 720);
  });
});

await check('resolve returns the full ref only after completion', async () => {
  await withStore(async ({ store }) => {
    const png = padTo(makePng(64, 48), CHUNK * 2);
    const id = await create(store, 'r_room1', png);

    // Half the bytes are not enough.
    await store.upload('r_room1', id, { offset: 0, data: png.subarray(0, CHUNK).toString('base64') });
    await expectError(() => store.resolve('r_room1', [id]), 409, 'AR_ATTACHMENT_INCOMPLETE', 'half');

    await uploadAll(store, 'r_room1', id, png.subarray(CHUNK), CHUNK);
    const refs = await store.resolve('r_room1', [id]);
    assert.deepEqual(refs, [{
      id, name: 'shot.png', bytes: png.length, mime: 'image/png', width: 64, height: 48, ext: 'png',
    }]);
  });
});

await check('resolve refuses more than four ids and duplicate ids', async () => {
  await withStore(async ({ store }) => {
    const png = makePng(8, 8);
    const ids = [];
    for (let index = 0; index < 5; index += 1) {
      ids.push(await store.create('r_room1', { name: `f${index}.png`, bytes: png.length, sha256: sha256(png) })
        .then((answer) => answer.attachment.id));
    }
    await expectError(() => store.resolve('r_room1', ids), 400, 'AR_ATTACHMENT_INVALID_REQUEST', 'five');
    await expectError(() => store.resolve('r_room1', [ids[0], ids[0]]), 400, 'AR_ATTACHMENT_INVALID_REQUEST', 'dupe');
    assert.deepEqual(await store.resolve('r_room1', undefined), []);
  });
});

await check('an exact chunk replay is idempotent', async () => {
  await withStore(async ({ store }) => {
    const png = padTo(makePng(32, 32), CHUNK * 2);
    const id = await create(store, 'r_room1', png);
    const first = png.subarray(0, CHUNK).toString('base64');

    const once = await store.upload('r_room1', id, { offset: 0, data: first });
    const twice = await store.upload('r_room1', id, { offset: 0, data: first });
    assert.deepEqual(twice, once, 'a replayed chunk must report the same position');
    assert.equal(twice.received, CHUNK);
    assert.equal(twice.complete, false);

    // The rest still appends normally.
    const final = await uploadAll(store, 'r_room1', id, png.subarray(CHUNK), CHUNK);
    assert.equal(final.complete, true);
  });
});

await check('a chunk replay with different bytes is a conflict', async () => {
  await withStore(async ({ store }) => {
    const png = padTo(makePng(32, 32), CHUNK * 2);
    const id = await create(store, 'r_room1', png);
    await store.upload('r_room1', id, { offset: 0, data: png.subarray(0, CHUNK).toString('base64') });

    const conflicting = Buffer.from(png.subarray(0, CHUNK));
    conflicting[40] ^= 0xff;
    await expectError(
      () => store.upload('r_room1', id, { offset: 0, data: conflicting.toString('base64') }),
      409, 'AR_ATTACHMENT_CONFLICT', 'conflict',
    );
  });
});

await check('an offset jump reports the expected offset', async () => {
  await withStore(async ({ store }) => {
    const png = padTo(makePng(32, 32), CHUNK * 2);
    const id = await create(store, 'r_room1', png);

    await assert.rejects(
      () => store.upload('r_room1', id, { offset: CHUNK, data: png.subarray(CHUNK, CHUNK * 2).toString('base64') }),
      (error) => {
        assert.equal(error.status, 409);
        assert.equal(error.code, 'AR_ATTACHMENT_OFFSET');
        assert.equal(error.details.expected, 0);
        return true;
      },
    );
  });
});

await check('a checksum mismatch resets the upload and allows a retransmit', async () => {
  await withStore(async ({ store, dataDir }) => {
    const png = padTo(makePng(32, 32), 2048);
    // Declare a digest that does not match the bytes actually sent.
    const created = await store.create('r_room1', { name: 'bad.png', bytes: png.length, sha256: 'a'.repeat(64) });
    const id = created.attachment.id;

    await expectError(
      () => store.upload('r_room1', id, { offset: 0, data: png.toString('base64') }),
      422, 'AR_ATTACHMENT_CHECKSUM', 'checksum',
    );

    // The reset is durable: the index says 0 bytes again.
    const index = await readIndexFile(dataDir, 'r_room1');
    assert.equal(index.files[0].received, 0, 'received must be reset to 0');
    assert.equal((await fs.stat(path.join(roomDir(dataDir, 'r_room1'), `${id}.part`))).size, 0,
      'the partial file must be truncated');

    // A new draft with the right digest accepts the bytes from offset 0.
    const good = await create(store, 'r_room1', png);
    const final = await uploadAll(store, 'r_room1', good, png);
    assert.equal(final.complete, true);
  });
});

await check('a non-image upload is refused and its .part is removed', async () => {
  await withStore(async ({ store, dataDir }) => {
    const bytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    const id = await create(store, 'r_room1', bytes);
    await expectError(
      () => store.upload('r_room1', id, { offset: 0, data: bytes.toString('base64') }),
      400, 'AR_ATTACHMENT_NOT_IMAGE', 'svg',
    );

    const entries = await fs.readdir(roomDir(dataDir, 'r_room1'));
    assert.ok(!entries.includes(`${id}.part`), 'the partial file must be removed');
    // The index entry is dropped with it.
    const index = await readIndexFile(dataDir, 'r_room1');
    assert.deepEqual(index.files, []);
  });
});

await check('a PNG header with an SVG body is refused', async () => {
  await withStore(async ({ store, dataDir }) => {
    const bytes = Buffer.concat([makePng(100, 100), Buffer.from('<svg><script>x</script></svg>')]);
    const id = await create(store, 'r_room1', bytes);
    await expectError(
      () => store.upload('r_room1', id, { offset: 0, data: bytes.toString('base64') }),
      400, 'AR_ATTACHMENT_NOT_IMAGE', 'png+svg',
    );
    assert.ok(!(await fs.readdir(roomDir(dataDir, 'r_room1'))).includes(`${id}.part`));
  });
});

await check('a chunk over 32 KiB decoded is refused', async () => {
  await withStore(async ({ store }) => {
    const png = padTo(makePng(32, 32), CHUNK * 2);
    const id = await create(store, 'r_room1', png);
    await assert.rejects(
      () => store.upload('r_room1', id, { offset: 0, data: png.subarray(0, CHUNK + 1).toString('base64') }),
      (error) => {
        assert.equal(error.status, 400);
        return true;
      },
    );
    // Non-base64 payloads are refused the same way.
    await assert.rejects(
      () => store.upload('r_room1', id, { offset: 0, data: 'not base64!!' }),
      (error) => { assert.equal(error.status, 400); return true; },
    );
  });
});

// ---------------------------------------------------------------------------
// Crash-window recovery: the completion rename lands but the index write does
// not. Reached by hand-crafting the on-disk state, which is exactly what a
// killed process leaves behind.

await check('a completed file with a stale partial index is adopted, not lost', async () => {
  await withStore(async ({ store, dataDir }) => {
    const png = padTo(makePng(64, 48), CHUNK * 2);
    const id = await create(store, 'r_room1', png);
    await uploadAll(store, 'r_room1', id, png);

    // Rewind the index to "partial" while the finished file keeps its name:
    // this is the exact residue of a crash between rename and writeIndex.
    const indexPath = path.join(roomDir(dataDir, 'r_room1'), 'index.json');
    const index = JSON.parse(await fs.readFile(indexPath, 'utf8'));
    delete index.files[0].mime;
    delete index.files[0].ext;
    delete index.files[0].width;
    delete index.files[0].height;
    index.files[0].received = CHUNK;
    await fs.writeFile(indexPath, JSON.stringify(index));
    // No .part remains, matching the crash.
    assert.ok(!(await fs.readdir(roomDir(dataDir, 'r_room1'))).includes(`${id}.part`));

    // The next chunk request heals the entry instead of raising ENOENT.
    const healed = await store.upload('r_room1', id, { offset: CHUNK, data: png.subarray(CHUNK).toString('base64') });
    assert.equal(healed.complete, true);
    assert.equal(healed.received, png.length);

    const refs = await store.resolve('r_room1', [id]);
    assert.equal(refs[0].mime, 'image/png');
    assert.equal(refs[0].width, 64);
    assert.equal(refs[0].height, 48);
    assert.equal(refs[0].ext, 'png');
  });
});

await check('resolve alone heals a completed file with a stale partial index', async () => {
  await withStore(async ({ store, dataDir }) => {
    const png = padTo(makePng(20, 10), 4096);
    const id = await create(store, 'r_room1', png);
    await uploadAll(store, 'r_room1', id, png);

    const indexPath = path.join(roomDir(dataDir, 'r_room1'), 'index.json');
    const index = JSON.parse(await fs.readFile(indexPath, 'utf8'));
    delete index.files[0].mime;
    delete index.files[0].ext;
    delete index.files[0].width;
    delete index.files[0].height;
    index.files[0].received = 0;
    await fs.writeFile(indexPath, JSON.stringify(index));

    // The user never retries the last chunk; resolve must still work.
    const refs = await store.resolve('r_room1', [id]);
    assert.deepEqual(refs[0], {
      id, name: 'shot.png', bytes: png.length, mime: 'image/png', width: 20, height: 10, ext: 'png',
    });
    // The repair is persisted, so a later read sees a complete entry.
    const repaired = await readIndexFile(dataDir, 'r_room1');
    assert.equal(repaired.files[0].received, png.length);
  });
});

await check('a corrupt completed file is not adopted', async () => {
  await withStore(async ({ store, dataDir }) => {
    const png = padTo(makePng(64, 48), 4096);
    const id = await create(store, 'r_room1', png);
    await uploadAll(store, 'r_room1', id, png);

    // Same stale index, but the bytes on disk no longer match the digest.
    const indexPath = path.join(roomDir(dataDir, 'r_room1'), 'index.json');
    const index = JSON.parse(await fs.readFile(indexPath, 'utf8'));
    delete index.files[0].mime;
    delete index.files[0].ext;
    delete index.files[0].width;
    delete index.files[0].height;
    index.files[0].received = 0;
    await fs.writeFile(indexPath, JSON.stringify(index));
    const tampered = Buffer.from(png);
    tampered[200] ^= 0xff;
    await fs.writeFile(path.join(roomDir(dataDir, 'r_room1'), `${id}.png`), tampered);

    // Adoption is verified, never assumed: the entry stays incomplete.
    await expectError(() => store.resolve('r_room1', [id]), 409, 'AR_ATTACHMENT_INCOMPLETE', 'tampered');
  });
});

await check('uploading against a draft whose data vanished reports an expired draft', async () => {
  await withStore(async ({ store, dataDir }) => {
    const png = padTo(makePng(32, 32), 4096);
    const id = await create(store, 'r_room1', png);
    await fs.rm(path.join(roomDir(dataDir, 'r_room1'), `${id}.part`));

    await expectError(
      () => store.upload('r_room1', id, { offset: 0, data: png.toString('base64') }),
      410, 'AR_ATTACHMENT_EXPIRED', 'vanished',
    );
  });
});

// ---------------------------------------------------------------------------
// publish / remove / readers

await check('sent attachments are readable and cannot be removed as drafts', async () => {
  await withStore(async ({ store }) => {
    const png = padTo(makePng(16, 9), 1024);
    const id = await create(store, 'r_room1', png);
    await uploadAll(store, 'r_room1', id, png);

    // A draft is not downloadable yet.
    await expectError(() => store.rawFile('r_room1', id), 404, 'AR_ATTACHMENT_NOT_FOUND', 'draft raw');

    const [ref] = await store.resolve('r_room1', [id]);
    await store.publish('r_room1', [ref], 'm_1');

    const raw = await store.rawFile('r_room1', id);
    assert.equal(raw.mime, 'image/png');
    assert.equal(raw.bytes, png.length);
    assert.deepEqual(await fs.readFile(raw.path), png, 'rawFile must point at the exact bytes');

    const chunk = await store.downloadChunk('r_room1', id, 0);
    assert.equal(chunk.offset, 0);
    assert.equal(chunk.nextOffset, png.length);
    assert.deepEqual(Buffer.from(chunk.data, 'base64'), png);

    await expectError(() => store.remove('r_room1', id), 409, 'AR_ATTACHMENT_ALREADY_SENT', 'remove sent');
    await expectError(
      () => store.upload('r_room1', id, { offset: 0, data: 'AAAA' }),
      409, 'AR_ATTACHMENT_ALREADY_SENT', 'patch sent',
    );
  });
});

await check('downloadChunk walks a multi-chunk file', async () => {
  await withStore(async ({ store }) => {
    const png = padTo(makePng(40, 40), CHUNK * 2 + 13);
    const id = await create(store, 'r_room1', png);
    await uploadAll(store, 'r_room1', id, png);
    const [ref] = await store.resolve('r_room1', [id]);
    await store.publish('r_room1', [ref], 'm_1');

    const collected = [];
    let offset = 0;
    while (offset < png.length) {
      const part = await store.downloadChunk('r_room1', id, offset);
      collected.push(Buffer.from(part.data, 'base64'));
      offset = part.nextOffset;
    }
    assert.deepEqual(Buffer.concat(collected), png);
  });
});

await check('a draft can be removed and its bytes go with it', async () => {
  await withStore(async ({ store, dataDir }) => {
    const png = padTo(makePng(8, 8), 512);
    const id = await create(store, 'r_room1', png);
    await store.upload('r_room1', id, { offset: 0, data: png.toString('base64') });

    await store.remove('r_room1', id);
    const index = await readIndexFile(dataDir, 'r_room1');
    assert.deepEqual(index.files, []);
    const entries = await fs.readdir(roomDir(dataDir, 'r_room1'));
    assert.ok(!entries.includes(`${id}.part`));
    assert.ok(!entries.includes(`${id}.png`));
  });
});

await check('an id from another room is not found', async () => {
  await withStore(async ({ store }) => {
    const png = padTo(makePng(8, 8), 256);
    const id = await create(store, 'r_room1', png);
    await uploadAll(store, 'r_room1', id, png);
    const [ref] = await store.resolve('r_room1', [id]);
    await store.publish('r_room1', [ref], 'm_1');

    await expectError(() => store.rawFile('r_room2', id), 404, 'AR_ATTACHMENT_NOT_FOUND', 'cross-room raw');
    await expectError(() => store.resolve('r_room2', [id]), 404, 'AR_ATTACHMENT_NOT_FOUND', 'cross-room resolve');
  });
});

await check('a malformed attachment id is refused', async () => {
  await withStore(async ({ store }) => {
    for (const id of ['f_zzz', 'F_0123456789abcdef01234567', 'f_0123', '']) {
      await expectError(() => store.resolve('r_room1', [id]), 400, 'AR_ATTACHMENT_INVALID_ID', id);
    }
  });
});

await check('recover backfills messageId from the message log', async () => {
  await withStore(async ({ store, dataDir }) => {
    const png = padTo(makePng(8, 8), 256);
    const id = await create(store, 'r_room1', png);
    await uploadAll(store, 'r_room1', id, png);
    const [ref] = await store.resolve('r_room1', [id]);

    // The message was appended but the publish call never landed.
    await store.recover('r_room1', [{ id: 'm_7', attachments: [ref] }]);
    const index = await readIndexFile(dataDir, 'r_room1');
    assert.equal(index.files[0].messageId, 'm_7');
    // Now it reads as sent.
    assert.equal((await store.rawFile('r_room1', id)).bytes, png.length);
  });
});

// ---------------------------------------------------------------------------
// Index validation: every persisted index must satisfy readIndex.

await check('a persisted index with a stale completion is rejected', async () => {
  await withStore(async ({ store, dataDir }) => {
    const png = padTo(makePng(8, 8), 256);
    const id = await create(store, 'r_room1', png);
    await uploadAll(store, 'r_room1', id, png);

    // received === bytes but no metadata: the invariant readIndex enforces.
    const indexPath = path.join(roomDir(dataDir, 'r_room1'), 'index.json');
    const index = JSON.parse(await fs.readFile(indexPath, 'utf8'));
    delete index.files[0].mime;
    delete index.files[0].ext;
    delete index.files[0].width;
    delete index.files[0].height;
    await fs.writeFile(indexPath, JSON.stringify(index));

    await assert.rejects(() => store.resolve('r_room1', [id]), /Invalid attachment index/);
  });
});

await check('a persisted index with mismatched mime and ext is rejected', async () => {
  await withStore(async ({ store, dataDir }) => {
    const png = padTo(makePng(8, 8), 256);
    const id = await create(store, 'r_room1', png);
    await uploadAll(store, 'r_room1', id, png);

    const indexPath = path.join(roomDir(dataDir, 'r_room1'), 'index.json');
    const index = JSON.parse(await fs.readFile(indexPath, 'utf8'));
    index.files[0].ext = 'jpg';
    await fs.writeFile(indexPath, JSON.stringify(index));

    await assert.rejects(() => store.resolve('r_room1', [id]), /Invalid attachment index/);
  });
});

await check('a partial entry carrying metadata is rejected', async () => {
  await withStore(async ({ store, dataDir }) => {
    const png = padTo(makePng(8, 8), 256);
    const id = await create(store, 'r_room1', png);
    await store.upload('r_room1', id, { offset: 0, data: png.subarray(0, 8).toString('base64') });

    const indexPath = path.join(roomDir(dataDir, 'r_room1'), 'index.json');
    const index = JSON.parse(await fs.readFile(indexPath, 'utf8'));
    index.files[0].mime = 'image/png';
    index.files[0].ext = 'png';
    index.files[0].width = 8;
    index.files[0].height = 8;
    await fs.writeFile(indexPath, JSON.stringify(index));

    await assert.rejects(() => store.resolve('r_room1', [id]), /Invalid attachment index/);
  });
});

await check('an index entry naming a session id is rejected', async () => {
  await withStore(async ({ store, dataDir }) => {
    const png = padTo(makePng(8, 8), 256);
    const id = await create(store, 'r_room1', png);
    await uploadAll(store, 'r_room1', id, png);

    const indexPath = path.join(roomDir(dataDir, 'r_room1'), 'index.json');
    const index = JSON.parse(await fs.readFile(indexPath, 'utf8'));
    index.files[0].name = 'shot ses_abc123def.png';
    await fs.writeFile(indexPath, JSON.stringify(index));

    await assert.rejects(() => store.resolve('r_room1', [id]), /Invalid attachment index/);
  });
});

await check('IMAGE_SNIFF_BYTES bounds the sniff read', () => {
  assert.equal(IMAGE_SNIFF_BYTES, 1024 * 1024);
});

// ---------------------------------------------------------------------------

console.log('');
if (failures.length) {
  console.log(`${passed} passed, ${failures.length} failed`);
  for (const { label, error } of failures) console.log(`  FAILED ${label}\n${error?.stack ?? error}`);
  process.exitCode = 1;
} else {
  console.log(`${passed} passed, 0 failed`);
}
