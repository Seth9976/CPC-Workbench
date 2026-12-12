// Graphics > Plus Sprites: the CPC Plus's 16 hardware sprites, live. Shows
// every sprite as the ASIC holds it, and edits pixels, position and zoom
// straight into the ASIC (Asic.pokeRegisterPage, whatever the lock), so
// the screen follows at once. A running program may rewrite its sprites
// every frame and undo an edit: Pause stops it meanwhile.
//
// Import and export (js/shared/gfxdata.js): Assembler source and BASIC DATA
// lines, opened in the Assembler / BASIC Editor; 256-byte binaries; PNG
// (pen 0 transparent; importing matches colours to the sprite palette).
import { FloatingWindow, el, downloadBytes } from './floatingwindow.js';
import { monitorRgb } from '../shared/palette.js';
import * as gfx from '../shared/gfxdata.js';

const MAGS = [0, 1, 2, 4]; // magnification codes 0-3 (0: not shown)
const UNDO_STEPS = 50;
const REFRESH_TICKS = 5;

export class SpriteWindow extends FloatingWindow {
  // host: { getMachine(), isPaused(), setPaused(bool), releaseKeys(),
  //   openInAssembler(name, text), openInBasic(name, text), openPalette(entry) }
  constructor(host) {
    super(host, { title: 'Plus Sprites', storageKey: 'cpcemu.sprites', width: 820, height: 560, minWidth: 560, minHeight: 420, className: 'sp-window' });
    this.sel = 0;
    this.pen = 1;
    this.tool = 'pencil';
    this.clip = null;
    this.undo = Array.from({ length: 16 }, () => []);
    this.redo = Array.from({ length: 16 }, () => []);
    this._ticks = 0;
    this._shown = null; // what was last drawn, to redraw only on change
    this._stroke = null;
  }

  open() {
    if (!this.root) this._build();
    this._show();
    this.refresh(true);
    this.body.focus();
  }

  // From the frame loop.
  tick() {
    if (!this.isOpen || ++this._ticks < REFRESH_TICKS) return;
    this._ticks = 0;
    this.refresh();
  }

  // The Plus's sprites and palette as they are now (a snapshot: changes go
  // through pokeRegisterPage), or null on a classic CPC.
  get asic() {
    const m = this.host.getMachine();
    if (!m || !m.hasAsic) return null;
    let sprites = null;
    let palette = null;
    return {
      get sprites() { return sprites || (sprites = m.getSprites()); },
      get extendedPalette() { return palette || (palette = m.getPlusPalette()); },
      pokeRegisterPage: (addr, val) => m.pokeAsic(addr, val),
    };
  }

