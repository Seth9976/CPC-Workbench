// Graphics > Screen Converter: a picture (PNG, JPG, GIF, WebP, BMP; pasted or
// dropped) becomes a CPC screen in mode 0, 1 or 2, standard or overscan,
// in the 27 classic colours or the Plus's 4096: resized for the mode's
// pixel shape, brightness/contrast/saturation adjusted, colours reduced
// (pens can be locked to a colour) and dithered. From CPC takes the screen
// on show instead; .SCR (and .PAL / .KIT) files open too.
//
// Out: Show on CPC (runs the viewer from memory), Save to Disk (the screen,
// an OCP .PAL palette, .KIT for Plus colours, and a loader to RUN, written
// onto the disk in the drive; it either waits for a key and resets, or
// carries on for your own program), Open in Assembler (the display routine
// that carries on), or downloads (.SCR, .PAL/.KIT, PNG). The data side is
// js/shared/screendata.js.
import { FloatingWindow, el, downloadBytes, storage } from './floatingwindow.js';
import { assemble, flattenSegments } from '../emu/emu.js';
import { FW_TO_HW, hwToFirmware } from '../shared/gfxdata.js';
import * as sd from '../shared/screendata.js';

const SETTINGS_KEY = 'cpcemu.screenconv.settings';
const DEFAULTS = { mode: 1, layout: 'standard', target: 'classic', fit: 'fit', dither: 'floyd', strength: 80, brightness: 0, contrast: 0, saturation: 0 };
// A pixel's width on screen in mode 1 pixels (mode 3 is mode 0's shape),
// and how the view draws one: columns x rows of canvas pixels.
const ASPECT = [2, 1, 0.5, 2];
const VIEW_SCALE = [[2, 1], [1, 1], [1, 2], [2, 1]];
// The firmware's inks at power on (pens 14 and 15 flash: the first colour).
const FIRMWARE_INKS = [1, 24, 20, 6, 26, 0, 2, 8, 10, 12, 14, 16, 18, 22, 1, 16];
const DEBOUNCE_MS = 60;

const fwName = (fw) => `firmware colour ${fw}`;
const css = ([r, g, b]) => `rgb(${r},${g},${b})`;

export class ScreenWindow extends FloatingWindow {
  // host: { getMachine(), isPaused(), setPaused(bool), releaseKeys(), openInAssembler(name, text) }
  constructor(host) {
    super(host, { title: 'Screen Converter', storageKey: 'cpcemu.screenconv', width: 900, height: 640, minWidth: 340, minHeight: 420, className: 'sc-window' });
    this.settings = { ...DEFAULTS, ...(storage.get(SETTINGS_KEY) || {}) };
    this.locks = new Map(); // pen -> palette entry the reduction must keep
    this.source = null; // { canvas, name }
    this.direct = null; // a screen taken as it is (From CPC, .SCR): { mode, layout, palette, pens }
    this.result = null; // { mode, layout, palette, pens, width, height }
    this._timer = null;
    this._editPen = null;
  }

  open() {
    if (!this.root) this._build();
    this._show();
    if (!this.source && !this.result) this._fromCpc(true);
    this._render();
  }

  // ---- building --------------------------------------------------------

