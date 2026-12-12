// Tools > Cartridge Builder's disc cartridges: the user's own Plus system
// cartridge (OS, BASIC) with a disc in it. A .dsk's files and sectors, or
// loose files, go into the banks from 4 on; bank 3, where AMSDOS was, gets
// a "cartridge disc" ROM that answers the firmware's cassette/disc calls
// (CAS IN OPEN, CHAR, DIRECT, CATALOG...) and AMSDOS's BIOS READ SECTOR
// from those banks, and types an autorun command (RUN"DISC") once BASIC is
// up. Bank 0's OS is patched to start BASIC instead of the boot menu.
// Pure (no DOM, no core): the caller passes the assembler in.
//
// Found on the 6128 Plus system cartridge (CPC_PLUS.CPR): the cold boot at
// &05E5 does LD HL,&C072 : LD C,7 and starts ROM 7 there, which is bank 3
// (AMSDOS 0.7) and its menu at &CDD7 (F1: BASIC, F2 or 30 s: Burnin'
// Rubber, bank 4). LD HL,&C006 : LD C,0 starts BASIC as the 6128 does.
import { BANK, MAX_BANKS, cartSize, padBanks } from './cprdata.js';
import { amsdosFiles } from './dskdata.js';

const BOOT_PATTERN = [0x21, 0x72, 0xc0, 0x0e, 0x07]; // LD HL,&C072 : LD C,7
const BOOT_BASIC = [0x21, 0x06, 0xc0, 0x0e, 0x00]; // LD HL,&C006 : LD C,0
export const DATA_BANK = 4; // the first bank of disc data
export const RESERVE = 0x500; // the RAM the ROM takes below HIMEM: AMSDOS's, so HIMEM stays &A67B

const hex = (v, n = 4) => `&${v.toString(16).toUpperCase().padStart(n, '0')}`;
const bytesLine = (arr) => {
  const out = [];
  for (let i = 0; i < arr.length; i += 16) out.push(`  defb ${[...arr.slice(i, i + 16)].map((v) => hex(v & 0xff, 2)).join(',')}`);
  return out;
};

// { ok, why, patchAt } for a system cartridge's banks (parseCpr).
export function checkSystemCart(banks) {
  const os = banks[0];
  if (!os) return { ok: false, why: 'it has no bank 0 (the OS)' };
  let at = -1;
  for (let i = 0; i + BOOT_PATTERN.length <= 0x4000 && at < 0; i++) {
    if (BOOT_PATTERN.every((v, j) => os[i + j] === v)) at = i;
  }
  if (at < 0) return { ok: false, why: 'its OS isn\'t the Plus system cartridge\'s (no LD HL,&C072 : LD C,7 boot into the menu)' };
  const basic = banks[1];
  if (!basic || basic[0] !== 0x80) return { ok: false, why: 'bank 1 isn\'t BASIC (a foreground ROM)' };
  return { ok: true, patchAt: at, why: '' };
}

// An AMSDOS name -> { name (8), ext (3) }, upper case, padded.
export function splitName(full) {
  const up = String(full).toUpperCase().replace(/^[A-Z0-9]*:/, '');
  const [n, e = ''] = up.split('.');
  const clean = (s, len) => s.replace(/[^\x21-\x7e]/g, '').slice(0, len);
  return { name: clean(n, 8), ext: clean(e, 3) };
}

// --- the ROM ----------------------------------------------------------------

// Fixed RAM, in the area the firmware keeps for the disc ROM (&BE40-&BE7F,
// AMSDOS's): the copy routines, our ROM select, the bank to read, the
// workspace pointer.
const STUB = 0xbe40;
const STUB_END = 0xbe7b; // the copy routines end before ROMSEL
const ROMSEL = 0xbe7b;
const BANKSEL = 0xbe7c;
const WSPTR = 0xbe7d;

// Workspace (IY-relative, in the &500 bytes below HIMEM).
const W = {
  OPEN: 0, ASCII: 1, RET: 2, LAST: 3, NRUNS: 4, RUNP: 5, CBANK: 7, CADDR: 8, CLEFT: 10,
  AUTOP: 12, FILE: 15, HASDOT: 17, NAME: 18, HDR: 32, FAR: 96, SAVECAS: 147, SAVEKM: 186, WRAP: 198, END: 266,
};
const CAS_JUMPS = 13; // &BC77 CAS IN OPEN ... &BC9B CAS CATALOG
// EDIT (&BD5E, the 6128 firmware's line editor, which BASIC's Ready loop
// calls; it reads the keyboard inside the lower ROM, not through the KM
// jumpblock, so the autorun goes in here).
const KM_JUMPS = [0xbd5e]; // the entries the autorun patches (W.SAVEKM keeps them)
const ENTRY = 23; // a file table entry's size
const SECTOR_ENTRY = 7;

// The copy routines, run from RAM (they page the ROM's own bank out).
const STUB_SOURCE = `
  org ${hex(STUB)}
; copy BC bytes from HL in bank (BANKSEL) to DE, interrupts as they were
s_copy:
  ld a,i
  push af
  di
  ld a,(${hex(BANKSEL)})
  push bc
  ld b,&DF
  out (c),a
  pop bc
  ldir
  ld a,(${hex(ROMSEL)})
  ld b,&DF
  out (c),a
  pop af
  ret po
  ei
  ret
; A = the byte at HL in bank (BANKSEL); BC, DE, HL kept
s_byte:
  push bc
  ld a,i
  push af
  di
  ld a,(${hex(BANKSEL)})
  ld b,&DF
  out (c),a
  ld c,(hl)
  ld a,(${hex(ROMSEL)})
  out (c),a
  pop af
  ld a,c
  pop bc
  ret po
  ei
  ret
`;