  _build() {
    const btn = (label, title, fn, cls = '') => el('button', { type: 'button', class: `ed-btn ${cls}`, title, onclick: fn }, label);
    this.toolBtns = {
      pencil: btn('✎ Pencil', 'Draw: left button the current pen, right button pen 0 (transparent)', () => this._setTool('pencil')),
      fill: btn('◧ Fill', 'Fill the area of one colour (right button: with pen 0)', () => this._setTool('fill')),
    };
    this.pauseBtn = btn('Pause', 'Pause the CPC, so a running program doesn\'t redraw its sprites over your edits', () => this.host.setPaused(!this.host.isPaused()));
    const toolbar = el('div', { class: 'ed-toolbar' },
      this.toolBtns.pencil, this.toolBtns.fill, el('span', { class: 'ed-sep' }),
      btn('⇆', 'Flip left-right', () => this._edit((p) => this._map(p, (x, y) => [15 - x, y]))),
      btn('⇅', 'Flip top-bottom', () => this._edit((p) => this._map(p, (x, y) => [x, 15 - y]))),
      btn('←', 'Shift left (wraps round)', () => this._edit((p) => this._map(p, (x, y) => [(x + 1) & 15, y]))),
      btn('→', 'Shift right (wraps round)', () => this._edit((p) => this._map(p, (x, y) => [(x + 15) & 15, y]))),
      btn('↑', 'Shift up (wraps round)', () => this._edit((p) => this._map(p, (x, y) => [x, (y + 1) & 15]))),
      btn('↓', 'Shift down (wraps round)', () => this._edit((p) => this._map(p, (x, y) => [x, (y + 15) & 15]))),
      btn('Clear', 'Make the whole sprite transparent', () => this._edit(() => new Uint8Array(256))),
      el('span', { class: 'ed-sep' }),
      btn('Copy', 'Copy this sprite', () => { this.clip = this._pixels().slice(); }),
      btn('Paste', 'Paste the copied sprite over this one', () => { if (this.clip) this._edit(() => this.clip.slice()); }),
      el('span', { class: 'ed-sep' }),
      btn('Undo', 'Undo (Ctrl+Z)', () => this._undo(this.undo, this.redo)),
      btn('Redo', 'Redo (Ctrl+Y)', () => this._undo(this.redo, this.undo)),
      el('span', { class: 'ed-spacer' }),
      this.pauseBtn);

    this.thumbs = el('div', { class: 'sp-thumbs' });
    this.thumbCanvases = [];
    for (let i = 0; i < 16; i++) {
      const c = el('canvas', { width: '16', height: '16' });
      const t = el('button', { type: 'button', class: 'sp-thumb', title: `Sprite ${i}` }, c, el('span', {}, String(i)));
      t.addEventListener('click', () => this._select(i));
      this.thumbs.append(t);
      this.thumbCanvases.push(c);
    }

    this.canvas = el('canvas', { class: 'sp-canvas', width: '384', height: '384' });
    this.canvas.addEventListener('pointerdown', (e) => this._pointer(e, 'down'));
    this.canvas.addEventListener('pointermove', (e) => this._pointer(e, 'move'));
    this.canvas.addEventListener('pointerup', () => { this._stroke = null; });
    this.canvas.addEventListener('pointercancel', () => { this._stroke = null; });
    this.canvas.addEventListener('pointerleave', () => { this.coords.textContent = ''; });
    this.canvas.addEventListener('contextmenu', (e) => e.preventDefault());

    this.pens = el('div', { class: 'sp-pens' });
    this.penBtns = [];
    for (let p = 0; p < 16; p++) {
      const b = el('button', { type: 'button', class: 'sp-pen', title: p ? `Pen ${p} (double-click: change its colour)` : 'Pen 0: transparent' }, String(p));
      b.addEventListener('click', () => { this.pen = p; this._drawPens(); });
      if (p) b.addEventListener('dblclick', () => this.host.openPalette(16 + p));
      this.pens.append(b);
      this.penBtns.push(b);
    }
    const num = (title, min, max) => el('input', { type: 'number', min: String(min), max: String(max), title });
    this.xIn = num('X, in mode 2 pixels (-256 to 767)', -256, 767);
    this.yIn = num('Y, in scan lines (-256 to 255)', -256, 255);
    const magSel = (title) => el('select', { title }, ...MAGS.map((m) => el('option', { value: String(m) }, m ? `×${m}` : 'off')));
    this.zxIn = magSel('Horizontal zoom (off: the sprite isn\'t shown)');
    this.zyIn = magSel('Vertical zoom (off: the sprite isn\'t shown)');
    for (const input of [this.xIn, this.yIn, this.zxIn, this.zyIn]) input.addEventListener('change', () => this._writeRegs());
    const field = (label, input) => el('label', { class: 'sp-field' }, el('span', {}, label), input);
    this.side = el('div', { class: 'sp-side' },
      el('div', { class: 'sp-heading' }, 'Pen'), this.pens,
      el('div', { class: 'sp-heading' }, 'Position and zoom'),
      field('X', this.xIn), field('Y', this.yIn), field('Zoom X', this.zxIn), field('Zoom Y', this.zyIn));

    this.coords = el('span', { class: 'sp-coords' });
    this.scope = el('select', { title: 'What to import into or export' },
      el('option', { value: 'one' }, 'This sprite'), el('option', { value: 'all' }, 'All 16'));
    this.fileInput = el('input', { type: 'file', accept: '.png,.bin,.spr,image/png,application/octet-stream', hidden: '' });
    this.fileInput.addEventListener('change', () => { const f = this.fileInput.files[0]; this.fileInput.value = ''; if (f) this._load(f); });
    this.info = el('span', { class: 'sp-info' });
    const bottom = el('div', { class: 'ed-toolbar sp-bottom' },
      this.scope,
      btn('To Assembler', 'Open as DEFB lines in the Assembler', () => this._export('asm')),
      btn('To BASIC', 'Open as DATA lines with a loader in the BASIC Editor', () => this._export('basic')),
      btn('Save Binary', '256 bytes per sprite, one pen per byte, as the ASIC stores them', () => this._export('bin')),
      btn('Save PNG', 'A 16×16 picture per sprite (pen 0 transparent)', () => this._export('png')),
      btn('Load…', 'Load a .bin (256 bytes per sprite) or a PNG (16×16 per sprite) into this sprite onwards', () => this.fileInput.click()),
      this.fileInput, el('span', { class: 'ed-spacer' }), this.coords);

    this.notPlus = el('div', { class: 'sp-notplus' }, 'Hardware sprites are a CPC Plus feature: switch to a 464 Plus, 6128 Plus or GX4000 (Machine > Model). For software sprites on any model, use Graphics > Sprite Editor.');
    this.main = el('div', { class: 'sp-main' }, this.thumbs, el('div', { class: 'sp-canvas-wrap' }, this.canvas), this.side);
    this.body = el('div', { class: 'sp-body', tabindex: '0' }, this.notPlus, this.main);
    this._buildChrome([toolbar, this.body, bottom, el('div', { class: 'sp-status' }, this.info)]);
    this.root.addEventListener('keydown', (e) => this._onKey(e));
    this.toolbar = toolbar;
    this.bottom = bottom;
    this._setTool('pencil');
  }

