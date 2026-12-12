// Graphics > Palette Editor: the colours the CPC shows, live.
//
// On a Plus: the ASIC's 32 palette entries (pens 0-15, the border, and the
// sprite colours for sprite pens 1-15), each 4 bits of red, green and blue,
// written straight into the ASIC (Asic.pokeRegisterPage). On the other
// models: pens 0-15 and the border, each one of the 27 firmware colours,
// written to the Gate Array (Machine.setInk).
//
// The firmware sends all its inks again at every ink flash (a few times a
// second), which would undo a plain hardware write, so while it is driving
// the inks an edit also goes into its ink table (gfxdata.firmwareInkTable).
// On a Plus that keeps the nearest of the 27 colours there.
import { FloatingWindow, el, downloadBytes } from './floatingwindow.js';
import { monitorRgb } from '../shared/palette.js';
import { findKeyWorkspace } from '../io/cpckeys.js';
import * as gfx from '../shared/gfxdata.js';

const REFRESH_TICKS = 5;
const FW_NAMES = ['Black', 'Blue', 'Bright Blue', 'Red', 'Magenta', 'Mauve', 'Bright Red', 'Purple', 'Bright Magenta',
  'Green', 'Cyan', 'Sky Blue', 'Yellow', 'White', 'Pastel Blue', 'Orange', 'Pink', 'Pastel Magenta',
  'Bright Green', 'Sea Green', 'Bright Cyan', 'Lime', 'Pastel Green', 'Pastel Cyan', 'Bright Yellow', 'Pastel Yellow', 'Bright White'];

export class PaletteWindow extends FloatingWindow {
  // host: { getMachine(), releaseKeys(), openInAssembler(name, text), openInBasic(name, text) }
  constructor(host) {
    super(host, { title: 'Palette Editor', storageKey: 'cpcemu.palette', width: 620, height: 470, minWidth: 460, minHeight: 380, className: 'pal-window' });
    this.sel = 1;
    this._ticks = 0;
    this._shown = null;
    this._swatchesPlus = null; // the layout the swatch buttons were built for
    this._wsFor = null; // the key table source findKeyWorkspace last ran on
    this._ws = null;
  }

  // entry: select that palette entry (0-31 on a Plus, 0-16 otherwise).
  open(entry = null) {
    if (!this.root) this._build();
    if (entry !== null) this.sel = entry;
    this._show();
    this.refresh(true);
  }

  tick() {
    if (!this.isOpen || ++this._ticks < REFRESH_TICKS) return;
    this._ticks = 0;
    this.refresh();
  }

  get plus() {
    const m = this.host.getMachine();
    return !!(m && m.hasAsic);
  }

  _build() {
    const btn = (label, title, fn) => el('button', { type: 'button', class: 'ed-btn', title, onclick: fn }, label);
    this.swatches = el('div', { class: 'pal-swatches' });
    this.preview = el('div', { class: 'pal-preview' });
    this.nameEl = el('div', { class: 'pal-name' });
    this.valueEl = el('div', { class: 'pal-value' });

    // Plus: R, G, B sliders and a &GRB field.
    this.sliders = {};
    const rows = ['r', 'g', 'b'].map((c) => {
      const input = el('input', { type: 'range', min: '0', max: '15', step: '1', title: `${{ r: 'Red', g: 'Green', b: 'Blue' }[c]} (0-15)` });
      const out = el('span', { class: 'pal-num' });
      input.addEventListener('input', () => this._setPlus({ ...this._entry(), [c]: Number(input.value) }));
      this.sliders[c] = { input, out };
      return el('label', { class: `pal-slider pal-${c}` }, el('span', {}, c.toUpperCase()), input, out);
    });
    this.hex = el('input', { type: 'text', class: 'pal-hex', maxlength: '4', title: 'Green, red, blue as three hex digits (&GRB, as the ASIC stores it)' });
    this.hex.addEventListener('change', () => {
      const m = /^&?([0-9a-f]{3})$/i.exec(this.hex.value.trim());
      if (m) this._setPlus(gfx.fromGrbWord(parseInt(m[1], 16)));
      else this.refresh(true);
    });
    this.plusEdit = el('div', { class: 'pal-plus' }, ...rows, el('label', { class: 'pal-slider' }, el('span', {}, '&'), this.hex));

    // Classic: the 27 firmware colours.
    this.fwGrid = el('div', { class: 'pal-fw' });
    this.fwBtns = FW_NAMES.map((name, fw) => {
      const b = el('button', { type: 'button', class: 'pal-fwc', title: `${fw}: ${name}` });
      b.addEventListener('click', () => this._setClassic(fw));
      this.fwGrid.append(b);
      return b;
    });

    this.editor = el('div', { class: 'pal-editor' }, el('div', { class: 'pal-head' }, this.preview, el('div', {}, this.nameEl, this.valueEl)), this.plusEdit, this.fwGrid);
    this.fileInput = el('input', { type: 'file', accept: '.bin,.pal,application/octet-stream', hidden: '' });
    this.fileInput.addEventListener('change', () => { const f = this.fileInput.files[0]; this.fileInput.value = ''; if (f) this._load(f); });
    this.info = el('div', { class: 'sp-status' });
    const bottom = el('div', { class: 'ed-toolbar sp-bottom' },
      btn('To Assembler', 'Open the palette as source in the Assembler', () => this._export('asm')),
      btn('To BASIC', 'Open the palette as BASIC lines in the BASIC Editor', () => this._export('basic')),
      btn('Save Binary', 'Plus: 64 bytes as the ASIC stores them; others: 17 firmware colour numbers', () => this._export('bin')),
      btn('Load…', 'Load a palette saved with Save Binary', () => this.fileInput.click()),
      this.fileInput);
    this._buildChrome([el('div', { class: 'pal-body' }, this.swatches, this.editor), bottom, this.info]);
  }

