// What the CPC's keys type, read from the OS ROM itself.
//
// The keyboard matrix is wired the same on every CPC: an English and a
// French 6128 differ only in their keycaps and in the OS ROM's key
// translation tables (80 bytes each: normal, shifted, with CTRL; entry
// line*8+bit). So the layout -- and which key and Shift state types a
// given character -- comes from those tables, found by their first bytes
// (cursor up/right/down: F0 F3 F1). They sit at &1EEF in the 6128 OS, and in
// the Plus cartridge's firmware bank; the firmware copies them to RAM (&B496
// on the 6128, &B34C on the 464) where KEY DEF changes them. A game may
// overwrite that RAM, so the RAM copy is only used while it still looks
// like key tables (readRamKeyTables), the ROM copy otherwise.
//
// The French character set shows accented letters in place of some ASCII
// symbols (checked against the French ROM's font at &3800): &40 à, &5C ç,
// &7B é, &7C ù, &7D è. Both the accent and the ASCII symbol map to that
// code, so typing é works and a pasted listing's |DISC still finds the key.

const TABLE_SIZE = 80;
const NONE = 0xff;

// Unicode character -> CPC character code, per layout, where they differ.
// Spanish is filled in by detectLayout from the ROM's own table (the codes
// its Ñ key types); its font draws &A3 as the peseta sign, not £ (checked
// against a real Spanish 6128 OS, "(s3)").
const NATIONAL = {
  fr: { à: 0x40, ç: 0x5c, é: 0x7b, ù: 0x7c, è: 0x7d },
  en: {},
  es: {},
};
const RIGHT_OF_L = 3 * 8 + 5; // : * on an English CPC, Ñ on a Spanish one

// Characters above &7F that every CPC font has, whatever the layout.
const HIGH = { 0xa3: '£', 0xae: '¿', 0xaf: '¡' };

// { normal, shift, ctrl } (Uint8Array(80) each), or null if not found.
export function readKeyTables(rom) {
  if (!rom) return null;
  for (let i = 0; i + TABLE_SIZE * 3 <= rom.length; i++) {
    if (rom[i] !== 0xf0 || rom[i + 1] !== 0xf3 || rom[i + 2] !== 0xf1) continue;
    // Sanity: the shifted table starts with shifted cursor keys (F4 F7 F5).
    if (rom[i + 80] !== 0xf4 || rom[i + 81] !== 0xf7 || rom[i + 82] !== 0xf5) continue;
    const slice = (n) => Uint8Array.from(rom.subarray(i + n * TABLE_SIZE, i + (n + 1) * TABLE_SIZE));
    return { normal: slice(0), shift: slice(1), ctrl: slice(2) };
  }
  return null;
}

// Where the firmware keeps its key state in RAM, found from its own code:
// the key reader tests CAPS LOCK with LD HL,flag : BIT 7,(HL) : JR Z,+10 :
// CP 'a' (&B632 on the 664/6128/Plus, &B4E8 on the 464). SHIFT LOCK is the
// byte before, and the RAM key tables start &19C bytes below on both.
// { capsLock, shiftLock, tables } or null.
export function findKeyWorkspace(rom) {
  if (!rom) return null;
  for (let i = 0; i + 9 <= rom.length; i++) {
    if (rom[i] === 0x21 && rom[i + 3] === 0xcb && rom[i + 4] === 0x7e && rom[i + 5] === 0x28
      && rom[i + 6] === 0x0a && rom[i + 7] === 0xfe && rom[i + 8] === 0x61) {
      const capsLock = rom[i + 1] | (rom[i + 2] << 8);
      return { capsLock, shiftLock: capsLock - 1, tables: capsLock - 0x19c };
    }
  }
  return null;
}

