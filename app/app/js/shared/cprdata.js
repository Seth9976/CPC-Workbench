// Tools > Cartridge Builder's data side: the .cpr file (RIFF "AMS!", one
// cbNN chunk per 16K bank) and the boot loader that turns a plain program
// into a cartridge. A Plus or GX4000 starts in cartridge bank 0 at &0000
// with no firmware, so bank 0 holds a loader that sets up the hardware,
// copies the program's parts out of the later banks into RAM, turns the
// ROMs off and jumps to it. Pure (no DOM, no core): the caller passes the
// assembler in.
import { FW_TO_HW, UNLOCK } from './gfxdata.js';

export const BANK = 16384;
export const MAX_BANKS = 32;
export const SIZES = [8, 16, 32]; // a cartridge's ROM chip: 128K, 256K or 512K
const ERASED = 0xff; // what an unused bank holds (an erased EPROM)

const hex = (v, n = 4) => `&${v.toString(16).toUpperCase().padStart(n, '0')}`;
const u32 = (v) => [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff];
const ascii = (s) => [...s].map((c) => c.charCodeAt(0));

// Banks (an array of up to 32 Uint8Array, or null for none) -> .cpr bytes.
// Every bank given is written whole (16K).
export function buildCpr(banks) {
  const chunks = [];
  banks.forEach((b, i) => {
    if (!b) return;
    const data = new Uint8Array(BANK).fill(ERASED);
    data.set(b.subarray(0, BANK));
    chunks.push([...ascii(`cb${String(i).padStart(2, '0')}`), ...u32(BANK)], data);
  });
  const bodyLen = 4 + chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(8 + bodyLen);
  out.set([...ascii('RIFF'), ...u32(bodyLen), ...ascii('AMS!')]);
  let o = 12;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

export const isCpr = (bytes) => bytes.length >= 12 && String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF'
  && String.fromCharCode(...bytes.subarray(8, 12)) === 'AMS!';

// .cpr bytes -> 32 banks (null where the file has none), read as the core
// reads them (core/src/machine.c cpc_load_cartridge): chunks in any order,
// a short one zero-filled, other chunks skipped, RIFF's pad byte after an
// odd-sized one.
export function parseCpr(bytes) {
  if (!isCpr(bytes)) throw new Error('not a .cpr file (no RIFF "AMS!" header)');
  const banks = new Array(MAX_BANKS).fill(null);
  let off = 12;
  while (off + 8 <= bytes.length) {
    const id = String.fromCharCode(...bytes.subarray(off, off + 4));
    const size = (bytes[off + 4] | (bytes[off + 5] << 8) | (bytes[off + 6] << 16) | (bytes[off + 7] << 24)) >>> 0;
    off += 8;
    const m = /^[cC][bB](\d\d)$/.exec(id);
    const bank = m ? Number(m[1]) : -1;
    if (bank >= 0 && bank < MAX_BANKS && size > 0) {
      const b = new Uint8Array(BANK);
      b.set(bytes.subarray(off, Math.min(off + Math.min(size, BANK), bytes.length)));
      banks[bank] = b;
    }
    off += size + (size & 1);
  }
  return banks;
}

// A raw ROM image (code written to run from the cartridge, bank 0 first)
// -> its banks, the last one padded.
export function romToBanks(bytes) {
  if (!bytes.length) throw new Error('the file is empty');
  if (bytes.length > MAX_BANKS * BANK) throw new Error(`${bytes.length} bytes: a cartridge is 512K at most`);
  const banks = [];
  for (let o = 0; o < bytes.length; o += BANK) {
    const b = new Uint8Array(BANK).fill(ERASED);
    b.set(bytes.subarray(o, o + BANK));
    banks.push(b);
  }
  return banks;
}

// The smallest chip that holds `used` banks.
export const cartSize = (used) => SIZES.find((s) => s >= used) || MAX_BANKS;

// Fills a bank list out to `size` banks (erased banks where there's none):
// a .cpr as real dumps are, so the emulator's mirroring of a smaller chip
// matches the hardware's.
export function padBanks(banks, size) {
  return Array.from({ length: size }, (_, i) => banks[i] || new Uint8Array(BANK).fill(ERASED));
}

// --- the boot loader --------------------------------------------------------

// The firmware's state at power on, which a program written for the CPC
// expects: its CRTC values (6128), inks (pens 14/15 flash: the first
// colour) and border.
const CRTC = [63, 40, 46, 0x8e, 38, 0, 25, 30, 0, 7, 0, 0, 0x30, 0];
const FIRMWARE_INKS = [1, 24, 20, 6, 26, 0, 2, 8, 10, 12, 14, 16, 18, 22, 1, 16, 1];
// The PSG quiet: tone and noise off on every channel, volumes 0.
const PSG = [[7, 0x3f], [8, 0], [9, 0], [10, 0]];

const TRAMPOLINE_LEN = (ints) => (ints ? 6 : 5); // out (c),c [ei] jp exec

// The first free run of n bytes in [lo, hi) that none of `used` ([start,
// end) ranges) touches; -1 if there's none.
export function findGap(used, lo, hi, n) {
  const sorted = used.filter(([s, e]) => e > lo && s < hi).sort((a, b) => a[0] - b[0]);
  let at = lo;
  for (const [s, e] of sorted) {
    if (s - at >= n) return at;
    at = Math.max(at, e);
  }
  return hi - at >= n ? at : -1;
}

// The 6128 Plus's extra 64K: RAM banks 4-7, each at &4000-&7FFF with
// OUT &7F00,&C0+bank (configurations &C4-&C7). A part's `page` is one of
// them, or null for the base 64K.
export const EXTRA_PAGES = [4, 5, 6, 7];

// Overlapping RAM parts (in the same 64K or the same extra bank), as pairs
// of names.
export function overlaps(parts) {
  const out = [];
  const ram = parts.filter((p) => p.kind !== 'bank');
  for (let i = 0; i < ram.length; i++) {
    for (let j = i + 1; j < ram.length; j++) {
      const a = ram[i];
      const b = ram[j];
      if ((a.page ?? null) === (b.page ?? null) && a.load < b.load + b.bytes.length && b.load < a.load + a.bytes.length) out.push([a.name, b.name]);
    }
  }
  return out;
}

// Where the parts go in the cartridge. A RAM part ({ kind: 'ram', name,
// load, bytes }) is copied to `load` at boot; its bytes are packed into the
// banks from bank 1 on, one part after another, skipping the banks a bank
// part ({ kind: 'bank', name, bank, bytes }) takes: that one is placed as
// it is from its bank on, for the program to page in itself (OUT &DFxx,
// &80+bank). Returns { banks, chunks, map }: chunks are the copies the
// loader makes (each inside one bank), map says what each bank holds.
export function layoutParts(parts) {
  const banks = new Array(MAX_BANKS).fill(null);
  const map = new Array(MAX_BANKS).fill(null);
  map[0] = 'boot loader';
  const taken = new Set([0]);
  for (const p of parts.filter((q) => q.kind === 'bank')) {
    const n = Math.max(1, Math.ceil(p.bytes.length / BANK));
    if (p.bank < 1 || p.bank + n > MAX_BANKS) throw new Error(`${p.name}: banks ${p.bank}-${p.bank + n - 1} aren't in 1-31`);
    for (let i = 0; i < n; i++) {
      if (taken.has(p.bank + i)) throw new Error(`${p.name}: bank ${p.bank + i} is taken already`);
      taken.add(p.bank + i);
      banks[p.bank + i] = new Uint8Array(BANK).fill(ERASED);
      banks[p.bank + i].set(p.bytes.subarray(i * BANK, (i + 1) * BANK));
      map[p.bank + i] = `${p.name} (as it is)`;
    }
  }
  const chunks = [];
  let bank = 0;
  let off = BANK; // the next free byte: none yet
  const next = () => {
    do bank++; while (taken.has(bank));
    if (bank >= MAX_BANKS) throw new Error('the program doesn\'t fit in a 512K cartridge');
    taken.add(bank);
    banks[bank] = new Uint8Array(BANK).fill(ERASED);
    off = 0;
  };
  for (const p of parts.filter((q) => q.kind !== 'bank')) {
    const page = p.page ?? null;
    if (page !== null) {
      if (!EXTRA_PAGES.includes(page)) throw new Error(`${p.name}: RAM bank ${page} isn't one of the extra 64K's (4-7)`);
      if (p.load < 0x4000 || p.load + p.bytes.length > 0x8000) throw new Error(`${p.name}: an extra RAM bank shows at &4000-&7FFF, and ${hex(p.load)} + ${p.bytes.length} bytes isn't inside it`);
    }
    if (p.load < 0 || p.load + p.bytes.length > 0x10000) throw new Error(`${p.name}: ${hex(p.load)} + ${p.bytes.length} bytes goes past &FFFF`);
    let done = 0;
    while (done < p.bytes.length) {
      if (off === BANK) next();
      const n = Math.min(p.bytes.length - done, BANK - off);
      banks[bank].set(p.bytes.subarray(done, done + n), off);
      chunks.push({ bank, off, dest: p.load + done, len: n, page });
      map[bank] = map[bank] ? `${map[bank]}, ${p.name}` : p.name;
      done += n;
      off += n;
    }
  }
  return { banks, chunks, map };
}

// The loader's Z80 source (bank 0, org 0). opts: { chunks, exec, mode (0-2),
// sp, setupHw (CRTC, inks, PPI, PSG as the firmware leaves them), asic
// (unlocked for the program), ints (IM 1 with interrupts on; an EI/RET at
// &0038 unless the program puts its own there), handler38 (write that
// EI/RET), tramp (where the last step runs, see buildProgramCart) }.
export function bootLoaderSource({ chunks, exec, mode = 1, sp = 0xc000, setupHw = true, asic = false, ints = false, handler38 = false, tramp = 0x4000 }) {
  const L = [
    '; Cartridge Builder boot loader: bank 0, run from &0000 at reset.',
    '  org &0000',
    '  di',
    '  im 1',
    `  ld sp,${hex(sp & 0xffff)}`,
  ];
  if (setupHw) {
    L.push(
      '  ld bc,&F782 ; PPI: port A out, B in, C out',
      '  out (c),c',
      '  ld hl,psg ; the PSG quiet',
      'psg_next:',
      '  ld a,(hl)',
      '  inc hl',
      '  cp &FF',
      '  jr z,psg_done',
      '  ld bc,&F400',
      '  out (c),a',
      '  ld bc,&F6C0 ; select the register',
      '  out (c),c',
      '  ld bc,&F600',
      '  out (c),c',
      '  ld a,(hl)',
      '  inc hl',
      '  ld bc,&F400',
      '  out (c),a',
      '  ld bc,&F680 ; write it',
      '  out (c),c',
      '  ld bc,&F600',
      '  out (c),c',
      '  jr psg_next',
      'psg_done:',
      '  ld hl,crtc ; the CRTC as the firmware sets it',
      '  ld d,0',
      'crtc_next:',
      '  ld bc,&BC00',
      '  out (c),d',
      '  ld a,(hl)',
      '  inc hl',
      '  ld bc,&BD00',
      '  out (c),a',
      '  inc d',
      '  ld a,d',
      `  cp ${CRTC.length}`,
      '  jr nz,crtc_next',
      '  ld hl,inks ; the firmware\'s inks, border last',
      '  ld e,0',
      'ink_next:',
      '  ld bc,&7F00',
      '  out (c),e',
      '  ld a,(hl)',
      '  inc hl',
      '  out (c),a',
      '  inc e',
      '  ld a,e',
      '  cp 17',
      '  jr nz,ink_next',
    );
  }
  if (asic) {
    L.push(
      '  ld hl,unlock ; unlock the ASIC',
      '  ld bc,&BC00',
      `  ld d,${UNLOCK.length}`,
      'unlock_next:',
      '  ld a,(hl)',
      '  inc hl',
      '  out (c),a',
      '  dec d',
      '  jr nz,unlock_next',
    );
  }
  L.push('; the program: each copy reads a bank at &C000, writes the RAM under it');
  let config = null; // the RAM configuration in force (null: &C0, the base 64K)
  for (const c of chunks) {
    const want = c.page ?? null;
    if (want !== config) {
      L.push(`  ld bc,${hex(0x7fc0 | (want ?? 0))} ; ${want === null ? 'the base 64K' : `extra RAM bank ${want} at &4000`}`, '  out (c),c');
      config = want;
    }
    L.push(
      `  ld bc,${hex(0xdf80 | c.bank)} ; bank ${c.bank}`,
      '  out (c),c',
      `  ld hl,${hex(0xc000 + c.off)}`,
      `  ld de,${hex(c.dest)}`,
      `  ld bc,${hex(c.len)}`,
      '  ldir',
    );
  }
  if (config !== null) L.push('  ld bc,&7FC0 ; the base 64K again', '  out (c),c');
  if (handler38) L.push('  ld hl,&C9FB ; EI : RET at &0038', '  ld (&0038),hl');
  const trampBytes = trampoline(mode, ints, exec);
  L.push(
    `  ld hl,tramp ; the last step, into RAM at ${hex(tramp)}`,
    `  ld de,${hex(tramp)}`,
    `  ld bc,${trampBytes.length}`,
    '  ldir',
  );
  if (tramp >= 0xc000) L.push('  ld bc,&DF80 ; bank 0 at &C000 too: the same bytes there until the ROMs go', '  out (c),c');
  L.push(
    `  ld bc,${hex(0x7f8c | (mode & 3))} ; mode ${mode & 3}, both ROMs off (the OUT at ${hex(tramp)})`,
    `  jp ${hex(tramp)}`,
    'tramp:',
    `  defb ${[...trampBytes].map((v) => hex(v, 2)).join(',')}`,
  );
  if (setupHw) {
    L.push(
      'psg:',
      `  defb ${PSG.flat().map((v) => hex(v, 2)).join(',')},&FF`,
      'crtc:',
      `  defb ${CRTC.map((v) => hex(v, 2)).join(',')}`,
      'inks: ; &40 + hardware colour',
      `  defb ${FIRMWARE_INKS.map((fw) => hex(0x40 | FW_TO_HW[fw], 2)).join(',')}`,
    );
  }
  if (asic) L.push('unlock:', `  defb ${UNLOCK.map((v) => hex(v, 2)).join(',')}`);
  return `${L.join('\n')}\n`;
}

// OUT (C),C (the ROMs off), EI if wanted, JP exec.
function trampoline(mode, ints, exec) {
  return Uint8Array.of(0xed, 0x49, ...(ints ? [0xfb] : []), 0xc3, exec & 0xff, (exec >> 8) & 0xff);
}

// A program cartridge. opts: { parts, exec, mode, sp, setupHw, asic, ints,
// size (banks; the smallest that fits if not given) } and assemble (the
// core's assembler). Returns { banks (size of them), map, loaderLength,
// tramp, warnings } or throws.
//
// The last step: OUT (C),C turns the ROMs off, and the next instruction
// comes from RAM, so the OUT and the JP to the program run from a copy in
// RAM (the trampoline). Anywhere in &4000-&BFFF the program leaves free
// does; failing that, a gap under a ROM window works too, with bank 0
// holding the same bytes at the same offset (the ROM copy runs the OUT,
// the RAM copy the rest).
export function buildProgramCart(opts, assemble) {
  const { parts, exec, mode = 1, sp = 0xc000, setupHw = true, asic = false, ints = false } = opts;
  const ram = parts.filter((p) => p.kind !== 'bank');
  if (!ram.length) throw new Error('there\'s no program to copy into RAM: add a file');
  const { banks, chunks, map } = layoutParts(parts);
  const base = ram.filter((p) => (p.page ?? null) === null);
  const used = base.map((p) => [p.load, p.load + p.bytes.length]);
  const handler38 = ints && findGap(used, 0x38, 0x3a, 2) === 0x38;
  if (handler38) used.push([0x38, 0x3a]);
  const opts2 = { chunks, exec, mode, sp, setupHw, asic, ints, handler38 };
  const build = (tramp) => {
    const r = assemble(bootLoaderSource({ ...opts2, tramp }));
    if (!r.ok) throw new Error(`the boot loader didn't assemble: ${r.errors.map((e) => e.message || e).join('; ')}`);
    const seg = r.segments.find((s) => s.addr === 0) || r.segments[0];
    return seg.bytes;
  };
  const n = TRAMPOLINE_LEN(ints);
  // The loader at its longest (the bank 0 select included) says where bank
  // 0 is free for a trampoline under a ROM window.
  const longest = build(0xc000).length;
  if (longest > BANK) throw new Error('the boot loader is over 16K');
  let tramp = findGap(used, 0x4000, 0xc000, n);
  if (tramp < 0) {
    for (const [lo, hi] of [[0, 0x4000], [0xc000, 0x10000]]) {
      tramp = findGap([...used, [lo, lo + longest]], lo, hi, n);
      if (tramp >= 0) break;
    }
  }
  if (tramp < 0) throw new Error(`the program leaves no ${n} bytes of RAM free for the loader's last step`);
  const loader = build(tramp);
  banks[0] = new Uint8Array(BANK).fill(ERASED);
  banks[0].set(loader);
  if (tramp < 0x4000 || tramp >= 0xc000) banks[0].set(trampoline(mode, ints, exec), tramp & 0x3fff);
  const last = banks.reduce((n2, b, i) => (b ? i : n2), 0);
  const size = opts.size && opts.size > last ? opts.size : cartSize(last + 1);
  if (last >= size) throw new Error(`the program needs ${last + 1} banks: more than a ${size * 16}K cartridge`);
  const warnings = overlaps(parts).map(([a, b]) => `${a} and ${b} overlap in RAM: the later one wins`);
  if (exec < 0 || exec > 0xffff) throw new Error('the start address isn\'t &0000-&FFFF');
  if (ram.length > base.length) warnings.push('parts in the extra 64K need a 6128 Plus (the 464 Plus and GX4000 have 64K)');
  if (!base.some((p) => exec >= p.load && exec < p.load + p.bytes.length)) warnings.push(`the start address ${hex(exec)} isn't in any part copied to RAM`);
  return { banks: padBanks(banks, size), map: map.slice(0, size), loaderLength: loader.length, tramp, warnings };
}

// A file as it comes (from a disk or the host): { header: { type, load,
// exec, length } or null, data } -- the AMSDOS header (when its checksum
// holds) dropped.
export function readAmsdosFile(bytes) {
  if (bytes.length < 128) return { header: null, data: bytes };
  let sum = 0;
  for (let i = 0; i < 67; i++) sum += bytes[i];
  if (!sum || (sum & 0xffff) !== (bytes[67] | (bytes[68] << 8))) return { header: null, data: bytes };
  const length = bytes[64] | (bytes[65] << 8) | (bytes[66] << 16);
  return {
    header: { type: bytes[18], load: bytes[21] | (bytes[22] << 8), exec: bytes[26] | (bytes[27] << 8), length },
    data: bytes.slice(128, 128 + length),
  };
}
