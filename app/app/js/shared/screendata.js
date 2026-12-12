// Graphics > Screen Converter's data side: CPC screen memory (standard and
// overscan layouts, any mode), colour reduction to the 27 classic colours
// or the Plus's 4096, dithering, the .SCR / .PAL (OCP Art Studio) / .KIT
// file formats, and the loader that shows a saved picture on a real CPC.
// Pure (no DOM): pictures come in as RGBA bytes, like canvas ImageData.
//
// A palette here is { target, pens }: target 'classic' (pens are firmware
// colours 0-26) or 'plus' (pens are { r, g, b } 4-bit). The border is
// pen 0's colour.
import { FW_TO_HW, nearestFirmwareColour, UNLOCK } from './gfxdata.js';
import { PALETTE, HW_COLOUR_RGB4 } from './palette.js';

// Pixels per byte, and pens per mode (mode 3: mode 0's pixels, pens 0-3).
export const PIXELS_PER_BYTE = [2, 4, 8, 2];
export const PENS = [16, 4, 2, 4];

// For each pixel of a byte (left to right), the byte bit holding each of
// its pen bits (bit 0 first); see docs/GATEARRAY.md.
export const MODE_BITS = [
  [[7, 3, 5, 1], [6, 2, 4, 0]],
  [[7, 3], [6, 2], [5, 1], [4, 0]],
  [[7], [6], [5], [4], [3], [2], [1], [0]],
  [[7, 3], [6, 2]],
];

// The two layouts the converter writes. Standard: the firmware's 40x25
// characters at &C000. Overscan: the whole 48x34-character display window
// (docs/CRTC.md), 32K from &8000: R12 bits 3-2 set let the address run on
// from &8000-&BFFF into &C000-&FFFF, of which it uses the first 1216 bytes
// of each 2K block.
export const LAYOUTS = {
  standard: { r1: 40, r2: 46, r3: 0x8e, r6: 25, r7: 30, ma: 0x3000, start: 0xc000, size: 0x4000 },
  // R3 &88: an 8-character HSYNC. The firmware's 14 from R2=50 would run
  // into the next line: the picture a line low on CRTC 0/1/3, rolling on
  // type 2 (docs/OVERSCAN.md).
  overscan: { r1: 48, r2: 50, r3: 0x88, r6: 34, r7: 35, ma: 0x2c00, start: 0x8000, size: 0x8000 },
};

export function screenSize(mode, layout) {
  const L = LAYOUTS[layout];
  return { width: L.r1 * 2 * PIXELS_PER_BYTE[mode & 3], height: L.r6 * 8, bytesPerLine: L.r1 * 2 };
}

// The CRTC registers R0-R13 for a layout (the firmware's values otherwise).
export function layoutRegs(layout) {
  const L = LAYOUTS[layout];
  return [63, L.r1, L.r2, L.r3, 38, 0, L.r6, L.r7, 0, 7, 0, 0, L.ma >> 8, L.ma & 0xff];
}

// The video address of a character's first byte: MA (14 bits) and the
// raster line in the character row (RA). MA bits 13-12 pick the 16K bank;
// bits 9-0 the word in it; RA bits 2-0 the 2K block. MA bits 11-10 aren't
// on the bus, so a screen wraps inside its 16K unless they're both set in
// R12 (the count then carries into bit 12: the next bank).
export const screenAddr = (ma, ra) => ((ma & 0x3000) << 2) | ((ra & 7) << 11) | ((ma & 0x3ff) << 1);

export function packByte(mode, pens, at) {
  const bits = MODE_BITS[mode & 3];
  let v = 0;
  bits.forEach((pb, px) => {
    const p = pens[at + px];
    pb.forEach((bit, k) => { if (p & (1 << k)) v |= 1 << bit; });
  });
  return v;
}

export function unpackByte(mode, v, out, at) {
  MODE_BITS[mode & 3].forEach((pb, px) => {
    let p = 0;
    pb.forEach((bit, k) => { if (v & (1 << bit)) p |= 1 << k; });
    out[at + px] = p;
  });
}

// pens (width x height, one per pixel) -> the layout's memory, from its start.
export function encodeScreen(pens, mode, layout) {
  const L = LAYOUTS[layout];
  const { width, height, bytesPerLine } = screenSize(mode, layout);
  if (pens.length !== width * height) throw new Error(`expected ${width}x${height} pixels`);
  const ppb = PIXELS_PER_BYTE[mode & 3];
  const out = new Uint8Array(L.size);
  for (let y = 0; y < height; y++) {
    for (let bx = 0; bx < bytesPerLine; bx++) {
      const ma = (L.ma + (y >> 3) * L.r1 + (bx >> 1)) & 0x3fff;
      out[screenAddr(ma, y & 7) + (bx & 1) - L.start] = packByte(mode, pens, y * width + bx * ppb);
    }
  }
  return out;
}