  // ---- drawing --------------------------------------------------------

  // The 15 sprite colours (pens 1-15) as 8-bit [r, g, b], as the monitor
  // shows them (or as they are, for files).
  _colours(asic, asShown = true) {
    const monitor = asShown ? this.host.getMachine().monitor : 'colour';
    return asic.extendedPalette.slice(17).map((e) => monitorRgb(monitor, [e.r * 17, e.g * 17, e.b * 17]));
  }

  // Redraws what changed since the last time (everything when forced).
  refresh(force = false) {
    if (!this.isOpen) return;
    const asic = this.asic;
    this.notPlus.hidden = !!asic;
    this.main.hidden = !asic;
    for (const b of this.toolbar.querySelectorAll('button')) if (b !== this.pauseBtn) b.disabled = !asic;
    for (const b of this.bottom.querySelectorAll('button, select')) b.disabled = !asic;
    this.pauseBtn.textContent = this.host.isPaused() ? 'Resume' : 'Pause';
    this.info.textContent = asic
      ? `Sprite ${this.sel}: ${this.host.isPaused() ? 'the CPC is paused.' : 'a running program may redraw its sprites over your edits (Pause).'}`
      : '';
    if (!asic) { this._shown = null; return; }
    const colours = this._colours(asic);
    const state = [colours.flat().join(), this.sel, ...asic.sprites.map((s) => `${s.x},${s.y},${s.zoomX},${s.zoomY},${s.pixels.join('')}`)].join('|');
    if (!force && state === this._shown) return;
    this._shown = state;
    asic.sprites.forEach((s, i) => {
      this._paint(this.thumbCanvases[i], s.pixels, colours, 1);
      this.thumbs.children[i].classList.toggle('sp-selected', i === this.sel);
      this.thumbs.children[i].classList.toggle('sp-hidden', !s.zoomX || !s.zoomY);
    });
    this._paint(this.canvas, asic.sprites[this.sel].pixels, colours, 24, true);
    this._drawPens(colours);
    const s = asic.sprites[this.sel];
    if (this.root.ownerDocument.activeElement !== this.xIn) this.xIn.value = String(s.x);
    if (this.root.ownerDocument.activeElement !== this.yIn) this.yIn.value = String(s.y);
    this.zxIn.value = String(s.zoomX);
    this.zyIn.value = String(s.zoomY);
  }

