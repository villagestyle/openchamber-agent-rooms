// Server-side image sniffing for room attachments.
//
// The client never supplies a MIME type: type, extension and pixel size all
// come from the bytes that actually arrived. The gate is threefold -- the
// signature matches, the header parses far enough to yield a size, and both
// dimensions are inside 1..65535 -- because a magic-number-only check accepts
// an SVG document that merely starts with a PNG signature.

export type ImageMime = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
export type ImageExt = 'png' | 'jpg' | 'webp' | 'gif';
export type ImageMeta = { mime: ImageMime; ext: ImageExt; width: number; height: number };

/** Upper bound on how many leading bytes an upload reads before sniffing. */
export const IMAGE_SNIFF_BYTES = 1024 * 1024;

export const IMAGE_MIME_TO_EXT: Record<ImageMime, ImageExt> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

export const IMAGE_EXT_TO_MIME: Record<ImageExt, ImageMime> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
// Signature (8) + IHDR length (4) + 'IHDR' (4) + 13-byte body (13) + CRC (4).
const PNG_HEADER_BYTES = 33;
// Signature (6) + logical screen descriptor (7).
const GIF_HEADER_BYTES = 13;
// Through the VP8 start code and both 14-bit dimension fields.
const WEBP_VP8_BYTES = 30;
// Through the 32-bit VP8L bit stream that carries both dimensions.
const WEBP_VP8L_BYTES = 25;
// Through the 24-bit canvas width and height.
const WEBP_VP8X_BYTES = 30;
// SOF0-3, SOF5-7, SOF9-11, SOF13-15. C4 (DHT), C8 (JPG extension) and
// CC (DAC) are segment payloads, not frame headers.
const JPEG_SOF_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

// A real image never contains an HTML/SVG element start in its header region,
// so this rejects "PNG signature + SVG body" documents that the per-format
// parsers would otherwise accept.
const MARKUP_NEEDLES = ['<svg', '<!doctype', '<html'];
const MARKUP_SCAN_BYTES = 1024;

const u16be = (buf: Uint8Array, at: number) => (buf[at] << 8) | buf[at + 1];
const u32be = (buf: Uint8Array, at: number) =>
  ((buf[at] << 24) | (buf[at + 1] << 16) | (buf[at + 2] << 8) | buf[at + 3]) >>> 0;
const u16le = (buf: Uint8Array, at: number) => buf[at] | (buf[at + 1] << 8);
const u24le = (buf: Uint8Array, at: number) => buf[at] | (buf[at + 1] << 8) | (buf[at + 2] << 16);
const u32le = (buf: Uint8Array, at: number) =>
  (buf[at] | (buf[at + 1] << 8) | (buf[at + 2] << 16) | (buf[at + 3] << 24)) >>> 0;

const isPixelSize = (value: number) => Number.isInteger(value) && value >= 1 && value <= 65535;

/** Only a parsed header with sane dimensions is a usable attachment. */
const metaOf = (mime: ImageMime, width: number, height: number): ImageMeta | null =>
  (isPixelSize(width) && isPixelSize(height)
    ? { mime, ext: IMAGE_MIME_TO_EXT[mime], width, height }
    : null);

const hasMarkup = (buf: Uint8Array) => {
  const limit = Math.min(buf.length, MARKUP_SCAN_BYTES);
  let head = '';
  for (let i = 0; i < limit; i += 1) head += String.fromCharCode(buf[i]);
  const lower = head.toLowerCase();
  return MARKUP_NEEDLES.some((needle) => lower.includes(needle));
};

// PNG: fixed signature, an IHDR chunk whose declared length is 13, then the
// big-endian width/height at offsets 16 and 20.
const pngMeta = (buf: Uint8Array): ImageMeta | null => {
  if (buf.length < PNG_HEADER_BYTES) return null;
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (buf[i] !== PNG_SIGNATURE[i]) return null;
  }
  if (u32be(buf, 8) !== 13) return null;
  if (buf[12] !== 0x49 || buf[13] !== 0x48 || buf[14] !== 0x44 || buf[15] !== 0x52) return null; // 'IHDR'
  return metaOf('image/png', u32be(buf, 16), u32be(buf, 20));
};