// The picture the CRTC shows: read8 reads the base 64K, regs are R0-R13
// (R1 characters, R6 rows, R9+1 lines per row, R12/R13 the start).
// { mode, width, height, pens }, or null for a CRTC showing nothing.
export function decodeScreen(read8, mode, regs) {
  const r1 = regs[1];
  const r6 = regs[6] & 0x7f;
  const lines = (regs[9] & 0x1f) + 1;
  if (!r1 || !r6 || r1 > 64) return null;
  const height = Math.min(r6 * lines, 312);
  const ppb = PIXELS_PER_BYTE[mode & 3];
  const width = r1 * 2 * ppb;
  const base = ((regs[12] << 8) | regs[13]) & 0x3fff;
  const pens = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const row = Math.floor(y / lines);
    const ra = y % lines;
    for (let bx = 0; bx < r1 * 2; bx++) {
      const ma = (base + row * r1 + (bx >> 1)) & 0x3fff;
      unpackByte(mode, read8(screenAddr(ma, ra) + (bx & 1)), pens, y * width + bx * ppb);
    }
  }
  return { mode: mode & 3, width, height, pens };
}

// A .SCR file's bytes (a layout's memory, from its start) -> a picture.
export function decodeScreenBytes(bytes, mode, layout) {
  const L = LAYOUTS[layout];
  return decodeScreen((a) => bytes[a - L.start] || 0, mode, layoutRegs(layout));
}

// The layout a CRTC set-up matches (by size: a scrolled screen still is
// standard), or null.
export function matchLayout(regs) {
  if ((regs[9] & 0x1f) !== 7) return null;
  for (const [name, L] of Object.entries(LAYOUTS)) if (regs[1] === L.r1 && (regs[6] & 0x7f) === L.r6) return name;
  return null;
}

// ---- colours -------------------------------------------------------------

// A palette entry as 8-bit [r, g, b], as the hardware colour (classic: the
// nearest for a Plus colour), and as the Plus's 4-bit { r, g, b }.
export function entryRgb(target, e) {
  return target === 'plus' ? [e.r * 17, e.g * 17, e.b * 17] : PALETTE[FW_TO_HW[e]];
}
export function entryHw(target, e) {
  return FW_TO_HW[target === 'plus' ? nearestFirmwareColour(e.r, e.g, e.b) : e];
}
export function entryRgb4(target, e) {
  if (target === 'plus') return { r: e.r, g: e.g, b: e.b };
  const [r, g, b] = HW_COLOUR_RGB4[FW_TO_HW[e]];
  return { r, g, b };
}
export const sameEntry = (target, a, b) => (target === 'plus' ? a.r === b.r && a.g === b.g && a.b === b.b : a === b);

// Colour distance, weighted for the eye (green most, blue least).
const dist = (r1, g1, b1, r2, g2, b2) => 3 * (r1 - r2) ** 2 + 4 * (g1 - g2) ** 2 + 2 * (b1 - b2) ** 2;

// Brightness, contrast and saturation, each -100..100 (0: unchanged), in
// place on RGBA bytes.
export function adjust(rgba, { brightness = 0, contrast = 0, saturation = 0 } = {}) {
  if (!brightness && !contrast && !saturation) return rgba;
  const c = contrast * 2.55;
  const cf = (259 * (c + 255)) / (255 * (259 - c));
  const bf = brightness * 2.55;
  const sf = 1 + saturation / 100;
  const clamp = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);
  for (let i = 0; i < rgba.length; i += 4) {
    let r = cf * (rgba[i] - 128) + 128 + bf;
    let g = cf * (rgba[i + 1] - 128) + 128 + bf;
    let b = cf * (rgba[i + 2] - 128) + 128 + bf;
    if (sf !== 1) {
      const y = 0.299 * r + 0.587 * g + 0.114 * b;
      r = y + (r - y) * sf; g = y + (g - y) * sf; b = y + (b - y) * sf;
    }
    rgba[i] = clamp(r); rgba[i + 1] = clamp(g); rgba[i + 2] = clamp(b);
  }
  return rgba;
}

// The picture's colours, 4 bits per channel: { r, g, b, w } arrays (mean
// colour and pixel count of each occupied cell).
function histogram(rgba) {
  const n = new Float64Array(4096);
  const sr = new Float64Array(4096);
  const sg = new Float64Array(4096);
  const sb = new Float64Array(4096);
  for (let i = 0; i < rgba.length; i += 4) {
    const k = ((rgba[i] >> 4) << 8) | ((rgba[i + 1] >> 4) << 4) | (rgba[i + 2] >> 4);
    n[k]++; sr[k] += rgba[i]; sg[k] += rgba[i + 1]; sb[k] += rgba[i + 2];
  }
  const r = []; const g = []; const b = []; const w = [];
  for (let k = 0; k < 4096; k++) if (n[k]) { r.push(sr[k] / n[k]); g.push(sg[k] / n[k]); b.push(sb[k] / n[k]); w.push(n[k]); }
  return { r, g, b, w, n: w.length };
}

const luma = ([r, g, b]) => 0.299 * r + 0.587 * g + 0.114 * b;