  // pixels onto canvas at `scale` canvas pixels each; pen 0 transparent.
  _paint(canvas, pixels, colours, scale, grid = false) {
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (let i = 0; i < 256; i++) {
      const pen = pixels[i];
      if (!pen) continue;
      const [r, g, b] = colours[pen - 1];
      ctx.fillStyle = `rgb(${r},${g},${b})`;
      ctx.fillRect((i & 15) * scale, (i >> 4) * scale, scale, scale);
    }
    if (!grid) return;
    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let k = 1; k < 16; k++) {
      const v = k * scale + 0.5;
      ctx.moveTo(v, 0); ctx.lineTo(v, canvas.height);
      ctx.moveTo(0, v); ctx.lineTo(canvas.width, v);
    }
    ctx.stroke();
  }

  _drawPens(colours = this.asic ? this._colours(this.asic) : null) {
    if (!colours) return;
    this.penBtns.forEach((b, p) => {
      b.classList.toggle('sp-selected', p === this.pen);
      if (!p) return;
      const [r, g, bl] = colours[p - 1];
      b.style.background = `rgb(${r},${g},${bl})`;
      b.style.color = r * 0.3 + g * 0.59 + bl * 0.11 > 128 ? '#000' : '#fff';
    });
  }

  _select(i) {
    this.sel = i;
    this.refresh(true);
  }

  _setTool(tool) {
    this.tool = tool;
    for (const [k, b] of Object.entries(this.toolBtns)) b.classList.toggle('ed-primary', k === tool);
  }

  // ---- editing --------------------------------------------------------

  _pixels() {
    return this.asic.sprites[this.sel].pixels;
  }

  // Writes whole-sprite pixels into the ASIC.
  _writePixels(n, pixels) {
    const asic = this.asic;
    for (let i = 0; i < 256; i++) if (asic.sprites[n].pixels[i] !== pixels[i]) asic.pokeRegisterPage(0x4000 + n * 256 + i, pixels[i]);
  }

  _pushUndo(n = this.sel) {
    const u = this.undo[n];
    u.push(this.asic.sprites[n].pixels.slice());
    if (u.length > UNDO_STEPS) u.shift();
    this.redo[n] = [];
  }

  // Replaces the selected sprite with fn(current pixels), as one undo step.
  _edit(fn) {
    if (!this.asic) return;
    const next = fn(this._pixels());
    this._pushUndo();
    this._writePixels(this.sel, next);
    this.refresh(true);
  }

  // A copy of p with each (x, y) taken from from(x, y).
  _map(p, from) {
    const out = new Uint8Array(256);
    for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) { const [sx, sy] = from(x, y); out[y * 16 + x] = p[sy * 16 + sx]; }
    return out;
  }

  _undo(from, to) {
    if (!this.asic) return;
    const step = from[this.sel].pop();
    if (!step) return;
    to[this.sel].push(this._pixels().slice());
    this._writePixels(this.sel, step);
    this.refresh(true);
  }

  _pointer(e, kind) {
    if (!this.asic) return;
    const r = this.canvas.getBoundingClientRect();
    const x = Math.floor(((e.clientX - r.left) / r.width) * 16);
    const y = Math.floor(((e.clientY - r.top) / r.height) * 16);
    const inside = x >= 0 && x < 16 && y >= 0 && y < 16;
    this.coords.textContent = inside ? `x ${x}, y ${y}: pen ${this._pixels()[y * 16 + x]}` : '';
    if (kind === 'down') {
      if (!inside || (e.button !== 0 && e.button !== 2)) return;
      e.preventDefault();
      this.body.focus();
      this.canvas.setPointerCapture(e.pointerId);
      const pen = e.button === 2 ? 0 : this.pen;
      this._pushUndo();
      if (this.tool === 'fill') { this._fill(x, y, pen); return; }
      this._stroke = { pen, x, y };
      this._plot(x, y, pen);
    } else if (this._stroke && inside) {
      // Join fast moves with a line, so strokes have no gaps.
      const s = this._stroke;
      const steps = Math.max(Math.abs(x - s.x), Math.abs(y - s.y));
      for (let k = 1; k <= steps; k++) this._plot(Math.round(s.x + ((x - s.x) * k) / steps), Math.round(s.y + ((y - s.y) * k) / steps), s.pen);
      s.x = x; s.y = y;
    }
  }

  _plot(x, y, pen) {
    const i = y * 16 + x;
    if (this._pixels()[i] === pen) return;
    this.asic.pokeRegisterPage(0x4000 + this.sel * 256 + i, pen);
    this.refresh(true);
  }

  _fill(x, y, pen) {
    const p = this._pixels().slice();
    const from = p[y * 16 + x];
    if (from === pen) return;
    const todo = [[x, y]];
    while (todo.length) {
      const [cx, cy] = todo.pop();
      if (cx < 0 || cx > 15 || cy < 0 || cy > 15 || p[cy * 16 + cx] !== from) continue;
      p[cy * 16 + cx] = pen;
      todo.push([cx + 1, cy], [cx - 1, cy], [cx, cy + 1], [cx, cy - 1]);
    }
    this._writePixels(this.sel, p);
    this.refresh(true);
  }

  _writeRegs() {
    const asic = this.asic;
    if (!asic) return;
    const base = 0x6000 + this.sel * 8;
    const x = Math.max(-256, Math.min(767, Math.round(Number(this.xIn.value) || 0))) & 0xffff;
    const y = Math.max(-256, Math.min(255, Math.round(Number(this.yIn.value) || 0))) & 0xffff;
    asic.pokeRegisterPage(base, x & 0xff);
    asic.pokeRegisterPage(base + 1, x >> 8);
    asic.pokeRegisterPage(base + 2, y & 0xff);
    asic.pokeRegisterPage(base + 3, y >> 8);
    asic.pokeRegisterPage(base + 4, (MAGS.indexOf(Number(this.zxIn.value)) << 2) | MAGS.indexOf(Number(this.zyIn.value)));
    this.refresh(true);
  }

  _onKey(e) {
    if (e.target.closest('input, select')) return;
    const k = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && (k === 'z' || k === 'y')) {
      e.preventDefault();
      if (k === 'y' || e.shiftKey) this._undo(this.redo, this.undo);
      else this._undo(this.undo, this.redo);
    }
  }

  // ---- import and export ------------------------------------------------

  _list() {
    const asic = this.asic;
    const ns = this.scope.value === 'all' ? [...Array(16).keys()] : [this.sel];
    return ns.map((n) => ({ n, pixels: asic.sprites[n].pixels.slice() }));
  }

  _export(kind) {
    if (!this.asic) return;
    const list = this._list();
    const name = list.length === 1 ? `sprite${list[0].n}` : 'sprites';
    if (kind === 'asm') this.host.openInAssembler(`${name}.asm`, gfx.spriteToAsm(list));
    else if (kind === 'basic') this.host.openInBasic(`${name}.bas`, gfx.spriteToBasic(list));
    else if (kind === 'bin') downloadBytes(`${name}.bin`, gfx.spriteToBinary(list), undefined, this.root.ownerDocument);
    else if (kind === 'png') {
      const c = document.createElement('canvas');
      c.width = 16 * list.length;
      c.height = 16;
      const img = c.getContext('2d').createImageData(c.width, 16);
      const colours = this._colours(this.asic, false);
      list.forEach(({ pixels }, k) => {
        for (let i = 0; i < 256; i++) {
          const pen = pixels[i];
          const o = ((i >> 4) * c.width + k * 16 + (i & 15)) * 4;
          if (!pen) continue;
          img.data.set([...colours[pen - 1], 255], o);
        }
      });
      c.getContext('2d').putImageData(img, 0, 0);
      c.toBlob((blob) => blob.arrayBuffer().then((b) => downloadBytes(`${name}.png`, new Uint8Array(b), 'image/png', this.root.ownerDocument)), 'image/png');
    }
  }

  async _load(file) {
    const asic = this.asic;
    if (!asic) return;
    const bytes = new Uint8Array(await file.arrayBuffer());
    let sprites;
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) sprites = await this._fromPng(bytes);
    else sprites = gfx.spriteFromBinary(bytes);
    if (!sprites || !sprites.length) {
      this.info.textContent = `${file.name}: expected a PNG 16 pixels a side (or a multiple), or 256 bytes per sprite.`;
      return;
    }
    const count = Math.min(sprites.length, this.scope.value === 'all' ? 16 - this.sel : 1);
    for (let k = 0; k < count; k++) {
      this._pushUndo(this.sel + k);
      this._writePixels(this.sel + k, sprites[k]);
    }
    this.refresh(true);
    this.info.textContent = `Loaded ${count} sprite${count === 1 ? '' : 's'} from ${file.name} into sprite ${this.sel}${count > 1 ? `-${this.sel + count - 1}` : ''}.`;
  }

  // 16x16 tiles of a PNG, row by row; transparent pixels are pen 0, the
  // rest the nearest sprite colour.
  async _fromPng(bytes) {
    const url = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      if (!img.width || img.width % 16 || img.height % 16) return null;
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const data = ctx.getImageData(0, 0, c.width, c.height).data;
      const entries = this.asic.extendedPalette.slice(17);
      const out = [];
      for (let ty = 0; ty < img.height; ty += 16) {
        for (let tx = 0; tx < img.width; tx += 16) {
          const p = new Uint8Array(256);
          for (let i = 0; i < 256; i++) {
            const o = ((ty + (i >> 4)) * c.width + tx + (i & 15)) * 4;
            p[i] = data[o + 3] < 128 ? 0 : gfx.nearestPen([data[o], data[o + 1], data[o + 2]], entries);
          }
          out.push(p);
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