  _build() {
    const btn = (label, title, fn, cls = '') => el('button', { type: 'button', class: `ed-btn ${cls}`, title, onclick: fn }, label);
    const select = (key, title, options) => {
      const s = el('select', { title }, ...options.map(([v, label]) => el('option', { value: String(v) }, label)));
      s.addEventListener('change', () => {
        const v = typeof DEFAULTS[key] === 'number' ? Number(s.value) : s.value;
        if (key === 'target') this.locks.clear();
        this._set(key, v);
      });
      this.controls[key] = s;
      return s;
    };
    const slider = (key, label, min, max, title) => {
      const input = el('input', { type: 'range', min: String(min), max: String(max), step: '1', title });
      const value = el('span', { class: 'sc-value' });
      input.addEventListener('input', () => { value.textContent = input.value; this._set(key, Number(input.value)); });
      this.controls[key] = input;
      this.values[key] = value;
      return el('label', { class: 'sc-field' }, el('span', {}, label), input, value);
    };
    this.controls = {};
    this.values = {};

    this.fileInput = el('input', { type: 'file', multiple: '', accept: 'image/*,.scr,.sc1,.sc2,.pal,.kit,.bin', hidden: '' });
    this.fileInput.addEventListener('change', () => { const files = [...this.fileInput.files]; this.fileInput.value = ''; if (files.length) this._open(files); });
    const toolbar = el('div', { class: 'ed-toolbar' },
      btn('Open…', 'A picture (PNG, JPG, GIF, WebP, BMP), or a CPC screen (.SCR; .SC1 + .SC2 for overscan) with its .PAL or .KIT. Or drop files here.', () => this.fileInput.click()),
      btn('Paste', 'A picture from the clipboard (Ctrl+V works too)', () => this._pasteButton()),
      btn('From CPC', 'The screen the CPC shows now, with its colours', () => this._fromCpc()),
      this.fileInput,
      el('span', { class: 'ed-sep' }),
      select('mode', 'Screen mode: 0 (160 pixels across, 16 pens), 1 (320, 4 pens), 2 (640, 2 pens)', [[0, 'Mode 0'], [1, 'Mode 1'], [2, 'Mode 2']]),
      select('layout', 'Standard: the firmware\'s 40×25-character screen, 16K at &C000. Overscan: the whole display, border included, 32K from &8000', [['standard', 'Standard'], ['overscan', 'Overscan']]),
      select('target', 'Classic: the 27 colours of every CPC. Plus: any of 4096 (shown only on a 464 Plus, 6128 Plus or GX4000)', [['classic', '27 colours'], ['plus', 'Plus 4096']]));

    const side = el('div', { class: 'sc-side' },
      el('div', { class: 'sp-heading' }, 'Picture'),
      el('label', { class: 'sc-field' }, el('span', {}, 'Resize'), select('fit', 'Fit: all of the picture, with borders. Fill: the whole screen, cropped. Stretch: both', [['fit', 'Fit'], ['fill', 'Fill'], ['stretch', 'Stretch']])),
      slider('brightness', 'Brightness', -100, 100, 'Lighter or darker'),
      slider('contrast', 'Contrast', -100, 100, 'More or less contrast'),
      slider('saturation', 'Saturation', -100, 100, 'More or less colourful (-100: grey)'),
      el('div', { class: 'sp-heading' }, 'Dithering'),
      el('label', { class: 'sc-field' }, el('span', {}, 'Method'), select('dither', 'How the pens mix to show colours between them', [['none', 'None'], ['floyd', 'Floyd-Steinberg'], ['atkinson', 'Atkinson'], ['bayer', 'Ordered (Bayer)']])),
      slider('strength', 'Strength', 0, 100, 'How much the dithering mixes (0: none)'),
      btn('Reset', 'Brightness, contrast, saturation and dithering back to their defaults', () => {
        for (const k of ['brightness', 'contrast', 'saturation', 'dither', 'strength']) this.settings[k] = DEFAULTS[k];
        this._settingsChanged();
      }));

    this.view = el('canvas', { class: 'sc-view', width: '320', height: '200' });
    this.thumb = el('canvas', { class: 'sc-thumb', width: '96', height: '60', title: 'The picture as it came in' });
    this.pens = el('div', { class: 'sc-pens' });
    this.picker = el('div', { class: 'sc-picker', hidden: '' });
    const penTools = el('div', { class: 'sc-pen-tools' },
      btn('Use CPC\'s colours', 'Lock every pen to the colour the CPC gives it now', () => this._useCpcColours()),
      btn('Auto colours', 'Unlock every pen: the converter picks them all', () => { this.locks.clear(); this._settingsChanged(false); }));
    const centre = el('div', { class: 'sc-centre' },
      el('div', { class: 'sc-view-wrap' }, this.view),
      el('div', { class: 'sc-under' }, this.thumb, el('div', { class: 'sc-pens-wrap' }, this.pens, penTools)),
      this.picker);

    this.dialog = el('div', { class: 'sc-dialog', hidden: '' });
    this.body = el('div', { class: 'sc-body', tabindex: '0' }, el('div', { class: 'sc-main' }, centre, side), this.dialog);
    this.showBtn = btn('Show on CPC', 'Run a small viewer that shows the picture on the CPC (what\'s in its memory is lost; a key resets it)', () => this._showOnCpc(), 'ed-primary');
    this.diskBtn = btn('Save to Disk…', 'Write the screen, its palette and a loader to RUN onto the disk in the drive', () => this._saveToDiskDialog());
    const bottom = el('div', { class: 'ed-toolbar sp-bottom' },
      this.showBtn, this.diskBtn,
      el('span', { class: 'ed-sep' }),
      btn('Save .SCR', 'The screen memory: 16K (&C000) or 32K for overscan (&8000), no AMSDOS header', () => this._download('scr')),
      btn('Save Palette', 'OCP Art Studio .PAL (and .KIT for Plus colours)', () => this._download('pal')),
      btn('Save PNG', 'The converted picture, in the CPC\'s pixel shape', () => this._download('png')),
      btn('Open in Assembler', 'The routine that shows the picture and sets its colours, then carries on: to put in your own program', () => this._openInAssembler()));
    this.info = el('span', { class: 'sp-info' });
    this._buildChrome([toolbar, this.body, bottom, el('div', { class: 'sp-status' }, this.info)]);

    this.root.addEventListener('paste', (e) => this._onPaste(e));
    this.root.addEventListener('dragover', (e) => { e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect = 'copy'; });
    this.root.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const files = [...(e.dataTransfer?.files || [])];
      if (files.length) this._open(files);
    });
    this._syncControls();
  }

  _syncControls() {
    for (const [k, c] of Object.entries(this.controls)) c.value = String(this.settings[k]);
    for (const [k, v] of Object.entries(this.values)) v.textContent = String(this.settings[k]);
    const plus = this.settings.target === 'plus';
    this.controls.strength.disabled = this.settings.dither === 'none';
    this.showBtn.title = plus && !this._machineHasAsic()
      ? 'Plus colours show only on a 464 Plus, 6128 Plus or GX4000 (Machine menu)'
      : 'Run a small viewer that shows the picture on the CPC (what\'s in its memory is lost; a key resets it)';
  }

  _machineHasAsic() {
    const m = this.host.getMachine();
    return !!(m && m.hasAsic);
  }

  _set(key, value) {
    if (this.settings[key] === value) return;
    this.settings[key] = value;
    this._settingsChanged();
  }

  // Any setting or lock changed: the picture is converted again (a screen
  // taken as it is becomes the picture to convert).
  _settingsChanged(sync = true) {
    storage.set(SETTINGS_KEY, this.settings);
    if (sync) this._syncControls();
    this.direct = null;
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this._render(), DEBOUNCE_MS);
  }

  // ---- converting ------------------------------------------------------

  _render() {
    if (!this.isOpen) return;
    if (this.direct) this.result = { ...this.direct, ...sd.screenSize(this.direct.mode, this.direct.layout) };
    else if (this.source) this.result = this._convert();
    this._draw();
  }

  _convert() {
    const s = this.settings;
    const { width, height } = sd.screenSize(s.mode, s.layout);
    const c = document.createElement('canvas');
    c.width = width;
    c.height = height;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, width, height);
    // Placed in mode 1 pixels (square), then squeezed to the mode's.
    const ax = ASPECT[s.mode];
    const src = this.source.canvas;
    const dispW = width * ax;
    let sx = dispW / src.width;
    let sy = height / src.height;
    if (s.fit === 'fit') sx = sy = Math.min(sx, sy);
    else if (s.fit === 'fill') sx = sy = Math.max(sx, sy);
    const dw = src.width * sx;
    const dh = src.height * sy;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(shrink(src, dw / ax, dh), (dispW - dw) / 2 / ax, (height - dh) / 2, dw / ax, dh);
    const img = ctx.getImageData(0, 0, width, height).data;
    sd.adjust(img, s);
    const palette = sd.reducePalette(img, sd.PENS[s.mode], { target: s.target, locked: this.locks });
    const pens = sd.ditherToPens(img, width, height, palette.pens.map((e) => sd.entryRgb(s.target, e)), { method: s.dither, strength: s.strength });
    return { mode: s.mode, layout: s.layout, palette, pens, width, height };
  }

  _draw() {
    const r = this.result;
    if (!r) {
      this.info.textContent = 'Open a picture (or drop one here, or paste one), or take the CPC\'s screen with From CPC.';
      this.pens.replaceChildren();
      return;
    }
    const [cx, cy] = VIEW_SCALE[r.mode];
    const w = r.width * cx;
    const h = r.height * cy;
    if (this.view.width !== w || this.view.height !== h) { this.view.width = w; this.view.height = h; }
    const ctx = this.view.getContext('2d');
    const img = ctx.createImageData(w, h);
    const cols = r.palette.pens.map((e) => sd.entryRgb(r.palette.target, e));
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const c = cols[r.pens[Math.floor(y / cy) * r.width + Math.floor(x / cx)]] || [0, 0, 0];
        img.data.set([c[0], c[1], c[2], 255], (y * w + x) * 4);
      }
    }
    ctx.putImageData(img, 0, 0);
    this._drawThumb();
    this._drawPens();
    const used = new Set(r.pens).size;
    const bytes = sd.LAYOUTS[r.layout].size;
    const how = sd.needsViewer(r.layout, r.palette.target)
      ? 'shown by a machine code viewer (a key resets the CPC)'
      : 'shown by a BASIC loader (a key goes back to BASIC)';
    this.info.textContent = `Mode ${r.mode} ${r.layout}, ${r.width}×${r.height}, ${used} of ${r.palette.pens.length} pens used, ${bytes / 1024}K: ${how}.${this.direct ? ' Taken as it is: change a setting to convert it again.' : ''}`;
  }

  _drawThumb() {
    const ctx = this.thumb.getContext('2d');
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, this.thumb.width, this.thumb.height);
    const src = this.source && this.source.canvas;
    if (!src) return;
    const s = Math.min(this.thumb.width / src.width, this.thumb.height / src.height);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(src, (this.thumb.width - src.width * s) / 2, (this.thumb.height - src.height * s) / 2, src.width * s, src.height * s);
  }

  _drawPens() {
    const r = this.result;
    const t = r.palette.target;
    this.pens.replaceChildren(...r.palette.pens.map((e, p) => {
      const locked = this.locks.has(p);
      const label = t === 'plus' ? `&${((e.g << 8) | (e.r << 4) | e.b).toString(16).toUpperCase().padStart(3, '0')}` : String(e);
      const b = el('button', {
        type: 'button', class: `sc-pen${locked ? ' sc-locked' : ''}${this._editPen === p ? ' sp-selected' : ''}`,
        title: `Pen ${p}${p === 0 ? ' (and the border)' : ''}: ${t === 'plus' ? `&0GRB ${label}` : fwName(e)}${locked ? ' (locked: a white ring)' : ''}. Click to choose its colour.`,
      }, el('span', {}, String(p)));
      b.style.background = css(sd.entryRgb(t, e));
      b.addEventListener('click', () => this._pickPen(p));
      return b;
    }));
    if (this._editPen !== null) this._buildPicker();
  }

  // ---- pens --------------------------------------------------------------

  _pickPen(p) {
    this._editPen = this._editPen === p ? null : p;
    this._drawPens();
    this.picker.hidden = this._editPen === null;
  }

  _lockPen(p, entry) {
    this.locks.set(p, entry);
    this._settingsChanged(false);
  }

  _buildPicker() {
    const p = this._editPen;
    const r = this.result;
    if (!r || p === null || p >= r.palette.pens.length) { this._editPen = null; this.picker.hidden = true; return; }
    const t = r.palette.target;
    const cur = r.palette.pens[p];
    const done = el('button', { type: 'button', class: 'ed-btn', onclick: () => this._pickPen(p) }, 'Done');
    const unlock = el('button', { type: 'button', class: 'ed-btn', title: 'Let the converter choose this pen', onclick: () => { this.locks.delete(p); this._settingsChanged(false); } }, 'Auto');
    const head = el('div', { class: 'sc-picker-head' }, el('span', {}, `Pen ${p}${this.locks.has(p) ? ' (locked)' : ''}`), el('span', { class: 'ed-spacer' }), unlock, done);
    if (t === 'plus') {
      const rows = ['r', 'g', 'b'].map((k) => {
        const input = el('input', { type: 'range', min: '0', max: '15', step: '1', value: String(cur[k]) });
        const v = el('span', { class: 'sc-value' }, String(cur[k]));
        input.addEventListener('input', () => {
          v.textContent = input.value;
          this._lockPen(p, { ...this.result.palette.pens[p], [k]: Number(input.value) });
        });
        return el('label', { class: 'sc-field' }, el('span', {}, { r: 'Red', g: 'Green', b: 'Blue' }[k]), input, v);
      });
      this.picker.replaceChildren(head, ...rows);
    } else {
      const grid = el('div', { class: 'sc-colours' }, ...FW_TO_HW.map((_, fw) => {
        const b = el('button', { type: 'button', class: `sc-colour${fw === cur ? ' sp-selected' : ''}`, title: fwName(fw) }, String(fw));
        b.style.background = css(sd.entryRgb('classic', fw));
        b.addEventListener('click', () => this._lockPen(p, fw));
        return b;
      }));
      this.picker.replaceChildren(head, grid);
    }
  }

  // The CPC's colours now, as a palette of the machine's kind.
  _cpcPalette() {
    const m = this.host.getMachine();
    if (!m) return null;
    if (m.hasAsic) return { target: 'plus', pens: m.getPlusPalette().slice(0, 16).map(({ r, g, b }) => ({ r, g, b })) };
    return { target: 'classic', pens: m.getInkValues().slice(0, 16).map((hw) => hwToFirmware(hw)) };
  }

  _useCpcColours() {
    const pal = this._cpcPalette();
    if (!pal) return;
    if (pal.target !== this.settings.target) { this.settings.target = pal.target; }
    this.locks = new Map(pal.pens.slice(0, sd.PENS[this.settings.mode]).map((e, p) => [p, e]));
    this._settingsChanged();
  }

  // ---- in ------------------------------------------------------------------

  // The screen on show, as it is (its pens and colours), and as the
  // picture to convert again when a setting changes.
  _fromCpc(quiet = false) {
    const m = this.host.getMachine();
    if (!m) return;
    const hw = m.getHardwareState();
    const mode = hw.gateArray.screenMode & 3;
    const s = sd.decodeScreen((a) => m.readBase(a), mode, hw.crtc.regs);
    if (!s) { if (!quiet) this.info.textContent = 'The CPC shows no screen (the CRTC has no rows or characters).'; return; }
    const palette = this._cpcPalette();
    this._takeScreen(s, sd.matchLayout(hw.crtc.regs), palette, 'the CPC\'s screen');
  }

  // A decoded screen: shown as it is when it's a layout we write, and kept
  // as the picture to convert (its colours locked) either way.
  _takeScreen(s, layout, palette, name) {
    this.source = { canvas: screenCanvas(s, palette), name };
    const mode = s.mode === 3 ? 0 : s.mode;
    Object.assign(this.settings, { mode, target: palette.target });
    if (layout) this.settings.layout = layout;
    storage.set(SETTINGS_KEY, this.settings);
    this.locks = new Map(palette.pens.slice(0, sd.PENS[mode]).map((e, p) => [p, e]));
    this.direct = layout && s.mode === mode ? { mode, layout, palette: { target: palette.target, pens: palette.pens.slice(0, sd.PENS[mode]) }, pens: s.pens } : null;
    this._syncControls();
    this._render();
    if (!layout && this.info) this.info.textContent += ` (${name} is ${s.width}×${s.height}, not a standard or overscan size: converted into ${this.settings.layout}.)`;
  }

  async _open(files) {
    const byExt = (re) => files.find((f) => re.test(f.name));
    try {
      const image = files.find((f) => /^image\//.test(f.type) || /\.(png|jpe?g|gif|webp|bmp)$/i.test(f.name));
      if (image) { await this._openImage(image, image.name); return; }
      const read = async (f) => (f ? sd.stripAmsdosHeader(new Uint8Array(await f.arrayBuffer())).data : null);
      const pal = await read(byExt(/\.pal$/i));
      const kit = await read(byExt(/\.kit$/i));
      const ocp = pal && sd.fromOcpPal(pal);
      const kitPens = kit && sd.fromKit(kit);
      let screen = null;
      const sc1 = byExt(/\.sc1$/i);
      const sc2 = byExt(/\.sc2$/i);
      if (sc1 && sc2) {
        const a = await read(sc1);
        const b = await read(sc2);
        screen = new Uint8Array(0x8000);
        screen.set(a.subarray(0, 0x4000));
        screen.set(b.subarray(0, 0x4000), 0x4000);
      } else {
        const f = byExt(/\.(scr|bin)$/i) || files.find((x) => !/\.(pal|kit)$/i.test(x.name));
        if (f) screen = await read(f);
      }
      const mode = ocp ? ocp.mode & 3 : this.settings.mode;
      const palette = kitPens ? { target: 'plus', pens: kitPens }
        : ocp ? { target: 'classic', pens: ocp.inks.slice(0, 16).map(hwToFirmware) }
          : this.result ? this.result.palette : { target: 'classic', pens: FIRMWARE_INKS };
      if (!screen) {
        if (!ocp && !kitPens) throw new Error('not a picture, screen or palette');
        // A palette alone: lock the pens to it.
        Object.assign(this.settings, { target: palette.target, mode });
        this.locks = new Map(palette.pens.slice(0, sd.PENS[mode]).map((e, p) => [p, e]));
        this._settingsChanged();
        return;
      }
      const layout = screen.length >= 0x8000 ? 'overscan' : screen.length >= 0x3f00 ? 'standard' : null;
      if (!layout) throw new Error(`${screen.length} bytes: a screen is 16384 (standard) or 32768 (overscan)`);
      const full = new Uint8Array(sd.LAYOUTS[layout].size);
      full.set(screen.subarray(0, full.length));
      const s = sd.decodeScreenBytes(full, mode, layout);
      this._takeScreen(s, layout, { target: palette.target, pens: [...palette.pens, ...FIRMWARE_INKS].slice(0, 16) }, files.map((f) => f.name).join(' + '));
    } catch (err) {
      this.info.textContent = `Couldn't open ${files.map((f) => f.name).join(', ')}: ${err.message}.`;
    }
  }

  async _openImage(blob, name) {
    let bmp;
    try {
      bmp = await createImageBitmap(blob);
    } catch {
      throw new Error('the browser can\'t decode this picture');
    }
    const c = document.createElement('canvas');
    c.width = bmp.width;
    c.height = bmp.height;
    c.getContext('2d').drawImage(bmp, 0, 0);
    bmp.close?.();
    this.source = { canvas: c, name };
    this.direct = null;
    this.locks.clear(); // a screen's colours were locked when it was taken
    this._render();
  }

  _onPaste(e) {
    if (e.target.closest('input')) return;
    const item = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith('image/'));
    if (!item) return;
    e.preventDefault();
    this._openImage(item.getAsFile(), 'pasted picture').catch((err) => { this.info.textContent = `Couldn't paste: ${err.message}.`; });
  }

  async _pasteButton() {
    try {
      const items = await navigator.clipboard.read();
      for (const item of items) {
        const type = item.types.find((t) => t.startsWith('image/'));
        if (type) { await this._openImage(await item.getType(type), 'pasted picture'); return; }
      }
      this.info.textContent = 'There\'s no picture on the clipboard.';
    } catch {
      this.info.textContent = 'The browser won\'t let the page read the clipboard: click in this window and press Ctrl+V instead.';
    }
  }

  // ---- out -----------------------------------------------------------------

  _bytes() {
    const r = this.result;
    return r && sd.encodeScreen(r.pens, r.mode, r.layout);
  }

  // The loader's machine code (sd.loaderCode: the viewer, or the Plus
  // display routine), assembled.
  _viewer(end = 'reset', then = null) {
    const r = this.result;
    const asm = assemble(sd.loaderCode({ mode: r.mode, layout: r.layout, palette: r.palette, end, then }).source);
    if (!asm.ok) throw new Error(`the viewer didn't assemble: ${asm.errors[0]?.message}`);
    return flattenSegments(asm.segments).bytes;
  }

  // A question in the window (it works popped out): resolves with the
  // button's value, or null.
  _ask(title, content, buttons) {
    return new Promise((resolve) => {
      const done = (v) => { this.dialog.hidden = true; this.dialog.replaceChildren(); this.body.focus(); resolve(v); };
      const bs = buttons.map((b) => el('button', { type: 'button', class: `ed-btn${b.primary ? ' ed-primary' : ''}`, onclick: () => done(typeof b.value === 'function' ? b.value() : b.value) }, b.label));
      const card = el('form', { class: 'sc-dialog-card' }, el('div', { class: 'sc-dialog-title' }, title), ...content, el('div', { class: 'sc-dialog-actions' }, ...bs));
      card.addEventListener('submit', (e) => { e.preventDefault(); const p = buttons.find((b) => b.primary); done(p && (typeof p.value === 'function' ? p.value() : p.value)); });
      card.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); done(null); } });
      this.dialog.replaceChildren(card);
      this.dialog.hidden = false;
      (card.querySelector('input') || bs.find((_, i) => buttons[i].primary) || bs[0]).focus();
    });
  }

  async _showOnCpc() {
    const r = this.result;
    const m = this.host.getMachine();
    if (!r || !m) return;
    if (r.palette.target === 'plus' && !m.hasAsic) {
      this.info.textContent = 'Plus colours show only on a 464 Plus, 6128 Plus or GX4000: choose one in the Machine menu, or 27 colours here.';
      return;
    }
    const ok = await this._ask('Show on CPC', [el('p', {}, 'This runs a small viewer program on the CPC: what\'s in its memory now is lost, and a key resets it afterwards.')],
      [{ label: 'Cancel', value: false }, { label: 'Show', value: true, primary: true }]);
    if (!ok || this.host.getMachine() !== m) return;
    const screen = this._bytes();
    const put = (addr, bytes) => bytes.forEach((v, i) => m.writeBase(addr + i, v));
    put(sd.VIEWER_ADDR, this._viewer());
    if (r.layout === 'overscan') { put(sd.STASH_ADDR, screen.subarray(0, 0x4000)); put(0xc000, screen.subarray(0x4000)); }
    else put(0xc000, screen);
    put(sd.SHOW_STUB_ADDR, sd.showStub(r.mode));
    this.host.releaseKeys();
    m.callAt(sd.SHOW_STUB_ADDR);
    this.host.setPaused(false);
    this.info.textContent = 'The CPC shows the picture: press a key on it to reset it.';
  }

  async _saveToDiskDialog() {
    const r = this.result;
    const m = this.host.getMachine();
    if (!r || !m) return;
    const drives = [0, 1].filter((d) => m.hasDisk(d));
    if (!drives.length) { this.info.textContent = 'There\'s no disk in the drive: insert one, or make a blank one (Disk menu).'; return; }
    const name = el('input', { type: 'text', class: 'sc-name', maxlength: '8', spellcheck: 'false', value: this._lastName || cpcBase(this.source?.name) });
    const check = (label, title) => {
      const c = el('input', { type: 'checkbox', checked: '' });
      return { c, row: el('label', { class: 'sc-check', title }, c, ` ${label}`) };
    };
    const files = sd.screenFileNames('NAME', r.layout, r.palette.target);
    const scr = check(`Screen (${files.screens.map((f) => f.slice(5)).join(' + ')})`, 'The screen memory');
    const pal = check(`Palette (.PAL${files.kit ? ' + .KIT' : ''})`, 'OCP Art Studio palette; .KIT holds the Plus colours');
    const bas = check('', 'A BASIC program that loads and shows the picture');
    const basText = (end) => {
      const kind = sd.displayKind(r.layout, r.palette.target, end);
      return ` Loader (.BAS${{ basic: '', plus: ' + .BIN routine', viewer: ' + .BIN viewer' }[kind]}): RUN"name" shows it`;
    };
    bas.row.lastChild.textContent = basText(this._lastEnd || 'reset');
    const drive = el('select', {}, ...drives.map((d) => el('option', { value: String(d) }, `Drive ${'AB'[d]}`)));
    // How the loader ends: a key (back to BASIC, or the viewer's reset), or
    // carry on (the firmware kept, or the viewer jumping to a program).
    const viewer = !!files.bin; // with end 'reset'
    const goes = sd.displayKind(r.layout, r.palette.target, 'return') === 'viewer'; // the firmware, when carrying on
    const radio = (value, label, title) => {
      const c = el('input', { type: 'radio', name: 'sc-end', value });
      if ((this._lastEnd || 'reset') === value) c.checked = true;
      return { c, row: el('label', { class: 'sc-check sc-indent', title }, c, ` ${label}`) };
    };
    const wait = radio('reset', viewer ? 'Then a key resets the CPC' : 'Then a key goes back to BASIC', 'What the loader does once the picture is on');
    const carry = radio('return', 'Then carry on, for your own program', goes
      ? 'The viewer sets the picture up, then jumps to your program (with the firmware off)'
      : 'The loader sets the picture up and stops: add your own BASIC lines after it');
    const then = el('input', { type: 'text', class: 'sc-name', maxlength: '5', spellcheck: 'false', value: this._lastThen ?? '&2000' });
    const thenRow = el('label', { class: 'sc-field sc-indent', title: 'Where your program starts. The .BAS puts HIMEM just below it, so BASIC can load it there' }, el('span', {}, 'Jump to'), then);
    const hint = el('p', { class: 'sc-hint' });
    const sync = () => {
      const on = bas.c.checked;
      wait.c.disabled = carry.c.disabled = !on;
      const ret = on && carry.c.checked;
      bas.row.lastChild.textContent = basText(carry.c.checked ? 'return' : 'reset');
      thenRow.hidden = !(goes && ret);
      hint.hidden = !ret;
      hint.textContent = goes
        ? 'The viewer leaves interrupts and both ROMs off; the firmware can\'t be used any more (overscan writes over its RAM). Load your program in the .BAS where it says, at &2000 or above (BASIC needs the memory below while it loads) and below &3F00 (the screens take the rest). Empty: it returns to the caller.'
        : r.palette.target === 'plus'
          ? 'The firmware stays on: the .BAS sets the picture up, and your own lines go after it. The Plus colours stop the firmware\'s ink flash, so INK and BORDER don\'t show any more, and a MODE puts the 27 colours back.'
          : 'The firmware stays on: the .BAS sets the picture up, and your own lines go after it.';
    };
    for (const c of [bas.c, wait.c, carry.c]) c.addEventListener('change', sync);
    sync();
    const content = [
      el('label', { class: 'sc-field' }, el('span', {}, 'Name'), name),
      ...(drives.length > 1 ? [el('label', { class: 'sc-field' }, el('span', {}, 'Disk'), drive)] : []),
      scr.row, pal.row, bas.row, wait.row, carry.row, thenRow, hint,
    ];
    const res = await this._ask('Save to Disk', content, [
      { label: 'Cancel', value: null },
      { label: 'Save', primary: true, value: () => ({ name: name.value, drive: drives.length > 1 ? Number(drive.value) : drives[0], parts: { screen: scr.c.checked, palette: pal.c.checked, loader: bas.c.checked }, end: carry.c.checked ? 'return' : 'reset', thenText: goes ? then.value : '' }) },
    ]);
    if (!res) return;
    await this._saveToDisk(m, res);
  }

  async _saveToDisk(m, { name, drive, parts, end = 'reset', thenText = '' }) {
    const r = this.result;
    const base = name.trim().toUpperCase().replace(/\..*$/, '');
    try {
      if (!base || base.length > 8) throw new Error('give a name of 1 to 8 characters');
      const then = end === 'return' ? parseAddress(thenText) : null;
      if (then === undefined) throw new Error(`"${thenText.trim()}" isn't an address: give one like &1000, or leave it empty`);
      if (m.isDiskWriteProtected(drive)) throw new Error(`the disk in drive ${'AB'[drive]} is write-protected (Disk menu > Write Protect)`);
      const kind = sd.displayKind(r.layout, r.palette.target, end);
      const list = sd.screenFiles({ name: base, mode: r.mode, layout: r.layout, palette: r.palette, screen: this._bytes(), viewer: kind !== 'basic' && parts.loader ? this._viewer(end, then) : null, parts, end, then });
      if (!list.length) throw new Error('nothing chosen to save');
      const freeK = m.diskFiles(drive)?.freeK;
      const needK = list.reduce((k, f) => k + Math.ceil((f.data.length + (f.raw ? 0 : 128)) / 1024), 0);
      if (freeK !== undefined && needK > freeK) throw new Error(`the files need ${needK}K and the disk has ${freeK}K free`);
      for (let i = 0; i < 40 && m.isDiskBusy(); i++) await new Promise((res) => setTimeout(res, 50));
      if (m.isDiskBusy()) throw new Error('the CPC is using the disk drive; try again in a moment');
      const written = [];
      let backups = 0;
      for (const f of list) {
        const out = f.raw ? m.writeRawDiskFile(drive, f.name, f.data) : m.writeDiskFile(drive, f.name, f.data, { load: f.load, exec: f.exec, type: 2 });
        written.push(out.name || f.name);
        if (out.backedUp) backups++;
      }
      this._lastName = base;
      if (parts.loader) { this._lastEnd = end; if (end === 'return' && kind === 'viewer') this._lastThen = thenText.trim(); }
      const carry = end !== 'return' ? '' : kind === 'viewer'
        ? (then === null ? ', then the viewer returns to its caller' : `, then the viewer jumps to &${then.toString(16).toUpperCase().padStart(4, '0')} (load your program in ${base}.BAS)`)
        : `, then your own lines in ${base}.BAS go on`;
      const run = parts.loader ? ` RUN"${base}" shows it${carry}.` : '';
      this.info.textContent = `Wrote ${written.join(', ')} to drive ${'AB'[drive]}${backups ? ` (${backups} older file${backups === 1 ? '' : 's'} kept as .BAK)` : ''}.${run} Save the disk (Disk menu) to keep it.`;
    } catch (err) {
      this.info.textContent = `Couldn't save to disk: ${err.message}.`;
    }
  }

  // The display routine that carries on, as source for the user's program.
  _openInAssembler() {
    const r = this.result;
    if (!r) return;
    const name = cpcBase(this.source?.name).toLowerCase();
    this.host.openInAssembler?.(`${name}.asm`, sd.displaySource({ mode: r.mode, layout: r.layout, palette: r.palette }));
    this.info.textContent = {
      basic: `${name}.asm is in the Assembler: it sets the mode and inks through the firmware (put the screen at &C000 first) and returns.`,
      plus: `${name}.asm is in the Assembler: it sets the mode and the Plus colours, stopping the firmware's ink flash (put the screen at &C000 first), and returns with the firmware on.`,
      viewer: `${name}.asm is in the Assembler: it sets the picture up (put the screens at &4000 and &C000 first) and returns with the firmware off.`,
    }[sd.displayKind(r.layout, r.palette.target, 'return')];
  }

  _download(kind) {
    const r = this.result;
    if (!r) return;
    const doc = this.root.ownerDocument;
    const name = cpcBase(this.source?.name).toLowerCase();
    if (kind === 'scr') downloadBytes(`${name}.scr`, this._bytes(), undefined, doc);
    else if (kind === 'pal') {
      downloadBytes(`${name}.pal`, sd.toOcpPal(r.mode, sd.hwInks(r.palette)), undefined, doc);
      if (r.palette.target === 'plus') downloadBytes(`${name}.kit`, sd.toKit(r.palette.pens.map((e) => sd.entryRgb4('plus', e))), undefined, doc);
    } else if (kind === 'png') {
      this.view.toBlob((blob) => blob.arrayBuffer().then((b) => downloadBytes(`${name}.png`, new Uint8Array(b), 'image/png', doc)), 'image/png');
    }
  }
}