// The n pens that show rgba best. locked: Map pen -> entry, kept as they
// are; the other pens get the chosen colours, darkest first.
export function reducePalette(rgba, n, { target = 'classic', locked = new Map() } = {}) {
  const h = histogram(rgba);
  const lockedEntries = [...locked].filter(([p]) => p < n).map(([, e]) => e);
  const free = n - lockedEntries.length;
  let chosen = free > 0 ? (target === 'plus' ? plusColours(h, free, lockedEntries) : classicColours(h, free, lockedEntries)) : [];
  chosen = chosen.map((e) => ({ e, l: luma(entryRgb(target, e)) })).sort((a, b) => a.l - b.l).map((x) => x.e);
  const pens = [];
  for (let p = 0, k = 0; p < n; p++) pens.push(locked.has(p) ? locked.get(p) : chosen[k++]);
  return { target, pens };
}

// Classic: the best `free` of the 27 colours (with the locked ones): add
// the one that lowers the error most, then swap while a swap helps.
function classicColours(h, free, lockedEntries) {
  const C = FW_TO_HW.map((hw) => PALETTE[hw]);
  const D = new Float64Array(h.n * 27);
  for (let p = 0; p < h.n; p++) for (let c = 0; c < 27; c++) D[p * 27 + c] = dist(h.r[p], h.g[p], h.b[p], ...C[c]);
  const fixed = [...new Set(lockedEntries)];
  const chosen = [];
  const bestOf = (set, skip = -1) => {
    const best = new Float64Array(h.n).fill(Infinity);
    set.forEach((c, i) => { if (i !== skip) for (let p = 0; p < h.n; p++) if (D[p * 27 + c] < best[p]) best[p] = D[p * 27 + c]; });
    return best;
  };
  const errWith = (best, c) => {
    let e = 0;
    for (let p = 0; p < h.n; p++) e += h.w[p] * Math.min(best[p], D[p * 27 + c]);
    return e;
  };
  for (let k = 0; k < free && fixed.length + chosen.length < 27; k++) {
    const best = bestOf([...fixed, ...chosen]);
    let bc = -1;
    let be = Infinity;
    for (let c = 0; c < 27; c++) {
      if (fixed.includes(c) || chosen.includes(c)) continue;
      const e = errWith(best, c);
      if (e < be) { be = e; bc = c; }
    }
    chosen.push(bc);
  }
  for (let round = 0; round < 10; round++) {
    let improved = false;
    for (let i = 0; i < chosen.length; i++) {
      const all = [...fixed, ...chosen];
      const without = bestOf(all, fixed.length + i);
      let be = errWith(without, chosen[i]);
      for (let c = 0; c < 27; c++) {
        if (all.includes(c)) continue;
        const e = errWith(without, c);
        if (e < be - 1e-6) { be = e; chosen[i] = c; improved = true; }
      }
    }
    if (!improved) break;
  }
  while (chosen.length < free) chosen.push(chosen.length ? chosen[chosen.length - 1] : 0); // more pens than colours
  return chosen;
}

// Plus: median cut, then k-means (locked colours fixed), rounded to 4 bits.
function plusColours(h, free, lockedEntries) {
  const fixed = lockedEntries.map((e) => [e.r * 17, e.g * 17, e.b * 17]);
  if (!h.n) return Array.from({ length: free }, () => ({ r: 0, g: 0, b: 0 }));
  const ch = [h.r, h.g, h.b];
  const mean = (idx) => {
    let W = 0; const s = [0, 0, 0];
    for (const p of idx) { W += h.w[p]; for (let k = 0; k < 3; k++) s[k] += ch[k][p] * h.w[p]; }
    return s.map((v) => v / W);
  };
  let boxes = [[...Array(h.n).keys()]];
  while (boxes.length < free) {
    let bi = -1; let bk = 0; let br = 0;
    boxes.forEach((idx, i) => {
      if (idx.length < 2) return;
      for (let k = 0; k < 3; k++) {
        let lo = Infinity; let hi = -Infinity;
        for (const p of idx) { lo = Math.min(lo, ch[k][p]); hi = Math.max(hi, ch[k][p]); }
        if (hi - lo > br) { br = hi - lo; bi = i; bk = k; }
      }
    });
    if (bi < 0) break;
    const idx = boxes[bi].sort((a, b) => ch[bk][a] - ch[bk][b]);
    let half = 0; let W = 0;
    for (const p of idx) W += h.w[p];
    let cut = 1;
    for (let i = 0; i < idx.length - 1; i++) { half += h.w[idx[i]]; if (half >= W / 2) { cut = i + 1; break; } }
    boxes.splice(bi, 1, idx.slice(0, cut), idx.slice(cut));
  }
  const centres = boxes.map(mean);
  for (let it = 0; it < 12; it++) {
    const all = [...fixed, ...centres];
    const sums = centres.map(() => [0, 0, 0, 0]);
    for (let p = 0; p < h.n; p++) {
      let bc = 0; let bd = Infinity;
      all.forEach((c, i) => { const d = dist(h.r[p], h.g[p], h.b[p], ...c); if (d < bd) { bd = d; bc = i; } });
      if (bc >= fixed.length) {
        const s = sums[bc - fixed.length];
        s[0] += h.r[p] * h.w[p]; s[1] += h.g[p] * h.w[p]; s[2] += h.b[p] * h.w[p]; s[3] += h.w[p];
      }
    }
    sums.forEach((s, i) => { if (s[3]) centres[i] = [s[0] / s[3], s[1] / s[3], s[2] / s[3]]; });
  }
  const out = centres.map(([r, g, b]) => ({ r: Math.round(r / 17), g: Math.round(g / 17), b: Math.round(b / 17) }));
  while (out.length < free) out.push({ ...(out[out.length - 1] || { r: 0, g: 0, b: 0 }) });
  return out;
}

