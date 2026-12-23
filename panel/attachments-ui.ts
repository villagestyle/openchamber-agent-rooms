// Panel-side attachment UI rules for image uploads v1 (G module).
//
// This module owns everything that must stay stable across re-renders: display
// names, accessible names, the 320px stage box, the 1/2/3(2+1)/4 grid plan,
// failure triage, focus-trap and lightbox index math, and the small DOM builders
// for the composer chip row, the composer error line and the message strip.
//
// It never touches `host`, the room service or the network, and it takes its
// document-like factory as an argument, so `scripts/test-attachments-ui.mjs`
// runs the real builders against a fake element in Node.
//
// Spec: @ui gate rev3 + rev4 increment (§3.1/K3 use `data-count`, never `:empty`).
// Contract: attachments-v1-contract.md §6 (data layer lives in attachments-client.ts).

export const MAX_MESSAGE_ATTACHMENTS = 4;
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const ATTACHMENT_STAGE_MAX_PX = 320;
export const ATTACHMENT_GRID_GAP_PX = 4;
// `.msg-image-btn img` carries `border: 1px solid`, and `* { box-sizing:
// border-box }` means every measured box includes it. Both reserves must work in
// border-box space or the image is stretched.
export const ATTACHMENT_IMG_BORDER_PX = 1;
export const ATTACHMENT_WATCHDOG_MS = 30_000;

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif']);

// §7.4 measured pairs: image formats are named the way the copy names them.
const IMAGE_MIME_LABELS: Record<string, string> = {
  'image/png': 'PNG',
  'image/jpeg': 'JPEG',
  'image/webp': 'WebP',
  'image/gif': 'GIF',
};

const EXT_MIME_LABELS: Record<string, string> = {
  png: 'PNG',
  jpg: 'JPEG',
  jpeg: 'JPEG',
  webp: 'WebP',
  gif: 'GIF',
};

// ---------------------------------------------------------------------------
// Accessible names (§9.1: all Chinese, verbatim)
// ---------------------------------------------------------------------------

export const ATTACH_ADD_LABEL = '添加图片';
export const ATTACH_CLOSE_LABEL = '关闭';
export const ATTACH_PREV_LABEL = '上一张';
export const ATTACH_NEXT_LABEL = '下一张';
export const ATTACH_DISMISS_LABEL = '知道了';
export const ATTACH_DIALOG_LABEL = '查看图片';

export function attachRemoveLabel(name: string): string {
  return `移除 ${name}`;
}

export function attachRetryLabel(name: string): string {
  return `重试 ${name}`;
}

export function attachResumeLabel(name: string): string {
  return `继续 ${name}`;
}

export function attachViewLabel(name: string): string {
  // Full-width colon, as frozen in the gate table.
  return `查看大图：${name}`;
}

// ---------------------------------------------------------------------------
// §6 copy (verbatim) and measurement formatting
// ---------------------------------------------------------------------------

export const MESSAGE_FULL_TEXT = '一条消息最多 4 张图片。';
export const OFFLINE_TEXT = '上传中断：连不上本地服务。检查扩展是否在运行，然后重试。';
export const ROOM_FULL_TEXT = '这个房间的图片空间满了（500 MiB / 500 个文件）。删掉旧图片或换一个房间再发。';
export const TOO_MANY_PENDING_TEXT = '同时最多 8 个待发送附件。先发完或移除一部分，再添加。';
export const UPLOAD_BUSY_TEXT = '图片还在上传，完成后才能一起发送。';

// MiB with one decimal only when the value is not a whole number: 20 -> "20",
// 23.4 -> "23.4" (§6.1 and §6.4 both print these exact numbers).
export function formatMiB(bytes: unknown): string {
  const value = typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  const mib = value / (1024 * 1024);
  const rounded = Math.round(mib * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

export function tooLargeText(name: string, bytes: unknown): string {
  return `${name} 有 ${formatMiB(bytes)} MiB，超过 20 MiB 上限，没有上传。可以先裁剪或降低分辨率再试。`;
}

export function svgText(name: string): string {
  return `${name} 没有上传：SVG 可能含脚本，面板不接收。`;
}

export function htmlText(name: string): string {
  return `${name} 没有上传：只接受图片（PNG、JPEG、WebP、GIF）。`;
}

export function notImageText(name: string, label: string): string {
  return `${name} 没有上传：文件内容不是有效的 ${label} 图片。`;
}

export function unsupportedText(name: string): string {
  return `${name} 没有上传：v1 只支持图片（PNG、JPEG、WebP、GIF）。`;
}

export function interruptedText(name: string, received: unknown, total: unknown): string {
  return `${name} 传到 ${formatMiB(received)} MiB / ${formatMiB(total)} MiB 断了，可以继续。`;
}

export function checksumText(name: string): string {
  return `${name} 校验没通过，收到的内容不完整，已丢弃。请重试。`;
}

export function overLimitText(added: number): string {
  return `一条消息最多 4 张图片，已添加前 ${added} 张`;
}

// §9.4 polite announcements: only the start and the end, never per chunk.
export function attachmentProgressText(phase: 'start' | 'done', count: number): string {
  const total = clampInt(count, 0, MAX_MESSAGE_ATTACHMENTS);
  if (phase === 'start') return total > 0 ? `正在上传 ${total} 张图片…` : '正在上传图片…';
  if (total === 1) return '1 张已添加';
  return `${total} 张图片已添加`;
}

// ---------------------------------------------------------------------------
// Display name (§4.4: the user's original name, never derived from storage)
// ---------------------------------------------------------------------------

export function attachmentDisplayName(ref: { name?: unknown; ext?: unknown } | null | undefined): string {
  const raw = typeof ref?.name === 'string' ? ref.name : '';
  if (raw.trim()) return raw;
  const ext = attachmentExtValue(ref?.ext);
  return ext ? `图片.${ext}` : '图片';
}

// `ext` arrives either as a bare extension from AttachmentRef ("png") or as
// part of a file name; both are read the same way.
function attachmentExtValue(value: unknown): string {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!text) return '';
  const ext = text.includes('.') ? attachmentExtension(text) : text.replace(/[^a-z0-9]/g, '');
  return ext.length > 0 && ext.length <= 5 ? ext : '';
}

// `alt` is the complete display name: never truncated, never empty (§9.2).
export function attachmentAltText(ref: { name?: unknown; ext?: unknown } | null | undefined): string {
  return attachmentDisplayName(ref);
}

export function attachmentExtension(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';
  const dot = text.lastIndexOf('.');
  if (dot < 0 || dot === text.length - 1) return '';
  const ext = text.slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, '');
  return ext.length <= 5 ? ext : '';
}

