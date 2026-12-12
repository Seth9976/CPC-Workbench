// Graphics > Font Editor's data side: where the firmware keeps the characters
// SYMBOL redefines, and the font as BASIC SYMBOL lines, assembler DEFB
// lines or binary. A font is a Uint8Array(2048): 8 bytes per character
// (top row first, bit 7 the leftmost pixel), characters 0-255. Pure (no
// DOM): stays JS when the core is WebAssembly.

export const FONT_SIZE = 2048;
export const ROM_FONT = 0x3800; // in the lower ROM

// The firmware's user matrix variables: the first character in RAM, a
// flag (0: no table, after SYMBOL AFTER 256), the table's address. Found
// by diffing RAM around SYMBOL AFTER 240/100/32/256 on the real ROMs.
// Keyed by the key workspace's CAPS LOCK flag, which identifies the
// firmware family (see io/cpckeys.js findKeyWorkspace).
const MATRIX_VARS = { 0xb632: 0xb734, 0xb4e8: 0xb294 };

// { first, addr } of the firmware's table of user-defined characters
// (characters first-255, 8 bytes each, in the base 64K), or null when
// there's none or the variables don't look like one. read8 reads the base 64K.
export function firmwareMatrix(read8, ws) {
  const v = ws && MATRIX_VARS[ws.capsLock];
  if (!v || !read8(v + 1)) return null;
  const first = read8(v);
  const addr = read8(v + 2) | (read8(v + 3) << 8);
  if (addr + (256 - first) * 8 > 0x10000) return null;
  return { first, addr };
}

// The ROM's font out of a 16K lower ROM (a blank one without).
export function romFont(lowerRom) {
  return lowerRom && lowerRom.length >= ROM_FONT + FONT_SIZE ? lowerRom.slice(ROM_FONT, ROM_FONT + FONT_SIZE) : new Uint8Array(FONT_SIZE);
}

export const glyph = (font, c) => font.subarray(c * 8, c * 8 + 8);

// The characters whose shapes differ from base.
export function changedChars(font, base) {
  const out = [];
  for (let c = 0; c < 256; c++) if (glyph(font, c).some((v, i) => v !== base[c * 8 + i])) out.push(c);
  return out;
}

const hex2 = (v) => `&${v.toString(16).toUpperCase().padStart(2, '0')}`;
const printable = (c) => (c > 32 && c < 127 ? ` ${String.fromCharCode(c)}` : '');

// SYMBOL AFTER (the lowest of chars) then a SYMBOL line per character,
// numbered from start in steps of 10.
export function fontToBasic(font, chars, start = 1000) {
  if (!chars.length) return '';
  const lines = [`SYMBOL AFTER ${Math.min(...chars)}`, ...chars.map((c) => `SYMBOL ${c},${Array.from(glyph(font, c), hex2).join(',')}`)];
  return `${lines.map((l, i) => `${start + i * 10} ${l}`).join('\n')}\n`;
}

// DEFB lines, 8 per character. With chars a contiguous run, the block can
// go straight to TXT SET M TABLE (&BBAB).
export function fontToAsm(font, chars, label = 'font') {
  const run = chars.every((c, i) => !i || c === chars[i - 1] + 1);
  const out = ['; Character matrices: 8 bytes per character, top row first, bit 7 the leftmost pixel.'];
  if (run && chars.length) {
    out.push(`; Characters ${chars[0]}-${chars[chars.length - 1]}: to use them, ld de,${chars[0]}; ld hl,${label}; call &BBAB (TXT SET M TABLE).`);
  }
  out.push(`${label}:`);
  for (const c of chars) out.push(`  defb ${Array.from(glyph(font, c), hex2).join(',')} ; ${c}${printable(c)}`);
  return `${out.join('\n')}\n`;
}

export const fontToBinary = (font, from, to = 255) => font.slice(from * 8, (to + 1) * 8);

// A BASIC number: decimal, &hex, &H hex, &X binary.
function basicNumber(s) {
  const t = s.trim().toUpperCase();
  let m;
  if ((m = /^&X([01]+)$/.exec(t))) return parseInt(m[1], 2);
  if ((m = /^&H?([0-9A-F]+)$/.exec(t))) return parseInt(m[1], 16);
  if (/^\d+$/.test(t)) return parseInt(t, 10);
  return NaN;
}

// The SYMBOL c,r1,...,r8 statements in a BASIC listing (missing rows are
// 0, as in BASIC): Map character -> 8 bytes. Everything else is ignored.
export function parseSymbolLines(text) {
  const out = new Map();
  for (const stmt of text.split(/[\n\r:]+/)) {
    const m = /^\s*(?:\d+\s+)?SYMBOL\s+(?!AFTER)(.+)$/i.exec(stmt);
    if (!m) continue;
    const nums = m[1].split(',').map(basicNumber);
    if (nums.length < 2 || nums.length > 9 || nums.some((n) => !(n >= 0 && n <= 255))) continue;
    const rows = new Uint8Array(8);
    rows.set(nums.slice(1));
    out.set(nums[0], rows);
  }
  return out;
}