const BAYER4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
export const DITHERS = ['none', 'floyd', 'atkinson', 'bayer'];

// RGBA (w x h) -> one pen per pixel, the nearest of colours ([r, g, b]
// 8-bit per pen). method: none, floyd (Floyd-Steinberg, serpentine),
// atkinson, bayer (ordered 4x4); strength 0-100 (0: as none).
export function ditherToPens(rgba, w, h, colours, { method = 'none', strength = 100 } = {}) {
  const out = new Uint8Array(w * h);
  const n = colours.length;
  const nearest = (r, g, b) => {
    let bp = 0; let bd = Infinity;
    for (let p = 0; p < n; p++) {
      const c = colours[p];
      const d = dist(r, g, b, c[0], c[1], c[2]);
      if (d < bd) { bd = d; bp = p; }
    }
    return bp;
  };
  const s = Math.max(0, Math.min(100, strength)) / 100;
  if (method === 'none' || !s) {
    for (let i = 0; i < w * h; i++) out[i] = nearest(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]);
    return out;
  }
  if (method === 'bayer') {
    // The step: how far apart the palette's colours are, on average.
    let spread = 0;
    for (let p = 0; p < n; p++) {
      let bd = Infinity;
      for (let q = 0; q < n; q++) if (q !== p) bd = Math.min(bd, Math.hypot(...colours[p].map((v, k) => v - colours[q][k])));
      spread += bd === Infinity ? 0 : bd;
    }
    spread = n > 1 ? spread / n : 64;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const t = ((BAYER4[(y & 3) * 4 + (x & 3)] + 0.5) / 16 - 0.5) * spread * s;
        out[i] = nearest(rgba[i * 4] + t, rgba[i * 4 + 1] + t, rgba[i * 4 + 2] + t);
      }
    }
    return out;
  }
  const buf = new Float32Array(w * h * 3);
  for (let i = 0; i < w * h; i++) { buf[i * 3] = rgba[i * 4]; buf[i * 3 + 1] = rgba[i * 4 + 1]; buf[i * 3 + 2] = rgba[i * 4 + 2]; }
  const spill = (x, y, er, eg, eb, f) => {
    if (x < 0 || x >= w || y >= h) return;
    const j = (y * w + x) * 3;
    buf[j] += er * f; buf[j + 1] += eg * f; buf[j + 2] += eb * f;
  };
  const clamp = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);
  for (let y = 0; y < h; y++) {
    const rev = method === 'floyd' && y & 1;
    for (let k = 0; k < w; k++) {
      const x = rev ? w - 1 - k : k;
      const i = y * w + x;
      const r = clamp(buf[i * 3]); const g = clamp(buf[i * 3 + 1]); const b = clamp(buf[i * 3 + 2]);
      const p = nearest(r, g, b);
      out[i] = p;
      const er = (r - colours[p][0]) * s; const eg = (g - colours[p][1]) * s; const eb = (b - colours[p][2]) * s;
      if (method === 'floyd') {
        const dx = rev ? -1 : 1;
        spill(x + dx, y, er, eg, eb, 7 / 16);
        spill(x - dx, y + 1, er, eg, eb, 3 / 16);
        spill(x, y + 1, er, eg, eb, 5 / 16);
        spill(x + dx, y + 1, er, eg, eb, 1 / 16);
      } else {
        for (const [dx, dy] of [[1, 0], [2, 0], [-1, 1], [0, 1], [1, 1], [0, 2]]) spill(x + dx, y + dy, er, eg, eb, 1 / 8);
      }
    }
  }
  return out;
}

// ---- files -----------------------------------------------------------------

// Pens 0-15 and the border (pen 0's colour) as hardware colours; unused
// pens are pen 0's.
export function hwInks(palette) {
  const hw = Array.from({ length: 16 }, (_, p) => entryHw(palette.target, palette.pens[p] ?? palette.pens[0]));
  return [...hw, hw[0]];
}

// OCP Advanced Art Studio's .PAL (239 bytes, loads at &8809): the mode, a
// colour animation flag and delay, 12 bytes per pen (one per animation
// step, &40 + hardware colour), 12 for the border, then 16 excluded and
// 16 protected ink flags.
export const OCP_PAL_SIZE = 239;
export const OCP_PAL_LOAD = 0x8809;
export function toOcpPal(mode, inks17) {
  const out = new Uint8Array(OCP_PAL_SIZE);
  out[0] = mode & 3;
  for (let p = 0; p < 17; p++) out.fill(0x40 | (inks17[p] & 0x1f), 3 + p * 12, 15 + p * 12);
  return out;
}
export function fromOcpPal(bytes) {
  if (bytes.length < 3 + 17 * 12 || bytes[0] > 3) return null;
  return { mode: bytes[0], inks: Array.from({ length: 17 }, (_, p) => bytes[3 + p * 12] & 0x1f) };
}