// ---------------------------------------------------------------------------
// §4.2/§4.3 stage geometry
// ---------------------------------------------------------------------------

// 320 is the image's own box width (no border, no grid gap).
export function computeAttachmentBox(width: unknown, height: unknown, max = ATTACHMENT_STAGE_MAX_PX): {
  scale: number;
  displayWidth: number;
  displayHeight: number;
} {
  const w = Number(width);
  const h = Number(height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    return { scale: 1, displayWidth: 0, displayHeight: 0 };
  }
  const stage = Number.isFinite(max) && max > 0 ? max : ATTACHMENT_STAGE_MAX_PX;
  const scale = Math.min(1, stage / w, stage / h);
  return {
    scale,
    displayWidth: Math.max(1, Math.round(w * scale)),
    displayHeight: Math.max(1, Math.round(h * scale)),
  };
}

export type AttachmentGridCell = { column: number; row: number };
export type AttachmentReserveBox = { width: number; height: number };

// D3: the exact border-box to reserve for a single message image, BEFORE `src`
// exists. The value written is the BORDER box (not the content box) because
// `* { box-sizing: border-box }` and `.msg-image-btn img` carries a 1px border.
//
// Why the box has to be written here at all — the cause is a cancelled hint, not
// a browser quirk. `width`/`height` ATTRIBUTES do reserve a box on their own:
// 400x200 attributes with no src measure 400x200, and `alt=""` vs a long alt give
// the SAME value. What kills that reservation is the stylesheet declaring
// `width:auto;height:auto`, which overrides the attribute hint; only then does the
// width fall back to the alt text (height keeps following the attribute ratio).
// So the spec's original recipe — "write the attributes AND use
// width:auto;height:auto" — cancels itself, and a pure-CSS fix is impossible:
// keeping the attribute hint alive and clamping to 320 are mutually exclusive.
// (Measured: 8 shapes x 5 sizes = 40 combinations, 0 CSS-only winners.)
//
// The real sequence is THREE stages, not two: insert (no src) -> assign src (the
// box collapses to the 2px border) -> decode (clamped). Measured with
// 1280x720: 190.688x108.125 -> 2x2 -> 320x180.875, CLS 0.25245. Pinning the box
// makes all three equal to the decoded value.
//
// Measured in real Chrome against panel/main.css (200x100, 1280x720, 200x1000,
// 320x320): the decoded border-box is `202x102`, `320x180.875`, `65.594x320`, so
// the browser keeps sub-pixel precision and enforces `max-width`/`max-height` as
// border-box constraints. Rounding to whole pixels leaves a shift, and adding the
// border without re-deriving the other axis stretches the image. So: clamp in
// border-box space, then derive the free axis from the clamped CONTENT size.
export function attachmentReserveBox(
  width: unknown,
  height: unknown,
  max = ATTACHMENT_STAGE_MAX_PX,
  border = ATTACHMENT_IMG_BORDER_PX,
): AttachmentReserveBox {
  const w = Number(width);
  const h = Number(height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    return { width: 0, height: 0 };
  }
  const stage = Number.isFinite(max) && max > 0 ? max : ATTACHMENT_STAGE_MAX_PX;
  const edge = Number.isFinite(border) && border >= 0 ? border : 0;
  const chrome = edge * 2;
  const scale = Math.min(1, stage / w, stage / h);
  let boxWidth = Math.min(w * scale + chrome, stage);
  let boxHeight = Math.min(h * scale + chrome, stage);
  const widthClamped = boxWidth < w * scale + chrome;
  const heightClamped = boxHeight < h * scale + chrome;
  if (widthClamped && !heightClamped) {
    // Height follows the clamped content width so the aspect ratio survives.
    boxHeight = Math.min((boxWidth - chrome) * (h / w) + chrome, stage);
  } else if (heightClamped && !widthClamped) {
    boxWidth = Math.min((boxHeight - chrome) * (w / h) + chrome, stage);
  }
  return {
    width: Math.max(chrome + 1, boxWidth),
    height: Math.max(chrome + 1, boxHeight),
  };
}export type AttachmentGridPlan = { columns: number; rows: number; cells: AttachmentGridCell[] };

// 1 -> single; 2 -> two columns; 3 -> 2 + 1 (the third cell stays left, never
// stretched); 4 -> 2x2. Three columns are deliberately not offered (§4.3).
export function attachmentGridPlan(count: unknown): AttachmentGridPlan {
  const total = clampInt(count, 0, MAX_MESSAGE_ATTACHMENTS);
  if (total <= 1) {
    return { columns: 1, rows: total, cells: total === 1 ? [{ column: 0, row: 0 }] : [] };
  }
  const cells: AttachmentGridCell[] = [];
  for (let index = 0; index < total; index += 1) {
    cells.push({ column: index % 2, row: Math.floor(index / 2) });
  }
  return { columns: 2, rows: Math.ceil(total / 2), cells };
}