// GIF: GIF87a / GIF89a, then little-endian screen width/height. A zero in
// either field is not a usable image.
const gifMeta = (buf: Uint8Array): ImageMeta | null => {
  if (buf.length < GIF_HEADER_BYTES) return null;
  if (buf[0] !== 0x47 || buf[1] !== 0x49 || buf[2] !== 0x46) return null; // 'GIF'
  const version = String.fromCharCode(buf[3], buf[4], buf[5]);
  if (version !== '87a' && version !== '89a') return null;
  return metaOf('image/gif', u16le(buf, 6), u16le(buf, 8));
};

const jpegSofMeta = (buf: Uint8Array, at: number): ImageMeta | null => {
  // FF marker (2) + length (2) + precision (1) + height (2) + width (2).
  if (at + 9 > buf.length) return null;
  return metaOf('image/jpeg', u16be(buf, at + 7), u16be(buf, at + 5));
};

// JPEG: walk marker segments until a frame header appears. Segments without a
// payload are skipped by their two marker bytes; everything else carries a
// big-endian length that includes itself.
const jpegMeta = (buf: Uint8Array): ImageMeta | null => {
  if (buf.length < 4) return null;
  if (buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) return null;
  let at = 2;
  while (at + 1 < buf.length) {
    if (buf[at] !== 0xff) {
      // Not a marker boundary. Resync forward instead of trusting garbage.
      at += 1;
      continue;
    }
    const marker = buf[at + 1];
    if (marker === 0xff) {
      // Fill byte: the real marker starts one byte later.
      at += 1;
      continue;
    }
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2;
      continue;
    }
    if (marker === 0xda) return null; // Start of scan before any frame header.
    if (at + 4 > buf.length) return null;
    const length = u16be(buf, at + 2);
    if (length < 2) return null; // A segment cannot be shorter than its length field.
    if (JPEG_SOF_MARKERS.has(marker)) return jpegSofMeta(buf, at);
    at += 2 + length;
  }
  return null;
};

// WebP: RIFF container with a 'WEBP' form type, then either a lossy VP8 frame,
// a lossless VP8L bit stream or an extended VP8X canvas.
const webpMeta = (buf: Uint8Array): ImageMeta | null => {
  if (buf.length < 16) return null;
  if (buf[0] !== 0x52 || buf[1] !== 0x49 || buf[2] !== 0x46 || buf[3] !== 0x46) return null; // 'RIFF'
  if (buf[8] !== 0x57 || buf[9] !== 0x45 || buf[10] !== 0x42 || buf[11] !== 0x50) return null; // 'WEBP'
  const fourCC = String.fromCharCode(buf[12], buf[13], buf[14], buf[15]);
  if (fourCC === 'VP8 ') {
    if (buf.length < WEBP_VP8_BYTES) return null;
    if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null; // start code
    return metaOf('image/webp', u16le(buf, 26) & 0x3fff, u16le(buf, 28) & 0x3fff);
  }
  if (fourCC === 'VP8L') {
    if (buf.length < WEBP_VP8L_BYTES) return null;
    if (buf[20] !== 0x2f) return null; // signature byte
    const bits = u32le(buf, 21);
    return metaOf('image/webp', (bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
  }
  if (fourCC === 'VP8X') {
    if (buf.length < WEBP_VP8X_BYTES) return null;
    // The VP8X canvas size is stored as 24-bit little-endian minus one.
    return metaOf('image/webp', u24le(buf, 24) + 1, u24le(buf, 27) + 1);
  }
  return null;
};

export function detectImageMeta(buf: Uint8Array): ImageMeta | null {
  if (!(buf instanceof Uint8Array) || !buf.length) return null;
  if (hasMarkup(buf)) return null;
  return pngMeta(buf) ?? gifMeta(buf) ?? jpegMeta(buf) ?? webpMeta(buf);
}