// A Plus palette as ConvImgCpc's .KIT: pens 0-15, a word &0GRB each
// (the ASIC's layout at &6400), 32 bytes.
export function toKit(rgb4s) {
  const out = new Uint8Array(32);
  rgb4s.slice(0, 16).forEach((e, i) => { out[i * 2] = (e.r << 4) | e.b; out[i * 2 + 1] = e.g; });
  return out;
}
export function fromKit(bytes) {
  if (bytes.length < 32) return null;
  return Array.from({ length: 16 }, (_, i) => ({ r: bytes[i * 2] >> 4, g: bytes[i * 2 + 1] & 0x0f, b: bytes[i * 2] & 0x0f }));
}

// A file's AMSDOS header (when its checksum holds) and the data after it.
export function stripAmsdosHeader(bytes) {
  if (bytes.length < 128) return { header: null, data: bytes };
  let sum = 0;
  for (let i = 0; i < 67; i++) sum += bytes[i];
  if (!sum || (sum & 0xffff) !== (bytes[67] | (bytes[68] << 8))) return { header: null, data: bytes };
  const len = bytes[64] | (bytes[65] << 8) | (bytes[66] << 16);
  return { header: { type: bytes[18], load: bytes[21] | (bytes[22] << 8), length: len }, data: bytes.slice(128, 128 + len) };
}

// Where the viewer and the stash for the overscan's first 16K go.
export const VIEWER_ADDR = 0x3f00;
export const STASH_ADDR = 0x4000;
const hex = (v, n = 2) => `&${v.toString(16).toUpperCase().padStart(n, '0')}`;

// A picture needs the machine code viewer when BASIC can't show it:
// overscan (it overwrites the firmware) or Plus colours (the firmware
// would set pens 0-15 back to the 27 colours at the next ink flash).
export const needsViewer = (layout, target) => layout === 'overscan' || target === 'plus';

// How a picture is shown, by its loader's ending (end 'reset' or 'return'):
// - 'basic': a classic standard screen, which the firmware survives: BASIC
//   (or firmwareDisplaySource) sets the inks;
// - 'plus': Plus colours on a standard screen, carrying on: the firmware
//   stays, with its ink flash stopped (plusDisplaySource);
// - 'viewer': the machine code viewer, the firmware off (overscan writes
//   over its RAM; with end 'reset', Plus colours too, as it resets anyway).
export function displayKind(layout, target, end = 'reset') {
  if (layout === 'overscan') return 'viewer';
  if (target !== 'plus') return 'basic';
  return end === 'return' ? 'plus' : 'viewer';
}

// The Plus firmware (the system cartridge's OS, the same on the 464 Plus
// and 6128 Plus): its one frame flyback event, SCR's ink flash, at &B7F9
// (routine &0D61). Every flash period, and as soon as SCR SET INK changes
// an ink, it writes all 17 inks through the Gate Array, which on the Plus
// sets the ASIC's palette to the 27 colours. SCR SET MODE (BASIC's MODE)
// and SCR CLEAR delete it, set every ink alike, then add it back.
export const PLUS_INK_EVENT = 0xb7f9;
// Where plusDisplaySource goes from the loader: above &7FFF (the ASIC's
// registers cover &4000-&7FFF while it sets the palette) and below the
// firmware's HIMEM (&A67B on the 6128 Plus).
export const PLUS_DISPLAY_ADDR = 0xa500;

// Unlocks the ASIC, then pages its registers in to copy `colours` (pens
// 0-15 and the border) to its palette at &6400, and out again. Interrupts
// must be off, and the code outside &4000-&7FFF.
const asicPaletteLines = () => [
  '  ld hl,unlock ; unlock the ASIC',
  '  ld bc,&BC00',
  '  ld d,17',
  'unlock_next:',
  '  ld a,(hl)',
  '  inc hl',
  '  out (c),a',
  '  dec d',
  '  jr nz,unlock_next',
  '  ld bc,&7FB8 ; its registers at &4000-&7FFF',
  '  out (c),c',
  '  ld hl,colours',
  '  ld de,&6400',
  '  ld bc,34',
  '  ldir',
  '  ld bc,&7FA0 ; and out again',
  '  out (c),c',
];
const asicPaletteData = (palette) => {
  const words = Array.from({ length: 17 }, (_, p) => entryRgb4('plus', palette.pens[p === 16 ? 0 : p] ?? palette.pens[0]));
  return ['unlock:', `  defb ${UNLOCK.map((v) => hex(v)).join(',')}`, 'colours: ; pens 0-15 and the border, &0GRB',
    `  defw ${words.map((e) => hex((e.g << 8) | (e.r << 4) | e.b, 3)).join(',')}`];
};