export function attachmentCellWidth(
  containerWidth: unknown,
  options: { gap?: number; columns?: number; max?: number } = {},
): number {
  const gap = Number.isFinite(options.gap as number) ? Number(options.gap) : ATTACHMENT_GRID_GAP_PX;
  const columns = Number.isFinite(options.columns as number) ? Number(options.columns) : 2;
  const max = Number.isFinite(options.max as number) ? Number(options.max) : ATTACHMENT_STAGE_MAX_PX;
  const usable = Number(containerWidth);
  if (!Number.isFinite(usable) || usable <= 0) return max;
  if (columns < 2) return Math.min(max, usable);
  return Math.min(max, Math.max(1, (usable - gap) / 2));
}

// Cell height = min(cellWidth * h / w, 320). Only a cell that had to be clamped
// crops (`cover`); a wide image is never cropped.
export function attachmentCellFit(
  width: unknown,
  height: unknown,
  cellWidth: unknown,
  maxHeight = ATTACHMENT_STAGE_MAX_PX,
): { height: number; objectFit: 'contain' | 'cover' } {
  const w = Number(width);
  const h = Number(height);
  const cw = Number(cellWidth);
  const cap = Number.isFinite(maxHeight) && maxHeight > 0 ? maxHeight : ATTACHMENT_STAGE_MAX_PX;
  if (!Number.isFinite(w) || !Number.isFinite(h) || !Number.isFinite(cw) || w <= 0 || h <= 0 || cw <= 0) {
    return { height: 0, objectFit: 'contain' };
  }
  const natural = (cw * h) / w;
  return {
    height: Math.round(Math.min(natural, cap) * 1000) / 1000,
    objectFit: natural > cap ? 'cover' : 'contain',
  };
}

// ---------------------------------------------------------------------------
// §3.5 four-image ceiling
// ---------------------------------------------------------------------------

export function attachmentButtonState(count: unknown): {
  full: boolean;
  ariaDisabled: boolean;
  dataFull: boolean;
  title: string;
} {
  const full = clampInt(count, 0, MAX_MESSAGE_ATTACHMENTS) >= MAX_MESSAGE_ATTACHMENTS;
  return {
    full,
    // aria-disabled keeps the button in the tab order so the reason is spoken;
    // the native `disabled` attribute is never used here.
    ariaDisabled: full,
    dataFull: full,
    title: full ? MESSAGE_FULL_TEXT : ATTACH_ADD_LABEL,
  };
}

export function attachRowDataCount(chips: ArrayLike<unknown> | null | undefined): string {
  const total = chips ? Math.max(0, Math.min(chips.length, MAX_MESSAGE_ATTACHMENTS)) : 0;
  return String(total);
}

// ---------------------------------------------------------------------------
// Idempotent send key (retry reuses the id, edited content does not)
// ---------------------------------------------------------------------------

export type ClientPostIdState = { id: string; signature: string };

export function composerSendSignature(text: unknown, attachmentIds: ArrayLike<unknown> | null | undefined): string {
  const ids: string[] = [];
  if (attachmentIds) {
    for (let index = 0; index < attachmentIds.length; index += 1) ids.push(String(attachmentIds[index]));
  }
  return JSON.stringify([typeof text === 'string' ? text : '', ids]);
}

export function nextClientPostId(
  previous: ClientPostIdState | null | undefined,
  signature: string,
  makeId: () => string,
): ClientPostIdState {
  const next = String(signature ?? '');
  if (previous && previous.id && previous.signature === next) return { id: previous.id, signature: next };
  return { id: String(makeId()), signature: next };
}

// ---------------------------------------------------------------------------
// Intake (§2.1 picker / §2.2 drag / §2.3 paste share these rules)
// ---------------------------------------------------------------------------

export type IntakeFile = { name?: unknown; size?: unknown; type?: unknown };
export type IntakeRejectKind = 'tooLarge' | 'svg' | 'html' | 'unsupported';
export type IntakeRejection = { file: IntakeFile; kind: IntakeRejectKind };
export type IntakePlan = {
  accept: IntakeFile[];
  reject: IntakeRejection[];
  overflow: number;
  full: boolean;
};

function fileMime(file: IntakeFile | null | undefined): string {
  return typeof file?.type === 'string' ? file.type.trim().toLowerCase() : '';
}

export function isImageIntake(file: IntakeFile | null | undefined): boolean {
  const mime = fileMime(file);
  if (mime) return mime.startsWith('image/');
  // Dragged entries sometimes arrive with an empty type; the extension is the
  // only signal left, and the service still sniffs the real bytes.
  return IMAGE_EXTENSIONS.has(attachmentExtension(file?.name));
}

export function unsupportedReason(file: IntakeFile | null | undefined): 'svg' | 'html' | 'image' | 'other' {
  const mime = fileMime(file);
  const ext = attachmentExtension(file?.name);
  if (mime === 'image/svg+xml' || ext === 'svg') return 'svg';
  if (mime === 'text/html' || ext === 'html' || ext === 'htm' || ext === 'xhtml' || ext === 'mhtml') return 'html';
  if (IMAGE_MIME_LABELS[mime] || IMAGE_EXTENSIONS.has(ext)) return 'image';
  return 'other';
}

// Applies the 20 MiB gate, the SVG/HTML refusal and the four-per-message
// ceiling. Anything past the ceiling is reported as overflow so the caller can
// announce §6.8 instead of silently dropping it.
export function planAttachmentIntake(
  files: ArrayLike<IntakeFile> | null | undefined,
  existingCount: unknown,
): IntakePlan {
  const count = clampInt(existingCount, 0, MAX_MESSAGE_ATTACHMENTS);
  const remaining = Math.max(0, MAX_MESSAGE_ATTACHMENTS - count);
  const accept: IntakeFile[] = [];
  const reject: IntakeRejection[] = [];
  let overflow = 0;
  if (files) {
    for (let index = 0; index < files.length; index += 1) {
      const file = files[index] as IntakeFile | null | undefined;
      if (!file) continue;
      const reason = unsupportedReason(file);
      if (!isImageIntake(file)) {
        reject.push({ file, kind: reason === 'svg' || reason === 'html' ? reason : 'unsupported' });
        continue;
      }
      if (reason === 'svg' || reason === 'html') {
        reject.push({ file, kind: reason });
        continue;
      }
      const size = Number(file.size);
      if (Number.isFinite(size) && size > MAX_ATTACHMENT_BYTES) {
        reject.push({ file, kind: 'tooLarge' });
        continue;
      }
      if (accept.length >= remaining) {
        overflow += 1;
        continue;
      }
      accept.push(file);
    }
  }
  return { accept, reject, overflow, full: count >= MAX_MESSAGE_ATTACHMENTS };
}

