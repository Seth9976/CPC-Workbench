// Graphics > Sprite Editor: software sprites for every model, drawn in the
// screen's own byte format (mode 0, 1 or 2): masks, animation frames and
// pre-shifted copies, exported as DEFB lines (optionally with a drawing
// routine), BASIC DATA, binary or PNG, or put straight into the CPC's RAM.
// The data side is js/shared/spritedata.js. The pens' colours are the CPC's
// inks as they are now; the sheet itself is kept in localStorage.
// (The Plus's hardware sprites are Graphics > Plus Sprites, spritewindow.js.)
import { FloatingWindow, el, downloadBytes, storage } from './floatingwindow.js';
import { PALETTE, monitorRgb } from '../shared/palette.js';
import { PIXELS_PER_BYTE, PENS, screenAddr } from '../shared/screendata.js';
import { hwToFirmware } from '../shared/gfxdata.js';
import * as sd from '../shared/spritedata.js';

const { T } = sd;
const STORE = 'cpcemu.swsprite.sheet';
const UNDO_STEPS = 100;
const REFRESH_TICKS = 5;

// "&4000", "#4000", "$4000", "0x4000", "4000h" or decimal -> a number, or NaN.
function parseAddr(text) {
  const s = String(text).trim();
  let m;
  if ((m = /^(?:&|#|\$|0x)([0-9a-f]+)$/i.exec(s)) || (m = /^([0-9a-f]+)h$/i.exec(s))) return parseInt(m[1], 16);
  return /^\d+$/.test(s) ? Number(s) : NaN;
}
const hex4 = (v) => `&${v.toString(16).toUpperCase().padStart(4, '0')}`;

export class SoftSpriteWindow extends FloatingWindow {
  // host: { getMachine(), isPaused(), setPaused(bool), releaseKeys(),
  //   openInAssembler(name, text), openInBasic(name, text), openPalette(entry) }
  constructor(host) {
    super(host, { title: 'Sprite Editor', storageKey: 'cpcemu.swsprites', width: 900, height: 640, minWidth: 600, minHeight: 460, className: 'ss-window' });
    const saved = storage.get(STORE);
    const p = saved && sd.sheetFromProject(JSON.stringify(saved));
    this.sheet = p ? p.sheet : sd.newSheet(0, 8, 16);
    this.exp = p ? p.opts : { ...sd.DEFAULT_OPTS };
    this.name = p ? p.name : 'sprite';
    this.addr = (saved && saved.addr) || '&4000';
    this.cur = 0;
    this.pen = 1;
    this.tool = 'pencil';
    this.onion = false;
    this.shape = true; // pixels drawn the CPC's shape (mode 0 wide, mode 2 narrow)
    this.clip = null;
    this.undo = [];
    this.redo = [];
    this._ticks = 0;
    this._colourKey = '';
    this._stroke = null;
    this._swapFrom = null;
    this._play = null;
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

  close() {
    this._stopPlay();
    super.close();
  }

  get ppb() { return PIXELS_PER_BYTE[this.sheet.mode]; }
  get frame() { return this.sheet.frames[this.cur]; }

  // ---- building ---------------------------------------------------------

  _build() {
    const btn = (label, title, fn, cls = '') => el('button', { type: 'button', class: `ed-btn ${cls}`, title, onclick: fn }, label);
    const W = () => this.sheet.width;
    const H = () => this.sheet.height;
    const map = (from) => this._edit((p) => sd.remap(p, W(), H(), from));
    this.toolBtns = {
      pencil: btn('✎ Pencil', 'Draw: left button the current pen, right button transparent (pen 0 when not masked); Alt+click picks a pen', () => this._setTool('pencil')),
      line: btn('╱ Line', 'Draw a line', () => this._setTool('line')),
      rect: btn('▭ Box', 'Draw a box outline (Shift: filled)', () => this._setTool('rect')),
      fill: btn('◧ Fill', 'Fill the area of one colour', () => this._setTool('fill')),
      pick: btn('⌖ Pick', 'Pick the pen under the pointer', () => this._setTool('pick')),
    };
    this.rotateBtn = btn('⟳', 'Rotate 90° clockwise (square sprites only)', () => map((x, y) => [y, H() - 1 - x]));
    this.swapBtn = btn('Swap pens', 'Swap the current pen with the next pen you click, in this frame (Shift+click: in every frame)', (e) => this._startSwap(e.shiftKey));
    this.pauseBtn = btn('Pause', 'Pause the CPC (Put in RAM and Show on screen work either way)', () => this.host.setPaused(!this.host.isPaused()));
    const toolbar = el('div', { class: 'ed-toolbar' },
      ...Object.values(this.toolBtns), el('span', { class: 'ed-sep' }),
      btn('⇆', 'Flip left-right', () => map((x, y) => [W() - 1 - x, y])),
      btn('⇅', 'Flip top-bottom', () => map((x, y) => [x, H() - 1 - y])),
      this.rotateBtn,
      btn('←', 'Shift left a pixel (wraps round)', () => map((x, y) => [(x + 1) % W(), y])),
      btn('→', 'Shift right a pixel (wraps round)', () => map((x, y) => [(x + W() - 1) % W(), y])),
      btn('↑', 'Shift up a line (wraps round)', () => map((x, y) => [x, (y + 1) % H()])),
      btn('↓', 'Shift down a line (wraps round)', () => map((x, y) => [x, (y + H() - 1) % H()])),
      this.swapBtn,
      btn('Clear', 'Make this frame transparent (pen 0 when not masked)', () => this._edit((p) => p.map(() => this._blank()))),
      el('span', { class: 'ed-sep' }),
      btn('Copy', 'Copy this frame', () => { this.clip = { w: W(), h: H(), p: this.frame.slice() }; }),
      btn('Paste', 'Paste the copied frame over this one (top-left)', () => { if (this.clip) this._edit(() => sd.crop(this.clip.p, this.clip.w, this.clip.h, W(), H())); }),
      el('span', { class: 'ed-sep' }),
      btn('Undo', 'Undo (Ctrl+Z)', () => this._undo(this.undo, this.redo)),
      btn('Redo', 'Redo (Ctrl+Y)', () => this._undo(this.redo, this.undo)),
      el('span', { class: 'ed-spacer' }),
      this.pauseBtn);

    // The canvas.
    this.canvas = el('canvas', { class: 'ss-canvas', width: '64', height: '64' });
    this.canvas.addEventListener('pointerdown', (e) => this._pointer(e, 'down'));
    this.canvas.addEventListener('pointermove', (e) => this._pointer(e, 'move'));
    this.canvas.addEventListener('pointerup', (e) => this._pointer(e, 'up'));
    this.canvas.addEventListener('pointercancel', () => { this._stroke = null; });
    this.canvas.addEventListener('pointerleave', () => { this.coords.textContent = ''; });
    this.canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    this.canvasWrap = el('div', { class: 'ss-canvas-wrap' }, this.canvas);

    // Frames.
    this.thumbs = el('div', { class: 'ss-thumbs' });
    this.preview = el('canvas', { class: 'ss-preview', width: '16', height: '16', title: 'The frames in turn' });
    this.fpsIn = el('input', { type: 'number', min: '1', max: '50', value: '8', title: 'Frames a second' });
    this.playBtn = btn('▶ Play', 'Play the frames in the preview', () => (this._play ? this._stopPlay() : this._startPlay()));
    const frames = el('div', { class: 'ss-frames' },
      el('div', { class: 'ss-frame-tools' },
        el('span', { class: 'sp-heading' }, 'Frames'),
        btn('+', 'Add an empty frame after this one', () => this._addFrame(false)),
        btn('Dup', 'Duplicate this frame', () => this._addFrame(true)),
        btn('Del', 'Delete this frame', () => this._deleteFrame()),
        btn('◀', 'Move this frame left', () => this._moveFrame(-1)),
        btn('▶', 'Move this frame right', () => this._moveFrame(1)),
        el('label', { class: 'ss-check', title: 'Show the previous frame faintly under this one' },
          this.onionIn = el('input', { type: 'checkbox' }), 'Onion skin'),
        el('span', { class: 'ed-spacer' }),
        this.preview, this.playBtn, this.fpsIn, el('span', { class: 'ss-small' }, 'fps')),
      this.thumbs);
    this.onionIn.addEventListener('change', () => { this.onion = this.onionIn.checked; this._draw(); });
    this.fpsIn.addEventListener('change', () => { if (this._play) { this._stopPlay(); this._startPlay(); } });

    // Side panel: pens, size, export settings.
    this.pens = el('div', { class: 'sp-pens' });
    const field = (label, input, title = '') => el('label', { class: 'sp-field', title }, el('span', {}, label), input);
    const select = (options, title) => el('select', { title }, ...options.map(([v, l]) => el('option', { value: v }, l)));
    this.modeIn = select([['0', '0: 16 pens'], ['1', '1: 4 pens'], ['2', '2: 2 pens']], 'The screen mode the sprite is drawn in');
    this.wIn = el('input', { type: 'number', min: '1', max: String(sd.MAX_BYTES), title: 'Width in bytes' });
    this.hIn = el('input', { type: 'number', min: '1', max: String(sd.MAX_LINES), title: 'Height in lines' });
    this.wInfo = el('span', { class: 'ss-small' });
    this.maskIn = el('input', { type: 'checkbox' });
    this.shiftIn = el('input', { type: 'checkbox' });
    this.orderIn = select([['rows', 'Rows'], ['columns', 'Byte columns']], 'The order of the bytes: row by row, or byte column by byte column (top to bottom)');
    this.maskLayoutIn = select([['interleaved', 'Mask, data pairs'], ['separate', 'Data, then mask']], 'Where the mask bytes go');
    this.headerIn = el('input', { type: 'checkbox' });
    this.nameIn = el('input', { type: 'text', title: 'The label the export uses', spellcheck: 'false' });
    this.shapeIn = el('input', { type: 'checkbox' });
    this.side = el('div', { class: 'sp-side ss-side' },
      el('div', { class: 'sp-heading' }, 'Pen'), this.pens,
      el('div', { class: 'sp-heading' }, 'Sprite'),
      field('Mode', this.modeIn),
      field('Width', this.wIn, 'Width in bytes'), this.wInfo,
      field('Height', this.hIn, 'Height in lines'),
      el('label', { class: 'ss-check', title: 'Draw mode 0 pixels twice as wide and mode 2 pixels half as wide, as the CPC does' }, this.shapeIn, 'CPC pixel shape'),
      el('div', { class: 'sp-heading' }, 'Export'),
      field('Name', this.nameIn),
      el('label', { class: 'ss-check', title: 'Transparent pixels: a mask byte for each data byte, drawn as (screen AND mask) OR data' }, this.maskIn, 'Masked'),
      el('label', { class: 'ss-check', title: 'One copy per pixel of a byte (2 in mode 0, 4 in mode 1, 8 in mode 2), each a byte wider and shifted a pixel more, so the sprite can move a pixel at a time' }, this.shiftIn, 'Shifted copies'),
      field('Order', this.orderIn),
      field('Mask', this.maskLayoutIn),
      el('label', { class: 'ss-check', title: 'Start each copy with two bytes: its width in bytes and its height' }, this.headerIn, 'Size header'),
      this.sizeInfo = el('div', { class: 'ss-small' }));
    this.modeIn.addEventListener('change', () => this._setMode(Number(this.modeIn.value)));
    this.wIn.addEventListener('change', () => this._resize(Number(this.wIn.value) * this.ppb, this.sheet.height));
    this.hIn.addEventListener('change', () => this._resize(this.sheet.width, Number(this.hIn.value)));
    this.shapeIn.addEventListener('change', () => { this.shape = this.shapeIn.checked; this._layout(); });
    const optChange = () => {
      this.exp = { ...this.exp, masked: this.maskIn.checked, shifts: this.shiftIn.checked, order: this.orderIn.value, maskLayout: this.maskLayoutIn.value, header: this.headerIn.checked };
      this._save();
      this.refresh(true);
    };
    for (const i of [this.maskIn, this.shiftIn, this.orderIn, this.maskLayoutIn, this.headerIn]) i.addEventListener('change', optChange);
    this.nameIn.addEventListener('change', () => { this.name = sd.labelName(this.nameIn.value); this.nameIn.value = this.name; this._save(); });

    // Bottom: export, files, RAM.
    this.coords = el('span', { class: 'sp-coords' });
    this.routineIn = el('input', { type: 'checkbox', checked: '' });
    this.fileInput = el('input', { type: 'file', accept: '.png,.cpcsprite,.json,image/png', hidden: '' });
    this.fileInput.addEventListener('change', () => { const f = this.fileInput.files[0]; this.fileInput.value = ''; if (f) this._load(f); });
    this.addrIn = el('input', { type: 'text', class: 'ss-addr', title: 'Where Put in RAM writes and Load from RAM reads (base 64K, as the screen sees it)', spellcheck: 'false' });
    this.addrIn.addEventListener('change', () => { this.addr = this.addrIn.value.trim(); this._save(); });
    this.xIn = el('input', { type: 'number', min: '0', max: '639', value: '0', class: 'ss-xy', title: 'x, in the sprite\'s mode\'s pixels' });
    this.yIn = el('input', { type: 'number', min: '0', max: '255', value: '0', class: 'ss-xy', title: 'y, in lines' });
    this.routineLabel = el('label', { class: 'ss-check', title: 'Put a Z80 routine that draws one copy before the data (row order; masked: mask, data pairs)' }, this.routineIn, 'with routine');
    const bottom = el('div', { class: 'ed-toolbar sp-bottom' },
      btn('To Assembler', 'Open as labelled DEFB lines in the Assembler', () => this._export('asm')), this.routineLabel,
      btn('To BASIC', 'Open as DATA lines with a POKE loader in the BASIC Editor', () => this._export('basic')),
      btn('Save Binary', 'The bytes as exported, every frame and copy', () => this._export('bin')),
      btn('Save PNG', 'The frames side by side (transparent pixels transparent)', () => this._export('png')),
      btn('Load…', 'A PNG (cut into frames of this size; colours matched to the inks) or a .cpcsprite project', () => this.fileInput.click()),
      btn('Save Project', 'The sheet and its settings, as a .cpcsprite file', () => this._export('project')),
      this.fileInput);
    const ram = el('div', { class: 'ed-toolbar sp-bottom' },
      el('span', { class: 'ss-small' }, 'At'), this.addrIn,
      btn('Put in RAM', 'Write the export bytes (every frame and copy) into the CPC\'s memory here', () => this._putInRam()),
      btn('Load from RAM', 'Read this frame back from the CPC\'s memory here, with the export settings', () => this._loadFromRam()),
      el('span', { class: 'ed-sep' }),
      el('span', { class: 'ss-small' }, 'x'), this.xIn, el('span', { class: 'ss-small' }, 'y'), this.yIn,
      btn('Show on screen', 'Draw this frame onto the CPC\'s screen at x, y (masked: through its mask)', () => this._showOnScreen()),
      el('span', { class: 'ed-spacer' }), this.coords);

    this.main = el('div', { class: 'ss-main' }, el('div', { class: 'ss-centre' }, this.canvasWrap, frames), this.side);
    this.body = el('div', { class: 'ss-body', tabindex: '0' }, this.main);
    this.info = el('span', { class: 'sp-info' });
    this._buildChrome([toolbar, this.body, bottom, ram, el('div', { class: 'sp-status' }, this.info)]);
    this.root.addEventListener('keydown', (e) => this._onKey(e));
    this._setTool('pencil');
    this.shapeIn.checked = this.shape;
  }

  _onResized() { this._layout(); }

  // ---- state ------------------------------------------------------------

  _save() {
    storage.set(STORE, { ...JSON.parse(sd.sheetToProject(this.sheet, this.exp, this.name)), addr: this.addr });
  }

  _snapshot() {
    return { sheet: { ...this.sheet, frames: this.sheet.frames.map((f) => f.slice()) }, cur: this.cur };
  }

  _restore(s) {
    this.sheet = s.sheet;
    this.cur = Math.min(s.cur, this.sheet.frames.length - 1);
    this._save();
    this.refresh(true);
  }

  _pushUndo() {
    this.undo.push(this._snapshot());
    if (this.undo.length > UNDO_STEPS) this.undo.shift();
    this.redo = [];
  }

  _undo(from, to) {
    const s = from.pop();
    if (!s) return;
    to.push(this._snapshot());
    this._restore(s);
  }

  // Replaces this frame with fn(its pixels), as one undo step.
  _edit(fn) {
    this._pushUndo();
    this.sheet.frames[this.cur] = fn(this.frame);
    this._changed();
  }

  _changed() {
    this._save();
    this.refresh(true);
  }

  _blank() { return this.exp.masked ? T : 0; }

  _setTool(tool) {
    this.tool = tool;
    for (const [k, b] of Object.entries(this.toolBtns)) b.classList.toggle('ed-primary', k === tool);
  }

  // ---- colours ----------------------------------------------------------

  // The 16 pens as 8-bit [r, g, b], from the CPC's inks now (or as they
  // are, for files).
  _colours(asShown = true) {
    const m = this.host.getMachine();
    if (!m) return Array.from({ length: 16 }, (_, i) => [i * 17, i * 17, i * 17]);
    const monitor = asShown ? m.monitor : 'colour';
    const rgb = m.hasAsic ? m.getPlusPalette().slice(0, 16).map((e) => [e.r * 17, e.g * 17, e.b * 17]) : m.getInkValues().slice(0, 16).map((hw) => PALETTE[hw]);
    return rgb.map((c) => monitorRgb(monitor, c));
  }

  _firmwareInks() {
    const m = this.host.getMachine();
    return m && !m.hasAsic ? m.getInkValues().slice(0, 16).map((hw) => hwToFirmware(hw)) : null;
  }

  // ---- drawing ----------------------------------------------------------

  refresh(force = false) {
    if (!this.isOpen) return;
    this.pauseBtn.textContent = this.host.isPaused() ? 'Resume' : 'Pause';
    this.colours = this._colours();
    const key = this.colours.flat().join();
    const recoloured = key !== this._colourKey;
    this._colourKey = key;
    if (!force) {
      // Only the inks changed (pens 14 and 15 flash by default): redraw.
      if (recoloured) { this._drawPens(); this._draw(); this._drawThumbs(); }
      return;
    }
    const s = this.sheet;
    const wb = s.width / this.ppb;
    this.modeIn.value = String(s.mode);
    this.wIn.value = String(wb);
    this.hIn.value = String(s.height);
    this.wInfo.textContent = `${s.width}×${s.height} pixels`;
    this.maskIn.checked = this.exp.masked;
    this.shiftIn.checked = this.exp.shifts;
    this.orderIn.value = this.exp.order;
    this.maskLayoutIn.value = this.exp.maskLayout;
    this.maskLayoutIn.disabled = !this.exp.masked;
    this.headerIn.checked = this.exp.header;
    this.nameIn.value = this.name;
    this.addrIn.value = this.addr;
    this.rotateBtn.disabled = s.width !== s.height;
    const fits = sd.routineFits(this.exp);
    this.routineIn.disabled = !fits;
    this.routineLabel.title = fits ? 'Put a Z80 routine that draws one copy before the data' : 'The routine reads rows, with mask, data pairs when masked';
    const copies = this.exp.shifts ? this.ppb : 1;
    const cwb = wb + (this.exp.shifts ? 1 : 0);
    const per = sd.copyBytes(cwb, s.height, this.exp);
    this.sizeInfo.textContent = `${s.frames.length} frame${s.frames.length === 1 ? '' : 's'} × ${copies} cop${copies === 1 ? 'y' : 'ies'} × ${per} bytes = ${s.frames.length * copies * per} bytes`;
    this._drawPens();
    this._layout();
    this._drawThumbs();
    this._status();
  }

  _status(text) {
    this.info.textContent = text || `Frame ${this.cur + 1} of ${this.sheet.frames.length}, mode ${this.sheet.mode}. The pens' colours are the CPC's inks now.`;
  }

  // The pen buttons, built only when the mode or the mask changes: the
  // inks flash (pens 14 and 15 by default), and a button replaced between
  // press and release gets no click.
  _buildPens() {
    const n = PENS[this.sheet.mode];
    const pens = [...Array(n).keys(), ...(this.exp.masked ? [T] : [])];
    this.penBtns = pens.map((p) => {
      const e = el('button', { type: 'button', class: 'sp-pen', title: p === T ? 'Transparent' : `Pen ${p} (double-click: change its colour in the Palette Editor)` }, p === T ? 'T' : String(p));
      e.addEventListener('click', () => this._choosePen(p));
      if (p !== T) e.addEventListener('dblclick', () => this.host.openPalette(p));
      e.dataset.pen = String(p);
      return e;
    });
    this.pens.replaceChildren(...this.penBtns);
    this._pensKey = `${this.sheet.mode},${this.exp.masked}`;
  }

  _drawPens() {
    const n = PENS[this.sheet.mode];
    if (this.pen !== T && this.pen >= n) this.pen = 1;
    if (this.pen === T && !this.exp.masked) this.pen = 0;
    if (this._pensKey !== `${this.sheet.mode},${this.exp.masked}`) this._buildPens();
    for (const e of this.penBtns) {
      const p = Number(e.dataset.pen);
      e.classList.toggle('sp-selected', p === this.pen);
      if (p === T) continue;
      const [r, g, b] = this.colours[p];
      e.style.background = `rgb(${r},${g},${b})`;
      e.style.color = r * 0.3 + g * 0.59 + b * 0.11 > 128 ? '#000' : '#fff';
    }
  }

  _choosePen(p) {
    if (this._swapFrom) {
      const { a, all } = this._swapFrom;
      this._swapFrom = null;
      this.swapBtn.classList.remove('ed-primary');
      if (a !== p) {
        this._pushUndo();
        const swap = (f) => f.map((v) => (v === a ? p : v === p ? a : v));
        if (all) this.sheet.frames = this.sheet.frames.map(swap);
        else this.sheet.frames[this.cur] = swap(this.frame);
        this._changed();
        this._status(`Swapped ${a === T ? 'T' : `pen ${a}`} and ${p === T ? 'T' : `pen ${p}`}${all ? ' in every frame' : ''}.`);
      }
    }
    this.pen = p;
    this._drawPens();
  }

  _startSwap(all) {
    this._swapFrom = { a: this.pen, all };
    this.swapBtn.classList.add('ed-primary');
    this._status(`Click the pen to swap with ${this.pen === T ? 'T' : `pen ${this.pen}`}${all ? ', in every frame' : ''}.`);
  }

  // Canvas pixels per sprite pixel: [x, y].
  _cell() {
    const s = this.sheet;
    const ax = this.shape ? [2, 1, 0.5][s.mode] : 1;
    const availW = Math.max(100, this.canvasWrap.clientWidth - 4);
    const availH = Math.max(100, this.canvasWrap.clientHeight - 4);
    let u = Math.floor(Math.min(availW / (s.width * ax), availH / s.height));
    u = Math.max(2, Math.min(48, u));
    if (ax === 0.5 && u & 1) u = Math.max(2, u - 1);
    return [u * ax, u];
  }

  _layout() {
    if (!this.root) return;
    const [cx, cy] = this._cell();
    this.cx = cx;
    this.cy = cy;
    this.canvas.width = Math.round(this.sheet.width * cx);
    this.canvas.height = this.sheet.height * cy;
    this._draw();
  }

  _draw(pixels = this.frame) {
    const s = this.sheet;
    const ctx = this.canvas.getContext('2d');
    const { cx, cy } = this;
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    const prev = this.onion && this.cur > 0 ? this.sheet.frames[this.cur - 1] : null;
    for (let y = 0; y < s.height; y++) {
      for (let x = 0; x < s.width; x++) {
        let p = pixels[y * s.width + x];
        let alpha = 1;
        if (p === T && prev && prev[y * s.width + x] !== T) { p = prev[y * s.width + x]; alpha = 0.3; }
        if (p === T) continue;
        const [r, g, b] = this.colours[p];
        ctx.fillStyle = `rgba(${r},${g},${b},${alpha})`;
        ctx.fillRect(Math.round(x * cx), y * cy, Math.round((x + 1) * cx) - Math.round(x * cx), cy);
      }
    }
    if (cy < 6) return;
    const line = (style, xs) => {
      ctx.strokeStyle = style;
      ctx.beginPath();
      for (const v of xs) { ctx.moveTo(Math.round(v * cx) + 0.5, 0); ctx.lineTo(Math.round(v * cx) + 0.5, this.canvas.height); }
      ctx.stroke();
    };
    ctx.lineWidth = 1;
    const xs = [];
    const bytes = [];
    for (let x = 1; x < s.width; x++) (x % this.ppb ? xs : bytes).push(x);
    if (cx >= 4) line('rgba(255,255,255,0.10)', xs);
    line('rgba(255,255,255,0.35)', bytes);
    ctx.strokeStyle = 'rgba(255,255,255,0.10)';
    ctx.beginPath();
    for (let y = 1; y < s.height; y++) { ctx.moveTo(0, y * cy + 0.5); ctx.lineTo(this.canvas.width, y * cy + 0.5); }
    ctx.stroke();
  }

  // A frame as an image at one canvas pixel per sprite pixel.
  _frameImage(doc, pens, colours = this.colours) {
    const s = this.sheet;
    const c = doc.createElement('canvas');
    c.width = s.width;
    c.height = s.height;
    this._paintFrame(c, pens, colours);
    return c;
  }

  _paintFrame(c, pens, colours = this.colours) {
    const ctx = c.getContext('2d');
    const img = ctx.createImageData(c.width, c.height);
    pens.forEach((p, i) => { if (p !== T) img.data.set([...colours[p], 255], i * 4); });
    ctx.putImageData(img, 0, 0);
  }

  // The frame thumbnails, built only when the frames change shape or
  // number: like the pens, a button replaced between press and release by
  // a flashing-ink refresh gets no click.
  _buildThumbs() {
    const doc = this.root.ownerDocument;
    const s = this.sheet;
    const ax = this.shape ? [2, 1, 0.5][s.mode] : 1;
    const h = 40;
    const w = Math.max(8, Math.round((s.width * ax * h) / s.height));
    this.thumbBtns = s.frames.map((f, i) => {
      const c = doc.createElement('canvas');
      c.width = s.width;
      c.height = s.height;
      c.style.width = `${w}px`;
      c.style.height = `${h}px`;
      const b = el('button', { type: 'button', class: 'sp-thumb ss-thumb', title: `Frame ${i + 1}` }, c, el('span', {}, String(i + 1)));
      b.addEventListener('click', () => { this.cur = i; this.refresh(true); });
      return b;
    });
    this.thumbs.replaceChildren(...this.thumbBtns);
    this._thumbsKey = this._thumbsKeyNow();
    this._thumbW = w;
    this._thumbH = h;
  }

  _thumbsKeyNow() {
    const s = this.sheet;
    return `${s.frames.length},${s.width},${s.height},${s.mode},${this.shape}`;
  }

  _drawThumbs() {
    const s = this.sheet;
    if (this._thumbsKey !== this._thumbsKeyNow()) this._buildThumbs();
    this.thumbBtns.forEach((b, i) => {
      this._paintFrame(b.firstChild, s.frames[i]);
      b.classList.toggle('sp-selected', i === this.cur);
    });
    const w = this._thumbW;
    const h = this._thumbH;
    this.preview.width = s.width;
    this.preview.height = s.height;
    this.preview.style.width = `${w}px`;
    this.preview.style.height = `${h}px`;
    this._drawPreview(this._play ? this._play.i : this.cur);
  }

  _drawPreview(i) {
    const ctx = this.preview.getContext('2d');
    ctx.clearRect(0, 0, this.preview.width, this.preview.height);
    ctx.drawImage(this._frameImage(this.root.ownerDocument, this.sheet.frames[i % this.sheet.frames.length]), 0, 0);
  }

  _startPlay() {
    const fps = Math.max(1, Math.min(50, Number(this.fpsIn.value) || 8));
    const win = this.root.ownerDocument.defaultView;
    this._play = { i: 0, win, id: win.setInterval(() => {
      if (!this.isOpen) { this._stopPlay(); return; }
      this._play.i = (this._play.i + 1) % this.sheet.frames.length;
      this._drawPreview(this._play.i);
    }, 1000 / fps) };
    this.playBtn.textContent = '■ Stop';
  }

  _stopPlay() {
    if (!this._play) return;
    this._play.win.clearInterval(this._play.id);
    this._play = null;
    if (this.playBtn) this.playBtn.textContent = '▶ Play';
  }

  // ---- frames and size ----------------------------------------------------

  _addFrame(copy) {
    const s = this.sheet;
    if (s.frames.length >= sd.MAX_FRAMES) { this._status(`At most ${sd.MAX_FRAMES} frames.`); return; }
    this._pushUndo();
    s.frames.splice(this.cur + 1, 0, copy ? this.frame.slice() : new Uint8Array(s.width * s.height).fill(this._blank()));
    this.cur++;
    this._changed();
  }

  _deleteFrame() {
    const s = this.sheet;
    if (s.frames.length === 1) { this._edit((p) => p.map(() => this._blank())); return; }
    this._pushUndo();
    s.frames.splice(this.cur, 1);
    this.cur = Math.min(this.cur, s.frames.length - 1);
    this._changed();
  }

  _moveFrame(d) {
    const s = this.sheet;
    const to = this.cur + d;
    if (to < 0 || to >= s.frames.length) return;
    this._pushUndo();
    [s.frames[this.cur], s.frames[to]] = [s.frames[to], s.frames[this.cur]];
    this.cur = to;
    this._changed();
  }

  _resize(w, h) {
    const s = this.sheet;
    w = Math.max(this.ppb, Math.min(sd.MAX_BYTES * this.ppb, Math.round(w / this.ppb) * this.ppb || this.ppb));
    h = Math.max(1, Math.min(sd.MAX_LINES, Math.round(h) || 1));
    if (w === s.width && h === s.height) { this.refresh(true); return; }
    this._pushUndo();
    this.sheet = { ...s, width: w, height: h, frames: s.frames.map((f) => sd.crop(f, s.width, s.height, w, h, this._blank())) };
    this._changed();
  }

  _setMode(mode) {
    const s = this.sheet;
    if (mode === s.mode) return;
    const win = this.root.ownerDocument.defaultView;
    if (s.frames.some((f) => f.some((p) => p !== T && p >= PENS[mode]))
      && !win.confirm(`Mode ${mode} has ${PENS[mode]} pens: higher pens will change. The width stays ${s.width / this.ppb} bytes (${s.width / this.ppb * PIXELS_PER_BYTE[mode]} pixels), cut or extended on the right. Change mode?`)) {
      this.modeIn.value = String(s.mode);
      return;
    }
    this._pushUndo();
    this.sheet = sd.changeMode(s, mode);
    this._changed();
  }

  // ---- the pointer --------------------------------------------------------

  _at(e) {
    const r = this.canvas.getBoundingClientRect();
    const x = Math.floor(((e.clientX - r.left) / r.width) * this.sheet.width);
    const y = Math.floor(((e.clientY - r.top) / r.height) * this.sheet.height);
    return [x, y, x >= 0 && x < this.sheet.width && y >= 0 && y < this.sheet.height];
  }

  _pointer(e, kind) {
    const s = this.sheet;
    const [x, y, inside] = this._at(e);
    if (inside) {
      const p = this.frame[y * s.width + x];
      this.coords.textContent = `x ${x}, y ${y}, byte ${Math.floor(x / this.ppb)}: ${p === T ? 'transparent' : `pen ${p}`}`;
    }
    if (kind === 'down') {
      if (!inside || (e.button !== 0 && e.button !== 2)) return;
      e.preventDefault();
      this.body.focus();
      if (this.tool === 'pick' || e.altKey) { this._choosePen(this.frame[y * s.width + x]); return; }
      this.canvas.setPointerCapture(e.pointerId);
      const pen = e.button === 2 ? this._blank() : this.pen;
      this._pushUndo();
      if (this.tool === 'fill') { this._fill(x, y, pen); return; }
      this._stroke = { pen, x, y, x0: x, y0: y, base: this.frame.slice(), filled: e.shiftKey };
      if (this.tool === 'pencil') this._plot(x, y, pen);
      else this._shape(x, y);
    } else if (kind === 'move' && this._stroke) {
      const st = this._stroke;
      const cx = Math.max(0, Math.min(s.width - 1, x));
      const cy = Math.max(0, Math.min(s.height - 1, y));
      if (this.tool === 'pencil') {
        if (!inside) return;
        for (const [px, py] of this._linePoints(st.x, st.y, x, y)) this._plot(px, py, st.pen);
        st.x = x; st.y = y;
      } else this._shape(cx, cy);
    } else if (kind === 'up' && this._stroke) {
      this._stroke = null;
      this._changed();
    }
  }

  _linePoints(x0, y0, x1, y1) {
    const n = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0));
    const out = [];
    for (let k = 0; k <= n; k++) out.push([Math.round(x0 + ((x1 - x0) * k) / (n || 1)), Math.round(y0 + ((y1 - y0) * k) / (n || 1))]);
    return out;
  }

  _plot(x, y, pen) {
    this.frame[y * this.sheet.width + x] = pen;
    this._draw();
  }

  // Line or box from the stroke's start to (x, y), over the frame as it was.
  _shape(x, y) {
    const st = this._stroke;
    const w = this.sheet.width;
    const p = st.base.slice();
    if (this.tool === 'line') for (const [px, py] of this._linePoints(st.x0, st.y0, x, y)) p[py * w + px] = st.pen;
    else {
      const [xa, xb] = [Math.min(st.x0, x), Math.max(st.x0, x)];
      const [ya, yb] = [Math.min(st.y0, y), Math.max(st.y0, y)];
      for (let py = ya; py <= yb; py++) {
        for (let px = xa; px <= xb; px++) if (st.filled || py === ya || py === yb || px === xa || px === xb) p[py * w + px] = st.pen;
      }
    }
    this.sheet.frames[this.cur] = p;
    this._draw();
  }

  _fill(x, y, pen) {
    const { width: w, height: h } = this.sheet;
    const p = this.frame;
    const from = p[y * w + x];
    if (from !== pen) {
      const todo = [[x, y]];
      while (todo.length) {
        const [cx, cy] = todo.pop();
        if (cx < 0 || cx >= w || cy < 0 || cy >= h || p[cy * w + cx] !== from) continue;
        p[cy * w + cx] = pen;
        todo.push([cx + 1, cy], [cx - 1, cy], [cx, cy + 1], [cx, cy - 1]);
      }
    }
    this._changed();
  }

  _onKey(e) {
    if (e.target.closest('input, select')) return;
    const k = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && (k === 'z' || k === 'y')) {
      e.preventDefault();
      if (k === 'y' || e.shiftKey) this._undo(this.redo, this.undo);
      else this._undo(this.undo, this.redo);
    } else if (k === ',' || k === '.') {
      const n = this.sheet.frames.length;
      this.cur = (this.cur + (k === '.' ? 1 : n - 1)) % n;
      this.refresh(true);
    }
  }

  // ---- import and export --------------------------------------------------

  _export(kind) {
    const doc = this.root.ownerDocument;
    const s = this.sheet;
    const o = this.exp;
    if (kind === 'asm') {
      const routine = this.routineIn.checked && sd.routineFits(o) ? sd.drawRoutineAsm(o, this.name) : '';
      this.host.openInAssembler(`${this.name}.asm`, sd.sheetToAsm(s, o, { name: this.name, inks: this._firmwareInks(), routine }));
    } else if (kind === 'basic') {
      const addr = parseAddr(this.addr);
      this.host.openInBasic(`${this.name}.bas`, sd.sheetToBasic(s, o, { addr: Number.isFinite(addr) ? addr & 0xffff : 0x4000 }));
    } else if (kind === 'bin') downloadBytes(`${this.name}.bin`, sd.sheetToBinary(s, o), undefined, doc);
    else if (kind === 'project') downloadBytes(`${this.name}.cpcsprite`, new TextEncoder().encode(sd.sheetToProject(s, o, this.name)), 'application/json', doc);
    else if (kind === 'png') {
      const c = doc.createElement('canvas');
      c.width = s.width * s.frames.length;
      c.height = s.height;
      const colours = this._colours(false);
      s.frames.forEach((f, i) => c.getContext('2d').drawImage(this._frameImage(doc, f, colours), i * s.width, 0));
      c.toBlob((blob) => blob.arrayBuffer().then((b) => downloadBytes(`${this.name}.png`, new Uint8Array(b), 'image/png', doc)), 'image/png');
    }
  }

  async _load(file) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) { await this._loadPng(bytes, file.name); return; }
    const p = sd.sheetFromProject(new TextDecoder().decode(bytes));
    if (!p) { this._status(`${file.name}: not a PNG or a .cpcsprite project.`); return; }
    this._pushUndo();
    this.sheet = p.sheet;
    this.exp = p.opts;
    this.name = p.name;
    this.cur = 0;
    this._changed();
    this._status(`Loaded ${file.name}.`);
  }

  // A PNG cut into frames of the current size, left to right then top to
  // bottom, each pixel the nearest ink (alpha below half: transparent).
  async _loadPng(bytes, name) {
    const doc = this.root.ownerDocument;
    const url = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
    try {
      const img = new (doc.defaultView.Image)();
      img.src = url;
      await img.decode();
      const s = this.sheet;
      const cols = Math.floor(img.width / s.width);
      const rows = Math.floor(img.height / s.height);
      if (!cols || !rows) { this._status(`${name} is ${img.width}×${img.height}: smaller than one ${s.width}×${s.height} frame (set the size first).`); return; }
      const c = doc.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const data = ctx.getImageData(0, 0, c.width, c.height).data;
      const pens = this._colours(false).slice(0, PENS[s.mode]);
      const nearest = (r, g, b) => {
        let best = 0;
        let bestD = Infinity;
        pens.forEach(([pr, pg, pb], i) => { const d = (pr - r) ** 2 + (pg - g) ** 2 + (pb - b) ** 2; if (d < bestD) { bestD = d; best = i; } });
        return best;
      };
      const frames = [];
      for (let ty = 0; ty < rows; ty++) {
        for (let tx = 0; tx < cols && frames.length < sd.MAX_FRAMES; tx++) {
          const f = new Uint8Array(s.width * s.height);
          for (let y = 0; y < s.height; y++) {
            for (let x = 0; x < s.width; x++) {
              const o = ((ty * s.height + y) * c.width + tx * s.width + x) * 4;
              f[y * s.width + x] = data[o + 3] < 128 ? this._blank() : nearest(data[o], data[o + 1], data[o + 2]);
            }
          }
          frames.push(f);
        }
      }
      this._pushUndo();
      s.frames.splice(this.cur, 1, ...frames);
      if (s.frames.length > sd.MAX_FRAMES) s.frames.length = sd.MAX_FRAMES;
      this._changed();
      this._status(`Loaded ${frames.length} frame${frames.length === 1 ? '' : 's'} from ${name} at frame ${this.cur + 1}.`);
    } catch {
      this._status(`${name}: couldn't read the picture.`);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  _address() {
    const a = parseAddr(this.addrIn.value);
    if (!Number.isFinite(a) || a < 0 || a > 0xffff) { this._status(`"${this.addrIn.value}" isn't an address (try &4000).`); return null; }
    this.addr = this.addrIn.value.trim();
    this._save();
    return a;
  }

  _putInRam() {
    const m = this.host.getMachine();
    const a = this._address();
    if (!m || a === null) return;
    const bytes = sd.sheetToBinary(this.sheet, this.exp);
    for (let i = 0; i < bytes.length; i++) m.writeBase((a + i) & 0xffff, bytes[i]);
    this._status(`Wrote ${bytes.length} bytes at ${hex4(a)}-${hex4((a + bytes.length - 1) & 0xffff)}.`);
  }

  _loadFromRam() {
    const m = this.host.getMachine();
    const a = this._address();
    if (!m || a === null) return;
    const s = this.sheet;
    const read = (n) => Uint8Array.from({ length: n }, (_, i) => m.readBase((a + i) & 0xffff));
    let wb = s.width / this.ppb;
    let h = s.height;
    if (this.exp.header) {
      const hd = read(2);
      wb = Math.max(1, Math.min(sd.MAX_BYTES, hd[0] || 1));
      h = Math.max(1, Math.min(sd.MAX_LINES, hd[1] || 1));
    }
    const got = sd.unlayoutBytes(read(sd.copyBytes(wb, h, this.exp)), wb, h, this.exp);
    const pens = sd.decodeFrame(got.data, got.mask, got.wb, got.h, s.mode);
    this._pushUndo();
    const w = got.wb * this.ppb;
    if (w !== s.width || got.h !== s.height) {
      this.sheet = { ...s, width: w, height: got.h, frames: s.frames.map((f) => sd.crop(f, s.width, s.height, w, got.h, this._blank())) };
    }
    this.sheet.frames[this.cur] = pens;
    this._changed();
    this._status(`Read frame ${this.cur + 1} (${w}×${got.h}) from ${hex4(a)}.`);
  }

  // This frame onto the screen the CRTC shows (its R1, R12/R13), at x
  // (in the sprite's mode's pixels) and y (lines, 8 a character row).
  _showOnScreen() {
    const m = this.host.getMachine();
    if (!m) return;
    const s = this.sheet;
    const hw = m.getHardwareState();
    const regs = hw.crtc.regs;
    const r1 = regs[1] || 40;
    const lines = (regs[9] & 0x1f) + 1;
    const base = ((regs[12] << 8) | regs[13]) & 0x3fff;
    const x = Math.max(0, Math.round(Number(this.xIn.value) || 0));
    const y = Math.max(0, Math.round(Number(this.yIn.value) || 0));
    const ppb = this.ppb;
    const copy = sd.frameCopies(this.frame, s.width, s.height, s.mode, true)[x % ppb];
    const pens = x % ppb ? copy.pens : this.frame;
    const w = x % ppb ? copy.width : s.width;
    const { data, mask } = sd.encodeFrame(pens, w, s.height, s.mode);
    const wb = w / ppb;
    const bx0 = Math.floor(x / ppb);
    let drawn = 0;
    for (let row = 0; row < s.height; row++) {
      const ly = y + row;
      if (Math.floor(ly / lines) >= (regs[6] & 0x7f)) break;
      for (let bx = 0; bx < wb; bx++) {
        const sx = bx0 + bx;
        if (sx >= r1 * 2) break;
        const ma = (base + Math.floor(ly / lines) * r1 + (sx >> 1)) & 0x3fff;
        const addr = screenAddr(ma, ly % lines) + (sx & 1);
        const i = row * wb + bx;
        const v = this.exp.masked ? (m.readBase(addr) & mask[i]) | data[i] : data[i];
        m.writeBase(addr, v);
        drawn++;
      }
    }
    const mode = hw.gateArray.screenMode & 3;
    this._status(`Drew frame ${this.cur + 1} at ${x}, ${y} (${drawn} bytes)${mode !== s.mode ? `: the screen is in mode ${mode}, the sprite mode ${s.mode}` : ''}.`
      + (this.host.isPaused() ? ' The CPC is paused: it shows when it runs.' : ''));
  }
}
