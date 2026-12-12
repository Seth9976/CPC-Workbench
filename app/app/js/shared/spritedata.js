// Graphics > Sprite Editor's data side: software sprites, as the 464, 664
// and 6128 draw them (the Plus too), in the screen's own byte format. Pure
// (no DOM).
//
// A sheet is { mode, width, height, frames: [Uint8Array(width * height)] },
// width in pixels (a whole number of bytes: PIXELS_PER_BYTE[mode] a byte),
// each pixel a pen 0..PENS[mode]-1 or T (transparent).
//
// A frame encodes to data and mask bytes, row by row: a transparent pixel
// has data bits 0 and mask bits 1, an opaque one its pen's bits and mask
// bits 0, so drawing is (screen AND mask) OR data. Shifted copies (for
// moving a pixel at a time in a byte-addressed screen) are each one byte
// wider than the sprite, shifted 0..PIXELS_PER_BYTE-1 pixels right.
import { MODE_BITS, PIXELS_PER_BYTE, PENS, packByte, unpackByte } from './screendata.js';
import { hex2, numbered } from './gfxdata.js';

export const T = 255; // a transparent pixel
export const MAX_BYTES = 64; // width, in bytes
export const MAX_LINES = 200;
export const MAX_FRAMES = 64;

export const newSheet = (mode = 0, widthBytes = 4, height = 16, frames = 1) => {
  const width = widthBytes * PIXELS_PER_BYTE[mode];
  return { mode, width, height, frames: Array.from({ length: frames }, () => new Uint8Array(width * height).fill(T)) };
};

// pens (w x h) -> { data, mask }, row by row, w / PIXELS_PER_BYTE bytes a row.
export function encodeFrame(pens, w, h, mode) {
  const ppb = PIXELS_PER_BYTE[mode];
  const wb = w / ppb;
  const data = new Uint8Array(wb * h);
  const mask = new Uint8Array(wb * h);
  const px = new Uint8Array(ppb);
  for (let y = 0; y < h; y++) {
    for (let bx = 0; bx < wb; bx++) {
      let m = 0;
      for (let k = 0; k < ppb; k++) {
        const p = pens[y * w + bx * ppb + k];
        if (p === T) {
          px[k] = 0;
          for (const bit of MODE_BITS[mode][k]) m |= 1 << bit;
        } else px[k] = p & (PENS[mode] - 1);
      }
      data[y * wb + bx] = packByte(mode, px, 0);
      mask[y * wb + bx] = m;
    }
  }
  return { data, mask };
}

// The other way: data (and mask, or null for none) -> pens. A pixel whose
// mask bits are all set is transparent.
export function decodeFrame(data, mask, wb, h, mode) {
  const ppb = PIXELS_PER_BYTE[mode];
  const w = wb * ppb;
  const pens = new Uint8Array(w * h);
  for (let i = 0; i < wb * h; i++) {
    const y = Math.floor(i / wb);
    const at = y * w + (i % wb) * ppb;
    unpackByte(mode, data[i], pens, at);
    if (!mask) continue;
    for (let k = 0; k < ppb; k++) {
      if (MODE_BITS[mode][k].every((bit) => mask[i] & (1 << bit))) pens[at + k] = T;
    }
  }
  return pens;
}

// A copy of pens (w x h) n pixels to the right, `extra` pixels wider,
// transparent where nothing lands.
export function shiftFrame(pens, w, h, n, extra) {
  const ow = w + extra;
  const out = new Uint8Array(ow * h).fill(T);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) if (x + n < ow) out[y * ow + x + n] = pens[y * w + x];
  }
  return out;
}

// The copies to export for one frame: [{ shift, width, pens }]: the frame
// itself, or (shifts) one per pixel of a byte, each a byte wider.
export function frameCopies(pens, w, h, mode, shifts) {
  const ppb = PIXELS_PER_BYTE[mode];
  if (!shifts || ppb === 1) return [{ shift: 0, width: w, pens }];
  return Array.from({ length: ppb }, (_, s) => ({ shift: s, width: w + ppb, pens: shiftFrame(pens, w, h, s, ppb) }));
}