// The first blocking reason only: four stacked errors in the composer would be
// noise (§6 "同一批多个失败 -> 一条 B 层文案").
export function intakeRejectionText(rejection: IntakeRejection | null | undefined): string {
  if (!rejection) return '';
  const name = attachmentDisplayName({ name: rejection.file?.name });
  switch (rejection.kind) {
    case 'tooLarge':
      return tooLargeText(name, rejection.file?.size);
    case 'svg':
      return svgText(name);
    case 'html':
      return htmlText(name);
    default:
      return unsupportedText(name);
  }
}

// ---------------------------------------------------------------------------
// Paste triage (D5: silence unless an image is actually there)
// ---------------------------------------------------------------------------

export type ClipboardItemLike = { kind?: unknown; type?: unknown; getAsFile?: () => unknown };

export function isClipboardImageItem(item: ClipboardItemLike | null | undefined): boolean {
  if (!item) return false;
  if (String(item.kind ?? '') !== 'file') return false;
  const type = typeof item.type === 'string' ? item.type.toLowerCase() : '';
  return type.startsWith('image/');
}

export function clipboardImageItems(items: ArrayLike<ClipboardItemLike> | null | undefined): ClipboardItemLike[] {
  const picked: ClipboardItemLike[] = [];
  if (!items) return picked;
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (isClipboardImageItem(item)) picked.push(item as ClipboardItemLike);
  }
  return picked;
}

// True only when the default paste must be suppressed, i.e. an image item
// exists. Text-only and rich-text-only pastes keep their default behaviour.
export function shouldHandlePaste(items: ArrayLike<ClipboardItemLike> | null | undefined): boolean {
  return clipboardImageItems(items).length > 0;
}

// ---------------------------------------------------------------------------
// Drag triage (T2: the document always prevents default; only the composer
// uploads)
// ---------------------------------------------------------------------------

export function dragTypesHaveFiles(types: ArrayLike<string> | null | undefined): boolean {
  if (!types) return false;
  for (let index = 0; index < types.length; index += 1) {
    const type = String(types[index] ?? '');
    if (type === 'Files' || type === 'application/x-moz-file') return true;
  }
  return false;
}

// `hasImage` is null when the drag stage cannot tell (no item list): the hover
// state is still shown, as §2.2 requires. A drag whose items are all non-image
// gets no hover state at all.
export function composerDragState(input: {
  inside: boolean;
  hasFiles: boolean;
  hasImage: boolean | null;
  full: boolean;
}): 'idle' | 'over' {
  if (!input.inside || !input.hasFiles || input.full) return 'idle';
  if (input.hasImage === false) return 'idle';
  return 'over';
}

export function dropDecision(input: { insideComposer: boolean; fileCount: number; count: number }): {
  preventDefault: true;
  upload: boolean;
  overflow: boolean;
} {
  const hasFiles = Number(input.fileCount) > 0;
  const full = clampInt(input.count, 0, MAX_MESSAGE_ATTACHMENTS) >= MAX_MESSAGE_ATTACHMENTS;
  return {
    // Always true: an unhandled drop inside the panel iframe navigates the
    // whole frame to the dropped file and the UI is lost (T2).
    preventDefault: true,
    upload: Boolean(input.insideComposer) && hasFiles && !full,
    overflow: Boolean(input.insideComposer) && hasFiles && full,
  };
}

// ---------------------------------------------------------------------------
// Failure triage (§6: seven classes plus the four-image ceiling)
// ---------------------------------------------------------------------------

export type AttachmentFailureKind =
  | 'tooLarge'
  | 'svg'
  | 'html'
  | 'notImage'
  | 'unsupported'
  | 'offline'
  | 'interrupted'
  | 'checksum'
  | 'roomFull'
  | 'tooManyPending'
  | 'expired'
  | 'full'
  | 'unknown';

export type AttachmentFailure = {
  kind: AttachmentFailureKind;
  retryable: boolean;
  /** Resume from the bytes the service already has instead of restarting. */
  resume: boolean;
  /** Frozen short label from the §6 table; no longer rendered in v1 (rev4 P1). */
  chipText: string;
  /** Full §6 sentence for the composer alert line or the polite status region. */
  message: string;
  /** alert = .composer-attach-error (assertive); status = #attach-status. */
  announce: 'alert' | 'status';
};

const CHIP_SHORT_TEXT: Record<string, string> = {
  tooLarge: '超过 20 MiB',
  svg: '不支持 SVG',
  html: '只接受图片',
  notImage: '不是有效图片',
  unsupported: '只接受图片',
  offline: '连不上本地服务',
  interrupted: '传输中断',
  checksum: '校验没通过',
  roomFull: '房间空间满了',
  tooManyPending: '待发送太多',
  expired: '文件已过期',
  unknown: '没有上传成功',
};

function notImageLabel(mime: string, name: string): string {
  const byMime = IMAGE_MIME_LABELS[mime];
  if (byMime) return byMime;
  const byExt = EXT_MIME_LABELS[attachmentExtension(name)];
  return byExt ?? 'PNG';
}

function fallbackText(name: string): string {
  return `${name} 没有上传成功，请重新选择这张图片再试。`;
}

