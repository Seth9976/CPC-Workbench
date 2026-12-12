// Tools > Cartridge Builder: a .cpr for the 464 Plus, 6128 Plus and GX4000.
// Program: files (from the host, a disk in the drive, or the Assembler)
// copied into RAM at boot by a loader in bank 0, which sets the hardware up
// as the firmware would and jumps to the start address; a file can also go
// into a bank as it is, for the program to page in, and a file can go into
// the 6128 Plus's extra 64K. Disc: the Plus system cartridge's firmware and
// BASIC with a disc in it (a .dsk, and/or loose files) served by a
// cartridge disc ROM in place of AMSDOS, and a command typed at boot
// (RUN"DISC"). ROM image: code written to run from the cartridge (a
// .bin/.rom, bank 0 first), or a .cpr opened to look at, change or take
// banks out of.
//
// Out: Run (the cartridge in, not kept in this browser, from reset; Put
// back brings the kept one back) or Download .cpr. The data side is
// js/shared/cprdata.js, cartdisc.js and dskdata.js.
import { FloatingWindow, el, downloadBytes, storage } from './floatingwindow.js';
import { assemble, flattenSegments } from '../emu/emu.js';
import { assembleWithFiles } from './asmfiles.js';
import { parseRomHeader } from '../shared/romheader.js';
import * as cd from '../shared/cprdata.js';
import { buildDiscCart, checkSystemCart, splitName } from '../shared/cartdisc.js';
import { parseDsk, amsdosFiles } from '../shared/dskdata.js';
import { autorunCommand } from '../shared/autorun.js';

const SETTINGS_KEY = 'cpcemu.cartbuilder.settings';
const DEFAULTS = { type: 'program', size: 0, mode: 1, sp: 0xc000, setupHw: true, asic: false, ints: false };
const ASIC_MODELS = [['cpc6128plus', '6128 Plus'], ['cpc464plus', '464 Plus'], ['gx4000', 'GX4000']];