// Export options: { masked, order: 'rows' | 'columns', maskLayout:
// 'interleaved' | 'separate', header }. Unmasked, transparent pixels are
// pen 0.
export const DEFAULT_OPTS = { masked: true, shifts: false, order: 'rows', maskLayout: 'interleaved', header: false };

// One encoded copy (wb x h bytes) -> the bytes as exported.
export function layoutBytes(data, mask, wb, h, opts) {
  const o = { ...DEFAULT_OPTS, ...opts };
  const order = [];
  if (o.order === 'columns') { for (let bx = 0; bx < wb; bx++) for (let y = 0; y < h; y++) order.push(y * wb + bx); }
  else for (let i = 0; i < wb * h; i++) order.push(i);
  const out = o.header ? [wb, h] : [];
  if (!o.masked) for (const i of order) out.push(data[i]);
  else if (o.maskLayout === 'separate') { for (const i of order) out.push(data[i]); for (const i of order) out.push(mask[i]); }
  else for (const i of order) out.push(mask[i], data[i]);
  return Uint8Array.from(out);
}

// The other way, for bytes read back: -> { data, mask (null unmasked), wb,
// h }, the size from the header when there is one.
export function unlayoutBytes(bytes, wb, h, opts) {
  const o = { ...DEFAULT_OPTS, ...opts };
  let at = 0;
  if (o.header) { wb = bytes[0] || 1; h = bytes[1] || 1; at = 2; }
  const n = wb * h;
  const data = new Uint8Array(n);
  const mask = o.masked ? new Uint8Array(n) : null;
  const order = [];
  if (o.order === 'columns') { for (let bx = 0; bx < wb; bx++) for (let y = 0; y < h; y++) order.push(y * wb + bx); }
  else for (let i = 0; i < n; i++) order.push(i);
  const get = (k) => bytes[at + k] || 0;
  order.forEach((i, k) => {
    if (!o.masked) data[i] = get(k);
    else if (o.maskLayout === 'separate') { data[i] = get(k); mask[i] = get(n + k); }
    else { mask[i] = get(2 * k); data[i] = get(2 * k + 1); }
  });
  return { data, mask, wb, h };
}

// Bytes taken by one exported copy.
export const copyBytes = (wb, h, opts) => wb * h * (opts.masked ? 2 : 1) + (opts.header ? 2 : 0);

// Every frame and copy, encoded: [{ frame, shift, wb, bytes }].
export function encodeSheet(sheet, opts) {
  const o = { ...DEFAULT_OPTS, ...opts };
  const ppb = PIXELS_PER_BYTE[sheet.mode];
  const out = [];
  sheet.frames.forEach((pens, frame) => {
    for (const c of frameCopies(pens, sheet.width, sheet.height, sheet.mode, o.shifts)) {
      const { data, mask } = encodeFrame(c.pens, c.width, sheet.height, sheet.mode);
      const wb = c.width / ppb;
      out.push({ frame, shift: c.shift, wb, bytes: layoutBytes(data, mask, wb, sheet.height, o) });
    }
  });
  return out;
}

export function sheetToBinary(sheet, opts) {
  const parts = encodeSheet(sheet, opts);
  const out = new Uint8Array(parts.reduce((n, p) => n + p.bytes.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p.bytes, at); at += p.bytes.length; }
  return out;
}

// A name usable as an assembler label.
export const labelName = (name) => (String(name || 'sprite').replace(/[^A-Za-z0-9_]/g, '_').replace(/^([^A-Za-z_])/, '_$1') || 'sprite');