// Maps the service codes (contract §2), the network failure and the 30s
// watchdog onto the frozen §6 copy plus a chip-level short line.
export function triageAttachmentFailure(input: {
  code?: unknown;
  status?: unknown;
  name?: unknown;
  bytes?: unknown;
  received?: unknown;
  total?: unknown;
  mime?: unknown;
  timeout?: boolean;
} = {}): AttachmentFailure {
  const code = typeof input.code === 'string' ? input.code : '';
  const status = Number(input.status);
  const rawName = typeof input.name === 'string' ? input.name : '';
  const name = attachmentDisplayName({ name: rawName });
  const mime = typeof input.mime === 'string' ? input.mime.toLowerCase() : '';
  const received = Number(input.received);
  const total = Number(input.total);

  const failure = (
    kind: AttachmentFailureKind,
    retryable: boolean,
    resume: boolean,
    message: string,
    announce: 'alert' | 'status',
  ): AttachmentFailure => ({
    kind,
    retryable,
    resume,
    chipText: CHIP_SHORT_TEXT[kind] ?? CHIP_SHORT_TEXT.unknown!,
    message,
    announce,
  });

  if (input.timeout === true) {
    // §6 "不出现永久上传中": 30s without a new byte becomes the offline copy.
    // §9.4 (L610): a retryable single-file failure is a polite status, not an
    // assertive alert — the user did not do something that blocks sending.
    return failure('offline', true, received > 0, OFFLINE_TEXT, 'status');
  }

  switch (code) {
    // Batch-breaking rejections stay assertive: the send cannot proceed until
    // the user changes something (spec §9.4, L614 "批量阻塞失败").
    case 'AR_ATTACHMENT_TOO_LARGE':
      return failure('tooLarge', false, false, tooLargeText(name, input.bytes), 'alert');
    case 'AR_ATTACHMENT_NOT_IMAGE': {
      const declared = unsupportedReason({ name: rawName, type: mime });
      if (declared === 'svg') return failure('svg', false, false, svgText(name), 'alert');
      if (declared === 'html') return failure('html', false, false, htmlText(name), 'alert');
      if (declared === 'image') {
        return failure('notImage', false, false, notImageText(name, notImageLabel(mime, rawName)), 'alert');
      }
      return failure('unsupported', false, false, unsupportedText(name), 'alert');
    }
    case 'AR_ATTACHMENT_ROOM_FULL':
      return failure('roomFull', false, false, ROOM_FULL_TEXT, 'alert');
    case 'AR_ATTACHMENT_TOO_MANY_PENDING':
      return failure('tooManyPending', false, false, TOO_MANY_PENDING_TEXT, 'alert');
    // Retryable single-file interruptions are polite (§9.4 L610): the file can
    // be resumed or retried, nothing is blocked.
    case 'AR_ATTACHMENT_OFFSET':
    case 'AR_ATTACHMENT_CONFLICT':
      return failure('interrupted', true, true, interruptedText(name, received, total), 'status');
    case 'AR_ATTACHMENT_CHECKSUM':
      return failure('checksum', true, false, checksumText(name), 'status');
    // These cannot be retried without picking the file again, so they are the
    // user-facing "this one did not make it" line: assertive.
    case 'AR_ATTACHMENT_EXPIRED':
    case 'AR_ATTACHMENT_NOT_FOUND':
    case 'AR_ATTACHMENT_ALREADY_SENT':
    case 'AR_ATTACHMENT_INCOMPLETE':
    case 'AR_ATTACHMENT_INVALID_NAME':
    case 'AR_ATTACHMENT_INVALID_ID':
    case 'AR_ATTACHMENT_INVALID_REQUEST':
      return failure('expired', false, false, fallbackText(name), 'alert');
    default:
      break;
  }

  // No code: a transport failure. uploadOne already retried 5xx twice, so a
  // 5xx that reaches the UI is reported with the same "check the extension"
  // advice as an unreachable service; everything else without a status is a
  // network error.
  if (status >= 400 && status < 500) {
    return failure('unknown', false, false, fallbackText(name), 'alert');
  }
  // A network drop is retryable, so it is a polite status (§9.4 L610).
  return failure('offline', true, received > 0, OFFLINE_TEXT, 'status');
}

export function watchdogExpired(lastProgressAt: unknown, now: unknown, limit = ATTACHMENT_WATCHDOG_MS): boolean {
  const last = Number(lastProgressAt);
  const at = Number(now);
  if (!Number.isFinite(last) || !Number.isFinite(at)) return false;
  return at - last >= (Number.isFinite(limit) ? limit : ATTACHMENT_WATCHDOG_MS);
}

// ---------------------------------------------------------------------------
// §3.4 indeterminate progress motion
// ---------------------------------------------------------------------------

// `translate` = the normal 40% segment sliding; `pulse` = the reduced-motion
// replacement (fixed segment, opacity breathing); `static` = the belt-and-braces
// variant when even breathing is unwanted. A visible "in progress" signal always
// remains.
export function progressAnimation(input: {
  reducedMotion: boolean;
  allowPulse?: boolean;
}): 'translate' | 'pulse' | 'static' {
  if (!input.reducedMotion) return 'translate';
  return input.allowPulse === false ? 'static' : 'pulse';
}

// ---------------------------------------------------------------------------
// §5 lightbox index and §5.1 focus trap
// ---------------------------------------------------------------------------

export function lightboxShowsNav(count: unknown): boolean {
  return clampInt(count, 0, MAX_MESSAGE_ATTACHMENTS) > 1;
}

export function lightboxNextIndex(index: unknown, count: unknown, step = 1): number {
  const total = clampInt(count, 0, MAX_MESSAGE_ATTACHMENTS);
  if (total <= 0) return -1;
  const current = Number(index);
  const base = Number.isFinite(current) && current >= 0 && current < total ? Math.trunc(current) : 0;
  const delta = Number.isFinite(step) ? Math.trunc(step) : 0;
  return ((base + delta) % total + total) % total;
}

