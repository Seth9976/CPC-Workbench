// Upper ROM files for Machine > Upper ROMs: the AMSDOS file header some
// dumps keep, and the firmware's ROM header (what the ROM is called and the
// commands it adds). Pure: stays JS when the core is WebAssembly.

export const UPPER_ROM_SIZE = 16384;
const AMSDOS_HEADER = 128;

// True if bytes start with an AMSDOS file header: bytes 67-68 hold the sum
// of bytes 0-66.
export function hasAmsdosHeader(bytes) {
  if (!bytes || bytes.length <= AMSDOS_HEADER) return false;
  let sum = 0;
  for (let i = 0; i < 67; i++) sum += bytes[i];
  return sum !== 0 && (sum & 0xffff) === (bytes[67] | (bytes[68] << 8));
}

// The ROM's 16K, AMSDOS header dropped and a shorter dump zero-padded;
// throws when it can't be an upper ROM.
export function prepareUpperRom(bytes) {
  const body = hasAmsdosHeader(bytes) ? bytes.subarray(AMSDOS_HEADER) : bytes;
  if (!body.length) throw new Error('the file is empty');
  if (body.length > UPPER_ROM_SIZE) throw new Error(`${body.length} bytes: an upper ROM is 16K (16384 bytes) at most`);
  const out = new Uint8Array(UPPER_ROM_SIZE);
  out.set(body);
  return out;
}

const TYPES = { 0: 'foreground', 1: 'background', 2: 'extension' };

// The header at &C000 of a 16K upper ROM: { type, version, name, commands },
// or null if it doesn't have one. Type byte (&80 set on the built-in BASIC),
// mark/version/modification, then the address of the command name table:
// names whose last character has bit 7 set, ended by a 0. The first name is
// the ROM's own. A one-byte name under &A0 is a hidden command (AMSDOS's
// &81-&89, called by number with KL FIND COMMAND): accepted, not listed.
export function parseRomHeader(rom) {
  if (!rom || rom.length < 8) return null;
  const type = TYPES[rom[0] & 0x7f];
  if (!type) return null;
  const table = rom[4] | (rom[5] << 8);
  if (table < 0xc006 || table >= 0xc000 + rom.length) return null;
  const commands = [];
  let at = table - 0xc000;
  while (at < rom.length && rom[at] !== 0 && commands.length < 256) {
    if (rom[at] >= 0x80 && rom[at] < 0xa0 && commands.length) { at++; continue; }
    let name = '';
    for (;;) {
      if (at >= rom.length || name.length >= 32) return null;
      const c = rom[at++];
      const ch = c & 0x7f;
      if (ch < 0x20 || ch > 0x7e) return null;
      name += String.fromCharCode(ch);
      if (c & 0x80) break;
    }
    commands.push(name);
  }
  if (!commands.length) return null;
  return {
    type,
    version: `${rom[1]}.${rom[2]}${rom[3]}`,
    name: commands[0].trim(),
    commands: commands.slice(1),
  };
}