function describe(sheet, o) {
  const ppb = PIXELS_PER_BYTE[sheet.mode];
  const wb = sheet.width / ppb + (o.shifts && ppb > 1 ? 1 : 0);
  const layout = !o.masked ? 'data bytes only (transparent pixels are pen 0)'
    : o.maskLayout === 'separate' ? 'all the data bytes, then all the mask bytes' : 'mask, data byte pairs';
  return [
    `; Mode ${sheet.mode} software sprite: ${sheet.frames.length} frame${sheet.frames.length === 1 ? '' : 's'} of ${sheet.width}x${sheet.height} pixels`
      + (o.shifts && ppb > 1 ? `, ${ppb} shifted copies each (${wb} bytes wide: copy n is shifted n pixels right).` : ` (${wb} bytes wide).`),
    `; ${o.order === 'columns' ? 'Byte columns, top to bottom, left to right' : 'Rows, top to bottom'}: ${layout}`
      + (o.header ? '; each copy starts with its width in bytes and its height.' : '.'),
    ...(o.masked ? ['; Draw with (screen AND mask) OR data.'] : []),
  ];
}

// The sheet as labelled DEFB lines: <name>_<frame>, or <name>_<frame>_<shift>.
// inks: the 16 firmware colours to note in a comment (or null); routine:
// Z80 source to put first (drawRoutineAsm), or ''.
export function sheetToAsm(sheet, opts, { name = 'sprite', inks = null, routine = '' } = {}) {
  const o = { ...DEFAULT_OPTS, ...opts };
  const base = labelName(name);
  const out = describe(sheet, o);
  if (inks) out.push(`; Inks: ${inks.slice(0, PENS[sheet.mode]).map((c, p) => `${p}=${c}`).join(' ')}`);
  if (routine) out.push('', routine.trimEnd());
  const perLine = (wb) => (o.masked && o.maskLayout === 'interleaved' ? wb * 2 : wb);
  for (const p of encodeSheet(sheet, o)) {
    out.push('', `${base}_${p.frame}${o.shifts && PIXELS_PER_BYTE[sheet.mode] > 1 ? `_${p.shift}` : ''}:`);
    let b = p.bytes;
    if (o.header) { out.push(`  defb ${hex2(b[0])},${hex2(b[1])} ; width in bytes, height`); b = b.subarray(2); }
    const n = o.order === 'columns' ? sheet.height * (o.masked && o.maskLayout === 'interleaved' ? 2 : 1) : perLine(p.wb);
    for (let i = 0; i < b.length; i += n) out.push(`  defb ${Array.from(b.subarray(i, i + n), hex2).join(',')}`);
  }
  return `${out.join('\n')}\n`;
}

// DATA lines and a loader that POKEs them from `addr`.
export function sheetToBasic(sheet, opts, { addr = 0x4000, start = 1000 } = {}) {
  const o = { ...DEFAULT_OPTS, ...opts };
  const bytes = sheetToBinary(sheet, o);
  const lines = [
    `' ${describe(sheet, o).map((l) => l.replace(/^; /, '')).join(' ').replace(/'/g, '')}`,
    `MEMORY ${addr - 1}:FOR i=0 TO ${bytes.length - 1}:READ a:POKE ${addr}+i,a:NEXT`,
  ];
  for (let i = 0; i < bytes.length; i += 16) lines.push(`DATA ${Array.from(bytes.subarray(i, i + 16)).join(',')}`);
  return numbered(lines, start);
}

// Z80 source for a routine that draws one copy on the standard screen
// (&C000, 80 bytes a line): HL = screen address, DE = the copy's bytes,
// B = height, C = width in bytes (or, with a header, read from it). Rows
// order only; masked reads mask, data pairs.
export function drawRoutineAsm(opts, name = 'sprite') {
  const o = { ...DEFAULT_OPTS, ...opts };
  const n = labelName(name);
  const lines = [
    `; ${n}_draw: draws a sprite on the standard screen (&C000, 80 bytes a line).`,
    o.header ? '; DE = the sprite (its header first), HL = the screen address of its top-left byte.'
      : '; DE = the sprite, HL = the screen address of its top-left byte, B = height, C = width in bytes.',
    `; The screen address of x, y (mode 0: x 0-159; mode 1: 0-319; mode 2: 0-639):`,
    ';   &C000 + (y\\8)*80 + (y MOD 8)*&800 + x\\pixels per byte',
    ...(o.shifts ? ['; With shifted copies, draw copy (x MOD pixels per byte).'] : []),
    ...(o.masked ? ['; Masked: each byte is (screen AND mask) OR data.'] : []),
    `${n}_draw:`,
  ];
  if (o.header) lines.push('  ld a,(de)', '  ld c,a', '  inc de', '  ld a,(de)', '  ld b,a', '  inc de');
  lines.push(
    `${n}_line:`,
    '  push bc',
    '  push hl',
    '  ld b,c',
    `${n}_byte:`,
    ...(o.masked
      ? ['  ld a,(de)     ; mask', '  inc de', '  and (hl)', '  ex de,hl', '  or (hl)       ; data', '  ex de,hl']
      : ['  ld a,(de)']),
    '  inc de',
    '  ld (hl),a',
    '  inc hl',
    `  djnz ${n}_byte`,
    '  pop hl',
    '  ld a,h          ; the next line: &800 on,',
    '  add a,8',
    '  ld h,a',
    `  jr nc,${n}_next`,
    '  ld bc,&C050     ; or, past &FFFF, the next character row',
    '  add hl,bc',
    `${n}_next:`,
    '  pop bc',
    `  djnz ${n}_line`,
    '  ret',
  );
  return `${lines.join('\n')}\n`;
}

