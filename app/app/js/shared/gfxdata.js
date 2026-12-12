// Sprite and palette data for the Sprite and Palette Editors: import and
// export formats (Assembler source, BASIC DATA lines, binary), colour
// matching, and the firmware's ink table. No DOM here.
//
// A Plus sprite is 16x16 pixels, one byte per pixel holding a pen 0-15
// (0 transparent), stored from the top-left, row by row (ASIC page &4000 +
// sprite * 256). A Plus palette entry is two bytes, R<<4|B then G, so as a
// little-endian word it reads &0GRB (ASIC page &6400 + entry * 2).
import { HW_COLOUR_RGB4 } from './palette.js';

export const SPRITE_BYTES = 256;

// Firmware colour number (0-26, as INK takes) -> hardware colour number.
export const FW_TO_HW = [
  0x14, 0x04, 0x15, 0x1c, 0x18, 0x1d, 0x0c, 0x05, 0x0d, 0x16, 0x06, 0x17, 0x1e, 0x00,
  0x1f, 0x0e, 0x07, 0x0f, 0x12, 0x02, 0x13, 0x1a, 0x19, 0x1b, 0x0a, 0x03, 0x0b,
];

// Hardware colour number -> firmware colour number (the duplicates map to
// the same one).
export function hwToFirmware(hw) {
  const [r, g, b] = HW_COLOUR_RGB4[hw & 0x1f];
  return nearestFirmwareColour(r, g, b);
}

// Firmware colour -> 4-bit { r, g, b }.
export function firmwareRgb4(fw) {
  const [r, g, b] = HW_COLOUR_RGB4[FW_TO_HW[fw]];
  return { r, g, b };
}

// The firmware colour closest to a 4-bit R, G, B.
export function nearestFirmwareColour(r, g, b) {
  let best = 0;
  let bestD = Infinity;
  for (let fw = 0; fw < FW_TO_HW.length; fw++) {
    const c = firmwareRgb4(fw);
    const d = (c.r - r) ** 2 + (c.g - g) ** 2 + (c.b - b) ** 2;
    if (d < bestD) { bestD = d; best = fw; }
  }
  return best;
}

// The pen (1-15) whose colour is closest to an 8-bit [r, g, b], among
// entries (15 { r, g, b } 4-bit sprite colours, for pens 1-15).
export function nearestPen(rgb, entries) {
  let best = 1;
  let bestD = Infinity;
  entries.forEach((e, i) => {
    const d = (e.r * 17 - rgb[0]) ** 2 + (e.g * 17 - rgb[1]) ** 2 + (e.b * 17 - rgb[2]) ** 2;
    if (d < bestD) { bestD = d; best = i + 1; }
  });
  return best;
}

export const hex2 = (v) => `&${v.toString(16).toUpperCase().padStart(2, '0')}`;
const hex3 = (v) => `&${v.toString(16).toUpperCase().padStart(3, '0')}`;

// ---- Sprites. list: [{ n, pixels }] -----------------------------------

export function spriteToAsm(list) {
  const out = ['; Plus hardware sprites: 16 rows of 16 pixels, one pen (0-15) per byte.',
    '; Copy each block to &4000 + sprite * 256 with the ASIC page connected.'];
  for (const { n, pixels } of list) {
    out.push('', `sprite${n}:`);
    for (let y = 0; y < 16; y++) out.push(`  defb ${Array.from(pixels.subarray(y * 16, y * 16 + 16), hex2).join(',')}`);
  }
  return `${out.join('\n')}\n`;
}

// The ASIC's unlock sequence, sent to the CRTC select port.
export const UNLOCK = [0xff, 0x00, 0xff, 0x77, 0xb3, 0x51, 0xa8, 0xd4, 0x62, 0x39, 0x9c, 0x46, 0x2b, 0x15, 0x8a, 0xcd, 0xee];

// Numbers BASIC lines from `start` in steps of 10.
export function numbered(lines, start) {
  return `${lines.map((l, i) => `${start + i * 10} ${l}`).join('\n')}\n`;
}

// The loader: unlock the ASIC, connect its page at &4000-&7FFF, run
// `body`, disconnect.
// Numbered from start.
function basicLoader(start, comment, body, data) {
  const unlockLine = start + (body.length + 2) * 10;
  return [
    `' ${comment}`,
    ...body.map((b, i) => (i === 0 ? `RESTORE ${unlockLine}:FOR i=1 TO 17:READ a:OUT &BC00,a:NEXT:OUT &7F00,&B8:${b}` : b)),
    'OUT &7F00,&A0',
    `DATA ${UNLOCK.map(hex2).join(',')}`,
    ...data,
  ];
}

export function spriteToBasic(list, start = 1000) {
  const data = [];
  for (const { n, pixels } of list) {
    data.push(`DATA ${n}`);
    for (let y = 0; y < 16; y++) data.push(`DATA ${Array.from(pixels.subarray(y * 16, y * 16 + 16)).join(',')}`);
  }
  return numbered(basicLoader(start,
    'Plus sprites: sprite number, then 256 pens. Show sprite n with POKE &6004+n*8,5 (x1 zoom).',
    [`FOR s=1 TO ${list.length}:READ n:FOR i=0 TO 255:READ a:POKE &4000+n*256+i,a:NEXT:NEXT`],
    data,
  ), start);
}

export function spriteToBinary(list) {
  const out = new Uint8Array(list.length * SPRITE_BYTES);
  list.forEach(({ pixels }, i) => out.set(pixels, i * SPRITE_BYTES));
  return out;
}

