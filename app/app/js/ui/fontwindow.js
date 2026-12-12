// Graphics > Font Editor: the 8x8 character set, live. Characters from the
// firmware's first user-defined one (SYMBOL AFTER n) upward live in RAM
// and are edited there, so the screen follows at the next PRINT; the
// others come from the ROM (&3800 in the lower ROM). Editing one of those
// keeps it here, marked, until "Make room" types SYMBOL AFTER for it (and
// writes everything back into the new table) or it's exported.
//
// Import and export (js/shared/fontdata.js): BASIC SYMBOL lines, opened in
// the BASIC Editor; DEFB lines, opened in the Assembler; binary; a PNG
// sheet of 16x16 characters.
import { FloatingWindow, el, downloadBytes } from './floatingwindow.js';
import { findKeyWorkspace } from '../io/cpckeys.js';
import * as fd from '../shared/fontdata.js';

const UNDO_STEPS = 100;
const REFRESH_TICKS = 5;
const CELL = 20; // character grid: 16 chars of 8 pixels at 2x, plus a gap
const PIX = 32; // edit canvas: 8 pixels of 32
const PREVIEW_TEXT = 'The quick brown fox jumps over the lazy dog. 0123456789';
// The firmware's colours at power on: ink 0 blue, ink 1 bright yellow.
const PAPER = '#000080';
const PEN = '#ffff00';

export class FontWindow extends FloatingWindow {
  // host: { getMachine(), isPaused(), setPaused(bool), setTurbo(bool),
  //   releaseKeys(), openInAssembler(name, text), openInBasic(name, text) }
  constructor(host) {
    super(host, { title: 'Font Editor', storageKey: 'cpcemu.font', width: 860, height: 600, minWidth: 340, minHeight: 400, className: 'fe-window' });
    this.sel = 65;
    this.pending = new Map(); // char below the machine's table -> 8 bytes, edited here
    this.clip = null;
    this.undo = [];
    this.redo = [];
    this._ticks = 0;
    this._shown = null;
    this._stroke = null;
    this._rom = null; // { machine, font, ws }
    this._busy = false;
  }

  open() {
    if (!this.root) this._build();
    this._show();
    this.refresh(true);
    this.body.focus();
  }

  tick() {
    if (!this.isOpen || ++this._ticks < REFRESH_TICKS) return;
    this._ticks = 0;
    this.refresh();
  }

  // ---- the font --------------------------------------------------------

  // The ROM's font and the firmware family (for the table's variables),
  // looked at again when the machine or its lower ROM changes.
  _romInfo() {
    const m = this.host.getMachine();
    if (!m) return null;
    const font = fd.romFont(m.lowerRom());
    const r = this._rom;
    if (!r || r.machine !== m || r.font.some((v, i) => v !== font[i])) {
      const src = m.keyTableSource();
      this._rom = { machine: m, font, ws: src ? findKeyWorkspace(src) : null };
    }
    return this._rom;
  }

  // Everything refresh() and the edits need: the ROM font, the firmware's
  // table ({ first, addr } or null), and the font as the editor shows it.
  _state() {
    const info = this._romInfo();
    const m = this.host.getMachine();
    const rom = info ? info.font : new Uint8Array(fd.FONT_SIZE);
    const table = info ? fd.firmwareMatrix((a) => m.readBase(a), info.ws) : null;
    const font = rom.slice();
    if (table) {
      for (let i = table.first * 8; i < fd.FONT_SIZE; i++) font[i] = m.readBase(table.addr + i - table.first * 8);
    }
    for (const [c, rows] of this.pending) {
      if (!table || c < table.first) font.set(rows, c * 8);
    }
    return { m, rom, table, font, ws: info && info.ws };
  }

  // Character c becomes rows: into the machine's table if it's in it, else
  // kept here (dropped when it's the ROM's shape again).
  _setGlyph(st, c, rows) {
    if (st.table && c >= st.table.first) {
      const at = st.table.addr + (c - st.table.first) * 8;
      for (let i = 0; i < 8; i++) st.m.writeBase(at + i, rows[i]);
      this.pending.delete(c);
    } else if (rows.every((v, i) => v === st.rom[c * 8 + i])) this.pending.delete(c);
    else this.pending.set(c, Uint8Array.from(rows));
    st.font.set(rows, c * 8);
  }