// The RSX names after the ROM's own: [name, handler].
const COMMANDS = [
  ['CPM', 'r_none_msg'], ['DISC', 'r_disc'], ['DISC.IN', 'r_disc'], ['DISC.OUT', 'r_disc'],
  ['TAPE', 'r_tape'], ['TAPE.IN', 'r_tape'], ['TAPE.OUT', 'r_tape'],
  ['A', 'r_ok'], ['B', 'r_ok'], ['DRIVE', 'r_ok'], ['USER', 'r_ok'], ['DIR', 'r_dir'], ['ERA', 'r_ro'], ['REN', 'r_ro'],
  ['\x81', 'r_ok'], ['\x82', 'r_ok'], ['\x83', 'r_ok'], ['\x84', 'r_read'], ['\x85', 'r_wfail'], ['\x86', 'r_wfail'],
  ['\x87', 'r_ok'], ['\x88', 'r_status'], ['\x89', 'r_ok'],
];
const nameBytes = (s) => [...s].map((c, i, a) => c.charCodeAt(0) | (i === a.length - 1 ? 0x80 : 0));

// The ROM's source. stub: the assembled copy routines; files, sectors:
// the tables as source lines; autorun: the command's bytes.
export function discRomSource({ stub, sByte, files, sectors, autorun }) {
  const iy = (k) => `(iy+${W[k]})`;
  const wsAddr = (k) => [' push iy', ' pop hl', ` ld de,${W[k]}`, ' add hl,de'];
  const L = [
    '; Cartridge Builder: the cartridge disc ROM (ROM 7, in place of AMSDOS)',
    '  org &C000',
    '  defb 1,1,0,0 ; a background ROM, version 1.00',
    '  defw names',
    '  jp init',
    ...COMMANDS.map(([, h]) => `  jp ${h}`),
    'names:',
    ...bytesLine([...nameBytes('CART DISC'), ...COMMANDS.flatMap(([n]) => nameBytes(n)), 0]),
    '',
    '; --- init, from KL ROM WALK: DE lowest, HL highest free byte',
    'init:',
    '  push de',
    `  ld de,${hex(0x10000 - RESERVE)}`,
    '  add hl,de',
    '  push hl',
    '  inc hl',
    `  ld (${hex(WSPTR)}),hl`,
    '  push hl',
    '  pop iy',
    '  call &B912 ; KL CURR SELECTION: our ROM select',
    `  ld (${hex(ROMSEL)}),a`,
    '  push iy',
    '  pop hl',
    `  ld b,${W.HDR}`,
    '  xor a',
    'init_zero:',
    '  ld (hl),a',
    '  inc hl',
    '  djnz init_zero',
    '  ld hl,stub ; the copy routines into RAM',
    `  ld de,${hex(STUB)}`,
    `  ld bc,${stub.length}`,
    '  ldir',
    ...wsAddr('FAR'),
    '  ex de,hl ; the far address blocks: entry, our ROM',
    '  ld hl,entries',
    `  ld b,${CAS_JUMPS + KM_JUMPS.length}`,
    'init_far:',
    '  ld a,(hl)',
    '  ld (de),a',
    '  inc hl',
    '  inc de',
    '  ld a,(hl)',
    '  ld (de),a',
    '  inc hl',
    '  inc de',
    `  ld a,(${hex(ROMSEL)})`,
    '  ld (de),a',
    '  inc de',
    '  djnz init_far',
    '; the RAM wrappers the jumpblock jumps to: RST &18 far call, RET. (An',
    '; RST &18 in the jumpblock itself would return into the next entry.)',
    ...wsAddr('WRAP'),
    '  push hl',
    ...wsAddr('FAR'),
    '  ex de,hl',
    '  pop hl',
    `  ld b,${CAS_JUMPS + KM_JUMPS.length}`,
    'init_wrap:',
    '  ld (hl),&DF',
    '  inc hl',
    '  ld (hl),e',
    '  inc hl',
    '  ld (hl),d',
    '  inc hl',
    '  ld (hl),&C9',
    '  inc hl',
    '  inc de',
    '  inc de',
    '  inc de',
    '  djnz init_wrap',
    ...wsAddr('SAVECAS'),
    '  ex de,hl ; the cassette entries, for |TAPE',
    '  ld hl,&BC77',
    `  ld bc,${CAS_JUMPS * 3}`,
    '  ldir',
    ...wsAddr('SAVEKM'),
    '  ex de,hl',
    ...KM_JUMPS.flatMap((a) => [`  ld hl,${hex(a)}`, '  ld bc,3', '  ldir']),
    '  call patch_cas',
    '  ld hl,autorun',
    `  ld ${iy('AUTOP')},l`,
    `  ld (iy+${W.AUTOP + 1}),h`,
    '  ld a,(hl)',
    '  or a',
    '  jr z,init_done',
    ...wsAddr('WRAP'),
    `  ld de,${CAS_JUMPS * 4}`,
    '  add hl,de',
    '  ex de,hl ; the KM wrappers',
    ...KM_JUMPS.flatMap((a) => [`  ld hl,${hex(a)}`, '  call patch1']),
    'init_done:',
    '  pop hl',
    '  pop de',
    '  scf',
    '  ret',
    '',
    '; the 13 CAS entries -> JP to their wrappers',
    'patch_cas:',
    ...wsAddr('WRAP'),
    '  ex de,hl',
    '  ld hl,&BC77',
    `  ld b,${CAS_JUMPS}`,
    'patch_next:',
    '  call patch1',
    '  djnz patch_next',
    '  ret',
    '; (HL) = JP DE; DE to the next wrapper',
    'patch1:',
    '  ld (hl),&C3',
    '  inc hl',
    '  ld (hl),e',
    '  inc hl',
    '  ld (hl),d',
    '  inc hl',
    '  inc de',
    '  inc de',
    '  inc de',
    '  inc de',
    '  ret',
    'entries:',
    '  defw cas_in_open,cas_in_close,cas_in_abandon,cas_in_char,cas_in_direct,cas_return,cas_test_eof',
    '  defw cas_out_open,cas_ok,cas_ok,cas_out_fail,cas_out_fail,cas_catalog',
    '  defw edit_feed',
    '',
    '; --- the autorun: the first EDIT (BASIC at Ready) gets the command as the',
    '; line typed, shown on screen; then EDIT is put back.',
    'edit_feed:',
    '  push bc',
    '  push de',
    '  push hl',
    '  push iy',
    `  ld iy,(${hex(WSPTR)})`,
    '  ex de,hl ; DE = the line buffer',
    '  ld hl,autorun',
    'edit_copy:',
    '  ld a,(hl)',
    '  cp 13',
    '  jr z,edit_end',
    '  ld (de),a',
    '  call &BB5A',
    '  inc hl',
    '  inc de',
    '  jr edit_copy',
    'edit_end:',
    '  xor a',
    '  ld (de),a',
    '  ld hl,msg_nl',
    '  call print',
    ...wsAddr('SAVEKM'),
    `  ld de,${hex(KM_JUMPS[0])}`,
    '  ld bc,3',
    '  ldir',
    '  pop iy',
    '  pop hl',
    '  pop de',
    '  pop bc',
    '  ld a,13 ; Return',
    '  scf',
    '  ret',
    '',
    '; --- the CAS entries (IX, IY kept; AF, BC, DE, HL as the firmware says)',
    'cas_in_open:',
    '  call enter',
    '  jp do_open',
    'cas_in_direct:',
    '  call enter',
    '  jp do_direct',
    'cas_in_char:',
    '  call enter_all',
    '  jp do_char',
    'cas_test_eof:',
    '  call enter_all',
    '  jp do_test_eof',
    'cas_return:',
    '  call enter_all',
    `  ld ${iy('RET')},1`,
    '  jp ret_ok',
    'cas_in_close:',
    'cas_in_abandon:',
    '  call enter_all',
    `  ld ${iy('OPEN')},0`,
    'cas_ok:',
    '; Success as the firmware wants it: carry true, zero false, A kept.',
    'ret_ok:',
    '  push bc',
    '  ld c,a',
    '  ld a,1',
    '  or a',
    '  ld a,c',
    '  pop bc',
    '  scf',
    '  ret',
    'cas_out_open:',
    'cas_out_fail:',
    '  push hl',
    '  ld hl,msg_ro',
    '  call print',
    '  pop hl',
    '  ld a,&0E',
    '  or a',
    '  ret',
    'cas_catalog:',
    '  call enter_all',
    '  jp do_catalog',
    '',
    '; Saves IX and IY, loads IY, runs the rest of the caller, restores them.',
    'enter:',
    '  ex (sp),hl ; HL = the rest of the routine',
    '  push ix',
    '  push iy',
    '  push hl',
    `  ld hl,enter_back`,
    '  ex (sp),hl',
    '  push hl',
    '  ld hl,8',
    '  add hl,sp',
    '  ld a,(hl) ; the caller\'s HL, from under our pushes',
    '  inc hl',
    '  ld h,(hl)',
    '  ld l,a',
    `  ld iy,(${hex(WSPTR)})`,
    '  ret ; into the routine, returning to enter_back',
    'enter_back:',
    '  pop iy',
    '  pop ix',
    '  inc sp ; drop the caller\'s HL',
    '  inc sp',
    '  ret',
    '; The same, also keeping BC, DE and HL.',
    'enter_all:',
    '  ex (sp),hl',
    '  push de',
    '  push bc',
    '  push ix',
    '  push iy',
    '  push hl',
    '  ld hl,all_back',
    '  ex (sp),hl',
    '  push hl',
    '  ld hl,12',
    '  add hl,sp',
    '  ld a,(hl)',
    '  inc hl',
    '  ld h,(hl)',
    '  ld l,a',
    `  ld iy,(${hex(WSPTR)})`,
    '  ret',
    'all_back:',
    '  pop iy',
    '  pop ix',
    '  pop bc',
    '  pop de',
    '  pop hl',
    '  ret',
    '',
    '; CAS IN OPEN: B = name length, HL = name',
    'do_open:',
    `  ld a,${iy('OPEN')}`,
    '  or a',
    '  jr z,open_ok',
    '  ld a,&0E ; already open',
    '  or a',
    '  ret',
    'open_ok:',
    '  call parse_name',
    '  call find',
    '  jr c,open_found',
    `  ld a,${iy('HASDOT')}`,
    '  or a',
    '  jr nz,open_missing',
    `  ld (iy+${W.NAME + 8}),"B"`,
    `  ld (iy+${W.NAME + 9}),"A"`,
    `  ld (iy+${W.NAME + 10}),"S"`,
    '  call find',
    '  jr c,open_found',
    `  ld (iy+${W.NAME + 9}),"I"`,
    `  ld (iy+${W.NAME + 10}),"N"`,
    '  call find',
    '  jr c,open_found',
    `  ld (iy+${W.NAME + 8})," "`,
    `  ld (iy+${W.NAME + 9})," "`,
    `  ld (iy+${W.NAME + 10})," "`,
    'open_missing:',
    ...wsAddr('NAME'),
    '  ld b,8',
    '  call print_n',
    '  ld a,"."',
    '  call &BB5A',
    '  ld b,3',
    '  call print_n',
    '  ld hl,msg_nf',
    '  call print',
    '  ld a,&92 ; not found, already reported',
    '  or a',
    '  ret',
    'open_found: ; IX = the file\'s entry',
    '  push ix',
    '  pop hl',
    `  ld ${iy('FILE')},l`,
    `  ld (iy+${W.FILE + 1}),h`,
    `  ld ${iy('OPEN')},1`,
    `  ld ${iy('RET')},0`,
    '  ld a,(ix+18)',
    '  and 2',
    `  ld ${iy('ASCII')},a`,
    '  call first_run',
    ...wsAddr('HDR'),
    '  push hl ; the header, in the cassette layout',
    '  ld b,64',
    '  xor a',
    'hdr_zero:',
    '  ld (hl),a',
    '  inc hl',
    '  djnz hdr_zero',
    '  pop hl',
    '  push hl',
    '  inc hl ; byte 0: user 0',
    '  push ix',
    '  pop de',
    '  ex de,hl',
    '  ld bc,11',
    '  ldir ; bytes 1-11: name and extension',
    '  pop hl',
    '  push hl',
    '  ld de,18',
    '  add hl,de',
    '  ld a,(ix+11)',
    '  ld (hl),a ; 18: type',
    '  inc hl',
    '  ld a,(ix+16)',
    '  ld (hl),a ; 19-20: length',
    '  inc hl',
    '  ld a,(ix+17)',
    '  ld (hl),a',
    '  inc hl',
    '  ld a,(ix+12)',
    '  ld (hl),a ; 21-22: load',
    '  inc hl',
    '  ld a,(ix+13)',
    '  ld (hl),a',
    '  inc hl',
    '  ld (hl),&FF ; 23: first block',
    '  inc hl',
    '  ld a,(ix+16)',
    '  ld (hl),a ; 24-25: logical length',
    '  inc hl',
    '  ld a,(ix+17)',
    '  ld (hl),a',
    '  inc hl',
    '  ld a,(ix+14)',
    '  ld (hl),a ; 26-27: exec',
    '  inc hl',
    '  ld a,(ix+15)',
    '  ld (hl),a',
    '  pop hl ; HL = header',
    '  ld e,(ix+12)',
    '  ld d,(ix+13) ; DE = load',
    '  ld c,(ix+16)',
    '  ld b,(ix+17) ; BC = length',
    '  ld a,1',
    '  or a ; NZ',
    '  ld a,(ix+11) ; A = type',
    '  scf',
    '  ret',
    '',
    '; CAS IN DIRECT: HL = where; out: HL = exec',
    'do_direct:',
    `  ld a,${iy('OPEN')}`,
    '  or a',
    '  jr nz,direct_ok',
    '  ld a,&0E',
    '  or a',
    '  ret',
    'direct_ok:',
    '  ex de,hl',
    `  ld l,${iy('FILE')}`,
    `  ld h,(iy+${W.FILE + 1})`,
    '  push hl',
    '  pop ix',
    '  ld b,(ix+19)',
    '  ld l,(ix+20)',
    '  ld h,(ix+21)',
    '  ld a,b',
    '  or a',
    '  jr z,direct_done',
    'direct_run:',
    '  push bc',
    '  ld a,(hl)',
    `  ld (${hex(BANKSEL)}),a`,
    '  inc hl',
    '  ld c,(hl)',
    '  inc hl',
    '  ld b,(hl)',
    '  inc hl',
    '  push bc',
    '  ld c,(hl)',
    '  inc hl',
    '  ld b,(hl)',
    '  inc hl',
    '  ex (sp),hl ; HL = source, the run pointer kept',
    `  call ${hex(STUB)} ; s_copy`,
    '  pop hl',
    '  pop bc',
    '  djnz direct_run',
    'direct_done:',
    '  ld l,(ix+14)',
    '  ld h,(ix+15)',
    '  ld a,1',
    '  or a',
    '  scf',
    '  ret',
    '',
    '; CAS IN CHAR: A = the next character; NC NZ at the end',
    'do_char:',
    `  ld a,${iy('OPEN')}`,
    '  or a',
    '  jr nz,char_ok',
    '  ld a,&0E',
    '  or a',
    '  ret',
    'char_ok:',
    `  ld a,${iy('RET')}`,
    '  or a',
    '  jr z,char_read',
    `  ld ${iy('RET')},0`,
    `  ld a,${iy('LAST')}`,
    '  jp ret_ok',
    'char_read:',
    '  call peek',
    '  ret nc',
    `  ld ${iy('LAST')},a`,
    '  push af',
    `  ld l,${iy('CADDR')}`,
    `  ld h,(iy+${W.CADDR + 1})`,
    '  inc hl',
    `  ld ${iy('CADDR')},l`,
    `  ld (iy+${W.CADDR + 1}),h`,
    `  ld l,${iy('CLEFT')}`,
    `  ld h,(iy+${W.CLEFT + 1})`,
    '  dec hl',
    `  ld ${iy('CLEFT')},l`,
    `  ld (iy+${W.CLEFT + 1}),h`,
    '  pop af',
    '  jp ret_ok',
    'do_test_eof:',
    `  ld a,${iy('RET')}`,
    '  or a',
    '  jp nz,ret_ok',
    '  call peek',
    '  ret nc',
    '  jp ret_ok',
    '; The next byte, not taken (C), or the end (NC NZ, A = &1A).',
    'peek:',
    `  ld a,${iy('CLEFT')}`,
    `  or (iy+${W.CLEFT + 1})`,
    '  jr nz,peek_byte',
    `  ld a,${iy('NRUNS')}`,
    '  or a',
    '  jr z,peek_end',
    `  dec ${iy('NRUNS')}`,
    `  ld l,${iy('RUNP')}`,
    `  ld h,(iy+${W.RUNP + 1})`,
    '  call load_run',
    '  jr peek',
    'peek_byte:',
    `  ld a,${iy('CBANK')}`,
    `  ld (${hex(BANKSEL)}),a`,
    `  ld l,${iy('CADDR')}`,
    `  ld h,(iy+${W.CADDR + 1})`,
    `  call ${hex(sByte)} ; s_byte`,
    '  ld c,a',
    `  ld a,${iy('ASCII')}`,
    '  or a',
    '  ld a,c',
    '  scf',
    '  ret z',
    '  cp &1A ; the end of an ASCII file',
    '  scf',
    '  ret nz',
    'peek_end:',
    '  ld a,&1A',
    '  or a',
    '  ret',
    '; IX = entry: the first run',
    'first_run:',
    '  ld a,(ix+19)',
    `  ld ${iy('NRUNS')},a`,
    '  ld l,(ix+20)',
    '  ld h,(ix+21)',
    '  or a',
    '  jr nz,first_some',
    `  ld ${iy('CLEFT')},0`,
    `  ld (iy+${W.CLEFT + 1}),0`,
    '  ret',
    'first_some:',
    `  dec ${iy('NRUNS')}`,
    '; HL = a run (bank select, address, length): the current one',
    'load_run:',
    '  ld a,(hl)',
    `  ld ${iy('CBANK')},a`,
    '  inc hl',
    '  ld a,(hl)',
    `  ld ${iy('CADDR')},a`,
    '  inc hl',
    '  ld a,(hl)',
    `  ld (iy+${W.CADDR + 1}),a`,
    '  inc hl',
    '  ld a,(hl)',
    `  ld ${iy('CLEFT')},a`,
    '  inc hl',
    '  ld a,(hl)',
    `  ld (iy+${W.CLEFT + 1}),a`,
    '  inc hl',
    `  ld ${iy('RUNP')},l`,
    `  ld (iy+${W.RUNP + 1}),h`,
    '  ret',
    '',
    '; B = length, HL = name -> NAME (8 + 3, padded), HASDOT',
    'parse_name:',
    '  push hl',
    '  push bc',
    ...wsAddr('NAME'),
    '  ld b,11',
    'name_blank:',
    '  ld (hl)," "',
    '  inc hl',
    '  djnz name_blank',
    `  ld ${iy('HASDOT')},0`,
    '  pop bc',
    '  pop hl',
    '  push hl',
    '  push bc',
    'name_colon: ; a drive or user prefix: skip up to the colon',
    '  ld a,b',
    '  or a',
    '  jr z,name_nocolon',
    '  ld a,(hl)',
    '  inc hl',
    '  dec b',
    '  cp ":"',
    '  jr nz,name_colon',
    '  pop de',
    '  pop de',
    '  jr name_go',
    'name_nocolon:',
    '  pop bc',
    '  pop hl',
    'name_go:',
    '  push hl',
    ...wsAddr('NAME'),
    '  ex de,hl',
    '  pop hl',
    '  ld c,8',
    'name_char:',
    '  ld a,b',
    '  or a',
    '  ret z',
    '  ld a,(hl)',
    '  inc hl',
    '  dec b',
    '  cp " "',
    '  jr z,name_char',
    '  cp "."',
    '  jr z,name_dot',
    '  call upper',
    '  inc c',
    '  dec c',
    '  jr z,name_char',
    '  ld (de),a',
    '  inc de',
    '  dec c',
    '  jr name_char',
    'name_dot:',
    `  ld ${iy('HASDOT')},1`,
    '  push hl',
    `  push iy`,
    '  pop hl',
    `  ld de,${W.NAME + 8}`,
    '  add hl,de',
    '  ex de,hl',
    '  pop hl',
    '  ld c,3',
    'name_ext:',
    '  ld a,b',
    '  or a',
    '  ret z',
    '  ld a,(hl)',
    '  inc hl',
    '  dec b',
    '  cp " "',
    '  jr z,name_ext',
    '  call upper',
    '  inc c',
    '  dec c',
    '  jr z,name_ext',
    '  ld (de),a',
    '  inc de',
    '  dec c',
    '  jr name_ext',
    'upper:',
    '  cp "a"',
    '  ret c',
    '  cp "z"+1',
    '  ret nc',
    '  sub &20',
    '  ret',
    '',
    '; NAME in the file table: C and IX = the entry, else NC',
    'find:',
    '  ld ix,files+1',
    '  ld a,(files)',
    '  or a',
    '  ret z',
    '  ld b,a',
    'find_next:',
    '  push bc',
    ...wsAddr('NAME'),
    '  push ix',
    '  pop de',
    '  ld b,11',
    'find_cmp:',
    '  ld a,(de)',
    '  cp (hl)',
    '  jr nz,find_skip',
    '  inc hl',
    '  inc de',
    '  djnz find_cmp',
    '  pop bc',
    '  scf',
    '  ret',
    'find_skip:',
    '  pop bc',
    `  ld de,${ENTRY}`,
    '  add ix,de',
    '  djnz find_next',
    '  or a',
    '  ret',
    '',
    '; CAS CATALOG and |DIR: the files and their sizes',
    'do_catalog:',
    '  ld ix,files+1',
    '  ld a,(files)',
    '  or a',
    '  jr z,cat_end',
    '  ld b,a',
    'cat_next:',
    '  push bc',
    '  push ix',
    '  pop hl',
    '  ld b,8',
    '  call print_n',
    '  ld a,"."',
    '  call &BB5A',
    '  ld b,3',
    '  call print_n',
    '  ld a,(ix+22)',
    '  call print_dec',
    '  ld a,"K"',
    '  call &BB5A',
    '  ld hl,msg_nl',
    '  call print',
    `  ld de,${ENTRY}`,
    '  add ix,de',
    '  pop bc',
    '  djnz cat_next',
    'cat_end:',
    '  ld hl,msg_cat',
    '  call print',
    '  jp ret_ok',
    '; A (0-255), 3 wide',
    'print_dec:',
    '  ld e,0',
    '  ld b,100',
    '  call print_digit',
    '  ld b,10',
    '  call print_digit',
    '  add a,"0"',
    '  jp &BB5A',
    'print_digit:',
    '  ld c,&FF',
    'digit_loop:',
    '  inc c',
    '  sub b',
    '  jr nc,digit_loop',
    '  add a,b',
    '  push af',
    '  ld a,c',
    '  or e',
    '  jr z,digit_blank',
    '  ld e,1',
    '  ld a,c',
    '  add a,"0"',
    '  call &BB5A',
    '  pop af',
    '  ret',
    'digit_blank:',
    '  ld a," "',
    '  call &BB5A',
    '  pop af',
    '  ret',
    '; B characters from HL',
    'print_n:',
    '  ld a,(hl)',
    '  call &BB5A',
    '  inc hl',
    '  djnz print_n',
    '  ret',
    '; a 0-ended string at HL',
    'print:',
    '  ld a,(hl)',
    '  or a',
    '  ret z',
    '  call &BB5A',
    '  inc hl',
    '  jr print',
    '',
    '; --- the RSX commands',
    'r_ok:',
    '  scf',
    '  ret',
    'r_status:',
    '  ld a,&60 ; ready, write-protected',
    '  scf',
    '  ret',
    'r_wfail:',
    '  ld a,&02 ; not writable',
    '  or a',
    '  ret',
    'r_none_msg:',
    'r_ro:',
    '  ld hl,msg_ro',
    '  jp print',
    'r_disc:',
    '  push iy',
    `  ld iy,(${hex(WSPTR)})`,
    '  call patch_cas',
    '  pop iy',
    '  ret',
    'r_tape:',
    '  push iy',
    `  ld iy,(${hex(WSPTR)})`,
    ...wsAddr('SAVECAS'),
    '  ld de,&BC77',
    `  ld bc,${CAS_JUMPS * 3}`,
    '  ldir',
    '  pop iy',
    '  ret',
    'r_dir:',
    '  push iy',
    `  ld iy,(${hex(WSPTR)})`,
    '  call do_catalog',
    '  pop iy',
    '  ret',
    '; BIOS READ SECTOR: HL = buffer, E = drive, D = track, C = sector ID',
    'r_read:',
    '  push hl',
    '  ld e,c',
    '  ld ix,sectors+2',
    '  ld bc,(sectors)',
    'read_next:',
    '  ld a,b',
    '  or c',
    '  jr z,read_missing',
    '  ld a,(ix+0)',
    '  cp d',
    '  jr nz,read_skip',
    '  ld a,(ix+1)',
    '  cp e',
    '  jr z,read_found',
    'read_skip:',
    '  push de',
    `  ld de,${SECTOR_ENTRY}`,
    '  add ix,de',
    '  pop de',
    '  dec bc',
    '  jr read_next',
    'read_missing:',
    '  pop hl',
    '  ld a,&04 ; no data',
    '  or a',
    '  ret',
    'read_found:',
    '  pop de',
    '  push de',
    '  ld a,(ix+2)',
    `  ld (${hex(BANKSEL)}),a`,
    '  ld l,(ix+3)',
    '  ld h,(ix+4)',
    '  ld c,(ix+5)',
    '  ld b,(ix+6)',
    `  call ${hex(STUB)} ; s_copy`,
    '  pop hl',
    '  xor a',
    '  scf',
    '  ret',
    '',
    'msg_nf:',
    '  defb " not found",13,10,0',
    'msg_ro:',
    '  defb "Read-only cartridge disc",13,10,0',
    'msg_cat:',
    '  defb "Cartridge disc (read-only)",13,10',
    'msg_nl:',
    '  defb 13,10,0',
    'stub:',
    ...bytesLine(stub),
    'autorun:',
    ...bytesLine([...autorun, 0]),
    ...files,
    ...sectors,
  ];
  return `${L.join('\n')}\n`;
}