export function lightboxCounterText(index: unknown, count: unknown): string {
  const total = clampInt(count, 0, MAX_MESSAGE_ATTACHMENTS);
  if (total <= 1) return '';
  const current = Number(index);
  const base = Number.isFinite(current) && current >= 0 && current < total ? Math.trunc(current) : 0;
  return `${base + 1} / ${total}`;
}

// The drawer algorithm (main.ts:3666-3688) as arithmetic: wrap at both ends and
// fall back to the first (Tab) or last (Shift+Tab) element when focus is outside
// the trap.
export function focusTrapIndex(activeIndex: unknown, count: unknown, shift: boolean): number {
  const total = Number(count);
  if (!Number.isFinite(total) || total <= 0) return -1;
  const active = Number(activeIndex);
  const inside = Number.isFinite(active) && active >= 0 && active < total;
  if (!inside) return shift ? total - 1 : 0;
  if (shift) return active === 0 ? total - 1 : active - 1;
  return active === total - 1 ? 0 : active + 1;
}

// Whether the keydown handler must preventDefault and move focus itself (only
// the two wrap cases), mirroring the existing inline traps.
export function focusTrapShouldWrap(activeIndex: unknown, count: unknown, shift: boolean): boolean {
  const total = Number(count);
  if (!Number.isFinite(total) || total <= 0) return true;
  const active = Number(activeIndex);
  const inside = Number.isFinite(active) && active >= 0 && active < total;
  if (!inside) return true;
  return shift ? active === 0 : active === total - 1;
}

// ---------------------------------------------------------------------------
// DOM builders (the factory is passed in, so Node tests use a fake document)
// ---------------------------------------------------------------------------

export type UiDoc = { createElement: (tag: string) => any };

export type AttachChipModel = {
  key: string;
  name: string;
  alt: string;
  previewUrl: string | null;
  state: 'uploading' | 'ready' | 'failed';
  retryMode: 'retry' | 'resume' | null;
};

export function createAttachRow(doc: UiDoc): any {
  const row = doc.createElement('div');
  row.className = 'composer-attach-row';
  row.dataset.count = '0';
  return row;
}

// ---------------------------------------------------------------------------
// Name line: middle ellipsis (§3.2 rev5 / rev4 §1-§2)
//
// CSS text-overflow only cuts the tail, which collapses same-family names
// (Screenshot ... 123456.png .. 123459.png all render the same). The visible
// string is fitted here instead: ~half of the kept characters at the head
// (head share 0.5), the extension kept at the tail, an ellipsis in between.
// Width is measured by the real layout engine - each candidate is written
// into the live .attach-name node and measured with a Range. Never canvas
// measureText: it disagrees with layout and silently overflows (the browser
// then clips the line, making different names look identical).
// ---------------------------------------------------------------------------

export const ATTACH_NAME_ELLIPSIS = '…';

function attachNameExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return '';
  const ext = name.slice(dot + 1);
  if (!/^[A-Za-z0-9]{1,8}$/.test(ext)) return '';
  return name.slice(dot);
}

// Pure middle-ellipsis: returns `name` untouched when it already fits,
// otherwise the longest head…tail that fits, head = floor(kept / 2), and the
// tail always ends with the extension.
export function middleEllipsisName(
  name: string,
  measure: (text: string) => number,
  maxWidth: number,
): string {
  if (!name) return name;
  if (measure(name) <= maxWidth) return name;
  const ext = attachNameExtension(name);
  const minTail = ext.length;
  const candidate = (visible: number): string | null => {
    const head = Math.floor(visible / 2);
    let tail = visible - head;
    if (tail < minTail) tail = minTail;
    if (tail <= 0) return null;
    if (head + tail > name.length - 1) return null;
    return name.slice(0, head) + ATTACH_NAME_ELLIPSIS + name.slice(name.length - tail);
  };
  let lo = 1;
  let hi = name.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const text = candidate(mid);
    if (text !== null && measure(text) <= maxWidth) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (best >= 1) {
    const text = candidate(best);
    if (text !== null) return text;
  }
  // Pathological width: keep the extension tail, or the bare ellipsis.
  const tailOnly = minTail > 0 && minTail < name.length
    ? ATTACH_NAME_ELLIPSIS + name.slice(name.length - minTail)
    : '';
  if (tailOnly && measure(tailOnly) <= maxWidth) return tailOnly;
  return ATTACH_NAME_ELLIPSIS;
}

// Fits one live .attach-name node. Without layout (fake DOM in Node, or a
// display:none row) clientWidth is 0/undefined and the full name is kept.
export function fitAttachName(doc: any, nameEl: any, fullName: string): void {
  const maxWidth = Number(nameEl?.clientWidth);
  if (!Number.isFinite(maxWidth) || maxWidth <= 0) return;
  const range = typeof doc?.createRange === 'function' ? doc.createRange() : null;
  const measure = (text: string): number => {
    nameEl.textContent = text;
    let width = 0;
    if (range) {
      range.selectNodeContents(nameEl);
      const rect = range.getBoundingClientRect();
      width = rect ? rect.width : 0;
    }
    if (!(width > 0)) width = Number(nameEl.scrollWidth) || 0;
    return width;
  };
  nameEl.textContent = middleEllipsisName(fullName, measure, maxWidth);
}

function findAttachName(node: any): any {
  const children = node?.children ?? [];
  for (const child of children) {
    if (String(child?.className ?? '').split(/\s+/).includes('attach-name')) return child;
  }
  return null;
}

function fitAttachNames(doc: any, nodes: any[], chips: AttachChipModel[]): void {
  for (let i = 0; i < nodes.length; i += 1) {
    // The uploading chip shows the fixed upload label, not the file name.
    if (chips[i]?.state === 'uploading') continue;
    const nameEl = findAttachName(nodes[i]);
    if (nameEl) fitAttachName(doc, nameEl, chips[i].name);
  }
}