const hex = (v, n = 4) => `&${v.toString(16).toUpperCase().padStart(n, '0')}`;
// "&4000", "#4000", "$4000", "0x4000" or "4000": hex. null if it isn't.
function parseHex(text, max = 0xffff) {
  const t = String(text).trim().replace(/^(&|#|\$|0x)/i, '');
  if (!/^[0-9a-f]{1,6}$/i.test(t)) return null;
  const v = parseInt(t, 16);
  return v <= max ? v : null;
}
const sizeLabel = (n) => `${n * 16}K`;
const baseName = (name) => String(name || 'cart').replace(/\.[^.]*$/, '').replace(/[^A-Za-z0-9_\-]/g, '').slice(0, 24) || 'cart';

export class CartWindow extends FloatingWindow {
  // host: { getMachine(), releaseKeys(), assemblerSource() -> { name, text }
  //   or null, runCartridge(bytes, modelId), restoreCartridge(),
  //   systemCartridges() -> [{ bytes, source }] (kept in this browser, the
  //   server's) }
  constructor(host) {
    super(host, { title: 'Cartridge Builder', storageKey: 'cpcemu.cartbuilder', width: 760, height: 560, minWidth: 340, minHeight: 380, className: 'cb-window' });
    this.settings = { ...DEFAULTS, ...(storage.get(SETTINGS_KEY) || {}) };
    this.parts = []; // { kind: 'ram' | 'bank', name, load, bank, bytes, exec }
    this.exec = null; // the start address; null: the first part's
    this.romBanks = []; // ROM image: Uint8Array or null per bank
    this.romName = '';
    this.built = null; // the last build: { banks, map, warnings } or { error }
    // Disc: the system cartridge ({ banks, name } or null; looked up on first
    // use), the disc (parseDsk's, or null), loose files, the autorun (null:
    // worked out from the files).
    this.system = null;
    this.systemNote = '';
    this.disk = null;
    this.diskName = '';
    this.discFiles = []; // { name: 'NAME.EXT', type, load, exec, data, ascii }
    this.autorun = null;
    this.ran = false;
  }

  open() {
    if (!this.root) this._build();
    this._show();
    this._render();
  }

  // ---- building --------------------------------------------------------

  _build() {
    const btn = (label, title, fn, cls = '') => el('button', { type: 'button', class: `ed-btn ${cls}`, title, onclick: fn }, label);
    const select = (key, title, options) => {
      const s = el('select', { title }, ...options.map(([v, label]) => el('option', { value: String(v) }, label)));
      s.addEventListener('change', () => this._set(key, typeof DEFAULTS[key] === 'number' ? Number(s.value) : s.value));
      this.controls[key] = s;
      return s;
    };
    const checkbox = (key, label, title) => {
      const c = el('input', { type: 'checkbox' });
      c.addEventListener('change', () => this._set(key, c.checked));
      this.controls[key] = c;
      return el('label', { class: 'sc-check', title }, c, label);
    };
    this.controls = {};

    this.fileInput = el('input', { type: 'file', multiple: '', hidden: '' });
    this.fileInput.addEventListener('change', () => {
      const files = [...this.fileInput.files];
      this.fileInput.value = '';
      if (files.length) this._openFiles(files, this._fileTarget);
    });
    const pick = (target, accept) => { this._fileTarget = target; this.fileInput.accept = accept; this.fileInput.click(); };

    const toolbar = el('div', { class: 'ed-toolbar' },
      select('type', 'Program: files copied into RAM by a boot loader, no firmware. Disc: the firmware and BASIC with a disc (a .dsk or files) and a command typed at boot. ROM image: code that runs from the cartridge itself, or a .cpr to look at and change', [['program', 'Program'], ['disc', 'Disc (with firmware)'], ['rom', 'ROM image']]),
      select('size', 'The ROM chip: the smallest that holds it, or bigger', [[0, 'Size: smallest'], [8, '128K'], [16, '256K'], [32, '512K']]),
      el('span', { class: 'ed-sep' }),
      this.fileInput);

    // Program
    this.partsList = el('div', { class: 'cb-list' });
    this.execInput = el('input', { type: 'text', class: 'cb-hex', spellcheck: 'false', title: 'Where the program starts (hex)' });
    this.execInput.addEventListener('change', () => {
      const v = this.execInput.value.trim() === '' ? null : parseHex(this.execInput.value);
      if (v === null && this.execInput.value.trim() !== '') { this.info.textContent = `${this.execInput.value} isn't an address (hex, &0000-&FFFF).`; return; }
      this.exec = v;
      this._render();
    });
    this.spInput = el('input', { type: 'text', class: 'cb-hex', spellcheck: 'false', title: 'The stack pointer the program starts with (hex)' });
    this.spInput.addEventListener('change', () => {
      const v = parseHex(this.spInput.value);
      if (v === null) { this.info.textContent = `${this.spInput.value} isn't an address (hex, &0000-&FFFF).`; return; }
      this._set('sp', v);
    });
    this.programPanel = el('div', { class: 'cb-panel' },
      el('div', { class: 'ed-toolbar cb-actions' },
        btn('Add File…', 'A binary for RAM (with an AMSDOS header, it says where it goes and starts; without, you say). Or drop files here', () => pick('ram', '.bin,.rom,.prg,.scr,.dat,*')),
        btn('From Disk…', 'A file on the disk in drive A or B', () => this._fromDisk()),
        btn('From Assembler', 'What the Assembler window\'s current tab assembles to', () => this._fromAssembler()),
        btn('Add Data Bank…', 'A file put into a bank as it is, not copied to RAM: the program pages it in at &C000 with OUT &DFxx,&80+bank', () => pick('bank', '*'))),
      this.partsList,
      el('div', { class: 'cb-options' },
        el('label', { class: 'cb-opt' }, el('span', {}, 'Start'), this.execInput),
        el('label', { class: 'cb-opt' }, el('span', {}, 'Mode'), select('mode', 'The screen mode the program starts in', [[0, 'Mode 0'], [1, 'Mode 1'], [2, 'Mode 2']])),
        el('label', { class: 'cb-opt' }, el('span', {}, 'Stack'), this.spInput),
        checkbox('setupHw', 'Set up like the firmware', 'The CRTC, inks, PPI and sound chip as the firmware leaves them at power on: without, the screen is blank until the program sets the CRTC'),
        checkbox('ints', 'Interrupts on', 'IM 1 with interrupts enabled at the start (an EI : RET at &0038 unless the program has its own there)'),
        checkbox('asic', 'Unlock the ASIC', 'Plus features (sprites, the 4096 colours, DMA sound, split screen) need it unlocked; the program pages its registers in with OUT &7F00,&B8')),
      el('p', { class: 'cb-note' }, 'A cartridge has no firmware: a program that calls it (&BB00-&BDFF, BASIC, AMSDOS) won\'t work from one.'));

    // Disc
    this.systemInfo = el('div', { class: 'cb-note' });
    this.diskInfo = el('div', { class: 'cb-note' });
    this.discList = el('div', { class: 'cb-list' });
    this.autorunInput = el('input', { type: 'text', class: 'cb-autorun', spellcheck: 'false', title: 'What BASIC is given to run once it\'s up, as if typed: RUN"DISC", or any line (MEMORY &1FFF:LOAD"X":CALL &2000). Empty: nothing' });
    this.autorunInput.addEventListener('change', () => { this.autorun = this.autorunInput.value; this._render(); });
    this.driveBtns = [0, 1].map((d) => btn(`From Drive ${'AB'[d]}`, `The disk in drive ${'AB'[d]}, all of it`, () => this._diskFromDrive(d)));
    this.discPanel = el('div', { class: 'cb-panel' },
      el('div', { class: 'cb-sys' }, this.systemInfo, btn('Use another .cpr…', 'The Plus system cartridge to take the firmware and BASIC from (CPC_PLUS.CPR)', () => pick('system', '.cpr'))),
      el('div', { class: 'ed-toolbar cb-actions' },
        ...this.driveBtns,
        btn('Open .dsk…', 'A disk image: its files, and its sectors for programs that read them (BIOS READ SECTOR)', () => pick('dsk', '.dsk')),
        btn('No Disc', 'Just the files added below', () => { this.disk = null; this.diskName = ''; this._render(); }),
        el('span', { class: 'ed-sep' }),
        btn('Add File…', 'A file for the disc (an AMSDOS header says what it is; a headerless .BAS/.TXT is ASCII). Or drop files here', () => pick('disc', '*')),
        btn('From Assembler', 'What the Assembler window\'s current tab assembles to, as a binary file', () => this._fromAssembler())),
      this.diskInfo,
      this.discList,
      el('label', { class: 'cb-opt cb-autorun-row' }, el('span', {}, 'Autorun'), this.autorunInput),
      el('p', { class: 'cb-note' }, 'The disc is read-only (saving fails) and takes AMSDOS\'s place, so the real drive isn\'t usable with this cartridge in. Programs that load through the firmware or AMSDOS\'s BIOS READ SECTOR work; ones that drive the disc controller themselves, copy-protected loaders that check AMSDOS, and CP/M don\'t.'));

    // ROM image
    this.romInfo = el('div', { class: 'cb-note' });
    this.romPanel = el('div', { class: 'cb-panel' },
      el('div', { class: 'ed-toolbar cb-actions' },
        btn('Open…', 'A ROM image (.bin, .rom: bank 0 first, up to 512K) or a .cpr. Or drop it here', () => pick('rom', '.cpr,.bin,.rom,*')),
        btn('Clear All', 'Start again with no banks', () => { this.romBanks = []; this.romName = ''; this._render(); })),
      this.romInfo);

    this.bankList = el('div', { class: 'cb-banks' });
    this.dialog = el('div', { class: 'sc-dialog', hidden: '' });
    this.body = el('div', { class: 'cb-body', tabindex: '0' },
      el('div', { class: 'cb-main' }, this.programPanel, this.discPanel, this.romPanel,
        el('div', { class: 'sp-heading' }, 'Banks'), this.bankList),
      this.dialog);

    this.runBtn = btn('Run', 'Put the cartridge in and start it (it isn\'t kept in this browser: Put Back brings the kept one back)', () => this._run(), 'ed-primary');
    this.backBtn = btn('Put Back', 'Take this cartridge out and put back the one kept in this browser', () => this._putBack());
    this.saveBtn = btn('Download .cpr', 'Save the cartridge as a .cpr file', () => this._download());
    const bottom = el('div', { class: 'ed-toolbar sp-bottom' }, this.runBtn, this.backBtn, el('span', { class: 'ed-sep' }), this.saveBtn);
    this.info = el('span', { class: 'sp-info' });
    this._buildChrome([toolbar, this.body, bottom, el('div', { class: 'sp-status' }, this.info)]);

    this.root.addEventListener('dragover', (e) => { e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect = 'copy'; });
    this.root.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const files = [...(e.dataTransfer?.files || [])];
      if (files.length) this._openFiles(files, { rom: 'rom', disc: 'disc' }[this.settings.type] || 'ram');
    });
  }

  _set(key, value) {
    this.settings[key] = value;
    storage.set(SETTINGS_KEY, this.settings);
    this._render();
  }

  // ---- the parts -------------------------------------------------------

  async _openFiles(files, target) {
    for (const f of files) {
      const bytes = new Uint8Array(await f.arrayBuffer());
      try {
        if (target === 'system') this._useSystem(f.name, bytes);
        else if (/\.dsk$/i.test(f.name) || target === 'dsk') this._openDisk(f.name, bytes);
        else if (cd.isCpr(bytes) || target === 'rom') this._openRom(f.name, bytes);
        else if (target === 'disc') await this._addDiscFile(f.name, bytes);
        else await this._addFile(f.name, bytes, target);
      } catch (err) {
        this.info.textContent = `Couldn't open ${f.name}: ${err.message}.`;
        return;
      }
    }
    this._render();
  }

  _openRom(name, bytes) {
    this.romBanks = cd.isCpr(bytes) ? cd.parseCpr(bytes) : cd.romToBanks(cd.readAmsdosFile(bytes).data);
    const last = this.romBanks.reduce((n, b, i) => (b ? i : n), -1);
    this.romBanks = this.romBanks.slice(0, last + 1);
    this.romName = name;
    this._set('type', 'rom');
  }

  // ---- the disc --------------------------------------------------------

  _useSystem(name, bytes) {
    const banks = cd.parseCpr(bytes);
    const c = checkSystemCart(banks);
    if (!c.ok) throw new Error(`it isn't a Plus system cartridge: ${c.why}`);
    this.system = { banks, name };
    this.systemNote = '';
  }

  // The kept or the server's cartridge, the first that is a system cartridge.
  async _findSystem() {
    if (this.system || this._lookingUp) return;
    this._lookingUp = true;
    try {
      const found = await this.host.systemCartridges();
      for (const { bytes, source } of found) {
        try { this._useSystem(source, bytes); return; } catch { /* a game cartridge: try the next */ }
      }
      this.systemNote = found.length ? 'The cartridge kept in this browser isn\'t the Plus system cartridge.' : 'There\'s no Plus system cartridge here.';
    } finally {
      this._lookingUp = false;
      this._render();
    }
  }

  _openDisk(name, bytes) {
    this.disk = parseDsk(bytes);
    this.diskName = name;
    if (this.settings.type !== 'disc') this._set('type', 'disc');
  }

  _diskFromDrive(d) {
    const m = this.host.getMachine();
    const bytes = m && m.hasDisk(d) ? m.saveDiskBytes(d) : null;
    if (!bytes) { this.info.textContent = `There's no disk in drive ${'AB'[d]}.`; return; }
    try {
      this._openDisk(`drive ${'AB'[d]}`, bytes);
    } catch (err) {
      this.info.textContent = `Couldn't read drive ${'AB'[d]}: ${err.message}.`;
      return;
    }
    this._render();
  }

  // A loose file for the disc: its header says what it is; without one, a
  // .BAS/.TXT/.ASC is ASCII, anything else a binary at an address asked for.
  async _addDiscFile(name, raw) {
    const { header, data } = cd.readAmsdosFile(raw);
    const { name: n, ext } = splitName(name);
    const full = `${n}.${ext}`;
    if (header) {
      this.discFiles = this.discFiles.filter((f) => f.name !== full);
      this.discFiles.push({ name: full, type: header.type, load: header.load, exec: header.exec, data });
      return;
    }
    if (/^(BAS|TXT|ASC)$/.test(ext)) {
      this.discFiles = this.discFiles.filter((f) => f.name !== full);
      this.discFiles.push({ name: full, ascii: true, data });
      return;
    }
    const load = await this._askNumber('Add File', `${full} has no AMSDOS header: where does it load (hex)? ${data.length} bytes; it runs from there too.`, '&4000', (t) => parseHex(t));
    if (load === null) return;
    this.discFiles = this.discFiles.filter((f) => f.name !== full);
    this.discFiles.push({ name: full, type: 2, load, exec: load, data });
  }

  // The disc's files as autorunCommand wants them.
  _discListing() {
    const files = [];
    const fromDisk = this.disk ? amsdosFiles(this.disk) : null;
    for (const f of fromDisk?.files || []) files.push({ user: f.user, name: f.name, ext: f.ext, size: f.size });
    for (const f of this.discFiles) {
      const { name, ext } = splitName(f.name);
      if (!files.some((x) => x.name === name && x.ext === ext)) files.push({ user: 0, name, ext, size: f.data.length || 1 });
    }
    return { format: fromDisk?.format || 'DATA', files };
  }

  // A file for the program: its AMSDOS header says where it goes (else
  // this asks), and where it starts.
  async _addFile(name, raw, kind) {
    const { header, data } = cd.readAmsdosFile(raw);
    if (!data.length) throw new Error('the file is empty');
    const label = name.toUpperCase().slice(0, 16);
    if (kind === 'bank') {
      const free = this._nextFreeBank();
      const bank = await this._askNumber('Add Data Bank', `${label}, ${data.length} bytes: the bank it starts in (1-31; it takes ${Math.ceil(data.length / cd.BANK)}).`, String(free), (t) => {
        const v = Number(t);
        return Number.isInteger(v) && v >= 1 && v <= 31 ? v : null;
      });
      if (bank === null) return;
      this.parts.push({ kind: 'bank', name: label, bank, bytes: data });
      return;
    }
    let load = header ? header.load : null;
    if (load === null) {
      load = await this._askNumber('Add File', `${label} has no AMSDOS header: where does it go in RAM (hex)? ${data.length} bytes.`, '&4000', (t) => parseHex(t));
      if (load === null) return;
    }
    const exec = header && header.exec ? header.exec : null;
    this.parts.push({ kind: 'ram', name: label, load, bytes: data, exec });
  }

  _nextFreeBank() {
    let n = 1 + Math.ceil(this.parts.filter((p) => p.kind === 'ram').reduce((s, p) => s + p.bytes.length, 0) / cd.BANK);
    for (const p of this.parts.filter((q) => q.kind === 'bank')) n = Math.max(n, p.bank + Math.ceil(p.bytes.length / cd.BANK));
    return Math.min(n, 31);
  }

  async _fromDisk() {
    const m = this.host.getMachine();
    const drives = m ? [0, 1].filter((d) => m.hasDisk(d)) : [];
    if (!drives.length) { this.info.textContent = 'There\'s no disk in the drive: insert one (Disk menu) first.'; return; }
    const files = [];
    for (const d of drives) {
      let listing = null;
      try { listing = m.diskFiles(d); } catch (err) { this.info.textContent = `Couldn't read drive ${'AB'[d]}: ${err.message}.`; }
      for (const f of listing?.files || []) files.push({ drive: d, ...f });
    }
    if (!files.length) { this.info.textContent = 'The disk has no files (or isn\'t an AMSDOS disk).'; return; }
    const list = el('select', { class: 'cb-disk-list', size: String(Math.min(10, files.length)) },
      ...files.map((f, i) => {
        const h = f.header;
        const what = h ? `${h.type === 0 ? 'BASIC' : 'binary'}, ${hex(h.load)}${h.exec ? ` → ${hex(h.exec)}` : ''}, ${h.length} bytes` : `${f.size} bytes, no header`;
        return el('option', { value: String(i) }, `${drives.length > 1 ? `${'AB'[f.drive]}: ` : ''}${f.name}${f.ext ? `.${f.ext}` : ''}  (${what})`);
      }));
    list.selectedIndex = Math.max(0, files.findIndex((f) => f.header && f.header.type !== 0));
    const kind = el('select', {}, el('option', { value: 'ram' }, 'Copy into RAM'), el('option', { value: 'bank' }, 'As a data bank'));
    const res = await this._ask('From Disk', [list, el('label', { class: 'sc-check' }, kind)], [
      { label: 'Cancel', value: null },
      { label: 'Add', primary: true, value: () => ({ i: list.selectedIndex, kind: kind.value }) },
    ]);
    if (!res || res.i < 0) return;
    const f = files[res.i];
    const name = `${f.name}${f.ext ? `.${f.ext}` : ''}`;
    try {
      const bytes = m.readDiskFile(f.drive, name, { user: f.user });
      if (!bytes) throw new Error('it\'s gone from the disk');
      if (f.header && f.header.type === 0) this.info.textContent = `${name} is a BASIC program: a cartridge has no BASIC to run it.`;
      await this._addFile(name, bytes, res.kind);
    } catch (err) {
      this.info.textContent = `Couldn't read ${name}: ${err.message}.`;
      return;
    }
    this._render();
  }

  async _fromAssembler() {
    const src = this.host.assemblerSource();
    if (!src || !src.text.trim()) { this.info.textContent = 'The Assembler (Code menu) has nothing to assemble: open it and write or load a program first.'; return; }
    const { result: r } = await assembleWithFiles(src.text, this.host.getMachine()); // INCBIN's files too
    if (!r.ok) { this.info.textContent = `${src.name} doesn't assemble: ${r.errors.slice(0, 2).map((e) => e.message || e).join('; ')}. Fix it in the Assembler.`; return; }
    if (!r.segments.length) { this.info.textContent = `${src.name} assembles to no bytes.`; return; }
    const { start, bytes } = flattenSegments(r.segments);
    if (this.settings.type === 'disc') {
      const full = `${splitName(baseName(src.name)).name || 'PROG'}.BIN`;
      this.discFiles = this.discFiles.filter((f) => f.name !== full);
      this.discFiles.push({ name: full, type: 2, load: start, exec: r.entry ?? start, data: bytes });
      this._render();
      return;
    }
    const name = baseName(src.name).toUpperCase().slice(0, 16);
    this.parts = this.parts.filter((p) => p.name !== name); // assembled again: replaces the last one
    this.parts.push({ kind: 'ram', name, load: start, bytes, exec: r.entry ?? start });
    this._render();
  }

  // ---- the cartridge -----------------------------------------------------

  _execAddr() {
    if (this.exec !== null) return this.exec;
    const p = this.parts.find((q) => q.kind === 'ram' && q.exec != null) || this.parts.find((q) => q.kind === 'ram');
    return p ? (p.exec ?? p.load) : null;
  }

  _autorun() {
    return this.autorun !== null ? this.autorun : (autorunCommand(this._discListing()) || '');
  }

  // { banks, map, warnings } or { error }, from what's in the window now.
  _make() {
    const s = this.settings;
    try {
      if (s.type === 'rom') {
        if (!this.romBanks.some(Boolean)) return { error: 'Open a ROM image or a .cpr' };
        const used = this.romBanks.length;
        const size = s.size && s.size >= used ? s.size : cd.cartSize(used);
        const map = Array.from({ length: size }, (_, i) => (this.romBanks[i] ? describe(this.romBanks[i]) : null));
        const warnings = s.size && s.size < used ? [`it has ${used} banks: more than ${sizeLabel(s.size)}, so it's ${sizeLabel(size)}`] : [];
        if (!this.romBanks[0]) warnings.push('bank 0 is empty: a Plus starts there');
        return { banks: cd.padBanks(this.romBanks, size), map, warnings };
      }
      if (s.type === 'disc') {
        if (!this.system) return { error: this.systemNote || 'Looking for the Plus system cartridge…' };
        if (!this.disk && !this.discFiles.length) return { error: 'Take a disc from a drive or open a .dsk, or add files' };
        return buildDiscCart({ system: this.system.banks, disk: this.disk, files: this.discFiles, autorun: this._autorun(), size: s.size || undefined }, assemble);
      }
      if (!this.parts.length) return { error: 'Add the program\'s files (or take it from the Assembler)' };
      const exec = this._execAddr();
      return cd.buildProgramCart({ parts: this.parts, exec, mode: s.mode, sp: s.sp, setupHw: s.setupHw, asic: s.asic, ints: s.ints, size: s.size || undefined }, assemble);
    } catch (err) {
      return { error: err.message };
    }
  }

  _render() {
    if (!this.root) return;
    const s = this.settings;
    for (const [k, c] of Object.entries(this.controls)) {
      if (c.type === 'checkbox') c.checked = !!s[k];
      else c.value = String(s[k]);
    }
    const program = s.type === 'program';
    const disc = s.type === 'disc';
    this.programPanel.hidden = !program;
    this.discPanel.hidden = !disc;
    this.romPanel.hidden = s.type !== 'rom';
    if (disc) {
      if (!this.system) this._findSystem();
      this.systemInfo.textContent = this.system ? `Firmware and BASIC from ${this.system.name} (the boot menu left out).` : (this.systemNote || 'Looking for the Plus system cartridge…');
      const m = this.host.getMachine();
      this.driveBtns.forEach((b, d) => { b.disabled = !(m && m.hasDisk(d)); });
      const listing = this.disk ? amsdosFiles(this.disk) : null;
      this.diskInfo.textContent = this.disk
        ? `Disc: ${this.diskName}, ${listing ? `${listing.format} format, ${listing.files.length} file${listing.files.length === 1 ? '' : 's'}` : 'not AMSDOS (sectors only)'}.`
        : 'No disc: the files added below make it up.';
      this.autorunInput.value = this._autorun();
    }
    const exec = this._execAddr();
    this.execInput.value = this.exec !== null ? hex(this.exec) : '';
    this.execInput.placeholder = exec !== null ? hex(exec) : 'hex';
    this.execInput.title = `Where the program starts (hex). Empty: the first file's start${exec !== null ? `, ${hex(exec)}` : ''}`;
    this.spInput.value = hex(s.sp);
    this._renderParts();
    this.romInfo.textContent = this.romBanks.some(Boolean)
      ? `${this.romName}: ${this.romBanks.filter(Boolean).length} bank${this.romBanks.filter(Boolean).length === 1 ? '' : 's'}.`
      : 'Open a ROM image (code that runs from &0000 in bank 0, the Plus\'s start) or a .cpr.';

    this.built = this._make();
    const b = this.built;
    this._renderBanks();
    if (disc) this._renderDiscFiles();
    this.runBtn.disabled = !!b.error;
    this.saveBtn.disabled = !!b.error;
    this.backBtn.hidden = !this.ran;
    if (b.error) this.info.textContent = `${b.error}.`;
    else {
      const used = b.map.filter(Boolean).length;
      const extra = program ? ` Loader ${b.loaderLength} bytes, start ${hex(exec)}.` : disc ? ` ${b.files.length} file${b.files.length === 1 ? '' : 's'} on the disc${this._autorun() ? `, then ${this._autorun()}` : ''}.` : '';
      this.info.textContent = `${sizeLabel(b.banks.length)} cartridge, ${used} of ${b.banks.length} banks used.${extra}${b.warnings.length ? ` Note: ${b.warnings.join('; ')}.` : ''}`;
    }
  }

  _renderParts() {
    const rows = this.parts.map((p, i) => {
      const move = (d) => () => { const j = i + d; if (j < 0 || j >= this.parts.length) return; [this.parts[i], this.parts[j]] = [this.parts[j], this.parts[i]]; this._render(); };
      const where = el('input', { type: 'text', class: 'cb-hex', spellcheck: 'false', title: p.kind === 'bank' ? 'The bank it starts in (1-31)' : 'Where it goes in RAM (hex)' });
      where.value = p.kind === 'bank' ? String(p.bank) : hex(p.load);
      where.addEventListener('change', () => {
        const v = p.kind === 'bank' ? Number(where.value) : parseHex(where.value);
        const ok = p.kind === 'bank' ? Number.isInteger(v) && v >= 1 && v <= 31 : v !== null;
        if (!ok) { this.info.textContent = `${where.value} isn't ${p.kind === 'bank' ? 'a bank (1-31)' : 'an address (hex)'}.`; return; }
        if (p.kind === 'bank') p.bank = v; else p.load = v;
        this._render();
      });
      const end = p.kind === 'bank' ? `banks ${p.bank}-${p.bank + Math.ceil(p.bytes.length / cd.BANK) - 1}` : `to ${hex(Math.min(0xffff, p.load + p.bytes.length - 1))}`;
      // Which RAM: the base 64K, or a bank of the 6128 Plus's extra 64K (at &4000).
      const page = el('select', { class: 'cb-page', title: 'Base: the normal 64K. Bank 4-7: the 6128 Plus\'s extra 64K, which shows at &4000-&7FFF (OUT &7F00,&C4-&C7)' },
        el('option', { value: '' }, 'base'), ...cd.EXTRA_PAGES.map((n) => el('option', { value: String(n) }, `bank ${n}`)));
      page.value = p.page == null ? '' : String(p.page);
      page.addEventListener('change', () => {
        p.page = page.value === '' ? null : Number(page.value);
        if (p.page !== null && (p.load < 0x4000 || p.load >= 0x8000)) p.load = 0x4000;
        this._render();
      });
      const small = (label, title, fn) => el('button', { type: 'button', class: 'ed-btn cb-small', title, onclick: fn }, label);
      return el('div', { class: 'cb-row' },
        el('span', { class: 'cb-name', title: p.exec != null ? `Starts at ${hex(p.exec)}` : '' }, p.name),
        el('span', { class: 'cb-kind' }, p.kind === 'bank' ? 'bank' : 'RAM'),
        ...(p.kind === 'bank' ? [] : [page]),
        where,
        el('span', { class: 'cb-len' }, `${p.bytes.length} bytes, ${end}`),
        el('span', { class: 'cb-row-btns' },
          small('↑', 'Earlier (copied first)', move(-1)),
          small('↓', 'Later', move(1)),
          small('×', 'Remove', () => { this.parts.splice(i, 1); this._render(); })));
    });
    this.partsList.replaceChildren(...(rows.length ? rows : [el('div', { class: 'cb-empty' }, 'No files yet: add the program (a file, one from the disk, or the Assembler\'s), or drop files here.')]));
  }

  _renderDiscFiles() {
    const b = this.built;
    const loose = new Set(this.discFiles.map((f) => f.name));
    const files = b && !b.error ? b.files : [];
    const rows = files.map((f) => {
      const full = `${f.name}.${f.ext}`;
      const what = f.ascii ? 'ASCII' : f.type === 0 ? 'BASIC' : f.type & 2 ? `binary ${hex(f.load)}${f.exec ? ` → ${hex(f.exec)}` : ''}` : `type ${f.type}`;
      const cells = [el('span', { class: 'cb-name' }, full), el('span', { class: 'cb-len' }, `${what}, ${f.length} bytes`)];
      if (loose.has(full)) {
        cells.push(el('span', { class: 'cb-row-btns' }, el('button', { type: 'button', class: 'ed-btn cb-small', title: 'Remove this added file', onclick: () => { this.discFiles = this.discFiles.filter((x) => x.name !== full); this._render(); } }, '×')));
      }
      return el('div', { class: 'cb-row' }, ...cells);
    });
    this.discList.replaceChildren(...rows);
  }

  _renderBanks() {
    const b = this.built;
    if (b.error) { this.bankList.replaceChildren(); return; }
    const rom = this.settings.type === 'rom';
    const rows = b.map.map((what, i) => {
      const cells = [el('span', { class: 'cb-bank-n' }, String(i).padStart(2, '0')), el('span', { class: `cb-bank-what${what ? '' : ' cb-dim'}` }, what || 'empty')];
      if (rom) {
        const small = (label, title, fn) => el('button', { type: 'button', class: 'ed-btn cb-small', title, onclick: fn }, label);
        cells.push(el('span', { class: 'cb-row-btns' },
          small('Replace…', 'Put a file (16K at most) into this bank', () => this._replaceBank(i)),
          ...(this.romBanks[i] ? [
            small('Extract', 'Save this bank as a 16K .bin', () => downloadBytes(`${baseName(this.romName)}-bank${String(i).padStart(2, '0')}.bin`, this.romBanks[i], undefined, this.root.ownerDocument)),
            small('Clear', 'Empty this bank', () => { this.romBanks[i] = null; this._trimRom(); this._render(); }),
          ] : [])));
      }
      return el('div', { class: 'cb-bank' }, ...cells);
    });
    this.bankList.replaceChildren(...rows);
  }

  _trimRom() {
    while (this.romBanks.length && !this.romBanks[this.romBanks.length - 1]) this.romBanks.pop();
  }

  _replaceBank(i) {
    const input = el('input', { type: 'file', hidden: '' });
    input.addEventListener('change', async () => {
      const f = input.files[0];
      input.remove();
      if (!f) return;
      const { data } = cd.readAmsdosFile(new Uint8Array(await f.arrayBuffer()));
      if (!data.length || data.length > cd.BANK) { this.info.textContent = `${f.name} is ${data.length} bytes: a bank holds 1 to 16384.`; return; }
      const bank = new Uint8Array(cd.BANK).fill(0xff);
      bank.set(data);
      while (this.romBanks.length <= i) this.romBanks.push(null);
      this.romBanks[i] = bank;
      if (!this.romName) this.romName = f.name;
      this._render();
    });
    this.root.append(input);
    input.click();
  }

  // ---- out ---------------------------------------------------------------

  async _run() {
    const b = this.built;
    const m = this.host.getMachine();
    if (!b || b.error || !m) return;
    let modelId = null;
    const extra = this.settings.type === 'program' && this.parts.some((p) => p.kind !== 'bank' && p.page != null);
    if (extra && m.model.id !== 'cpc6128plus') {
      const ok = await this._ask('Run', [el('p', {}, `Parts go in the extra 64K, which only the 6128 Plus has (the ${m.model.label} doesn't). Switch to the 6128 Plus?`)], [
        { label: 'Cancel', value: null }, { label: 'Switch', primary: true, value: 'cpc6128plus' }]);
      if (!ok) return;
      modelId = ok;
    } else if (!m.model.hasAsic) {
      modelId = await this._ask('Run', [el('p', {}, `A cartridge needs a Plus or the GX4000, not the ${m.model.label}. Switch to:`)], [
        { label: 'Cancel', value: null },
        ...ASIC_MODELS.map(([id, label], i) => ({ label, value: id, primary: i === 0 })),
      ]);
      if (!modelId) return;
    }
    try {
      await this.host.runCartridge(cd.buildCpr(b.banks), modelId);
    } catch (err) {
      this.info.textContent = `Couldn't run it: ${err.message}.`;
      return;
    }
    this.ran = true;
    this._render();
    this.info.textContent = 'The cartridge is in and running (not kept in this browser): Put Back brings back the one that is.';
  }

  async _putBack() {
    await this.host.restoreCartridge();
    this.ran = false;
    this._render();
    this.info.textContent = 'The cartridge kept in this browser is back in (or none, if there isn\'t one).';
  }

  _download() {
    const b = this.built;
    if (!b || b.error) return;
    const t = this.settings.type;
    const first = t === 'rom' ? this.romName : t === 'disc' ? (this.diskName.startsWith('drive') ? this.discFiles[0]?.name || 'disc' : this.diskName || this.discFiles[0]?.name) : this.parts[0]?.name;
    downloadBytes(`${baseName(first).toLowerCase()}.cpr`, cd.buildCpr(b.banks), undefined, this.root.ownerDocument);
  }

  // ---- dialogs -------------------------------------------------------------

  _ask(title, content, buttons) {
    return new Promise((resolve) => {
      const done = (v) => { this.dialog.hidden = true; this.dialog.replaceChildren(); this.body.focus(); resolve(v); };
      const bs = buttons.map((b) => el('button', { type: 'button', class: `ed-btn${b.primary ? ' ed-primary' : ''}`, onclick: () => done(typeof b.value === 'function' ? b.value() : b.value) }, b.label));
      const card = el('form', { class: 'sc-dialog-card' }, el('div', { class: 'sc-dialog-title' }, title), ...content, el('div', { class: 'sc-dialog-actions' }, ...bs));
      card.addEventListener('submit', (e) => { e.preventDefault(); const p = buttons.find((b) => b.primary); done(p && (typeof p.value === 'function' ? p.value() : p.value)); });
      card.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); done(null); } });
      this.dialog.replaceChildren(card);
      this.dialog.hidden = false;
      (card.querySelector('input, select') || bs.find((_, i) => buttons[i].primary) || bs[0]).focus();
    });
  }

  // Asks for a value; parse(text) gives it, or null to ask again.
  async _askNumber(title, text, initial, parse) {
    let note = '';
    for (;;) {
      const input = el('input', { type: 'text', class: 'sc-name', spellcheck: 'false', value: initial });
      const res = await this._ask(title, [el('p', {}, text), ...(note ? [el('p', { class: 'cb-error' }, note)] : []), input], [
        { label: 'Cancel', value: null },
        { label: 'OK', primary: true, value: () => input.value },
      ]);
      if (res === null) return null;
      const v = parse(res);
      if (v !== null) return v;
      note = `${res} won't do.`;
      initial = res;
    }
  }
}

// What a ROM image's bank looks like: an upper ROM's name, else its first
// bytes.
function describe(bank) {
  const h = parseRomHeader(bank);
  if (h && h.name) return `${h.name} (${h.type} ROM)`;
  if (bank.every((v) => v === 0xff)) return 'erased (all &FF)';
  if (bank.every((v) => v === 0)) return 'zeros';
  return [...bank.subarray(0, 8)].map((v) => v.toString(16).toUpperCase().padStart(2, '0')).join(' ');
}