  // Applies [{ c, rows }] as one undo step.
  _apply(changes, st = this._state()) {
    const before = changes.map(({ c }) => ({ c, rows: fd.glyph(st.font, c).slice() }));
    if (!changes.some(({ c, rows }, k) => rows.some((v, i) => v !== before[k].rows[i]))) return;
    this.undo.push(before);
    if (this.undo.length > UNDO_STEPS) this.undo.shift();
    this.redo = [];
    for (const { c, rows } of changes) this._setGlyph(st, c, rows);
    this.refresh(true);
  }

  _undo(from, to) {
    const step = from.pop();
    if (!step) return;
    const st = this._state();
    to.push(step.map(({ c }) => ({ c, rows: fd.glyph(st.font, c).slice() })));
    for (const { c, rows } of step) this._setGlyph(st, c, rows);
    this.refresh(true);
  }

  // Replaces the selected character with fn(its 8 rows).
  _edit(fn) {
    const st = this._state();
    this._apply([{ c: this.sel, rows: Uint8Array.from(fn(fd.glyph(st.font, this.sel).slice())) }], st);
  }

  // ---- building --------------------------------------------------------

  _build() {
    const btn = (label, title, fn, cls = '') => el('button', { type: 'button', class: `ed-btn ${cls}`, title, onclick: fn }, label);
    const rev = (b) => { let r = 0; for (let k = 0; k < 8; k++) if (b & (1 << k)) r |= 0x80 >> k; return r; };
    const toolbar = el('div', { class: 'ed-toolbar' },
      btn('⇆', 'Flip left-right', () => this._edit((r) => r.map(rev))),
      btn('⇅', 'Flip top-bottom', () => this._edit((r) => r.reverse())),
      btn('↻', 'Rotate a quarter turn clockwise', () => this._edit((r) => r.map((_, y) => {
        let v = 0;
        for (let x = 0; x < 8; x++) if (r[7 - x] & (0x80 >> y)) v |= 0x80 >> x;
        return v;
      }))),
      btn('←', 'Shift left (wraps round)', () => this._edit((r) => r.map((v) => ((v << 1) | (v >> 7)) & 0xff))),
      btn('→', 'Shift right (wraps round)', () => this._edit((r) => r.map((v) => ((v >> 1) | (v << 7)) & 0xff))),
      btn('↑', 'Shift up (wraps round)', () => this._edit((r) => [...r.slice(1), r[0]])),
      btn('↓', 'Shift down (wraps round)', () => this._edit((r) => [r[7], ...r.slice(0, 7)])),
      btn('Invert', 'Swap set and clear pixels', () => this._edit((r) => r.map((v) => v ^ 0xff))),
      btn('Bold', 'Thicken: each pixel also sets the one to its right', () => this._edit((r) => r.map((v) => v | (v >> 1)))),
      btn('Clear', 'Clear every pixel', () => this._edit((r) => r.fill(0))),
      el('span', { class: 'ed-sep' }),
      btn('Copy', 'Copy this character', () => { this.clip = fd.glyph(this._state().font, this.sel).slice(); }),
      btn('Paste', 'Paste the copied character over this one', () => { if (this.clip) this._edit(() => this.clip); }),
      btn('ROM', 'Back to the ROM\'s shape for this character', () => { const st = this._state(); this._apply([{ c: this.sel, rows: fd.glyph(st.rom, this.sel).slice() }], st); }),
      el('span', { class: 'ed-sep' }),
      btn('Undo', 'Undo (Ctrl+Z)', () => this._undo(this.undo, this.redo)),
      btn('Redo', 'Redo (Ctrl+Y)', () => this._undo(this.redo, this.undo)));

    this.grid = el('canvas', { class: 'fe-grid', width: String(16 * CELL), height: String(16 * CELL), title: 'Click a character to edit it' });
    this.grid.addEventListener('click', (e) => {
      const r = this.grid.getBoundingClientRect();
      const x = Math.floor(((e.clientX - r.left) / r.width) * 16);
      const y = Math.floor(((e.clientY - r.top) / r.height) * 16);
      if (x >= 0 && x < 16 && y >= 0 && y < 16) this._select(y * 16 + x);
    });
    this.grid.addEventListener('mousemove', (e) => {
      const r = this.grid.getBoundingClientRect();
      const c = Math.floor(((e.clientY - r.top) / r.height) * 16) * 16 + Math.floor(((e.clientX - r.left) / r.width) * 16);
      if (c >= 0 && c < 256) this.grid.title = `Character ${c} (&${c.toString(16).toUpperCase().padStart(2, '0')})${c > 32 && c < 127 ? ` "${String.fromCharCode(c)}"` : ''}`;
    });

    this.canvas = el('canvas', { class: 'fe-canvas', width: String(8 * PIX), height: String(8 * PIX) });
    this.canvas.addEventListener('pointerdown', (e) => this._pointer(e, 'down'));
    this.canvas.addEventListener('pointermove', (e) => this._pointer(e, 'move'));
    this.canvas.addEventListener('pointerup', () => this._endStroke());
    this.canvas.addEventListener('pointercancel', () => this._endStroke());
    this.canvas.addEventListener('contextmenu', (e) => e.preventDefault());

    this.charLabel = el('div', { class: 'fe-char' });
    this.rowInputs = [];
    const rows = el('div', { class: 'fe-rows' });
    for (let y = 0; y < 8; y++) {
      const bits = el('span', { class: 'fe-bits' });
      const input = el('input', { type: 'text', maxlength: '3', spellcheck: 'false', title: `Row ${y + 1}: &hex (or decimal with no &)` });
      input.addEventListener('change', () => {
        const t = input.value.trim().replace(/^&/, '');
        const v = /^\d+$/.test(input.value.trim()) ? Number(input.value.trim()) : parseInt(t, 16);
        if (v >= 0 && v <= 255) this._edit((r) => { r[y] = v; return r; });
        else this.refresh(true);
      });
      rows.append(el('label', { class: 'fe-row' }, bits, input));
      this.rowInputs.push({ bits, input });
    }
    this.symbolLine = el('code', { class: 'fe-symbol', title: 'This character as a BASIC SYMBOL statement' });

    this.preview = el('canvas', { class: 'fe-preview', width: '640', height: '32' });
    this.previewText = el('input', { type: 'text', class: 'fe-preview-text', value: PREVIEW_TEXT, title: 'Text to show in the font (\\nnn for character nnn)' });
    this.previewText.addEventListener('input', () => this.refresh(true));

    this.makeRoomBtn = btn('Make Room', '', () => this._makeRoom(), 'ed-primary');
    this.scope = el('select', { title: 'Which characters to export' },
      el('option', { value: 'changed' }, 'Changed characters'),
      el('option', { value: 'ram' }, 'Characters in RAM'),
      el('option', { value: 'one' }, 'This character'),
      el('option', { value: 'all' }, 'All 256'));
    this.fileInput = el('input', { type: 'file', accept: '.bin,.fnt,.png,.bas,.txt,image/png', hidden: '' });
    this.fileInput.addEventListener('change', () => { const f = this.fileInput.files[0]; this.fileInput.value = ''; if (f) this._load(f); });
    const bottom = el('div', { class: 'ed-toolbar fe-bottom' },
      this.scope,
      btn('To BASIC', 'SYMBOL AFTER and SYMBOL lines, in the BASIC Editor', () => this._export('basic')),
      btn('To Assembler', 'DEFB lines (8 per character), in the Assembler', () => this._export('asm')),
      btn('Save Binary', '8 bytes per character, from the first exported character to the last', () => this._export('bin')),
      btn('Save PNG', 'A sheet of 16×16 characters, 128×128 pixels', () => this._export('png')),
      btn('Load…', 'A binary (2048 bytes: the whole font; shorter: from this character on), a PNG sheet, or a BASIC listing\'s SYMBOL lines', () => this.fileInput.click()),
      this.fileInput, el('span', { class: 'ed-spacer' }), this.makeRoomBtn);

    this.info = el('span', { class: 'sp-info' });
    const side = el('div', { class: 'fe-side' }, this.charLabel, rows, this.symbolLine);
    const main = el('div', { class: 'fe-main' },
      el('div', { class: 'fe-grid-wrap' }, this.grid),
      el('div', { class: 'fe-canvas-wrap' }, this.canvas),
      side,
      el('div', { class: 'fe-preview-wrap' }, this.previewText, this.preview));
    this.body = el('div', { class: 'fe-body', tabindex: '0' }, main);
    this._buildChrome([toolbar, this.body, bottom, el('div', { class: 'sp-status' }, this.info)]);
    this.root.addEventListener('keydown', (e) => this._onKey(e));
  }