  // ---- state --------------------------------------------------------

  // The Plus entry being edited, 4-bit { r, g, b }.
  _entry() {
    return this.host.getMachine().getPlusPalette()[this.sel];
  }

  // The firmware's ink table address, while the firmware drives the inks.
  _inkTable() {
    const m = this.host.getMachine();
    const src = m.keyTableSource();
    if (src !== this._wsFor) { this._wsFor = src; this._ws = findKeyWorkspace(src); }
    return gfx.firmwareInkTable((a) => m.readBase(a), this._ws, m.getInkValues());
  }

  _writeFirmware(pen, hw) {
    const m = this.host.getMachine();
    const base = this._inkTable();
    if (base !== null) gfx.writeFirmwareInk((a, v) => m.writeBase(a, v), base, pen, hw);
  }

  _setPlus(e, entry = this.sel) {
    const m = this.host.getMachine();
    // The table check compares with the inks shown, so look before writing.
    if (entry <= 16) this._writeFirmware(entry, gfx.FW_TO_HW[gfx.nearestFirmwareColour(e.r, e.g, e.b)]);
    m.pokeAsic(0x6400 + entry * 2, (e.r << 4) | e.b);
    m.pokeAsic(0x6401 + entry * 2, e.g);
    this.refresh(true);
  }

  _setClassic(fw, pen = this.sel) {
    const m = this.host.getMachine();
    this._writeFirmware(pen, gfx.FW_TO_HW[fw]);
    m.setInk(pen, gfx.FW_TO_HW[fw]);
    this.refresh(true);
  }

  // 8-bit [r, g, b] as the monitor shows it.
  _shownRgb(rgb4) {
    return monitorRgb(this.host.getMachine().monitor, [rgb4.r * 17, rgb4.g * 17, rgb4.b * 17]);
  }

  // [{ r, g, b }] of every entry: 32 on a Plus, 17 otherwise.
  _entries() {
    const m = this.host.getMachine();
    if (m.hasAsic) return m.getPlusPalette();
    return m.getInkValues().map((hw) => gfx.firmwareRgb4(gfx.hwToFirmware(hw)));
  }