// The viewer (assembled with the core's assembler, at &3F00): interrupts
// off, the mode, the overscan's first 16K moved from &4000 to &8000, the
// CRTC set for the layout, the colours (Gate Array, or the ASIC's palette),
// then how it ends:
// - end 'reset': a key resets the CPC (the firmware's RAM is gone);
// - end 'return': it carries on, for your own program -- EI:RET at &0038
//   (the firmware's interrupt handler can't be used any more), then
//   `jp then` (with SP at &3F00) or, with no then, a RET.
// It sits under the lower ROM, so whatever jumps to it must have the ROM
// off (BASIC's CALL does; see SHOW_STUB), and the reset runs from &4000.
export function viewerSource({ mode, layout, palette, end = 'reset', then = null }) {
  const plus = palette.target === 'plus';
  const regs = layoutRegs(layout);
  const L = LAYOUTS[layout];
  const ret = end === 'return';
  const lines = ret ? [
    '; Screen Converter display routine: shows the picture and sets its',
    '; colours, then carries on. It leaves interrupts off and both ROMs off;',
    '; the firmware can\'t be used again (overscan overwrites its RAM, and',
    '; its ink flash would undo Plus colours). EI:RET goes at &0038, so EI is',
    '; safe. It can sit anywhere in RAM the screens don\'t use; with the lower',
    '; ROM on, not below &4000.',
    `  org ${hex(VIEWER_ADDR, 4)}`,
    '  di',
    `  ld bc,${hex(0x7f8c | (mode & 3), 4)} ; mode ${mode & 3}, both ROMs off`,
    '  out (c),c',
  ] : [
    '; Screen Converter viewer: shows the picture, a key resets the CPC.',
    `  org ${hex(VIEWER_ADDR, 4)}`,
    '  di',
    `  ld sp,${hex(VIEWER_ADDR, 4)}`,
    `  ld bc,${hex(0x7f8c | (mode & 3), 4)} ; mode ${mode & 3}, both ROMs off`,
    '  out (c),c',
  ];
  if (layout === 'overscan') {
    lines.push(`  ld hl,${hex(STASH_ADDR, 4)} ; the first 16K, loaded below the firmware`, `  ld de,${hex(L.start, 4)}`, '  ld bc,&4000', '  ldir');
  }
  lines.push(
    '  ld hl,crtc',
    'crtc_next:',
    '  ld a,(hl)',
    '  inc hl',
    '  cp &FF',
    '  jr z,crtc_done',
    '  ld bc,&BC00',
    '  out (c),a',
    '  ld a,(hl)',
    '  inc hl',
    '  ld bc,&BD00',
    '  out (c),a',
    '  jr crtc_next',
    'crtc_done:',
  );
  if (plus) {
    lines.push(...asicPaletteLines());
  } else {
    lines.push(
      '  ld hl,colours',
      '  ld e,0',
      'ink_next:',
      '  ld bc,&7F00',
      '  out (c),e ; pen e (16: the border)',
      '  ld a,(hl)',
      '  inc hl',
      '  out (c),a',
      '  inc e',
      '  ld a,e',
      '  cp 17',
      '  jr nz,ink_next',
    );
  }
  if (ret) {
    lines.push(
      '  ld hl,&C9FB ; EI:RET, the interrupt handler from now on',
      '  ld (&0038),hl',
    );
    if (then !== null && then !== undefined) {
      lines.push(`  ld sp,${hex(VIEWER_ADDR, 4)} ; a stack below this routine`, `  jp ${hex(then & 0xffff, 4)} ; your program`);
    } else lines.push('  ret');
  } else lines.push(
    '  ld hl,reset ; the reset runs above &3FFF: the lower ROM hides this',
    '  ld de,&4000',
    '  ld bc,3',
    '  ldir',
    'wait_up:',
    '  call scan',
    '  jr nz,wait_up',
    'wait_down:',
    '  call scan',
    '  jr z,wait_down',
    '  ld bc,&7F89 ; lower ROM on, then RST 0: the reset',
    '  jp &4000',
    'reset:',
    '  out (c),c',
    '  rst 0',
    '; Z when no key is down: the keyboard rows through the PSG\'s port A.',
    'scan:',
    '  ld bc,&F40E',
    '  out (c),c',
    '  ld bc,&F6C0',
    '  out (c),c',
    '  ld bc,&F600',
    '  out (c),c',
    '  ld bc,&F792',
    '  out (c),c',
    '  ld d,&40',
    '  ld e,&FF',
    'scan_row:',
    '  ld b,&F6',
    '  out (c),d',
    '  ld b,&F4',
    '  in a,(c)',
    '  and e',
    '  ld e,a',
    '  inc d',
    '  ld a,d',
    '  cp &4A',
    '  jr nz,scan_row',
    '  ld bc,&F782',
    '  out (c),c',
    '  ld bc,&F600',
    '  out (c),c',
    '  ld a,e',
    '  cp &FF',
    '  ret',
  );
  lines.push(
    'crtc:',
    `  defb ${[1, 2, 3, 6, 7, 9, 12, 13].map((r) => `${r},${hex(regs[r])}`).join(',')},&FF`,
  );
  if (plus) {
    lines.push(...asicPaletteData(palette));
  } else {
    lines.push('colours: ; pens 0-15 and the border, &40 + hardware colour', `  defb ${hwInks(palette).map((v) => hex(0x40 | v)).join(',')}`);
  }
  return `${lines.join('\n')}\n`;
}

