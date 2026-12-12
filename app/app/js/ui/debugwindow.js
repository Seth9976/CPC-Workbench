// Debug > Debugger: disassembly with breakpoints, registers, memory,
// breakpoint list (conditions, hit counts), watches and a hardware view,
// driving the core's Debugger (js/emu/). Conditions and watches are
// expressions the core compiles and evaluates (core/src/dbgexpr.c).
//
// The frame loop (main.js) stops when Machine.runFrame() reports a break
// and calls onBreak(); Run/Break pause and resume it through the host.
// Keys (with the window focused): F5 run/break, F7 step into, F8 step
// over, Shift+F8 step out, F4 run to the cursor line, Ctrl+G go to.
import { FloatingWindow, el, storage } from './floatingwindow.js';
import { PALETTE } from '../shared/palette.js';
import { heatColour, heatLevel } from './profilerwindow.js';
import { disassemble } from '../emu/emu.js';

// Firmware jumpblock entries (the same on every CPC firmware), shown as
// call targets.
const FIRMWARE = {
  0xbb00: 'KM_INITIALISE', 0xbb03: 'KM_RESET', 0xbb06: 'KM_WAIT_CHAR', 0xbb09: 'KM_READ_CHAR',
  0xbb0c: 'KM_CHAR_RETURN', 0xbb18: 'KM_WAIT_KEY', 0xbb1b: 'KM_READ_KEY', 0xbb1e: 'KM_TEST_KEY',
  0xbb4e: 'TXT_INITIALISE', 0xbb5a: 'TXT_OUTPUT', 0xbb5d: 'TXT_WR_CHAR', 0xbb60: 'TXT_RD_CHAR',
  0xbb6c: 'TXT_CLEAR_WINDOW', 0xbb75: 'TXT_SET_CURSOR', 0xbb78: 'TXT_GET_CURSOR',
  0xbb90: 'TXT_SET_PEN', 0xbb96: 'TXT_SET_PAPER',
  0xbbde: 'GRA_SET_PEN', 0xbbea: 'GRA_PLOT_ABSOLUTE', 0xbbf6: 'GRA_LINE_ABSOLUTE',
  0xbc0e: 'SCR_SET_MODE', 0xbc14: 'SCR_CLEAR', 0xbc32: 'SCR_SET_INK', 0xbc38: 'SCR_SET_BORDER',
  0xbc77: 'CAS_IN_OPEN', 0xbc7a: 'CAS_IN_CLOSE', 0xbc83: 'CAS_IN_DIRECT', 0xbc8c: 'CAS_OUT_OPEN',
  0xbc8f: 'CAS_OUT_CLOSE', 0xbc98: 'CAS_OUT_DIRECT', 0xbc9b: 'CAS_CATALOG',
  0xbca7: 'SOUND_RESET', 0xbcaa: 'SOUND_QUEUE', 0xbcd4: 'KL_FIND_COMMAND',
  0xbd19: 'MC_WAIT_FLYBACK', 0xbd2b: 'MC_PRINT_CHAR',
};

const REASONS = {
  breakpoint: 'breakpoint', step: 'step', read: 'memory read', write: 'memory write',
  in: 'port read', out: 'port write', interrupt: 'interrupt',
};

// The expression syntax, for the inputs' tooltips.
const EXPR_HELP = 'Expression: registers (A, HL, IX, AF\', SP, PC...), flags (Z NZ CY NC PO PE P M), '
  + '(HL) / (IX+5) / PEEK(x) / DEEK(x) for memory, labels, numbers 10 &0A #0A %1010, '
  + 'operators == != < > <= >= && || ! & | ^ + - * / % << >>.';
const CONTEXT_HELP = {
  exec: '', read: ' VALUE = the byte read, ADDR = its address.', write: ' VALUE = the byte written, ADDR = its address.',
  in: ' PORT = the port.', out: ' VALUE = the byte sent, PORT = the port.',
};

const KINDS = [
  ['exec', 'Execute'], ['read', 'Memory read'], ['write', 'Memory write'], ['in', 'Port IN'], ['out', 'Port OUT'],
];