  // ---- drawing --------------------------------------------------------

  refresh(force = false) {
    if (!this.isOpen) return;
    const st = this._state();
    const t = st.table;
    // Kept characters a new SYMBOL AFTER (the program's) brought into the table go in.
    if (t) for (const [c, rows] of [...this.pending]) if (c >= t.first) this._setGlyph(st, c, rows);
    const state = [this.sel, t ? `${t.first},${t.addr}` : '-', this.previewText.value, [...this.pending.keys()].join(), st.font.join(), st.rom.join(), this._busy].join('|');
    if (!force && state === this._shown) return;
    this._shown = state;
    this._drawGrid(st);
    this._drawEdit(st);
    this._drawPreview(st);
    const g = fd.glyph(st.font, this.sel);
    const c = this.sel;
    const where = t && c >= t.first ? `in RAM at &${(t.addr + (c - t.first) * 8).toString(16).toUpperCase()}`
      : this.pending.has(c) ? 'edited here, not in the machine yet' : 'from the ROM';
    this.charLabel.textContent = `Character ${c} (&${c.toString(16).toUpperCase().padStart(2, '0')})${c > 32 && c < 127 ? ` "${String.fromCharCode(c)}"` : ''}: ${where}`;
    this.rowInputs.forEach(({ bits, input }, y) => {
      bits.textContent = g[y].toString(2).padStart(8, '0').replace(/0/g, '·').replace(/1/g, '█');
      if (this.root.ownerDocument.activeElement !== input) input.value = `&${g[y].toString(16).toUpperCase().padStart(2, '0')}`;
    });
    this.symbolLine.textContent = `SYMBOL ${c},${Array.from(g, (v) => `&${v.toString(16).toUpperCase().padStart(2, '0')}`).join(',')}`;
    // Make Room: SYMBOL AFTER the lowest edited character outside the table.
    const low = this.pending.size ? Math.min(...this.pending.keys()) : null;
    this.makeRoomBtn.hidden = low === null || !st.ws;
    if (low !== null) {
      this.makeRoomBtn.textContent = `Make Room: SYMBOL AFTER ${low}`;
      this.makeRoomBtn.title = `Type SYMBOL AFTER ${low} in BASIC (at the Ready prompt), then put the ${this.pending.size} edited character${this.pending.size === 1 ? '' : 's'} into the new table`;
    }
    this.makeRoomBtn.disabled = this._busy;
    if (!this._busy) this.info.textContent = this._status(st);
  }