// The display routine for a classic standard screen, which the firmware
// survives: the inks through the firmware (so its ink flash keeps them),
// then back to the caller with the firmware running. MC SET MODE changes
// the hardware's mode only, so the picture stays; the firmware's own mode
// is still whatever MODE last set (do MODE n first if you print).
export function firmwareDisplaySource({ mode, palette }) {
  const fw = palette.pens.slice(0, PENS[mode & 3]);
  return `${[
    '; Screen Converter display routine: the mode and the picture\'s inks,',
    '; set through the firmware, then back to the caller (the firmware stays',
    '; on). The screen goes at &C000 first. It can sit anywhere in RAM; with',
    '; the lower ROM on, not below &4000. AF BC DE HL are corrupted.',
    `  org ${hex(VIEWER_ADDR, 4)}`,
    `  ld a,${mode & 3}`,
    '  call &BD1C ; MC SET MODE: the hardware only, the screen stays',
    '  ld hl,inks',
    '  xor a',
    'ink_next:',
    '  push af',
    '  ld b,(hl)',
    '  ld c,b',
    '  inc hl',
    '  push hl',
    '  call &BC32 ; SCR SET INK: pen A, colours B and C (no flashing)',
    '  pop hl',
    '  pop af',
    '  inc a',
    `  cp ${fw.length}`,
    '  jr nz,ink_next',
    '  ld b,(hl)',
    '  ld c,b',
    '  jp &BC38 ; SCR SET BORDER, and back',
    `inks: ; pens 0-${fw.length - 1}, then the border (firmware colour numbers)`,
    `  defb ${[...fw, fw[0]].join(',')}`,
  ].join('\n')}\n`;
}

// The display routine for Plus colours on a standard screen, with the
// firmware kept: the mode, the ink flash stopped (KL DEL FRAME FLY on
// PLUS_INK_EVENT), then the ASIC's palette, and back to the caller with
// the firmware running. Only for the Plus firmware.
export function plusDisplaySource({ mode, palette }) {
  return `${[
    '; Screen Converter display routine, Plus colours: the mode, then the',
    '; picture\'s palette in the ASIC, and back to the caller with the',
    '; firmware on (Plus firmware only). The screen at &C000 can go before',
    '; or after.',
    '; It stops the firmware\'s ink flash, which would put the 27 colours',
    '; back: from then on INK, BORDER and SCR SET INK don\'t show, and a',
    '; MODE (or SCR CLEAR) starts the flash again -- call this again after',
    '; one. It can sit anywhere in RAM from &8000 that the screen doesn\'t',
    '; use (the ASIC\'s registers cover &4000-&7FFF while it sets the',
    '; colours), or below &4000 with the lower ROM off. AF BC DE HL are',
    '; corrupted.',
    `  org ${hex(PLUS_DISPLAY_ADDR, 4)}`,
    `  ld a,${mode & 3}`,
    '  call &BD1C ; MC SET MODE: the hardware only, the screen stays',
    `  ld hl,${hex(PLUS_INK_EVENT, 4)} ; the firmware's ink flash event`,
    '  call &BCDD ; KL DEL FRAME FLY: no more inks through the Gate Array',
    '  di',
    ...asicPaletteLines(),
    '  ei',
    '  ret',
    ...asicPaletteData(palette),
  ].join('\n')}\n`;
}

// The routine that shows the picture and carries on (Open in Assembler),
// by displayKind: the firmware's, the Plus firmware's, or the viewer's.
export function displaySource({ mode, layout, palette, then = null }) {
  const kind = displayKind(layout, palette.target, 'return');
  if (kind === 'basic') return firmwareDisplaySource({ mode, palette });
  if (kind === 'plus') return plusDisplaySource({ mode, palette });
  return viewerSource({ mode, layout, palette, end: 'return', then });
}

// The machine code Save to Disk's loader runs, as { source, addr }; null
// when it's BASIC alone.
export function loaderCode({ mode, layout, palette, end = 'reset', then = null }) {
  const kind = displayKind(layout, palette.target, end);
  if (kind === 'basic') return null;
  if (kind === 'plus') return { source: plusDisplaySource({ mode, palette }), addr: PLUS_DISPLAY_ADDR };
  return { source: viewerSource({ mode, layout, palette, end, then }), addr: VIEWER_ADDR };
}

// Show on CPC, called with the firmware running (maybe in the lower ROM):
// a jump to the viewer through RAM at &8000, the ROMs off first.
export const SHOW_STUB_ADDR = 0x8000;
export const showStub = (mode) => Uint8Array.of(0x01, 0x8c | (mode & 3), 0x7f, 0xed, 0x49, 0xc3, VIEWER_ADDR & 0xff, VIEWER_ADDR >> 8);

// The file names for a picture called name (up to 8 characters).
// end: the loader's ending, which decides whether there's a .BIN.
export function screenFileNames(name, layout, target, end = 'reset') {
  const viewer = displayKind(layout, target, end) !== 'basic';
  return {
    screens: layout === 'overscan' ? [`${name}.SC1`, `${name}.SC2`] : [`${name}.SCR`],
    pal: `${name}.PAL`,
    kit: target === 'plus' ? `${name}.KIT` : null,
    bas: `${name}.BAS`,
    bin: viewer ? `${name}.BIN` : null,
  };
}

// The BASIC loader (ASCII), by displayKind:
// - 'basic': MODE, INK, LOAD, then (end 'reset') wait for a key, back to
//   BASIC, or (end 'return') a comment where your program carries on;
// - 'plus': MODE, the routine loaded high and CALLed (HIMEM put back
//   after it), LOAD, then the comment where your program carries on;
// - 'viewer': the viewer and the screen loaded, the viewer called; with
//   end 'return' a comment says where to load your program, which the
//   viewer jumps to.
export function loaderBasic({ name, mode, layout, palette, end = 'reset', then = null }) {
  const kind = displayKind(layout, palette.target, end);
  const f = screenFileNames(name, layout, palette.target, end);
  const ret = end === 'return';
  const out = [];
  const carryOn = '\' Your program carries on from here (add lines from 100).';
  if (kind === 'basic') {
    const fw = palette.pens.slice(0, PENS[mode & 3]);
    out.push(`' ${name}: a mode ${mode & 3} picture. ${ret ? 'Then your program.' : 'A key goes back to BASIC.'}`);
    out.push(`MODE ${mode & 3}:BORDER ${fw[0]}`);
    for (let p = 0; p < fw.length; p += 4) out.push(fw.slice(p, p + 4).map((c, k) => `INK ${p + k},${c}`).join(':'));
    out.push(`LOAD"${f.screens[0]}",&C000`, ret ? carryOn : 'CALL &BB18');
  } else if (kind === 'plus') {
    // The routine runs once, so HIMEM goes back up after it: h holds it.
    out.push(`' ${name}: a mode ${mode & 3} picture in Plus colours. Then your program.`);
    out.push(`MODE ${mode & 3}:h=HIMEM:MEMORY ${hex(PLUS_DISPLAY_ADDR - 1, 4)}`);
    out.push(`LOAD"${f.bin}",${hex(PLUS_DISPLAY_ADDR, 4)}:CALL ${hex(PLUS_DISPLAY_ADDR, 4)}:MEMORY h`);
    out.push(`LOAD"${f.screens[0]}",&C000`);
    out.push('\' The colours stay until a MODE: INK and BORDER don\'t show any more.', carryOn);
  } else {
    const what = `a mode ${mode & 3} ${layout === 'overscan' ? 'overscan ' : ''}picture${palette.target === 'plus' ? ' in Plus colours' : ''}`;
    out.push(`' ${name}: ${what}. ${ret ? 'Then your program, with the firmware off.' : 'A key resets the CPC.'}`);
    // HIMEM below everything loaded (BASIC won't LOAD into its own memory):
    // with a jump address, below the user's program too.
    const go = ret && then !== null && then !== undefined ? then & 0xffff : null;
    const himem = Math.min(go ?? VIEWER_ADDR, VIEWER_ADDR) - 1;
    out.push(`MODE ${mode & 3}:MEMORY ${hex(himem, 4)}`);
    out.push(`LOAD"${f.bin}",${hex(VIEWER_ADDR, 4)}`);
    if (layout === 'overscan') out.push(`LOAD"${f.screens[0]}",${hex(STASH_ADDR, 4)}`, `LOAD"${f.screens[1]}",&C000`);
    else out.push(`LOAD"${f.screens[0]}",&C000`);
    if (ret) {
      out.push(go !== null
        ? `' Load your program here (at ${hex(go, 4)}); the viewer then jumps to it.`
        : '\' The viewer returns with the firmware off: BASIC can\'t go on. CALL it from your own code.');
    }
    out.push(`CALL ${hex(VIEWER_ADDR, 4)}`);
  }
  return `${out.map((l, i) => `${(i + 1) * 10} ${l}`).join('\r\n')}\r\n\x1a`;
}