function buildAttachChip(
  doc: UiDoc,
  chip: AttachChipModel,
  input: {
    motion: 'translate' | 'pulse' | 'static';
    onRemove: (key: string) => void;
    onRetry: (key: string) => void;
  },
): any {
  const root = doc.createElement('div');
  root.className = 'attach-chip';
  root.dataset.state = chip.state;
  root.dataset.key = chip.key;
  root.setAttribute('aria-busy', chip.state === 'uploading' ? 'true' : 'false');

  const frame = doc.createElement('div');
  frame.className = 'attach-chip-img';
  if (chip.previewUrl) {
    const thumb = doc.createElement('img');
    thumb.className = 'attach-thumb';
    thumb.setAttribute('alt', chip.alt);
    thumb.setAttribute('src', chip.previewUrl);
    thumb.setAttribute('loading', 'lazy');
    thumb.setAttribute('decoding', 'async');
    frame.append(thumb);
  }
  root.append(frame);

  if (chip.state === 'uploading') {
    // Indeterminate only: no percentage, no aria-valuenow (D4).
    const progress = doc.createElement('div');
    progress.className = 'attach-progress';
    progress.dataset.motion = input.motion;
    progress.setAttribute('aria-hidden', 'true');
    const bar = doc.createElement('span');
    bar.className = 'attach-progress-bar';
    progress.append(bar);
    root.append(progress);
  }

  const name = doc.createElement('div');
  name.className = 'attach-name';
  // rev4 P1: ready and failed share the same name line (the file name); a
  // failed chip only recolours it red. No prefix and no short cause sentence.
  name.textContent = chip.state === 'uploading' ? '正在上传…' : chip.name;
  name.title = chip.name;
  root.append(name);

  if (chip.state === 'failed' && chip.retryMode) {
    const retry = doc.createElement('button');
    retry.type = 'button';
    retry.className = 'attach-retry';
    retry.textContent = chip.retryMode === 'resume' ? '继续' : '重试';
    retry.setAttribute(
      'aria-label',
      chip.retryMode === 'resume' ? attachResumeLabel(chip.name) : attachRetryLabel(chip.name),
    );
    retry.addEventListener('click', () => input.onRetry(chip.key));
    root.append(retry);
  }

  // Always visible: hover-only removal is invisible on touch and unfindable by
  // keyboard (§3.3).
  const remove = doc.createElement('button');
  remove.type = 'button';
  remove.className = 'attach-remove';
  remove.textContent = '×';
  remove.setAttribute('aria-label', attachRemoveLabel(chip.name));
  remove.addEventListener('click', () => input.onRemove(chip.key));
  root.append(remove);

  return root;
}

// Writes `data-count` and the chip nodes in one place: the zero-height rule
// keys off the attribute, so the two must never drift (§3.1 rev4 / K3).
export function renderAttachRow(input: {
  doc: UiDoc;
  row: any;
  chips: AttachChipModel[];
  motion: 'translate' | 'pulse' | 'static';
  onRemove: (key: string) => void;
  onRetry: (key: string) => void;
}): void {
  const chips = Array.isArray(input.chips) ? input.chips.slice(0, MAX_MESSAGE_ATTACHMENTS) : [];
  const nodes = chips.map((chip) => buildAttachChip(input.doc, chip, input));
  input.row.replaceChildren(...nodes);
  input.row.dataset.count = attachRowDataCount(chips);
  // After data-count: the row is display:none at count 0 and cannot measure.
  fitAttachNames(input.doc, nodes, chips);
}

export function setAttachRowCount(row: any, count: unknown): void {
  if (!row) return;
  const total = Number(count);
  row.dataset.count = String(
    Number.isFinite(total) ? Math.max(0, Math.min(MAX_MESSAGE_ATTACHMENTS, Math.trunc(total))) : 0,
  );
}

export function createAttachError(doc: UiDoc): { box: any; text: any; dismiss: any } {
  const box = doc.createElement('div');
  box.className = 'composer-attach-error';
  box.dataset.empty = 'true';
  box.setAttribute('role', 'alert');
  box.setAttribute('aria-live', 'assertive');
  const text = doc.createElement('span');
  text.className = 'attach-error-text';
  const dismiss = doc.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'attach-error-dismiss';
  dismiss.textContent = ATTACH_DISMISS_LABEL;
  dismiss.setAttribute('aria-label', ATTACH_DISMISS_LABEL);
  box.append(text, dismiss);
  return { box, text, dismiss };
}

export function showAttachError(refs: { box: any; text: any } | null | undefined, message: string): void {
  if (!refs?.box) return;
  if (refs.text) refs.text.textContent = String(message ?? '');
  refs.box.dataset.empty = String(message ?? '').trim() ? 'false' : 'true';
}

export function hideAttachError(refs: { box: any; text: any } | null | undefined): void {
  if (!refs?.box) return;
  if (refs.text) refs.text.textContent = '';
  refs.box.dataset.empty = 'true';
}

export type StripImageRef = {
  id: string;
  name?: unknown;
  ext?: unknown;
  mime?: unknown;
  width?: unknown;
  height?: unknown;
};