// --- building ---------------------------------------------------------------

// Places data in the banks from DATA_BANK on.
class Store {
  constructor() { this.banks = []; this.bank = DATA_BANK; this.off = 0; }
  _cur() {
    if (this.bank >= MAX_BANKS) throw new Error('the disc doesn\'t fit: a cartridge is 512K, 448K of it for the disc');
    if (!this.banks[this.bank]) this.banks[this.bank] = new Uint8Array(BANK).fill(0xff);
    return this.banks[this.bank];
  }
  // Somewhere for n bytes in one bank (n <= 16K).
  place(bytes) {
    if (this.off + bytes.length > BANK) { this.bank++; this.off = 0; }
    const b = this._cur();
    b.set(bytes, this.off);
    const at = { bank: this.bank, off: this.off };
    this.off += bytes.length;
    return at;
  }
  // Bytes across banks: the runs that hold them.
  stream(bytes) {
    const runs = [];
    let done = 0;
    while (done < bytes.length) {
      if (this.off === BANK) { this.bank++; this.off = 0; }
      const n = Math.min(bytes.length - done, BANK - this.off);
      const at = this.place(bytes.subarray(done, done + n));
      runs.push({ bank: at.bank, off: at.off, len: n });
      done += n;
    }
    return runs;
  }
}