// Everything Save to Disk writes: [{ name, data, load, exec, raw }] (raw:
// no AMSDOS header, the ASCII loader). screen: encodeScreen's bytes;
// viewer: the assembled loaderCode (when there is one; built with the
// same end/then); parts: which of screen, palette, loader; end, then: how
// the loader ends (see loaderBasic).
export function screenFiles({ name, mode, layout, palette, screen, viewer, parts = { screen: true, palette: true, loader: true }, end = 'reset', then = null }) {
  const f = screenFileNames(name, layout, palette.target, end);
  const binAt = displayKind(layout, palette.target, end) === 'plus' ? PLUS_DISPLAY_ADDR : VIEWER_ADDR;
  const files = [];
  const needScreen = parts.screen || parts.loader;
  if (needScreen) {
    if (layout === 'overscan') {
      files.push({ name: f.screens[0], data: screen.subarray(0, 0x4000), load: STASH_ADDR, exec: 0 });
      files.push({ name: f.screens[1], data: screen.subarray(0x4000), load: 0xc000, exec: 0 });
    } else files.push({ name: f.screens[0], data: screen, load: 0xc000, exec: 0 });
  }
  if (parts.palette) {
    files.push({ name: f.pal, data: toOcpPal(mode, hwInks(palette)), load: OCP_PAL_LOAD, exec: 0 });
    if (f.kit) files.push({ name: f.kit, data: toKit(palette.pens.map((e) => entryRgb4('plus', e))), load: 0x6400, exec: 0 });
  }
  if (parts.loader) {
    if (f.bin) files.push({ name: f.bin, data: viewer, load: binAt, exec: binAt });
    files.push({ name: f.bas, data: new TextEncoder().encode(loaderBasic({ name, mode, layout, palette, end, then })), raw: true });
  }
  return files;
}