// `width`/`height` carry the ORIGINAL pixel size (not the display size) so the
// browser reserves the box before the bytes arrive: CLS stays 0 (§4.2 / D2/D3).
export function buildAttachmentStrip(input: {
  doc: UiDoc;
  refs: StripImageRef[];
  containerWidth: number;
  resolveUrl: (id: string) => string | null;
  onOpen: (id: string) => void;
}): any {
  const refs = (Array.isArray(input.refs) ? input.refs : []).filter(Boolean).slice(0, MAX_MESSAGE_ATTACHMENTS);
  if (!refs.length) return null;
  const doc = input.doc;
  const root = doc.createElement('div');
  root.className = 'msg-attachments';
  root.dataset.count = String(refs.length);
  const multi = refs.length > 1;
  const cellWidth = attachmentCellWidth(input.containerWidth);

  for (const ref of refs) {
    const name = attachmentDisplayName(ref);
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = 'msg-image-btn';
    button.dataset.attachmentId = ref.id;
    button.setAttribute('aria-label', attachViewLabel(name));
    button.title = name;

    const img = doc.createElement('img');
    const width = Number(ref.width);
    const height = Number(ref.height);
    const known = Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0;
    if (known) {
      img.setAttribute('width', String(Math.round(width)));
      img.setAttribute('height', String(Math.round(height)));
    }
    img.setAttribute('loading', 'lazy');
    img.setAttribute('decoding', 'async');
    img.setAttribute('alt', attachmentAltText(ref));
    img.dataset.attachmentId = ref.id;
    if (multi && known) {
      img.dataset.fit = attachmentCellFit(width, height, cellWidth).objectFit;
    }
    // D3 (CLS = 0): the box must be final before `src` arrives. The attributes
    // alone CAN reserve a box, but the stylesheet's `width:auto;height:auto`
    // overrides that hint, and only then does the width fall back to the alt text
    // — the cause is the cancelled hint, not a browser behaviour. See
    // `attachmentReserveBox` for the measurement and the three-stage sequence.
    // Multi-image cells are deliberately NOT pinned: their width comes from the
    // grid (`width:100%`) and their height from the attributes' ratio, so they
    // are already stable — a pinned height there would fight the ratio on every
    // window resize and distort the image (measured: a 298px cell with a 202px
    // pinned image renders the image smaller than its cell and out of ratio).
    if (known && !multi) {
      const reserve = attachmentReserveBox(width, height);
      if (reserve.width > 0 && reserve.height > 0) {
        img.style.width = `${reserve.width}px`;
        img.style.height = `${reserve.height}px`;
      }
    }
    const url = input.resolveUrl(ref.id);
    // Only blob: URLs are ever set; the panel never renders http(s): or data:.
    if (url) img.setAttribute('src', url);

    button.append(img);
    button.addEventListener('click', () => input.onOpen(ref.id));
    root.append(button);
  }
  return root;
}

function clampInt(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  const number = Number(value);
  if (!Number.isFinite(number)) return min;
  return Math.max(min, Math.min(max, Math.trunc(number)));
}

// ---------------------------------------------------------------------------
// §6 row 8: the four-image ceiling is a reminder, not an error.
//
// `triageAttachmentFailure` answers only real failures, and every one of them is
// an assertive alert. The ceiling is a different thing: nothing broke, the user
// simply cannot add a fifth image. It therefore lands in the polite
// `#attach-status` region (`role="status"`), never in `.composer-attach-error`.
// Keeping the decision in one pure function is what lets the panel and the
// self-test agree on the copy, the region and the politeness.
// ---------------------------------------------------------------------------

export type AttachNotice = {
  /** B layer: the pill under `.composer-attach-row`. */
  region: 'status' | 'alert';
  /** For screen readers: polite for a reminder, assertive for a rejection. */
  announce: 'polite' | 'assertive';
  text: string;
  /** Whether the composer may still open the file picker. */
  allowsPicker: boolean;
};

// `added` is how many files were actually taken from an over-limit batch; omit
// it for a plain "you are at four" reminder.
export function attachmentFullNotice(added?: unknown): AttachNotice {
  const taken = Number(added);
  const partial = Number.isFinite(taken) && taken > 0;
  return {
    region: 'status',
    announce: 'polite',
    text: partial ? overLimitText(Math.trunc(taken)) : MESSAGE_FULL_TEXT,
    allowsPicker: false,
  };
}

// L1 (@product decision, UI gate rev3 §3.2): a polite failure message must
// survive until the user does something about it. The concrete bug this
// prevents: image A fails politely, then image B finishes and
// `announceAttachProgress()` writes 「1 张图片已添加」 over A's failure — the
// exact mirror of S2 (S2: the error never disappears; this: the error is eaten).
//
// `failure` establishes the pending text; `progress`/`notice` may NOT replace it;
// `clear` means a user change (typing, adding, removing, retrying, new intake)
// and consents to losing it.
export type AttachStatusWriteKind = 'failure' | 'progress' | 'clear';

export function planAttachStatusWrite(input: {
  next: unknown;
  kind: AttachStatusWriteKind;
  pending: string | null;
}): { text: string; pending: string | null } {
  const next = String(input.next ?? '').trim();
  const pending = typeof input.pending === 'string' && input.pending.trim() ? input.pending.trim() : null;
  if (input.kind === 'failure') {
    return { text: next, pending: next || null };
  }
  if (input.kind === 'clear') {
    return { text: next, pending: null };
  }
  // progress / notice: an unhandled failure outranks an idle or done message.
  if (pending !== null) {
    return { text: pending, pending };
  }
  return { text: next, pending: null };
}

// Writing `#attach-status`. A live region ignores a repeated identical string,
// so an identical message is blanked first and re-written on the next tick; that
// is what makes pressing the already-full button audible again. An empty text
// collapses the region instead of leaving an empty visible box.
export type AttachStatusLike = {
  textContent: string;
  dataset: { [key: string]: string | undefined };
};

export function writeAttachStatus(
  el: AttachStatusLike | null | undefined,
  text: unknown,
  schedule: (run: () => void) => void,
): void {
  if (!el) return;
  const next = String(text ?? '').trim();
  if (!next) {
    el.textContent = '';
    el.dataset.empty = 'true';
    return;
  }
  el.dataset.empty = 'false';
  if (el.textContent === next) {
    el.textContent = '';
    schedule(() => {
      el.textContent = next;
    });
    return;
  }
  el.textContent = next;
}