// Byte range [start, start+len) of a list of runs.
function sliceRuns(runs, start, len) {
  const out = [];
  let pos = 0;
  for (const r of runs) {
    const a = Math.max(start, pos);
    const b = Math.min(start + len, pos + r.len);
    if (b > a) {
      const piece = { bank: r.bank, off: r.off + (a - pos), len: b - a };
      const last = out[out.length - 1];
      if (last && last.bank === piece.bank && last.off + last.len === piece.off) last.len += piece.len;
      else out.push(piece);
    }
    pos += r.len;
  }
  return out;
}

// A disc cartridge. opts: { system (the system cartridge's banks), disk
// (parseDsk's, or null), files ([{ name ('NAME.EXT'), type, load, exec,
// data, ascii }], added to or over the disk's), autorun (a command,
// '' for none), size } and assemble. Returns { banks, map, files (the
// catalog), warnings } or throws.
export function buildDiscCart(opts, assemble) {
  const { system, disk = null, files: loose = [], autorun = '', size } = opts;
  const check = checkSystemCart(system);
  if (!check.ok) throw new Error(`that system cartridge won't do: ${check.why}`);
  const warnings = [...(disk?.warnings || [])];
  const store = new Store();
  const sectorTable = [];
  const located = new Map(); // "track:R" -> its stored bytes' run
  const blanks = new Map(); // "value:size" -> where a sector of just that byte is
  if (disk) {
    for (const t of disk.tracks) {
      if (!t) continue;
      const ids = t.sectors.map((s) => s.R);
      const unique = new Set(ids).size === ids.length;
      const order = unique ? [...t.sectors].sort((a, b) => a.R - b.R) : t.sectors;
      for (const s of order) {
        if (!s.data.length) continue;
        const data = s.data.subarray(0, Math.min(s.data.length, BANK));
        // A sector of one byte value (a blank one: &E5) is stored once.
        const uniform = data.every((v) => v === data[0]) ? `${data[0]}:${data.length}` : null;
        const at = (uniform && blanks.get(uniform)) || store.place(data);
        if (uniform) blanks.set(uniform, at);
        sectorTable.push({ track: t.track, R: s.R, ...at, size: data.length });
        const key = `${t.track}:${s.R}`;
        if (!located.has(key)) located.set(key, { bank: at.bank, off: at.off, len: data.length });
      }
    }
  }
  const catalog = new Map(); // "NAME.EXT" -> entry
  if (disk) {
    const listing = amsdosFiles(disk);
    if (!listing) warnings.push('the disc isn\'t an AMSDOS format: only its sectors go in (for BIOS READ SECTOR)');
    for (const f of listing?.files || []) {
      if (f.user !== 0) { warnings.push(`${f.name}.${f.ext} is in user ${f.user}: left out`); continue; }
      const runs = [];
      let missing = false;
      for (const s of f.sectors) {
        const r = located.get(`${s.track}:${s.R}`);
        if (!r) { missing = true; break; }
        const last = runs[runs.length - 1];
        const piece = { ...r, len: Math.min(r.len, 512) };
        if (last && last.bank === piece.bank && last.off + last.len === piece.off) last.len += piece.len;
        else runs.push(piece);
      }
      if (missing) { warnings.push(`${f.name}.${f.ext}: a sector is missing from the image, left out`); continue; }
      const h = f.header;
      const length = h ? Math.min(h.length, f.size - 128) : f.size;
      catalog.set(`${f.name}.${f.ext}`, {
        name: f.name, ext: f.ext, type: h ? h.type : 0x16, load: h ? h.load : 0, exec: h ? h.exec : 0,
        length, ascii: !h, runs: sliceRuns(runs, h ? 128 : 0, length), sizeK: Math.ceil(f.size / 1024),
      });
    }
  }
  for (const f of loose) {
    const { name, ext } = splitName(f.name);
    if (!name) throw new Error(`"${f.name}" isn't a file name`);
    const key = `${name}.${ext}`;
    if (catalog.has(key)) warnings.push(`${key}: the added file replaces the disc's`);
    catalog.set(key, {
      name, ext, type: f.ascii ? 0x16 : (f.type ?? 2), load: f.load ?? 0, exec: f.exec ?? f.load ?? 0,
      length: f.data.length, ascii: !!f.ascii, runs: store.stream(f.data), sizeK: Math.ceil(f.data.length / 1024),
    });
  }
  const entries = [...catalog.values()];
  if (entries.length > 255) throw new Error('more than 255 files');
  for (const e of entries) if (e.runs.length > 255) throw new Error(`${e.name}.${e.ext} is in more than 255 pieces`);
  if (!entries.length && !sectorTable.length) throw new Error('the disc is empty: add a .dsk or files');

  // The tables, as source.
  const pad = (s, n) => [...s.padEnd(n, ' ')].map((c) => c.charCodeAt(0));
  const w = (v) => [v & 0xff, (v >> 8) & 0xff];
  const fileLines = ['files:', `  defb ${entries.length}`];
  entries.forEach((e, i) => {
    fileLines.push(`; ${`${e.name}.${e.ext}`.replace(/[^A-Za-z0-9._-]/g, '?')}`,
      ...bytesLine([...pad(e.name, 8), ...pad(e.ext, 3), e.type, ...w(e.load), ...w(e.exec), ...w(Math.min(e.length, 0xffff)), e.ascii ? 2 : 1, e.runs.length]),
      `  defw runs_${i}`, `  defb ${Math.min(255, e.sizeK)}`);
  });
  entries.forEach((e, i) => {
    fileLines.push(`runs_${i}:`, ...bytesLine(e.runs.flatMap((r) => [0x80 | r.bank, ...w(0xc000 + r.off), ...w(r.len)])));
  });
  const sectorLines = ['sectors:', `  defw ${sectorTable.length}`,
    ...bytesLine(sectorTable.flatMap((s) => [s.track, s.R, 0x80 | s.bank, ...w(0xc000 + s.off), ...w(s.size)]))];

  const stubAsm = assemble(STUB_SOURCE);
  if (!stubAsm.ok) throw new Error(`the copy routines didn't assemble: ${stubAsm.errors.map((e) => e.message || e).join('; ')}`);
  const stub = stubAsm.segments[0].bytes;
  if (STUB + stub.length > STUB_END) throw new Error('the copy routines overrun their RAM');
  const auto = autorun ? [...autorun].map((c) => c.charCodeAt(0) & 0xff).filter((c) => c >= 0x20).concat([13]) : [];
  const rom = assemble(discRomSource({ stub, sByte: stubAsm.symbols.S_BYTE, files: fileLines, sectors: sectorLines, autorun: auto }));
  if (!rom.ok) throw new Error(`the cartridge disc ROM didn't assemble: ${rom.errors.slice(0, 3).map((e) => e.message || e).join('; ')}`);
  const romBytes = rom.segments[0].bytes;
  if (romBytes.length > BANK) throw new Error(`the disc's tables don't fit in bank 3 (${romBytes.length} bytes with the ROM's code): too many files or sectors`);

  const banks = new Array(MAX_BANKS).fill(null);
  banks[0] = system[0].slice(0, BANK);
  banks[0].set(BOOT_BASIC, check.patchAt);
  banks[1] = system[1];
  banks[2] = system[2] || null;
  banks[3] = new Uint8Array(BANK).fill(0xff);
  banks[3].set(romBytes);
  store.banks.forEach((b, i) => { if (b) banks[i] = b; });
  const last = banks.reduce((n, b, i) => (b ? i : n), 0);
  const chip = size && size > last ? size : cartSize(last + 1);
  if (last >= chip) throw new Error(`the disc needs ${last + 1} banks: more than a ${chip * 16}K cartridge`);
  const map = Array.from({ length: chip }, (_, i) => (i === 0 ? 'OS (starts BASIC, no menu)' : i === 1 ? 'BASIC' : i === 2 ? 'system cartridge bank 2'
    : i === 3 ? `cartridge disc ROM: ${entries.length} file${entries.length === 1 ? '' : 's'}, ${sectorTable.length} sectors` : banks[i] ? 'disc data' : null));
  return {
    banks: padBanks(banks, chip), map, warnings, romLength: romBytes.length, symbols: rom.symbols,
    files: entries.map((e) => ({ name: e.name, ext: e.ext, type: e.type, load: e.load, exec: e.exec, length: e.length, ascii: e.ascii })),
  };
}