// "&4000", "#4000", "$4000", "0x4000", "4000h" or bare hex; "%1010" binary;
// "d123" / "123d" decimal. Also register names and labels via `lookup`.
export function parseValue(text, lookup = () => null) {
  const t = String(text).trim();
  if (!t) return null;
  const named = lookup(t);
  if (named !== null && named !== undefined) return named & 0xffff;
  let m;
  if ((m = /^(?:&|#|\$|0x)?([0-9a-f]+)h?$/i.exec(t))) return parseInt(m[1], 16) & 0xffff;
  if ((m = /^%([01]+)$/.exec(t))) return parseInt(m[1], 2) & 0xffff;
  if ((m = /^d?(\d+)d?$/i.exec(t))) return Number(m[1]) & 0xffff;
  return null;
}

// Port with x wildcards: "&7Fxx" -> { addr: 0x7f00, mask: 0xff00 }. Two
// digits mean the high byte (the part CPC hardware decodes).
export function parsePort(text) {
  let t = String(text).trim().replace(/^(?:&|#|\$|0x)/i, '');
  if (!/^[0-9a-fx]{1,4}$/i.test(t)) return null;
  if (t.length <= 2) t = t.padStart(2, '0') + 'xx';
  t = t.padStart(4, '0');
  let addr = 0;
  let mask = 0;
  for (const ch of t) {
    addr <<= 4; mask <<= 4;
    if (!/x/i.test(ch)) { addr |= parseInt(ch, 16); mask |= 0xf; }
  }
  return { addr, mask };
}

const hex2 = (n) => '&' + (n & 0xff).toString(16).toUpperCase().padStart(2, '0');
const hex4 = (n) => '&' + (n & 0xffff).toString(16).toUpperCase().padStart(4, '0');

// The Writes view (machine.getIoLog): each kind of write belongs to a group
// with its own colour on the screen and its own box in the Writes tab.
const WRITE_GROUPS = [
  ['colour', 'Colours', [255, 64, 255], 'Pen selects and colours (Gate Array), Plus palette'],
  ['mode', 'Mode/RAM', [255, 216, 0], 'Mode and ROM bytes, RAM configuration'],
  ['asic', 'ASIC', [64, 255, 96], 'Plus PRI, split, soft scroll, IVR (&6800-&6805)'],
  ['crtc', 'CRTC', [0, 224, 255], 'CRTC register selects and writes'],
];
const WRITE_GROUP_OF = { pen: 'colour', ink: 'colour', palette: 'colour', mode: 'mode', ram: 'mode', asic: 'asic', crtcSelect: 'crtc', crtc: 'crtc' };
const ASIC_REG_NAMES = ['PRI', 'SPLT', 'SSA high', 'SSA low', 'SSCR', 'IVR'];
const WRITES_SHOWN = 1500; // rows in the Writes tab at most
const describeWrite = (e) => {
  const pen = (n) => (n === 16 ? 'border' : `pen ${n}`);
  switch (e.kind) {
    case 'pen': return `Select ${pen(e.reg)}`;
    case 'ink': return `${e.reg === 16 ? 'Border' : `Pen ${e.reg}`} = colour ${e.val & 0x1f} (${hex2(e.val)})`;
    case 'mode': {
      // Bit 2 clear: the lower ROM is on; bit 3 clear: the upper ROM is on.
      const roms = `${e.val & 4 ? '' : 'L'}${e.val & 8 ? '' : 'U'}` || 'off';
      return e.val < 0xa0 ? `Mode ${e.val & 3}, ROM ${roms} (${hex2(e.val)})` : `Mode/ROM or RMR2 ${hex2(e.val)}`;
    }
    case 'ram': return `RAM configuration ${hex2(e.val)}`;
    case 'crtcSelect': return `CRTC select R${e.val & 0x1f}`;
    case 'crtc': return `CRTC R${e.reg} = ${hex2(e.val)} (${e.val})`;
    case 'palette': return `Palette ${hex4(0x6400 + e.reg)} = ${hex2(e.val)}`;
    case 'asic': return `${ASIC_REG_NAMES[e.reg] || hex4(0x6800 + e.reg)} = ${hex2(e.val)} (${e.val})`;
    default: return `${e.kind} ${hex2(e.val)}`;
  }
};
const portText = (bp) => '&' + [3, 2, 1, 0].map((i) => ((bp.mask >> (i * 4)) & 0xf ? ((bp.addr >> (i * 4)) & 0xf).toString(16).toUpperCase() : 'x')).join('');

// The memory and disassembly panes' views (Machine.readView).
const MEM_VIEW_BUTTONS = [
  ['cpu', 'CPU', 'Memory as the CPU reads it now: ROMs where enabled, the Plus ASIC page'],
  ['ram', 'RAM', 'The RAM the CPU writes at each address (current banking), under any ROM'],
  ['rom', 'ROM', 'The lower ROM at &0000 and the selected upper ROM at &C000, enabled or not'],
];
const MEM_VIEW_HINTS = {
  cpu: 'as the CPU sees it · click a byte to edit',
  ram: 'RAM under any ROM, as banked now · click a byte to edit',
  rom: 'the ROMs, enabled or not · read only',
};

export class DebugWindow extends FloatingWindow {
  // host: { getMachine(), isPaused(), pause(), resume(), redraw(), releaseKeys() }
  constructor(host, dbg) {
    super(host, { title: 'Debugger', storageKey: 'cpcemu.debugger', width: 1000, height: 660, minWidth: 640, minHeight: 420, className: 'dbg-window' });
    this.dbg = dbg;
    this.symbols = new Map(); // address -> name, from the last assembly
    this.useFirmwareNames = storage.get('cpcemu.debugger.firmwareNames') !== false;
    // While paused, show the frame as far as the beam has drawn it (read by
    // main.js's drawPausedFrame).
    this.beamView = storage.get('cpcemu.debugger.beam') !== false;
    // Profiler heat beside the disassembly, when there are counts.
    this.heatView = storage.get('cpcemu.debugger.heat') !== false;
    // Writes: log the video chips' writes, mark their lines on the screen
    // and list them in the Writes tab (read by main.js through
    // decorateFrame). Off by default: logging costs a little.
    this.writesView = storage.get('cpcemu.debugger.writes') === true;
    const groups = storage.get('cpcemu.debugger.writeGroups');
    this.writeGroups = new Set(Array.isArray(groups) ? groups : WRITE_GROUPS.map((g) => g[0]));
    this.writesFrame = 0; // 0: the frame on screen, 1: the frame being drawn
    this._heat = null;
    this._heatAt = 0;
    this.disTop = 0;
    this.cursor = null; // selected disassembly address
    this.memTop = 0x0000;
    // The memory pane's view: 'cpu' (as the CPU reads now), 'ram' (the RAM
    // under any ROM or ASIC page) or 'rom' (the ROMs, enabled or not).
    this.memView = MEM_VIEW_HINTS[storage.get('cpcemu.debugger.memView')] ? storage.get('cpcemu.debugger.memView') : 'cpu';
    // The disassembly's own view, the same three.
    this.disView = MEM_VIEW_HINTS[storage.get('cpcemu.debugger.disView')] ? storage.get('cpcemu.debugger.disView') : 'cpu';
    this.tab = storage.get('cpcemu.debugger.tab') || 'regs';
    this.prevRegs = null; // registers when execution last started, to show changes
    this.prevMem = null; // memory then
    this._wasPaused = true;
    this._lastLive = 0;
    this.watches = (storage.get('cpcemu.debugger.watches') || []).filter((w) => typeof w === 'string');
    this.prevWatch = null; // watch values when execution last started
    dbg.onChange = () => { if (this.isOpen) { this._renderBreakpoints(); this._renderDisassembly(); this._renderWatches(); } };
    this._pushSymbols();
  }

  // --- host-facing ------------------------------------------------------

  open() {
    if (!this.root) this._build();
    this._show();
    this._measureRows();
    this.refresh({ follow: true });
    this.disPane.focus();
  }

  close() {
    super.close();
    this._syncIoLog();
    if (this.host.isPaused()) this.host.redraw();
  }

  // The frame loop stopped on a debugger hit.
  onBreak(reason) {
    if (!this.isOpen) this.open();
    this.refresh({ follow: true, reason });
  }

  // Resized, popped out or docked back: the panes hold a different number
  // of rows (the ResizeObserver covers the rest).
  _onResized() {
    if (!this.isOpen) return;
    this._measureRows();
    this._renderDisassembly();
    this._renderMemory();
  }

  // Called on pause/resume from elsewhere (menu), and every frame while
  // running (the view updates a few times a second then).
  tick() {
    if (!this.isOpen) return;
    if (this.host.isPaused()) return;
    const now = performance.now();
    if (now - this._lastLive < 250) return;
    this._lastLive = now;
    this.refresh({ live: true });
  }

  setSymbols(symbols) {
    this.symbols = new Map();
    for (const [name, value] of Object.entries(symbols || {})) {
      if (value >= 0x100 && value <= 0xffff && !this.symbols.has(value)) this.symbols.set(value, name.toLowerCase());
    }
    this.assembled = symbols || {};
    this._pushSymbols();
    if (this.isOpen) this._renderDisassembly();
  }

  // Names conditions and watches may use: the firmware jumpblock, then
  // the last assembly's labels (which win).
  _pushSymbols() {
    const names = new Map(Object.entries(FIRMWARE).map(([a, n]) => [n, Number(a)]));
    for (const [n, v] of Object.entries(this.assembled || {})) names.set(n, v);
    // A Maxam-style ".name" before any global label: usable as "name" too.
    for (const [n, v] of Object.entries(this.assembled || {})) {
      if (/^\.[^.@]+$/.test(n) && !((n.slice(1)) in this.assembled)) names.set(n.slice(1), v);
    }
    this.dbg.setSymbols(names);
  }

  get machine() {
    return this.host.getMachine();
  }

  // For the Profiler and Memory Search: names, and opening an address in
  // the panes.
  labelFor(addr) {
    return this._label(addr & 0xffff);
  }

  showCode(addr) {
    if (!this.isOpen) this.open();
    this.disTop = this._backInstructions(addr & 0xffff, 4);
    this.cursor = addr & 0xffff;
    this._renderDisassembly();
    this.disPane.focus();
  }

  showMemory(addr) {
    if (!this.isOpen) this.open();
    this.memTop = ((addr & 0xfff0) - 0x20) & 0xfff0;
    this._renderMemory();
    const b = this.memRows.querySelectorAll('.dbg-byte')[(addr - this.memTop) & 0xffff];
    if (b) b.classList.add('dbg-flash');
  }

  // For Memory Search's "Who writes it?": a write watchpoint on addr
  // (unless one is there already), shown on the Breakpoints tab and in the
  // memory pane. The next write stops the CPU at the writing instruction.
  watchWrites(addr) {
    addr &= 0xffff;
    if (!this.dbg.breakpoints.some((bp) => bp.kind === 'write' && bp.enabled && bp.addr <= addr && bp.end >= addr && !bp.condition)) {
      this.dbg.addBreakpoint({ kind: 'write', addr, end: addr });
    }
    if (!this.isOpen) this.open();
    this._setTab('bps');
    this.showMemory(addr);
  }

  // The profile's T-states per address and their total (refetched at most
  // twice a second), or null when there's nothing to show.
  _heatData() {
    if (!this.heatView) return null;
    const now = performance.now();
    if (now - this._heatAt > 500) {
      this._heatAt = now;
      const p = this.machine.getProfile();
      if (p && p.totals.tstates) {
        let max = 0;
        for (const v of p.cycles) if (v > max) max = v;
        this._heat = { cycles: p.cycles, exec: p.exec, total: p.totals.tstates, max };
      } else this._heat = null;
    }
    return this._heat;
  }

  // Everything below reads memory as the CPU sees it, through the plain
  // bus (no watchpoint side effects).
  _read(a) {
    return this.machine.read8(a & 0xffff);
  }

  // The memory pane's byte at a in its view (-1: no ROM there).
  _memRead(a) {
    return this.memView === 'cpu' ? this._read(a) : this.machine.readView(a & 0xffff, this.memView);
  }

  _peekMem() {
    if (this.memView === 'cpu') return this.machine.peek(0, 0x10000);
    const out = new Int16Array(0x10000);
    for (let a = 0; a < 0x10000; a++) out[a] = this.machine.readView(a, this.memView);
    return out;
  }

  // The instruction at a in the disassembly's view. In the ROM view, an
  // address no ROM can map is a one-byte "--" row.
  _disAt(a, opts = {}) {
    a &= 0xffff;
    if (this.disView === 'cpu') return this.machine.disassemble(a, opts);
    const bytes = new Uint8Array(4);
    for (let i = 0; i < 4; i++) {
      const v = this.machine.readView((a + i) & 0xffff, this.disView);
      if (v < 0) {
        if (i === 0) return { addr: a, length: 1, bytes: [], none: true, text: '(no ROM here)', target: null, stepOver: false };
        break; // the instruction can't reach past the ROM's end anyway
      }
      bytes[i] = v;
    }
    return disassemble(bytes, a, opts);
  }

  _setDisView(view) {
    this.disView = view;
    storage.set('cpcemu.debugger.disView', view);
    for (const [v, b] of Object.entries(this.disViewBtns)) b.classList.toggle('active', v === view);
    this.disTitle.textContent = view === 'cpu' ? 'Disassembly' : `Disassembly · ${view.toUpperCase()}`;
    this._renderDisassembly();
  }

  _setMemView(view) {
    this.memView = view;
    storage.set('cpcemu.debugger.memView', view);
    this.prevMem = null; // the baseline was of the other view
    for (const [v, b] of Object.entries(this.memViewBtns)) b.classList.toggle('active', v === view);
    this.memHint.textContent = MEM_VIEW_HINTS[view];
    this._renderMemory();
  }

  _label(a) {
    return this.symbols.get(a) || (this.useFirmwareNames ? FIRMWARE[a] : null) || null;
  }

  _lookup(name) {
    const cpu = this.machine.getCpu();
    const up = name.toUpperCase();
    const regs = { PC: cpu.pc, SP: cpu.sp, IX: cpu.ix, IY: cpu.iy, HL: cpu.hl, DE: cpu.de, BC: cpu.bc };
    if (up in regs) return regs[up];
    for (const [addr, n] of this.symbols) if (n.toUpperCase() === up) return addr;
    for (const [addr, n] of Object.entries(FIRMWARE)) if (n === up.replace(/ /g, '_')) return Number(addr);
    return null;
  }

  // --- build --------------------------------------------------------------

  _build() {
    const btn = (label, title, fn, cls = '') => el('button', { type: 'button', class: `ed-btn ${cls}`, title, onclick: fn }, label);
    this.runBtn = btn('▶ Run', 'Run / Break (F5)', () => this.runOrBreak(), 'ed-primary dbg-run');
    this.statusEl = el('span', { class: 'dbg-status' });
    const toolbar = el('div', { class: 'ed-toolbar' },
      this.runBtn,
      btn('Step Into', 'One instruction (F7)', () => this.stepInto()),
      btn('Step Over', 'One instruction; CALLs, RSTs, DJNZ and repeating block instructions run to the next one (F8)', () => this.stepOver()),
      btn('Step Out', 'Run until the current routine returns (Shift+F8)', () => this.stepOut()),
      btn('Run to Cursor', 'Run until the selected line (F4)', () => this.runToCursor()),
      btn('Frame', 'Run to the end of the frame (the next 1/50 s); pauses first if running', () => this.host.frameAdvance()),
      el('span', { class: 'ed-sep' }),
      this.statusEl);

    // Disassembly
    this.disGoto = el('input', { class: 'dbg-input', placeholder: 'go to (Ctrl+G)', spellcheck: 'false', title: 'Address (hex), label or register' });
    this.disGoto.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      const a = parseValue(this.disGoto.value, (n) => this._lookup(n));
      if (a === null) { this.disGoto.classList.add('dbg-bad'); return; }
      this.disGoto.classList.remove('dbg-bad');
      this.disTop = a; this.cursor = a;
      this._renderDisassembly();
      this.disPane.focus();
    });
    const pcBtn = btn('PC', 'Show the current instruction', () => { this._followPc(true); this._renderDisassembly(); });
    const fwBox = el('input', { type: 'checkbox' });
    fwBox.checked = this.useFirmwareNames;
    fwBox.addEventListener('change', () => {
      this.useFirmwareNames = fwBox.checked;
      storage.set('cpcemu.debugger.firmwareNames', this.useFirmwareNames);
      this._renderDisassembly();
    });
    const heatBox = el('input', { type: 'checkbox' });
    heatBox.checked = this.heatView;
    heatBox.addEventListener('change', () => {
      this.heatView = heatBox.checked;
      this._heatAt = 0;
      storage.set('cpcemu.debugger.heat', this.heatView);
      this._renderDisassembly();
    });
    const beamBox = el('input', { type: 'checkbox' });
    beamBox.checked = this.beamView;
    beamBox.addEventListener('change', () => {
      this.beamView = beamBox.checked;
      storage.set('cpcemu.debugger.beam', this.beamView);
      if (this.host.isPaused()) this.host.redraw();
      this.refresh({});
    });
    const writesBox = el('input', { type: 'checkbox' });
    writesBox.checked = this.writesView;
    writesBox.addEventListener('change', () => {
      this.writesView = writesBox.checked;
      storage.set('cpcemu.debugger.writes', this.writesView);
      this._syncIoLog();
      if (this.writesView && this.tab !== 'writes') this._setTab('writes');
      if (this.host.isPaused()) this.host.redraw();
      this._renderWrites();
    });
    this.writesBox = writesBox;
    this.disRows = el('div', { class: 'dbg-rows' });
    this.disViewBtns = {};
    const disViews = el('span', { class: 'dbg-seg' });
    for (const [v, label, title] of MEM_VIEW_BUTTONS) {
      this.disViewBtns[v] = el('button', { type: 'button', class: `dbg-seg-btn${v === this.disView ? ' active' : ''}`, title: `Disassemble ${title.charAt(0).toLowerCase()}${title.slice(1)}`, onclick: () => this._setDisView(v) }, label);
      disViews.append(this.disViewBtns[v]);
    }
    this.disTitle = el('span', { class: 'dbg-pane-title' }, this.disView === 'cpu' ? 'Disassembly' : `Disassembly · ${this.disView.toUpperCase()}`);
    this.disPane = el('div', { class: 'dbg-pane dbg-dis', tabindex: '0' },
      el('div', { class: 'dbg-pane-head' }, this.disTitle, this.disGoto, pcBtn, disViews,
        el('label', { class: 'dbg-check', title: 'Show firmware jumpblock names' }, fwBox, ' firmware names'),
        el('label', { class: 'dbg-check', title: 'Tint each instruction by its share of the time the Profiler (Debug > Profiler) recorded' }, heatBox, ' heat'),
        el('label', { class: 'dbg-check', title: 'While paused, show the frame as far as the beam has drawn it, and where the beam is' }, beamBox, ' beam'),
        el('label', { class: 'dbg-check', title: 'Mark on the screen the lines where the Gate Array, CRTC or Plus palette were written, and list the writes in the Writes tab' }, writesBox, ' writes')),
      el('div', { class: 'dbg-rows-wrap' }, this.disRows, this.disBar = this._addrBar(0x10000, (a) => { this.disTop = a; this._renderDisassembly(); })));
    const disWheel = (e) => { e.preventDefault(); this._scrollDis(Math.sign(e.deltaY) * 3); };
    this.disRows.addEventListener('wheel', disWheel, { passive: false });
    this.disBar.addEventListener('wheel', disWheel, { passive: false });
    this.disPane.addEventListener('keydown', (e) => this._disKey(e));

    // Memory
    this.memGoto = el('input', { class: 'dbg-input', placeholder: 'address', spellcheck: 'false', title: 'Address (hex), label or register' });
    this.memGoto.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      const a = parseValue(this.memGoto.value, (n) => this._lookup(n));
      if (a === null) { this.memGoto.classList.add('dbg-bad'); return; }
      this.memGoto.classList.remove('dbg-bad');
      this.memTop = a & 0xfff0;
      this._renderMemory();
    });
    this.memViewBtns = {};
    const memViews = el('span', { class: 'dbg-seg' });
    for (const [v, label, title] of MEM_VIEW_BUTTONS) {
      this.memViewBtns[v] = el('button', { type: 'button', class: `dbg-seg-btn${v === this.memView ? ' active' : ''}`, title, onclick: () => this._setMemView(v) }, label);
      memViews.append(this.memViewBtns[v]);
    }
    this.memHint = el('span', { class: 'dbg-hint' }, MEM_VIEW_HINTS[this.memView]);
    this.memRows = el('div', { class: 'dbg-rows dbg-mem-rows' });
    this.memBar = this._addrBar(0x1000, (line) => { this.memTop = line << 4; this._renderMemory(); });
    const memWheel = (e) => { e.preventDefault(); this.memTop = (this.memTop + Math.sign(e.deltaY) * 0x30) & 0xfff0; this._renderMemory(); };
    this.memRows.addEventListener('wheel', memWheel, { passive: false });
    this.memBar.addEventListener('wheel', memWheel, { passive: false });
    this.memPane = el('div', { class: 'dbg-pane dbg-mem' },
      el('div', { class: 'dbg-pane-head' }, el('span', { class: 'dbg-pane-title' }, 'Memory'), this.memGoto, memViews, this.memHint),
      el('div', { class: 'dbg-rows-wrap' }, this.memRows, this.memBar));

    // Side tabs
    this.tabBtns = {};
    const tabBar = el('div', { class: 'dbg-tabs' });
    for (const [id, label] of [['regs', 'Registers'], ['bps', 'Breakpoints'], ['watch', 'Watch'], ['hw', 'Hardware'], ['writes', 'Writes']]) {
      this.tabBtns[id] = el('button', { type: 'button', class: 'dbg-tab', onclick: () => this._setTab(id) }, label);
      tabBar.append(this.tabBtns[id]);
    }
    this.regsPane = el('div', { class: 'dbg-side-body' });
    this.bpsPane = el('div', { class: 'dbg-side-body' });
    this.watchPane = el('div', { class: 'dbg-side-body' });
    this.hwPane = el('div', { class: 'dbg-side-body dbg-hw' });
    this.writesPane = el('div', { class: 'dbg-side-body dbg-writes' });
    this.side = el('div', { class: 'dbg-side' }, tabBar, this.regsPane, this.bpsPane, this.watchPane, this.hwPane, this.writesPane);

    const left = el('div', { class: 'dbg-left' }, this.disPane, this._buildSplit(), this.memPane);
    const main = el('div', { class: 'dbg-main' }, left, this.side);
    this._buildChrome([toolbar, main]);
    this.root.addEventListener('keydown', (e) => this._onKey(e));
    // The row containers too: dragging the split changes them, not main.
    const ro = new ResizeObserver(() => { if (this.isOpen) { this._measureRows(); this._renderDisassembly(); this._renderMemory(); } });
    for (const n of [main, this.disRows, this.memRows]) ro.observe(n);
    this._buildBreakpointForm();
    this._buildWatchForm();
    this._setTab(this.tab);
  }

  _setTab(id) {
    this.tab = id;
    storage.set('cpcemu.debugger.tab', id);
    for (const [k, b] of Object.entries(this.tabBtns)) b.classList.toggle('active', k === id);
    this.regsPane.hidden = id !== 'regs';
    this.bpsPane.hidden = id !== 'bps';
    this.watchPane.hidden = id !== 'watch';
    this.hwPane.hidden = id !== 'hw';
    this.writesPane.hidden = id !== 'writes';
    if (id === 'hw') this._renderHardware();
    if (id === 'writes') this._renderWrites();
    if (id === 'watch') this._renderWatches();
  }

  // --- control ------------------------------------------------------------

  runOrBreak() {
    if (this.host.isPaused()) {
      this.dbg.resume();
      this.host.resume();
    } else {
      this.dbg.cancelStepping();
      this.host.pause();
    }
    this.refresh({ follow: true });
  }

  _stepped() {
    this.host.redraw(); // the beam has moved on (shown with the "beam" box)
    this.refresh({ follow: true, reason: this.dbg.lastBreak });
  }

  stepInto() {
    if (!this.host.isPaused()) this.host.pause();
    this._baseline();
    this._stepped(this.dbg.stepInto());
  }

  stepOver() {
    if (!this.host.isPaused()) this.host.pause();
    this._baseline();
    const r = this.dbg.stepOver();
    if (r) this._stepped(r);
    else this._runStepping();
  }

  stepOut() {
    if (!this.host.isPaused()) this.host.pause();
    this.dbg.stepOut();
    this._runStepping();
  }

  runToCursor() {
    if (this.cursor === null) return;
    if (!this.host.isPaused()) this.host.pause();
    this.dbg.runTo(this.cursor);
    this._runStepping();
  }

  // Step over / out / run to: the frame loop runs until the debugger stops it.
  _runStepping() {
    this.host.resume();
    this.refresh({});
  }

  // --- keys ---------------------------------------------------------------

  _onKey(e) {
    if (e.target.closest('input') && !/^F\d/.test(e.key)) return;
    let handled = true;
    if (e.key === 'F5') this.runOrBreak();
    else if (e.key === 'F7') this.stepInto();
    else if (e.key === 'F8' && e.shiftKey) this.stepOut();
    else if (e.key === 'F8') this.stepOver();
    else if (e.key === 'F4') this.runToCursor();
    else if ((e.ctrlKey || e.metaKey) && (e.key === 'g' || e.key === 'G')) { this.disGoto.focus(); this.disGoto.select(); }
    else handled = false;
    if (handled) { e.preventDefault(); e.stopPropagation(); }
  }

  _disKey(e) {
    if (e.target !== this.disPane) return;
    const lines = this._disLines;
    if (!lines || !lines.length) return;
    let i = lines.findIndex((l) => l.addr === this.cursor);
    if (e.key === 'ArrowDown') {
      if (i < 0) i = 0; else if (i >= lines.length - 2) this._scrollDis(1); else i++;
      this.cursor = this._disLines[Math.min(i, this._disLines.length - 1)].addr;
    } else if (e.key === 'ArrowUp') {
      if (i <= 0) { this._scrollDis(-1); i = 0; } else i--;
      this.cursor = this._disLines[i].addr;
    } else if (e.key === 'PageDown') { this._scrollDis(lines.length - 2); }
    else if (e.key === 'PageUp') { this._scrollDis(-(lines.length - 2)); }
    else if (e.key === ' ' && this.cursor !== null) { this.dbg.toggleExecBreakpoint(this.cursor); }
    else return;
    e.preventDefault();
    this._renderDisassembly();
  }

  // --- rendering ------------------------------------------------------------

  refresh({ follow = false, live = false, reason = null } = {}) {
    if (!this.root) return;
    const paused = this.host.isPaused();
    // Execution starts: what changes from here is highlighted at the stop.
    if (!paused && this._wasPaused) this._baseline();
    this._wasPaused = paused;
    this.runBtn.textContent = paused ? '▶ Run' : '⏸ Break';
    this.root.classList.toggle('dbg-running', !paused);
    if (!paused) {
      this.statusEl.textContent = 'Running';
      this.statusEl.className = 'dbg-status dbg-status-run';
    } else {
      const r = reason || this.dbg.lastBreak;
      const pc = this.machine.getCpu().pc;
      let text = `Stopped at ${hex4(pc)}`;
      if (r && r.pc === pc) {
        text += ` · ${REASONS[r.type] || r.type}`;
        if (r.hits > 1) text += ` (hit ${r.hits})`;
        if (r.addr !== undefined) text += ` ${hex4(r.addr)} = ${hex2(r.value)}`;
        if (r.port !== undefined) text += ` ${hex4(r.port)}${r.value !== undefined ? ` = ${hex2(r.value)}` : ''}`;
        if (r.from !== undefined && r.from >= 0 && r.type !== 'interrupt') text += ` by ${hex4(r.from)}`;
      }
      if (this.beamView) {
        const b = this.machine.getBeam();
        text += b.y < 0 ? ' · beam: in retrace' : ` · beam: line ${b.y}, char ${Math.floor(b.x / 16)}`;
      }
      this.statusEl.textContent = text;
      this.statusEl.className = 'dbg-status dbg-status-stop';
    }
    if (follow) this._followPc(false);
    this._renderDisassembly();
    this._renderRegisters(live);
    this._renderMemory(live);
    this._renderBreakpoints();
    this._renderWatches(live);
    if (this.tab === 'hw') this._renderHardware();
    this._syncIoLog();
    if (this.tab === 'writes') this._renderWrites();
  }

  // Remembers registers and memory as execution starts, so the next stop
  // can highlight what changed.
  _baseline() {
    this.prevRegs = this._regValues();
    this.prevMem = this._peekMem();
    this.prevWatch = this.watches.map((w) => this.dbg.evaluate(w).value);
  }

  // The bar between the disassembly and memory panes: dragging it sets the
  // memory pane's share of the column (kept as a fraction, so the split
  // stays proportional when the window is resized or popped out);
  // double-click puts back the default 3:2.
  _buildSplit() {
    const DEFAULT = 0.4;
    const MIN_PX = 100; // a pane's header and about 4 rows
    const saved = storage.get('cpcemu.debugger.memSplit');
    const apply = (f) => {
      this.memSplit = f;
      this.disPane.style.flex = `${1 - f} 1 0`;
      this.memPane.style.flex = `${f} 1 0`;
    };
    apply(typeof saved === 'number' && saved >= 0.1 && saved <= 0.9 ? saved : DEFAULT);
    const split = el('div', { class: 'dbg-split', title: 'Drag to resize the panes; double-click to reset' });
    // Redraws the panes itself, once per frame of the Debugger's own window:
    // the ResizeObserver lives in the main page and is late for a popped-out
    // window, which left the new space blank for a while.
    let redraw = false;
    const scheduleRedraw = () => {
      if (redraw) return;
      redraw = true;
      split.ownerDocument.defaultView.requestAnimationFrame(() => { redraw = false; this._onResized(); });
    };
    let rect = null;
    split.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      split.setPointerCapture(e.pointerId);
      split.classList.add('dbg-dragging');
      rect = split.parentNode.getBoundingClientRect();
    });
    split.addEventListener('pointermove', (e) => {
      if (!rect) return;
      const avail = rect.height - split.offsetHeight;
      if (avail < 2 * MIN_PX) return;
      const mem = Math.min(avail - MIN_PX, Math.max(MIN_PX, rect.bottom - e.clientY - split.offsetHeight / 2));
      apply(mem / avail);
      scheduleRedraw();
    });
    const end = () => {
      if (!rect) return;
      rect = null;
      split.classList.remove('dbg-dragging');
      storage.set('cpcemu.debugger.memSplit', this.memSplit);
      scheduleRedraw();
    };
    split.addEventListener('pointerup', end);
    split.addEventListener('pointercancel', end);
    split.addEventListener('dblclick', () => { apply(DEFAULT); storage.set('cpcemu.debugger.memSplit', DEFAULT); scheduleRedraw(); });
    return split;
  }

  // A drawn scrollbar (a track and a thumb) whose thumb position stands
  // for a position in 0..span-1 (an address, or a 16-byte memory line).
  // Clicking or dragging calls onPick, once per animation frame; _syncBar
  // moves the thumb through a CSS variable, without measuring anything.
  // (A native scroll box needed a 1.2-million-pixel filler for the 64K
  // and cost real CPU on every redraw.)
  _addrBar(span, onPick) {
    const bar = el('div', { class: 'dbg-vscroll' }, el('div', { class: 'dbg-vthumb' }));
    bar._span = span;
    bar._pos = -1;
    let rect = null;
    let pending = -1;
    const pick = (e) => {
      const frac = Math.min(1, Math.max(0, (e.clientY - rect.top - 12) / Math.max(1, rect.height - 24)));
      const first = pending < 0;
      pending = Math.round(frac * (span - 1));
      if (first) {
        bar.ownerDocument.defaultView.requestAnimationFrame(() => { const p = pending; pending = -1; onPick(p); });
      }
    };
    bar.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      bar.setPointerCapture(e.pointerId);
      bar.classList.add('dbg-dragging');
      rect = bar.getBoundingClientRect();
      pick(e);
    });
    bar.addEventListener('pointermove', (e) => { if (rect) pick(e); });
    const end = () => { rect = null; bar.classList.remove('dbg-dragging'); };
    bar.addEventListener('pointerup', end);
    bar.addEventListener('pointercancel', end);
    return bar;
  }

  _syncBar(bar, pos) {
    if (pos === bar._pos) return;
    bar._pos = pos;
    bar.style.setProperty('--pos', pos / (bar._span - 1));
  }

  // Row counts come from the ResizeObserver in _build, so a redraw never
  // has to measure the panes.
  _visibleRows(container, rowHeight = 18) {
    const cached = container === this.disRows ? this._disRowsN : container === this.memRows ? this._memRowsN : 0;
    if (cached) return cached;
    return Math.max(4, Math.floor((container.clientHeight || 300) / rowHeight));
  }

  _measureRows() {
    this._disRowsN = 0;
    this._memRowsN = 0;
    this._disRowsN = this._visibleRows(this.disRows);
    this._memRowsN = this._visibleRows(this.memRows);
  }

  // Keeps PC in view, a few lines below the top.
  _followPc(force) {
    const pc = this.machine.getCpu().pc;
    const lines = this._disLines || [];
    const visible = lines.slice(0, Math.max(0, lines.length - 2)).some((l) => l.addr === pc);
    if (visible && !force) return;
    this.disTop = this._backInstructions(pc, 4);
  }

  // The address `count` instructions before `addr`: decodes forward from
  // several earlier start points and takes the one whose instruction
  // stream lands exactly on addr (Z80 code resynchronises within a few
  // instructions).
  _backInstructions(addr, count) {
    for (let back = count * 4; back >= count; back--) {
      const starts = [];
      let a = (addr - back) & 0xffff;
      for (let guard = 0; guard < back + 4; guard++) {
        if (a === addr) break;
        starts.push(a);
        a = (a + this._disAt(a).length) & 0xffff;
        if (((addr - a) & 0xffff) > back) { a = -1; break; } // overshot
      }
      if (a === addr && starts.length >= count) return starts[starts.length - count];
    }
    return (addr - count) & 0xffff;
  }

  _scrollDis(delta) {
    if (delta > 0) {
      let a = this.disTop;
      for (let i = 0; i < delta; i++) a = (a + this._disAt(a).length) & 0xffff;
      this.disTop = a;
    } else if (delta < 0) {
      this.disTop = this._backInstructions(this.disTop, -delta);
    }
    this._renderDisassembly();
  }

  _renderDisassembly() {
    if (!this.disRows) return;
    const m = this.machine;
    const pc = m.getCpu().pc;
    const rows = this._visibleRows(this.disRows);
    const label = (a) => this._label(a);
    const lines = [];
    let a = this.disTop;
    for (let i = 0; i < rows; i++) {
      const d = this._disAt(a, { label });
      lines.push(d);
      a = (a + d.length) & 0xffff;
    }
    this._disLines = lines;
    const heat = this._heatData();
    this.disRows.classList.toggle('dbg-with-heat', !!heat);
    const frag = document.createDocumentFragment();
    for (const d of lines) {
      const bp = this.dbg.breakpoints.find((b) => b.kind === 'exec' && d.addr >= b.addr && d.addr <= b.end);
      const name = this._label(d.addr);
      const row = el('div', { class: `dbg-row${d.addr === pc ? ' dbg-pc' : ''}${d.addr === this.cursor ? ' dbg-cursor' : ''}` },
        el('span', { class: `dbg-gutter${bp ? (bp.enabled ? ' dbg-bp' : ' dbg-bp-off') : ''}${bp && (bp.condition || bp.after > 1) ? ' dbg-bp-cond' : ''}`,
          title: bp && bp.condition ? `Breakpoint if ${bp.condition} (click or Space to remove)` : 'Breakpoint (click or Space)' }),
        heat ? this._heatCell(heat, d.addr) : '',
        el('span', { class: 'dbg-addr' }, hex4(d.addr).slice(1)),
        el('span', { class: 'dbg-bytes' }, d.none ? '--' : d.bytes.map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ')),
        el('span', { class: 'dbg-label' }, name ? `${name}:` : ''),
        el('span', { class: 'dbg-text' }, this._highlight(d.text)));
      row.firstChild.addEventListener('click', (e) => { e.stopPropagation(); this.dbg.toggleExecBreakpoint(d.addr); });
      row.addEventListener('click', () => { this.cursor = d.addr; this._renderDisassembly(); this.disPane.focus(); });
      row.addEventListener('dblclick', () => { if (d.target !== null) { this.disTop = d.target; this.cursor = d.target; this._renderDisassembly(); } });
      if (d.target !== null) row.title = `double-click to follow to ${hex4(d.target)}`;
      frag.append(row);
    }
    this.disRows.replaceChildren(frag);
    this._syncBar(this.disBar, this.disTop);
  }

  _heatCell(heat, addr) {
    const v = heat.cycles[addr];
    const cell = el('span', { class: 'dbg-heat' });
    if (v > 0) {
      const [r, g, b] = heatColour(heatLevel(v, heat.max));
      cell.style.background = `rgb(${r},${g},${b})`;
      cell.title = `${heat.exec[addr]} runs, ${v} T-states (${((v / heat.total) * 100).toFixed(2)}% of the time recorded)`;
    }
    return cell;
  }

  // Mnemonic in one colour, operands in another.
  _highlight(text) {
    const sp = text.indexOf(' ');
    if (sp < 0) return el('span', { class: 'dbg-mn' }, text);
    const f = document.createDocumentFragment();
    f.append(el('span', { class: 'dbg-mn' }, text.slice(0, sp + 1)), el('span', { class: 'dbg-op' }, text.slice(sp + 1)));
    return f;
  }

  _regValues() {
    const c = this.machine.getCpu();
    return {
      AF: c.af, BC: c.bc, DE: c.de, HL: c.hl,
      "AF'": (c.a_ << 8) | c.f_, "BC'": (c.b_ << 8) | c.c_, "DE'": (c.d_ << 8) | c.e_, "HL'": (c.h_ << 8) | c.l_,
      IX: c.ix, IY: c.iy, SP: c.sp, PC: c.pc, I: c.i, R: c.r,
    };
  }

  _setReg(name, v) {
    const hi = (v >> 8) & 0xff;
    const lo = v & 0xff;
    const set = {
      AF: { af: v }, BC: { bc: v }, DE: { de: v }, HL: { hl: v },
      "AF'": { a_: hi, f_: lo }, "BC'": { b_: hi, c_: lo }, "DE'": { d_: hi, e_: lo }, "HL'": { h_: hi, l_: lo },
      IX: { ix: v }, IY: { iy: v }, SP: { sp: v }, PC: { pc: v, halted: false }, I: { i: lo }, R: { r: lo },
    }[name];
    if (set) this.machine.setCpu(set);
  }

  // Click a value to edit it (only while stopped).
  _editable(text, onSet, width = 4) {
    const span = el('span', { class: 'dbg-val dbg-editable', title: 'Click to change' }, text);
    span.addEventListener('click', () => {
      if (!this.host.isPaused()) return;
      const input = el('input', { class: 'dbg-edit', value: text.replace(/^&/, ''), spellcheck: 'false', maxlength: String(width + 1) });
      input.style.width = `${width + 1.5}ch`;
      const done = (commit) => {
        if (commit) {
          const v = parseValue(input.value);
          if (v !== null) onSet(v);
        }
        this.refresh({});
      };
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); done(true); }
        else if (e.key === 'Escape') { e.preventDefault(); done(false); }
      });
      input.addEventListener('blur', () => done(true));
      span.replaceWith(input);
      input.focus();
      input.select();
    });
    return span;
  }

  _renderRegisters(live) {
    if (!this.regsPane) return;
    const c = this.machine.getCpu();
    const v = this._regValues();
    const prev = live ? null : this.prevRegs;
    const cell = (name) => {
      const wide = name !== 'I' && name !== 'R';
      const text = wide ? hex4(v[name]) : hex2(v[name]);
      const changed = prev && prev[name] !== v[name];
      const val = this._editable(text, (x) => this._setReg(name, x), wide ? 4 : 2);
      if (changed) val.classList.add('dbg-changed');
      return el('div', { class: 'dbg-reg' }, el('span', { class: 'dbg-reg-name' }, name), val);
    };
    const grid = el('div', { class: 'dbg-reg-grid' },
      ...['AF', 'BC', 'DE', 'HL', "AF'", "BC'", "DE'", "HL'", 'IX', 'IY', 'SP', 'PC'].map(cell));

    const flags = el('div', { class: 'dbg-flags' });
    ['S', 'Z', 'Y', 'H', 'X', 'P', 'N', 'C'].forEach((f, i) => {
      const bit = 7 - i;
      const on = (c.f >> bit) & 1;
      const b = el('button', { type: 'button', class: `dbg-flag${on ? ' on' : ''}`, title: `${f} flag (click to toggle)` }, f);
      b.addEventListener('click', () => { if (this.host.isPaused()) { this.machine.setCpu({ f: this.machine.getCpu().f ^ (1 << bit) }); this.refresh({}); } });
      flags.append(b);
    });

    const misc = el('div', { class: 'dbg-reg-grid dbg-reg-misc' },
      cell('I'), cell('R'),
      el('div', { class: 'dbg-reg' }, el('span', { class: 'dbg-reg-name' }, 'IM'), el('span', { class: 'dbg-val' }, String(c.im))),
      el('div', { class: 'dbg-reg' }, el('span', { class: 'dbg-reg-name' }, 'IFF'), el('span', { class: 'dbg-val' }, `${c.iff1 ? 1 : 0}/${c.iff2 ? 1 : 0}`)),
      el('div', { class: 'dbg-reg' }, el('span', { class: 'dbg-reg-name' }, 'HALT'), el('span', { class: 'dbg-val' }, c.halted ? 'yes' : 'no')),
      el('div', { class: 'dbg-reg' }, el('span', { class: 'dbg-reg-name' }, 'INT'), el('span', { class: 'dbg-val' }, c.interruptLine ? 'on' : 'off')));

    const stack = el('div', { class: 'dbg-stack' });
    for (let i = 0; i < 8; i++) {
      const a = (c.sp + i * 2) & 0xffff;
      const w = this._read(a) | (this._read(a + 1) << 8);
      const name = this._label(w);
      const row = el('div', { class: 'dbg-stack-row', title: 'Click to show in the disassembly' },
        el('span', { class: 'dbg-addr' }, hex4(a).slice(1)), el('span', { class: 'dbg-val' }, hex4(w)), el('span', { class: 'dbg-label' }, name || ''));
      row.addEventListener('click', () => { this.disTop = w; this.cursor = w; this._renderDisassembly(); });
      stack.append(row);
    }
    const mem = this.machine.getMemoryMap();
    const mapping = el('div', { class: 'dbg-mapping' },
      `RAM ${mem.bankMap.join(' ')} · lower ROM ${mem.lowerRomEnabled ? 'on' : 'off'} · upper ROM ${mem.upperRomEnabled ? `${mem.upperRomSelect}` : 'off'}`);

    this.regsPane.replaceChildren(grid, el('div', { class: 'dbg-sub' }, 'Flags'), flags, misc,
      el('div', { class: 'dbg-sub' }, 'Memory map'), mapping,
      el('div', { class: 'dbg-sub' }, 'Stack'), stack);
  }

  _renderMemory(live) {
    if (!this.memRows) return;
    const rows = this._visibleRows(this.memRows);
    const prev = live ? null : this.prevMem;
    const frag = document.createDocumentFragment();
    for (let r = 0; r < rows; r++) {
      const base = (this.memTop + r * 16) & 0xffff;
      const row = el('div', { class: 'dbg-row dbg-mem-row' }, el('span', { class: 'dbg-addr' }, hex4(base).slice(1)));
      const hexes = el('span', { class: 'dbg-hex' });
      let ascii = '';
      for (let i = 0; i < 16; i++) {
        const a = (base + i) & 0xffff;
        const v = this._memRead(a);
        if (v < 0) { // ROM view, no ROM here
          hexes.append(el('span', { class: 'dbg-byte dbg-none' }, '--'));
          ascii += ' ';
          continue;
        }
        const b = el('span', { class: `dbg-byte${prev && prev[a] !== v ? ' dbg-changed' : ''}` }, v.toString(16).toUpperCase().padStart(2, '0'));
        if (this.memView !== 'rom') b.addEventListener('click', () => this._editByte(b, a));
        hexes.append(b);
        ascii += v >= 32 && v < 127 ? String.fromCharCode(v) : '·';
      }
      row.append(hexes, el('span', { class: 'dbg-ascii' }, ascii));
      frag.append(row);
    }
    this.memRows.replaceChildren(frag);
    this._syncBar(this.memBar, this.memTop >> 4);
  }

  _editByte(span, addr) {
    if (!this.host.isPaused()) return;
    const input = el('input', { class: 'dbg-edit', value: span.textContent, spellcheck: 'false', maxlength: '2' });
    input.style.width = '3ch';
    const done = (commit, advance = false) => {
      if (commit && /^[0-9a-f]{1,2}$/i.test(input.value)) {
        // CPU view: through the bus (RAM under any ROM, or an ASIC
        // register); RAM view: the RAM, even under the ASIC page.
        if (this.memView === 'ram') this.machine.writeRam(addr, parseInt(input.value, 16));
        else this.machine.write8(addr, parseInt(input.value, 16));
        if (this.prevMem) this.prevMem[addr] = this._memRead(addr);
      }
      this._renderMemory();
      this._renderDisassembly();
      if (advance) {
        const next = this.memRows.querySelectorAll('.dbg-byte')[((addr + 1 - this.memTop) & 0xffff)];
        if (next) next.click();
      }
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); done(true); }
      else if (e.key === 'Tab') { e.preventDefault(); done(true, true); }
      else if (e.key === 'Escape') { e.preventDefault(); done(false); }
    });
    input.addEventListener('blur', () => { if (input.isConnected) done(true); });
    span.replaceWith(input);
    input.focus();
    input.select();
  }

  // --- breakpoints tab --------------------------------------------------------

  _buildBreakpointForm() {
    this.bpKind = el('select', { class: 'dbg-input' }, ...KINDS.map(([v, l]) => el('option', { value: v }, l)));
    this.bpAddr = el('input', { class: 'dbg-input', placeholder: '&4000 or &4000-&40FF', spellcheck: 'false' });
    this.bpCond = el('input', { class: 'dbg-input', placeholder: 'condition (optional), e.g. A==3 && (HL)>&80', spellcheck: 'false' });
    this.bpAfter = el('input', { class: 'dbg-input dbg-after', type: 'number', min: '0', placeholder: 'hit #', title: 'Stop from this hit on (empty: every hit)' });
    const hint = el('div', { class: 'dbg-hint' });
    const setHint = () => {
      const kind = this.bpKind.value;
      const port = kind === 'in' || kind === 'out';
      this.bpAddr.placeholder = port ? '&F4xx (x = any)' : '&4000 or &4000-&40FF';
      hint.textContent = (port ? 'Port: hex digits, x for any. Two digits mean the high byte (&F4 = &F4xx).'
        : 'Address or range (hex), a label, or a register (HL, PC...).')
        + ' Condition: stops only when it holds.' + CONTEXT_HELP[kind];
      this.bpCond.title = EXPR_HELP + CONTEXT_HELP[kind];
      this._checkInput(this.bpCond, kind);
    };
    this.bpKind.addEventListener('change', setHint);
    this.bpCond.addEventListener('input', () => this._checkInput(this.bpCond, this.bpKind.value));
    setHint();
    const add = () => {
      const kind = this.bpKind.value;
      let spec = null;
      if (kind === 'in' || kind === 'out') {
        const p = parsePort(this.bpAddr.value);
        if (p) spec = { kind, addr: p.addr, mask: p.mask };
      } else {
        const [a, b] = this.bpAddr.value.split(/\s*[-–]\s*/);
        const start = parseValue(a, (n) => this._lookup(n));
        const end = b === undefined ? start : parseValue(b, (n) => this._lookup(n));
        if (start !== null && end !== null) spec = { kind, addr: start, end: Math.max(start, end) };
      }
      if (!spec) { this.bpAddr.classList.add('dbg-bad'); return; }
      this.bpAddr.classList.remove('dbg-bad');
      if (!this._checkInput(this.bpCond, kind)) return;
      spec.condition = this.bpCond.value.trim();
      spec.after = Number(this.bpAfter.value) || 0;
      this.bpAddr.value = '';
      this.bpCond.value = '';
      this.bpAfter.value = '';
      this.dbg.addBreakpoint(spec);
    };
    for (const input of [this.bpAddr, this.bpCond, this.bpAfter]) input.addEventListener('keydown', (e) => { if (e.key === 'Enter') add(); });
    this.intBox = el('input', { type: 'checkbox' });
    this.intBox.addEventListener('change', () => this.dbg.setBreakOnInterrupt(this.intBox.checked));
    this.bpList = el('div', { class: 'dbg-bp-list' });
    this.bpsPane.replaceChildren(
      el('div', { class: 'dbg-bp-form' }, this.bpKind, this.bpAddr, el('button', { type: 'button', class: 'ed-btn ed-primary', onclick: add }, 'Add')),
      el('div', { class: 'dbg-bp-form' }, this.bpCond, this.bpAfter),
      hint,
      el('label', { class: 'dbg-check dbg-int' }, this.intBox, ' Break on interrupt'),
      this.bpList,
      el('div', { class: 'dbg-bp-actions' },
        el('button', { type: 'button', class: 'ed-btn dbg-clear', onclick: () => this.dbg.resetHits() }, 'Reset hits'),
        el('button', { type: 'button', class: 'ed-btn dbg-clear', onclick: () => this.dbg.clearBreakpoints() }, 'Remove all')));
  }

  // Marks an expression input bad (with the error as its title) unless it
  // is empty or compiles for this kind (null: a watch). Returns whether OK.
  _checkInput(input, kind) {
    const text = input.value.trim();
    const error = text ? this.dbg.checkExpression(text, kind) : null;
    input.classList.toggle('dbg-bad', !!error);
    input.dataset.error = error || '';
    if (error) input.title = error;
    else if (kind) input.title = EXPR_HELP + CONTEXT_HELP[kind];
    else input.title = EXPR_HELP;
    return !error;
  }

  _renderBreakpoints() {
    if (!this.bpList) return;
    // Not under an inline edit (the live refresh runs while running).
    if (this.bpList.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return;
    this.intBox.checked = this.dbg.breakOnInterrupt;
    this.dbg.refreshHits();
    const kindLabel = Object.fromEntries(KINDS);
    if (!this.dbg.breakpoints.length) {
      this.bpList.replaceChildren(el('div', { class: 'dbg-empty' }, 'No breakpoints. Click the left edge of a disassembly line, or add one above.'));
      return;
    }
    this.bpList.replaceChildren(...this.dbg.breakpoints.map((bp) => {
      const box = el('input', { type: 'checkbox' });
      box.checked = bp.enabled;
      box.addEventListener('change', () => this.dbg.setBreakpointEnabled(bp.id, box.checked));
      const where = bp.kind === 'in' || bp.kind === 'out' ? portText(bp)
        : bp.end > bp.addr ? `${hex4(bp.addr)}-${hex4(bp.end)}` : hex4(bp.addr);
      const name = bp.kind === 'exec' ? this._label(bp.addr) : null;
      const hits = el('span', { class: 'dbg-bp-hits', title: `Counted hits${bp.after > 1 ? `; stops from hit ${bp.after}` : ''} (click to reset)` },
        `${bp.hits}${bp.after > 1 ? `/${bp.after}` : ''}`);
      hits.addEventListener('click', () => this.dbg.resetHits(bp.id));
      const row = el('div', { class: `dbg-bp-row${bp.enabled ? '' : ' off'}` },
        box,
        el('span', { class: `dbg-bp-kind k-${bp.kind}` }, kindLabel[bp.kind]),
        el('span', { class: 'dbg-val' }, where + (name ? ` ${name}` : '')),
        hits,
        el('button', { type: 'button', class: 'ed-winbtn dbg-bp-del', title: 'Remove', onclick: () => this.dbg.removeBreakpoint(bp.id) }, '×'));
      if (bp.kind === 'exec') {
        row.querySelector('.dbg-val').addEventListener('click', () => { this.disTop = bp.addr; this.cursor = bp.addr; this._renderDisassembly(); });
      }
      const cond = el('span', { class: `dbg-bp-cond-text${bp.condition ? '' : ' empty'}${bp.error ? ' dbg-bad-text' : ''}`,
        title: bp.error ? `${bp.error} -- stops at every hit until fixed` : 'Click to change the condition' },
      bp.condition ? `if ${bp.condition}` : 'add a condition');
      cond.addEventListener('click', () => this._editCondition(cond, bp));
      const after = el('span', { class: 'dbg-bp-after', title: 'Click to set the hit it stops from' }, bp.after > 1 ? `from hit ${bp.after}` : 'every hit');
      after.addEventListener('click', () => this._editAfter(after, bp));
      const sub = el('div', { class: 'dbg-bp-sub' }, cond, after);
      if (bp.error) sub.append(el('div', { class: 'dbg-bp-error' }, bp.error));
      return el('div', { class: 'dbg-bp-item' }, row, sub);
    }));
  }

  _editCondition(span, bp) {
    const input = el('input', { class: 'dbg-input dbg-cond-edit', value: bp.condition, spellcheck: 'false', placeholder: 'empty: always' });
    let finished = false;
    const done = (commit) => {
      if (finished) return;
      if (commit && !this._checkInput(input, bp.kind)) return;
      finished = true;
      input.replaceWith(span);
      if (commit && input.value.trim() !== bp.condition) this.dbg.setBreakpointCondition(bp.id, input.value);
      else this._renderBreakpoints();
    };
    input.addEventListener('input', () => this._checkInput(input, bp.kind));
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); done(true); }
      else if (e.key === 'Escape') { e.preventDefault(); done(false); }
    });
    input.addEventListener('blur', () => { if (!finished) { if (this._checkInput(input, bp.kind)) done(true); else done(false); } });
    span.replaceWith(input);
    input.focus();
    this._checkInput(input, bp.kind);
  }

  _editAfter(span, bp) {
    const input = el('input', { class: 'dbg-input dbg-after', type: 'number', min: '0', value: bp.after > 1 ? String(bp.after) : '' });
    let finished = false;
    const done = (commit) => {
      if (finished) return;
      finished = true;
      input.replaceWith(span);
      if (commit) this.dbg.setBreakpointAfter(bp.id, Number(input.value) || 0);
      else this._renderBreakpoints();
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); done(true); }
      else if (e.key === 'Escape') { e.preventDefault(); done(false); }
    });
    input.addEventListener('blur', () => done(true));
    span.replaceWith(input);
    input.focus();
    input.select();
  }

  // --- watch tab ------------------------------------------------------------------

  _buildWatchForm() {
    this.watchInput = el('input', { class: 'dbg-input', placeholder: 'expression, e.g. HL, (IX+2), DEEK(&BE80)', spellcheck: 'false', title: EXPR_HELP });
    this.watchInput.addEventListener('input', () => this._checkInput(this.watchInput, null));
    const add = () => {
      const text = this.watchInput.value.trim();
      if (!text || !this._checkInput(this.watchInput, null)) return;
      this.watches.push(text);
      if (this.prevWatch) this.prevWatch.push(this.dbg.evaluate(text).value);
      this._saveWatches();
      this.watchInput.value = '';
      this._renderWatches();
    };
    this.watchInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') add(); });
    this.watchList = el('div', { class: 'dbg-watch-list' });
    this.watchPane.replaceChildren(
      el('div', { class: 'dbg-bp-form' }, this.watchInput, el('button', { type: 'button', class: 'ed-btn ed-primary', onclick: add }, 'Add')),
      el('div', { class: 'dbg-hint' }, 'Values as of now: at each stop and step, and a few times a second while running. Orange: changed since the last Run or step.'),
      this.watchList);
  }

  _saveWatches() {
    storage.set('cpcemu.debugger.watches', this.watches);
  }

  _renderWatches(live) {
    if (!this.watchList || this.tab !== 'watch') return;
    if (!this.watches.length) {
      this.watchList.replaceChildren(el('div', { class: 'dbg-empty' }, 'No watches. Type a register, memory or label expression above.'));
      return;
    }
    this.watchList.replaceChildren(...this.watches.map((text, i) => {
      const r = this.dbg.evaluate(text);
      let shown;
      if (r.error) shown = el('span', { class: 'dbg-bad-text' }, r.error);
      else {
        const v = r.value;
        const hex = v >= 0 && v < 0x100 ? hex2(v) : v >= 0 && v < 0x10000 ? hex4(v) : `&${(v >>> 0).toString(16).toUpperCase()}`;
        const changed = !live && this.prevWatch && this.prevWatch[i] !== undefined && this.prevWatch[i] !== v;
        shown = el('span', { class: `dbg-val${changed ? ' dbg-changed' : ''}` }, hex, el('span', { class: 'dbg-watch-dec' }, ` ${v}`));
      }
      const del = el('button', { type: 'button', class: 'ed-winbtn dbg-bp-del', title: 'Remove' }, '×');
      del.addEventListener('click', () => {
        this.watches.splice(i, 1);
        if (this.prevWatch) this.prevWatch.splice(i, 1);
        this._saveWatches();
        this._renderWatches();
      });
      return el('div', { class: 'dbg-bp-row dbg-watch-row' }, el('span', { class: 'dbg-watch-expr', title: text }, text), shown, del);
    }));
  }

  // --- writes ---------------------------------------------------------------------

  // The write log runs while the window is open with "writes" ticked.
  get writesActive() {
    return this.writesView && this.isOpen;
  }

  // Starts or stops the core's write log to match (also after the machine
  // was replaced: a new machine starts without one).
  _syncIoLog() {
    const m = this.machine;
    if (!m || !m.ioLogStart) return;
    const want = this.writesActive;
    if (want !== m.isIoLogging()) {
      if (want) m.ioLogStart();
      else m.ioLogStop();
    }
  }

  // The writes of the frame on screen, or with beamY (the paused view up
  // to the beam) the frame being drawn above the beam and the one before
  // below it.
  _frameWrites(beamY = null) {
    const m = this.machine;
    const shown = m.getIoLog(0);
    if (beamY === null || beamY < 0) return shown;
    const now = m.getIoLog(1);
    return {
      entries: [...now.entries.filter((e) => e.y <= beamY), ...shown.entries.filter((e) => e.y > beamY)],
      overflow: now.overflow + shown.overflow,
    };
  }

  // For main.js: the frame to show, with the lines that had writes marked
  // (a strip at the left edge of the picture in the group's colour, and a
  // tick where on the line the write landed, kept inside the picture).
  // owned: fb.data is already a copy that can be drawn on.
  decorateFrame(fb, { beamY = null, owned = false } = {}) {
    if (!this.writesActive || !this.machine?.getIoLog) return fb;
    const { entries } = this._frameWrites(beamY);
    const data = owned ? fb.data : fb.data.slice();
    const left = fb.offsetX, right = fb.offsetX + fb.visibleWidth - 2;
    const put = (x, y, rgb) => {
      const o = (y * fb.width + x) * 4;
      data[o] = rgb[0]; data[o + 1] = rgb[1]; data[o + 2] = rgb[2];
    };
    for (const [group, , rgb] of WRITE_GROUPS) {
      if (!this.writeGroups.has(group)) continue;
      for (const e of entries) {
        if (WRITE_GROUP_OF[e.kind] !== group || e.y < 0 || e.y >= fb.height) continue;
        for (let x = left; x < left + 6; x++) put(x, e.y, rgb);
        const tx = Math.min(right, Math.max(left + 6, e.x));
        put(tx, e.y, rgb);
        put(tx + 1, e.y, rgb);
      }
    }
    return { ...fb, data };
  }

  _renderWrites() {
    if (!this.writesPane || this.tab !== 'writes') return;
    const m = this.machine;
    const head = [];
    const groupBoxes = WRITE_GROUPS.map(([group, label, rgb, title]) => {
      const box = el('input', { type: 'checkbox' });
      box.checked = this.writeGroups.has(group);
      box.addEventListener('change', () => {
        if (box.checked) this.writeGroups.add(group);
        else this.writeGroups.delete(group);
        storage.set('cpcemu.debugger.writeGroups', [...this.writeGroups]);
        if (this.host.isPaused()) this.host.redraw();
        this._renderWrites();
      });
      return el('label', { class: 'dbg-check', title }, box,
        el('span', { class: 'dbg-swatch', style: `background: rgb(${rgb.join(',')})` }), ` ${label}`);
    });
    head.push(el('div', { class: 'dbg-writes-groups' }, ...groupBoxes));
    if (!this.writesView || !m?.getIoLog) {
      this.writesPane.replaceChildren(...head, el('div', { class: 'dbg-hint' },
        'Tick "writes" above the disassembly to log the writes to the Gate Array, the CRTC and the Plus palette, frame by frame.'));
      return;
    }
    const paused = this.host.isPaused();
    if (!paused) this.writesFrame = 0;
    const frameSel = el('select', { class: 'dbg-input', title: 'Which frame to list (while paused)' },
      el('option', { value: '0' }, 'Frame on screen'), el('option', { value: '1' }, 'Frame being drawn, so far'));
    frameSel.value = String(this.writesFrame);
    frameSel.disabled = !paused;
    frameSel.addEventListener('change', () => { this.writesFrame = Number(frameSel.value); this._renderWrites(); });
    const { entries, overflow } = m.getIoLog(this.writesFrame);
    const shown = entries.filter((e) => this.writeGroups.has(WRITE_GROUP_OF[e.kind]));
    const summary = `${entries.length + overflow} write${entries.length + overflow === 1 ? '' : 's'}` +
      (shown.length !== entries.length ? `, ${shown.length} shown` : '') + (overflow ? ` (the last ${overflow} not kept)` : '');
    head.push(el('div', { class: 'dbg-writes-frame' }, frameSel, el('span', { class: 'dbg-hint' }, summary)));
    const rows = shown.slice(0, WRITES_SHOWN).map((e) => {
      const rgb = WRITE_GROUPS.find((g) => g[0] === WRITE_GROUP_OF[e.kind])[2];
      const pcLink = el('span', { class: 'dbg-link', title: 'Show in the disassembly', onclick: () => this.showCode(e.pc) }, this._label(e.pc) || hex4(e.pc));
      return el('div', { class: 'dbg-write', title: `CRTC: VCC ${e.vcc}, RA ${e.ra}, HCC ${e.hcc} · beam x ${e.x}` },
        el('span', { class: 'dbg-swatch', style: `background: rgb(${rgb.join(',')})` }),
        el('span', { class: 'dbg-write-at' }, e.y < 0 ? 'retrace' : `line ${e.y}`),
        el('span', { class: 'dbg-write-at' }, `chr ${Math.floor(e.x / 16)}`),
        el('span', { class: 'dbg-write-what' }, describeWrite(e)), pcLink);
    });
    if (shown.length > WRITES_SHOWN) rows.push(el('div', { class: 'dbg-hint' }, `and ${shown.length - WRITES_SHOWN} more`));
    if (!shown.length) rows.push(el('div', { class: 'dbg-hint' }, 'None in this frame.'));
    this.writesPane.replaceChildren(...head, el('div', { class: 'dbg-writes-list' }, ...rows));
  }

  // --- hardware tab -------------------------------------------------------------

  _renderHardware() {
    if (!this.hwPane) return;
    const m = this.machine;
    const sec = (title, ...rows) => el('div', { class: 'dbg-hw-sec' }, el('div', { class: 'dbg-sub' }, title), ...rows);
    const kv = (pairs) => el('div', { class: 'dbg-kv' }, ...pairs.flatMap(([k, v]) => [el('span', { class: 'dbg-reg-name' }, k), el('span', { class: 'dbg-val' }, String(v))]));
    const regTable = (values, perRow = 8, prefix = 'R') => el('div', { class: 'dbg-regtable' },
      ...Array.from(values, (v, i) => el('span', { class: 'dbg-rt', title: `${prefix}${i}` },
        el('span', { class: 'dbg-rt-i' }, String(i)), el('span', { class: 'dbg-val' }, hex2(v).slice(1)))));

    const { crtc, gateArray: ga, psg, ppi, fdc, asic } = m.getHardwareState();
    const inks = el('div', { class: 'dbg-inks' });
    for (let i = 0; i < 17; i++) {
      const hw = ga.inkValues[i];
      const [r, g, b] = PALETTE[hw & 0x1f];
      inks.append(el('span', { class: 'dbg-ink', title: `${i === 16 ? 'Border' : `Pen ${i}`}: colour ${hw}` },
        el('span', { class: 'dbg-swatch', style: `background: rgb(${r},${g},${b})` }), i === 16 ? 'B' : String(i)));
    }
    const sections = [
      sec('CRTC', regTable(crtc.regs),
        kv([['HCC', crtc.hcc], ['VCC', crtc.vcc], ['RA', crtc.ra], ['VTA', crtc.vac], ['MA', hex4(crtc.ma)],
          ['HSYNC', crtc.hsync ? 'on' : 'off'], ['VSYNC', crtc.vsync ? 'on' : 'off'], ['Sel', `R${crtc.selectedReg}`]])),
      sec('Gate Array', inks,
        kv([['Mode', ga.screenMode], ['Pen', ga.selectedPen === 16 ? 'border' : ga.selectedPen], ['Line', ga.scanline],
          ['Int cnt', ga.hsyncCounter], ['Int req', ga.interruptRequested ? 'yes' : 'no'], ['RAM cfg', hex2(ga.ramConfig)]])),
      sec('PSG (AY-3-8912)', regTable(psg.regs, 8), kv([['Sel', `R${psg.selectedRegister}`]])),
      sec('PPI (8255)', kv([['Port A', hex2(ppi.portA)], ['Port B', hex2(ppi.portB)], ['Port C', hex2(ppi.portC)],
        ['Kbd row', ppi.keyboardRow], ['Motor', ppi.portC & 0x10 ? 'on' : 'off']])),
      sec('FDC (765)', kv([['Phase', fdc.phase], ['Motor', fdc.motorOn ? 'on' : 'off'],
        ['Track A', fdc.cylinders[0]], ['Track B', fdc.cylinders[1]], ['Last', fdc.lastCommand || '-']])),
    ];
    if (asic) {
      // The Plus shows the ASIC palette: pens 0-15, border (B), sprite
      // colours 1-15 (S1..).
      const pal = el('div', { class: 'dbg-inks' });
      asic.palette.forEach((e, i) => {
        const x = (v) => (v << 4) | v;
        const name = i < 16 ? String(i) : i === 16 ? 'B' : `S${i - 16}`;
        pal.append(el('span', { class: 'dbg-ink', title: `${i < 16 ? `Pen ${i}` : i === 16 ? 'Border' : `Sprite colour ${i - 16}`}: RGB ${e.r.toString(16)}${e.g.toString(16)}${e.b.toString(16)}`.toUpperCase() },
          el('span', { class: 'dbg-swatch', style: `background: rgb(${x(e.r)},${x(e.g)},${x(e.b)})` }), name));
      });
      sections.push(sec('ASIC (Plus)', pal, kv([['Unlocked', asic.unlocked ? 'yes' : 'no'], ['Page', asic.pageConnected ? 'in' : 'out'],
        ['PRI', asic.rasterInterruptLine < 0 ? 'off' : asic.rasterInterruptLine], ['Split', asic.splitLine || 'off'],
        ['SSA', hex4(asic.splitStartAddress)], ['Scroll', `H${asic.hScroll} V${asic.vScroll}${asic.borderExtend ? ' ext' : ''}`],
        ['IVR', hex2(asic.ivr)], ['RMR2', hex2(asic.rmr2)]]),
      kv(asic.dma.map((d, i) => [`DMA${i}`, `${d.enabled ? 'on' : 'off'} ${hex4(d.sar)} p${d.ppr}${d.intPending ? ' int' : ''}`]))));
    }
    this.hwPane.replaceChildren(...sections);
  }
}