  refresh(force = false) {
    if (!this.isOpen) return;
    const m = this.host.getMachine();
    if (!m) return;
    const plus = m.hasAsic;
    const count = plus ? 32 : 17;
    if (this.sel >= count) this.sel = 1;
    const entries = this._entries();
    const state = `${plus}|${this.sel}|${m.monitor}|${entries.map((e) => `${e.r},${e.g},${e.b}`).join(' ')}`;
    if (!force && state === this._shown) return;
    this._shown = state;

    // Built once per layout: rebuilding would drop a click whose press and
    // release straddle a refresh.
    if (plus !== this._swatchesPlus) { this._buildSwatches(plus); this._swatchesPlus = plus; }
    for (const sw of this.swatches.querySelectorAll('.pal-sw')) {
      const i = Number(sw.dataset.entry);
      const [r, g, b] = this._shownRgb(entries[i]);
      sw.style.background = `rgb(${r},${g},${b})`;
      sw.classList.toggle('sp-selected', i === this.sel);
    }
    const e = entries[this.sel];
    const [r, g, b] = this._shownRgb(e);
    this.preview.style.background = `rgb(${r},${g},${b})`;
    this.nameEl.textContent = plus ? gfx.PLUS_PALETTE_NAMES[this.sel] : this.sel === 16 ? 'Border' : `Pen ${this.sel}`;
    this.plusEdit.hidden = !plus;
    this.fwGrid.hidden = plus;
    if (plus) {
      for (const c of ['r', 'g', 'b']) { this.sliders[c].input.value = String(e[c]); this.sliders[c].out.textContent = e[c].toString(16).toUpperCase(); }
      if (this.root.ownerDocument.activeElement !== this.hex) this.hex.value = `&${gfx.grbWord(e).toString(16).toUpperCase().padStart(3, '0')}`;
      this.valueEl.textContent = `R ${e.r}, G ${e.g}, B ${e.b}`;
    } else {
      const fw = gfx.hwToFirmware(m.getInkValues()[this.sel]);
      this.valueEl.textContent = `Colour ${fw}: ${FW_NAMES[fw]}`;
      this.fwBtns.forEach((btn, k) => {
        const [cr, cg, cb] = this._shownRgb(gfx.firmwareRgb4(k));
        btn.style.background = `rgb(${cr},${cg},${cb})`;
        btn.classList.toggle('sp-selected', k === fw);
      });
    }
    const table = this._inkTable() !== null;
    this.info.textContent = plus
      ? (this.sel <= 16 && table
        ? 'The firmware sets pens 0-15 and the border again at each ink flash, to the nearest of its 27 colours.'
        : 'A running program may set its colours again at any time.')
      : (table ? 'Also written to the firmware\'s ink table, so BASIC keeps it.' : 'A running program may set its inks again at any time.');
  }

  _buildSwatches(plus) {
    this.swatches.replaceChildren();
    const group = (label, from, to) => {
      this.swatches.append(el('div', { class: 'sp-heading' }, label));
      const row = el('div', { class: 'pal-row' });
      for (let i = from; i <= to; i++) {
        const name = plus ? gfx.PLUS_PALETTE_NAMES[i] : i === 16 ? 'Border' : `Pen ${i}`;
        const sw = el('button', { type: 'button', class: 'pal-sw', 'data-entry': String(i), title: name }, el('span', {}, i === 16 ? 'B' : String(i > 16 ? i - 16 : i)));
        sw.addEventListener('click', () => { this.sel = i; this.refresh(true); });
        row.append(sw);
      }
      this.swatches.append(row);
    };
    group('Pens', 0, 15);
    group('Border', 16, 16);
    if (plus) group('Sprite colours', 17, 31);
  }

  // ---- import and export ------------------------------------------------

  _firmwareColours() {
    return this.host.getMachine().getInkValues().map((hw) => gfx.hwToFirmware(hw));
  }

  _export(kind) {
    const m = this.host.getMachine();
    if (!m) return;
    if (m.hasAsic) {
      const entries = this._entries();
      if (kind === 'asm') this.host.openInAssembler('palette.asm', gfx.plusPaletteToAsm(entries));
      else if (kind === 'basic') this.host.openInBasic('palette.bas', gfx.plusPaletteToBasic(entries));
      else downloadBytes('palette.bin', gfx.plusPaletteToBinary(entries), undefined, this.root.ownerDocument);
    } else {
      const fw = this._firmwareColours();
      if (kind === 'asm') this.host.openInAssembler('inks.asm', gfx.classicPaletteToAsm(fw));
      else if (kind === 'basic') this.host.openInBasic('inks.bas', gfx.classicPaletteToBasic(fw));
      else downloadBytes('inks.bin', gfx.classicPaletteToBinary(fw), undefined, this.root.ownerDocument);
    }
  }

  async _load(file) {
    const m = this.host.getMachine();
    if (!m) return;
    const bytes = new Uint8Array(await file.arrayBuffer());
    const plus = m.hasAsic ? gfx.plusPaletteFromBinary(bytes) : null;
    const classic = gfx.classicPaletteFromBinary(bytes);
    if (plus) plus.forEach((e, i) => this._setPlus(e, i));
    else if (classic) classic.forEach((fw, pen) => this._setClassic(fw, pen));
    else {
      this.info.textContent = `${file.name}: expected ${m.hasAsic ? '64 bytes (a Plus palette) or ' : ''}17 firmware colour numbers.`;
      return;
    }
    this.refresh(true);
    this.info.textContent = `Loaded ${file.name}.`;
  }
}