// A host file name -> an AMSDOS base name (8 characters).
function cpcBase(name) {
  const base = String(name || 'picture').replace(/\.[^.]*$/, '').toUpperCase().replace(/[^A-Z0-9_\-!#$%&'()@^{}~]/g, '').slice(0, 8);
  return base || 'PICTURE';
}

// "&1000", "#1000", "$1000", "0x1000" or "4096" -> 0..&FFFF; null when
// empty, undefined when it isn't an address.
function parseAddress(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  const m = /^(?:[&#$]|0x)([0-9a-f]{1,4})$/i.exec(t);
  const v = m ? parseInt(m[1], 16) : /^\d{1,5}$/.test(t) ? Number(t) : NaN;
  return Number.isInteger(v) && v <= 0xffff ? v : undefined;
}

// A decoded screen drawn as a picture, in mode 1 pixels (square), to
// convert again.
function screenCanvas(s, palette) {
  const ax = ASPECT[s.mode];
  const w = Math.round(s.width * ax);
  const c = document.createElement('canvas');
  c.width = w;
  c.height = s.height;
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(w, s.height);
  const cols = palette.pens.map((e) => sd.entryRgb(palette.target, e));
  for (let y = 0; y < s.height; y++) {
    for (let x = 0; x < w; x++) {
      // Mode 2: two pixels into one, averaged.
      const xs = ax < 1 ? [x * 2, x * 2 + 1] : [Math.floor(x / ax)];
      const px = xs.map((sx) => cols[s.pens[y * s.width + sx]] || [0, 0, 0]);
      const o = (y * w + x) * 4;
      for (let k = 0; k < 3; k++) img.data[o + k] = px.reduce((a, p) => a + p[k], 0) / px.length;
      img.data[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

// A big picture halved until it's near the size it's drawn at: one large
// drawImage step skips pixels in some browsers.
function shrink(src, w, h) {
  let c = src;
  while (c.width > w * 2 && c.height > h * 2) {
    const n = document.createElement('canvas');
    n.width = Math.ceil(c.width / 2);
    n.height = Math.ceil(c.height / 2);
    const ctx = n.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(c, 0, 0, n.width, n.height);
    c = n;
  }
  return c;
}