  _status(st) {
    const t = st.table;
    const n = this.pending.size;
    const kept = n ? ` ${n} edited character${n === 1 ? ' is' : 's are'} kept here (marked orange): Make Room, or export.` : '';
    if (t) return `SYMBOL AFTER ${t.first}: characters ${t.first}-255 are in RAM at &${t.addr.toString(16).toUpperCase()}, edits show at the next PRINT.${kept}`;
    if (st.ws) return `No user-defined characters (SYMBOL AFTER 256): every character comes from the ROM.${kept}`;
    return `No firmware text table found (a program has the machine, or no ROMs): edits stay here, export them.${kept}`;
  }

  _drawGrid(st) {
    const ctx = this.grid.getContext('2d');
    ctx.fillStyle = '#14141c';
    ctx.fillRect(0, 0, this.grid.width, this.grid.height);
    const first = st.table ? st.table.first : 256;
    const changed = new Set(fd.changedChars(st.font, st.rom));
    for (let c = 0; c < 256; c++) {
      const ox = (c & 15) * CELL + 2;
      const oy = (c >> 4) * CELL + 2;
      ctx.fillStyle = c >= first ? '#e8e8f0' : 'rgba(232, 232, 240, 0.45)';
      const g = fd.glyph(st.font, c);
      for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) if (g[y] & (0x80 >> x)) ctx.fillRect(ox + x * 2, oy + y * 2, 2, 2);
      if (this.pending.has(c) || changed.has(c)) {
        ctx.fillStyle = this.pending.has(c) ? '#ff9e64' : '#6cc8ff';
        ctx.fillRect(ox + 15, oy - 1, 3, 3);
      }
    }
    // Where the table starts.
    if (first < 256) {
      ctx.strokeStyle = 'rgba(108, 200, 255, 0.35)';
      ctx.strokeRect((first & 15) * CELL + 0.5, (first >> 4) * CELL + 0.5, CELL - 1, CELL - 1);
    }
    ctx.strokeStyle = '#6cc8ff';
    ctx.lineWidth = 2;
    ctx.strokeRect((this.sel & 15) * CELL + 1, (this.sel >> 4) * CELL + 1, CELL - 2, CELL - 2);
    ctx.lineWidth = 1;
  }

  _drawEdit(st) {
    const ctx = this.canvas.getContext('2d');
    ctx.fillStyle = PAPER;
    ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
    const g = fd.glyph(st.font, this.sel);
    ctx.fillStyle = PEN;
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) if (g[y] & (0x80 >> x)) ctx.fillRect(x * PIX, y * PIX, PIX, PIX);
    ctx.strokeStyle = 'rgba(255,255,255,0.15)';
    ctx.beginPath();
    for (let k = 1; k < 8; k++) {
      const v = k * PIX + 0.5;
      ctx.moveTo(v, 0); ctx.lineTo(v, this.canvas.height);
      ctx.moveTo(0, v); ctx.lineTo(this.canvas.width, v);
    }
    ctx.stroke();
  }

  // The preview text's characters: \nnn is character nnn.
  _previewChars() {
    const out = [];
    const s = this.previewText.value;
    for (let i = 0; i < s.length; i++) {
      const m = /^\\(\d{1,3})/.exec(s.slice(i));
      if (m && Number(m[1]) < 256) { out.push(Number(m[1])); i += m[0].length - 1; } else out.push(s.charCodeAt(i) & 0xff);
    }
    return out.slice(0, 80);
  }

  _drawPreview(st) {
    const chars = this._previewChars();
    const w = Math.max(1, chars.length) * 16 + 16;
    if (this.preview.width !== w) this.preview.width = w;
    const ctx = this.preview.getContext('2d');
    ctx.fillStyle = PAPER;
    ctx.fillRect(0, 0, this.preview.width, this.preview.height);
    ctx.fillStyle = PEN;
    chars.forEach((c, k) => {
      const g = fd.glyph(st.font, c);
      for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) if (g[y] & (0x80 >> x)) ctx.fillRect(8 + k * 16 + x * 2, 8 + y * 2, 2, 2);
    });
  }

  _select(c) {
    this.sel = c & 0xff;
    this.refresh(true);
  }

  // ---- editing --------------------------------------------------------

  _pointer(e, kind) {
    const r = this.canvas.getBoundingClientRect();
    const x = Math.floor(((e.clientX - r.left) / r.width) * 8);
    const y = Math.floor(((e.clientY - r.top) / r.height) * 8);
    const inside = x >= 0 && x < 8 && y >= 0 && y < 8;
    if (kind === 'down') {
      if (!inside || (e.button !== 0 && e.button !== 2)) return;
      e.preventDefault();
      this.body.focus();
      this.canvas.setPointerCapture(e.pointerId);
      const st = this._state();
      // A stroke is one undo step: remember the character as it was.
      this._stroke = { on: e.button !== 2, x, y, before: fd.glyph(st.font, this.sel).slice(), c: this.sel };
      this._plot(st, x, y);
    } else if (this._stroke && inside) {
      const s = this._stroke;
      const st = this._state();
      const steps = Math.max(Math.abs(x - s.x), Math.abs(y - s.y));
      for (let k = 1; k <= steps; k++) this._plot(st, Math.round(s.x + ((x - s.x) * k) / steps), Math.round(s.y + ((y - s.y) * k) / steps));
      s.x = x; s.y = y;
    }
  }

  _plot(st, x, y) {
    const s = this._stroke;
    const rows = fd.glyph(st.font, s.c).slice();
    const bit = 0x80 >> x;
    const v = s.on ? rows[y] | bit : rows[y] & ~bit;
    if (v === rows[y]) return;
    rows[y] = v;
    this._setGlyph(st, s.c, rows);
    this.refresh(true);
  }

  _endStroke() {
    const s = this._stroke;
    this._stroke = null;
    if (!s) return;
    const now = fd.glyph(this._state().font, s.c);
    if (now.every((v, i) => v === s.before[i])) return;
    this.undo.push([{ c: s.c, rows: s.before }]);
    if (this.undo.length > UNDO_STEPS) this.undo.shift();
    this.redo = [];
  }

  _onKey(e) {
    if (e.target.closest('input, select')) return;
    const k = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && (k === 'z' || k === 'y')) {
      e.preventDefault();
      if (k === 'y' || e.shiftKey) this._undo(this.redo, this.undo);
      else this._undo(this.undo, this.redo);
      return;
    }
    const move = { arrowleft: -1, arrowright: 1, arrowup: -16, arrowdown: 16 }[k];
    if (move && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      this._select(this.sel + move);
    }
  }

  // Types SYMBOL AFTER n (n: the lowest character kept here), then puts the
  // edited characters and the table's old ones into the new table:
  // SYMBOL AFTER resets every user-defined character to the ROM's shape.
  async _makeRoom() {
    if (this._busy || !this.pending.size) return;
    const before = this._state();
    if (!before.ws) return;
    const low = Math.min(...this.pending.keys());
    const keep = fd.changedChars(before.font, before.rom).filter((c) => c >= low).map((c) => ({ c, rows: fd.glyph(before.font, c).slice() }));
    const m = before.m;
    this._busy = true;
    this.info.textContent = `Typing SYMBOL AFTER ${low}… (BASIC has to be at its Ready prompt)`;
    this.host.setPaused(false);
    m.startKeyFeed(`SYMBOL AFTER ${low}\r`, { quiet: true });
    this.host.setTurbo(true);
    const t0 = performance.now();
    const ok = await new Promise((resolve) => {
      const poll = () => {
        if (this.host.getMachine() !== m) return resolve(false);
        const st = this._state();
        if (st.table && st.table.first === low && m.getKeyFeedState()?.done) return resolve(true);
        if (performance.now() - t0 > 5000) return resolve(false);
        setTimeout(poll, 50);
      };
      poll();
    });
    this.host.setTurbo(false);
    this._busy = false;
    if (!ok) {
      if (this.host.getMachine() === m && !m.getKeyFeedState()?.done) m.cancelKeyFeed();
      this.refresh(true);
      this.info.textContent = `SYMBOL AFTER ${low} didn't take: BASIC wasn't at its Ready prompt, or MEMORY moved HIMEM since (BASIC then says Improper argument). The edits are still here.`;
      return;
    }
    const st = this._state();
    for (const { c, rows } of keep) this._setGlyph(st, c, rows);
    this.refresh(true);
  }

  // ---- import and export ------------------------------------------------

  _chars(st) {
    const v = this.scope.value;
    if (v === 'one') return [this.sel];
    if (v === 'all') return [...Array(256).keys()];
    if (v === 'ram') {
      const first = st.table ? st.table.first : 256;
      return first < 256 ? Array.from({ length: 256 - first }, (_, i) => first + i) : [];
    }
    return fd.changedChars(st.font, st.rom);
  }

  _export(kind) {
    const st = this._state();
    const chars = this._chars(st);
    if (kind === 'png') { this._savePng(st.font); return; }
    if (!chars.length) {
      this.info.textContent = this.scope.value === 'ram' ? 'No characters are in RAM (SYMBOL AFTER 256).' : 'No character differs from the ROM\'s: nothing to export.';
      return;
    }
    const name = chars.length === 1 ? `char${chars[0]}` : 'font';
    if (kind === 'basic') this.host.openInBasic(`${name}.bas`, fd.fontToBasic(st.font, chars));
    else if (kind === 'asm') this.host.openInAssembler(`${name}.asm`, fd.fontToAsm(st.font, chars));
    else if (kind === 'bin') {
      const from = Math.min(...chars);
      const to = Math.max(...chars);
      downloadBytes(`${name}${from}-${to}.bin`, fd.fontToBinary(st.font, from, to), undefined, this.root.ownerDocument);
    }
  }

  _savePng(font) {
    const c = document.createElement('canvas');
    c.width = 128;
    c.height = 128;
    const ctx = c.getContext('2d');
    const img = ctx.createImageData(128, 128);
    for (let ch = 0; ch < 256; ch++) {
      for (let y = 0; y < 8; y++) {
        for (let x = 0; x < 8; x++) {
          const v = font[ch * 8 + y] & (0x80 >> x) ? 255 : 0;
          img.data.set([v, v, v, 255], (((ch >> 4) * 8 + y) * 128 + (ch & 15) * 8 + x) * 4);
        }
      }
    }
    ctx.putImageData(img, 0, 0);
    c.toBlob((blob) => blob.arrayBuffer().then((b) => downloadBytes('font.png', new Uint8Array(b), 'image/png', this.root.ownerDocument)), 'image/png');
  }

  async _load(file) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let changes = null;
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) changes = await this._fromPng(bytes);
    else if (/\.(bas|txt)$/i.test(file.name)) {
      const map = fd.parseSymbolLines(new TextDecoder('latin1').decode(bytes));
      changes = [...map].map(([c, rows]) => ({ c, rows }));
    } else if (bytes.length && bytes.length % 8 === 0) {
      const start = bytes.length === fd.FONT_SIZE ? 0 : this.sel;
      changes = [];
      for (let k = 0; k * 8 < bytes.length && start + k < 256; k++) changes.push({ c: start + k, rows: bytes.slice(k * 8, k * 8 + 8) });
    }
    if (!changes || !changes.length) {
      this.info.textContent = `${file.name}: expected a binary (8 bytes per character), a PNG sheet (8×8 cells, white or light pixels set) or SYMBOL lines in a .bas/.txt.`;
      return;
    }
    this._apply(changes);
    const cs = changes.map(({ c }) => c);
    this.info.textContent = `Loaded ${cs.length} character${cs.length === 1 ? '' : 's'} (${Math.min(...cs)}-${Math.max(...cs)}) from ${file.name}.`;
  }

  // A sheet of 8x8 cells, row by row: light opaque pixels are set. 128 wide
  // and 128 high is the whole font; anything else goes in from this character.
  async _fromPng(bytes) {
    const url = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      if (!img.width || img.width % 8 || img.height % 8) return null;
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const data = ctx.getImageData(0, 0, c.width, c.height).data;
      const start = img.width === 128 && img.height === 128 ? 0 : this.sel;
      const out = [];
      for (let ty = 0; ty < img.height; ty += 8) {
        for (let tx = 0; tx < img.width; tx += 8) {
          const ch = start + out.length;
          if (ch > 255) return out;
          const rows = new Uint8Array(8);
          for (let y = 0; y < 8; y++) {
            for (let x = 0; x < 8; x++) {
              const o = ((ty + y) * c.width + tx + x) * 4;
              if (data[o + 3] >= 128 && data[o] + data[o + 1] + data[o + 2] >= 384) rows[y] |= 0x80 >> x;
            }
          }
          out.push({ c: ch, rows });
        }
      }
      return out;
    } catch {
      return null;
    } finally {
      URL.revokeObjectURL(url);
    }
  }
}