// Whole sprites in `bytes` (256 each), pens masked to 0-15; null if the
// length isn't a multiple of 256.
export function spriteFromBinary(bytes) {
  if (!bytes.length || bytes.length % SPRITE_BYTES) return null;
  const out = [];
  for (let o = 0; o < bytes.length; o += SPRITE_BYTES) out.push(Uint8Array.from(bytes.subarray(o, o + SPRITE_BYTES), (v) => v & 0x0f));
  return out;
}

// ---- Plus palette: 32 { r, g, b } -------------------------------------

export const PLUS_PALETTE_NAMES = Array.from({ length: 32 }, (_, i) => (i < 16 ? `Pen ${i}` : i === 16 ? 'Border' : `Sprite colour ${i - 16}`));

export const grbWord = (e) => (e.g << 8) | (e.r << 4) | e.b;
export const fromGrbWord = (w) => ({ r: (w >> 4) & 0x0f, g: (w >> 8) & 0x0f, b: w & 0x0f });

export function plusPaletteToAsm(entries) {
  const out = ['; Plus palette: 32 words &0GRB (pens 0-15, border, sprite colours 1-15).',
    '; Copy to &6400 with the ASIC page connected.', '', 'palette:'];
  for (let i = 0; i < 32; i += 8) out.push(`  defw ${entries.slice(i, i + 8).map((e) => hex3(grbWord(e))).join(',')}`);
  return `${out.join('\n')}\n`;
}

export function plusPaletteToBasic(entries, start = 1000) {
  const data = [];
  for (let i = 0; i < 32; i += 8) data.push(`DATA ${entries.slice(i, i + 8).map((e) => hex3(grbWord(e))).join(',')}`);
  return numbered(basicLoader(start,
    'Plus palette: 32 colours &0GRB. The firmware sets pens 0-15 and the border again at each ink flash.',
    ['FOR i=0 TO 31:READ c:POKE &6400+i*2,c AND 255:POKE &6401+i*2,c\\256:NEXT'],
    data,
  ), start);
}

export function plusPaletteToBinary(entries) {
  const out = new Uint8Array(64);
  entries.forEach((e, i) => { out[i * 2] = (e.r << 4) | e.b; out[i * 2 + 1] = e.g; });
  return out;
}

export function plusPaletteFromBinary(bytes) {
  if (bytes.length !== 64) return null;
  return Array.from({ length: 32 }, (_, i) => ({ r: bytes[i * 2] >> 4, g: bytes[i * 2 + 1] & 0x0f, b: bytes[i * 2] & 0x0f }));
}

// ---- Classic palette: 17 firmware colours (pens 0-15, border) ----------

export function classicPaletteToAsm(fw) {
  return `${['; Pens 0-15 and the border as hardware colours (send each with &40 added',
    '; to &7F00, after selecting the pen).', '', 'inks:',
    `  defb ${fw.slice(0, 16).map((c) => hex2(FW_TO_HW[c])).join(',')}`,
    `  defb ${hex2(FW_TO_HW[fw[16]])} ; border`].join('\n')}\n`;
}

export function classicPaletteToBasic(fw, start = 1000) {
  const lines = [];
  for (let i = 0; i < 16; i += 4) lines.push(fw.slice(i, i + 4).map((c, k) => `INK ${i + k},${c}`).join(':'));
  lines.push(`BORDER ${fw[16]}`);
  return numbered(lines, start);
}

export const classicPaletteToBinary = (fw) => Uint8Array.from(fw);

export function classicPaletteFromBinary(bytes) {
  if (bytes.length !== 17 || bytes.some((c) => c > 26)) return null;
  return Array.from(bytes);
}

// ---- The firmware's ink table -----------------------------------------

// Where the firmware keeps the border and pens 0-15 (in that order), as
// hardware colours, for each of its two flash sets; found by diffing RAM
// around INK and BORDER on the real ROMs. Keyed by the key workspace's CAPS LOCK flag, which identifies
// the firmware family (see io/cpckeys.js findKeyWorkspace).
const INK_TABLES = { 0xb632: 0xb7d4, 0xb4e8: 0xb1d9 };
const slot = (pen) => (pen === 16 ? 0 : pen + 1);
const SET2 = 17;

// The ink table's address while the firmware is driving the inks (the
// Gate Array shows one of its two sets, give or take a few pens just
// edited on a Plus, which the firmware sends only at the next flash), else
// null. read8 reads the base
// 64K; inkValues: the Gate Array's current 17 hardware colours.
export function firmwareInkTable(read8, ws, inkValues) {
  const base = ws && INK_TABLES[ws.capsLock];
  if (!base) return null;
  const set = (o) => Array.from({ length: 17 }, (_, pen) => read8(base + o + slot(pen)));
  const a = set(0);
  const b = set(SET2);
  if (a.some((v) => v > 0x1f) || b.some((v) => v > 0x1f)) return null;
  const shown = Array.from(inkValues, (v) => v & 0x1f);
  const matches = (s) => s.filter((v, i) => v === shown[i]).length;
  return Math.max(matches(a), matches(b)) >= 13 ? base : null;
}

// Sets pen (0-16) to hardware colour hw in both flash sets.
export function writeFirmwareInk(write8, base, pen, hw) {
  write8(base + slot(pen), hw & 0x1f);
  write8(base + SET2 + slot(pen), hw & 0x1f);
}