// The firmware's RAM copy of the key tables (read8(addr) reads the base
// 64K), or null while it doesn't look like one: before the firmware has
// set it up, or after a program reused that RAM.
export function readRamKeyTables(read8, ws) {
  if (!ws) return null;
  const bytes = new Uint8Array(TABLE_SIZE * 3);
  for (let i = 0; i < bytes.length; i++) bytes[i] = read8(ws.tables + i);
  return readKeyTables(bytes);
}

// The firmware's CAPS LOCK, while its RAM key tables are intact (so a
// program that reused the workspace doesn't read as CAPS LOCK on).
export function firmwareCapsLock(read8, ws) {
  return !!ws && (read8(ws.capsLock) & 0x80) !== 0 && readRamKeyTables(read8, ws) !== null;
}

// The firmware's SHIFT LOCK (toggled by CTRL+CAPS LOCK, whose CTRL code is
// &FE): the key reader takes the shift table when (SHIFT LOCK | modifiers)
// has bit 6 set, CTRL first. Same trust rule as CAPS LOCK.
export function firmwareShiftLock(read8, ws) {
  return !!ws && (read8(ws.shiftLock) & 0x40) !== 0 && readRamKeyTables(read8, ws) !== null;
}

// 'fr' (AZERTY: the top-left letter, line 8 bit 3, is A), 'es' (QWERTY
// with Ñ, not ':', right of L: the real English 464/664/6128 ROMs have ':'
// there) or 'en'.
export function detectLayout(tables) {
  if (!tables) return 'en';
  if (tables.normal[8 * 8 + 3] === 0x61) return 'fr';
  const n = tables.normal[RIGHT_OF_L];
  if (n !== 0x3a && n !== NONE) {
    NATIONAL.es = { ñ: n, Ñ: tables.shift[RIGHT_OF_L], '₧': 0xa3 };
    return 'es';
  }
  return 'en';
}

export const LAYOUT_NAMES = { fr: 'French', en: 'English', es: 'Spanish' };

// The character a CPC code shows on this layout (for keycap labels).
export function codeToChar(code, layout) {
  for (const [ch, c] of Object.entries(NATIONAL[layout] || {})) if (c === code) return ch;
  if (code in HIGH) return HIGH[code];
  if (code >= 0x20 && code < 0x7f) return String.fromCharCode(code);
  return null;
}

// Map<character, { line, bit, shift, ctrl, lower, plain }>: the key (and
// Shift or CTRL state) that types each character; CTRL only for what no key
// types without it ({ } ¿ ¡ on the Spanish CPC); lower marks a-z, which the CPC's CAPS
// LOCK turns into capitals; plain marks an unshifted key whose shifted code
// differs, which the CPC's SHIFT LOCK would turn into that code. An unshifted key wins over a shifted one. Also
// '\n' / '\r' -> RETURN and '\t' -> TAB, for pasted text.
export function charMap(tables, layout) {
  const map = new Map();
  if (!tables) return map;
  const byCode = new Map();
  for (const [table, shift, ctrl] of [[tables.normal, false, false], [tables.shift, true, false], [tables.ctrl, false, true]]) {
    for (let i = 0; i < TABLE_SIZE; i++) {
      const code = table[i];
      if (code === NONE || byCode.has(code)) continue;
      byCode.set(code, { line: i >> 3, bit: i & 7, shift, ctrl, lower: !ctrl && code >= 0x61 && code <= 0x7a,
        plain: !shift && !ctrl && tables.shift[i] !== code });
    }
  }
  const add = (ch, code) => {
    const k = byCode.get(code);
    if (k && !map.has(ch)) map.set(ch, k);
  };
  for (const [ch, code] of Object.entries(NATIONAL[layout] || {})) add(ch, code);
  for (const code of byCode.keys()) {
    if (code >= 0x20 && code < 0x7f) add(String.fromCharCode(code), code);
    else if (code in HIGH) add(HIGH[code], code);
  }
  add('\r', 0x0d);
  add('\n', 0x0d);
  add('\t', 0x09);
  return map;
}