// Whether the routine can draw this layout.
export const routineFits = (opts) => (opts.order || 'rows') === 'rows' && (!opts.masked || (opts.maskLayout || 'interleaved') === 'interleaved');

// ---- editing helpers ---------------------------------------------------

// A copy of p (w x h) with each (x, y) taken from from(x, y).
export function remap(p, w, h, from, ow = w, oh = h) {
  const out = new Uint8Array(ow * oh);
  for (let y = 0; y < oh; y++) for (let x = 0; x < ow; x++) { const [sx, sy] = from(x, y); out[y * ow + x] = p[sy * w + sx]; }
  return out;
}

// p resized to ow x oh, the top-left kept, the rest `fill`.
export function crop(p, w, h, ow, oh, fill = T) {
  const out = new Uint8Array(ow * oh).fill(fill);
  for (let y = 0; y < Math.min(h, oh); y++) for (let x = 0; x < Math.min(w, ow); x++) out[y * ow + x] = p[y * w + x];
  return out;
}

// The sheet in another mode: the width kept in bytes, pens clipped.
export function changeMode(sheet, mode) {
  const wb = sheet.width / PIXELS_PER_BYTE[sheet.mode];
  const width = wb * PIXELS_PER_BYTE[mode];
  const frames = sheet.frames.map((f) => crop(f, sheet.width, sheet.height, width, sheet.height).map((p) => (p === T ? T : p & (PENS[mode] - 1))));
  return { ...sheet, mode, width, frames };
}

// ---- project files -----------------------------------------------------

const toHex = (a) => Array.from(a, (v) => v.toString(16).padStart(2, '0')).join('');
const fromHex = (s, n) => Uint8Array.from({ length: n }, (_, i) => parseInt(s.substr(i * 2, 2), 16) || 0);

export function sheetToProject(sheet, opts, name) {
  return JSON.stringify({ format: 'cpcsprite', version: 1, name, mode: sheet.mode, width: sheet.width, height: sheet.height, opts, frames: sheet.frames.map(toHex) });
}

// -> { sheet, opts, name }, or null if it isn't one of ours.
export function sheetFromProject(text) {
  let j;
  try { j = JSON.parse(text); } catch { return null; }
  if (!j || j.format !== 'cpcsprite' || ![0, 1, 2].includes(j.mode)) return null;
  const ppb = PIXELS_PER_BYTE[j.mode];
  const width = Math.max(ppb, Math.min(MAX_BYTES * ppb, Math.round(j.width / ppb) * ppb || ppb));
  const height = Math.max(1, Math.min(MAX_LINES, j.height | 0 || 1));
  const frames = (Array.isArray(j.frames) ? j.frames : []).slice(0, MAX_FRAMES).map((s) => fromHex(String(s), width * height));
  if (!frames.length) return null;
  return { sheet: { mode: j.mode, width, height, frames }, opts: { ...DEFAULT_OPTS, ...(j.opts || {}) }, name: String(j.name || 'sprite') };
}
