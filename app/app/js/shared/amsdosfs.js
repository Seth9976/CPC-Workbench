// The name Tools > Disk Files suggests when importing a host file. It is
// only the prompt's starting value: the name the user confirms is checked
// by the core (parseFilename in js/emu/wasmcore.js, core/src/amsdosfs.c),
// like every other AMSDOS name.

// What AMSDOS won't take in a new name or extension: control characters,
// space, the quote, CP/M's delimiters, and bit 7 (the directory keeps the
// read-only/system attributes there). Every other printable character,
// + / \ | ` included, is a valid filename character on a CPC. The same set
// as bad_char in amsdosfs.c (tools/asm-tests/amsdosfs_test.mjs checks it).
export const INVALID_NAME_CHARS = /[\x00-\x20"*,.:;<=>?[\]\x7f-￿]/g;

// A host filename -> a valid CPC 8.3 name (invalid characters dropped).
export function cpcName(hostName) {
  const u = String(hostName).toUpperCase();
  const dot = u.lastIndexOf('.');
  const base = (dot > 0 ? u.slice(0, dot) : u).replace(INVALID_NAME_CHARS, '').slice(0, 8) || 'FILE';
  const ext = (dot > 0 ? u.slice(dot + 1) : '').replace(INVALID_NAME_CHARS, '').slice(0, 3);
  return ext ? `${base}.${ext}` : base;
}
