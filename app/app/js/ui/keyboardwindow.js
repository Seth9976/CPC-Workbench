// Machine > Keyboard > Show Keyboard: the CPC's keyboard on screen, laid
// out like the model's (cpclayouts.js: 6128 or 464 style).
// Keycaps come from the ROM's key tables (cpckeys.js), so they read AZERTY
// with a French ROM; keys light up while down on the CPC, however they got
// there (PC keyboard, typed text, clicks), which also shows what each PC
// key maps to. Click or touch a key to press it; SHIFT and CONTROL stay
// down until the next key is let go.
//
// The key area never takes the focus (pointerdown is cancelled), so the PC
// keyboard keeps typing into the CPC while the window is open.
import { FloatingWindow, el } from './floatingwindow.js';
import { codeToChar } from '../io/cpckeys.js';
import { forEachKey } from './cpclayouts.js';

const MODIFIERS = new Set(['2,5', '2,7']); // SHIFT, CONTROL: latch on click
const Q = 4; // grid columns per key unit

export class KeyboardWindow extends FloatingWindow {
  // host: { keyboard, releaseKeys(), getLayoutName(), getMappingName(),
  //   getKeyboardStyle() }
  constructor(host) {
    super(host, { title: 'CPC Keyboard', storageKey: 'cpcemu.keyboard', width: 820, height: 300, minWidth: 460, minHeight: 190, className: 'kb-window' });
    this.tables = null;
    this.layout = 'en';
    this.keys = []; // { el, line, bit, name }
    this.style = null;
    this.latched = new Set();
    this._raf = 0;
  }

  open() {
    if (!this.root) this._build();
    this._layoutKeys();
    this._show();
    this._relabel();
    this._tick();
  }

  // The ROM's key tables changed (or the mapping): new keycaps.
  setTables(tables, layout) {
    this.tables = tables;
    this.layout = layout;
    if (this.root) this._relabel();
  }

  // The model changed: lay the keys out again if its keyboard differs.
  setStyle(style) {
    if (this.root && this.isOpen) this._layoutKeys(style);
  }

  _build() {
    this.grid = el('div', { class: 'kb-grid' });
    this.info = el('div', { class: 'kb-info' });
    this._buildChrome([el('div', { class: 'kb-body' }, this.grid), this.info]);
  }

  _layoutKeys(style = this.host.getKeyboardStyle()) {
    if (style === this.style) return;
    this.style = style;
    this.grid.replaceChildren();
    this.keys = [];
    this.latched.clear();
    const size = forEachKey(style, ({ line, bit, name, col, row, width, rows, pad }) => {
      const k = el('div', { class: `kb-key${name !== undefined ? ' kb-named' : ''}${pad ? ' kb-pad' : ''}`, 'data-pos': `${line},${bit}` });
      k.style.gridColumn = `${Math.round(col * Q) + 1} / span ${Math.round(width * Q)}`;
      k.style.gridRow = `${row + 1} / span ${rows}`;
      if (name === 'RETURN') k.classList.add('kb-return');
      this._wireKey(k, line, bit);
      this.keys.push({ el: k, line, bit, name });
      this.grid.append(k);
    });
    this.grid.style.gridTemplateColumns = `repeat(${Math.round(size.width * Q)}, 1fr)`;
    this.grid.style.gridTemplateRows = `repeat(${size.height}, minmax(0, 1fr))`;
    // Keys stay the same shape whatever the layout's size (42cqw fits the
    // 6128's 5 rows of 18.75 keys).
    this.grid.style.height = `min(100%, ${(42 * (size.height / 5) * (18.75 / size.width)).toFixed(1)}cqw)`;
    this._relabel();
  }

  _wireKey(k, line, bit) {
    const pos = `${line},${bit}`;
    const kb = this.host.keyboard;
    k.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault(); // keep the focus where it is (on the CPC)
      if (MODIFIERS.has(pos)) {
        const on = !this.latched.has(pos);
        if (on) this.latched.add(pos); else this.latched.delete(pos);
        kb.setKey(line, bit, on);
        return;
      }
      k.setPointerCapture(e.pointerId);
      kb.setKey(line, bit, true);
      const up = () => {
        k.removeEventListener('pointerup', up);
        k.removeEventListener('pointercancel', up);
        kb.setKey(line, bit, false);
        for (const m of this.latched) {
          const [l, b] = m.split(',').map(Number);
          kb.setKey(l, b, false);
        }
        this.latched.clear();
      };
      k.addEventListener('pointerup', up);
      k.addEventListener('pointercancel', up);
    });
  }

  _relabel() {
    const t = this.tables;
    for (const { el: k, line, bit, name } of this.keys) {
      k.replaceChildren();
      if (name !== undefined) { k.textContent = name; continue; }
      const i = line * 8 + bit;
      const normal = t ? codeToChar(t.normal[i], this.layout) : null;
      const shifted = t ? codeToChar(t.shift[i], this.layout) : null;
      if (normal && shifted && normal.toUpperCase() === shifted && normal !== shifted) {
        k.append(el('span', { class: 'kb-main' }, shifted));
      } else {
        k.append(el('span', { class: 'kb-top' }, shifted || ''), el('span', { class: 'kb-bottom' }, normal || ''));
      }
    }
    if (this.info) {
      this.info.textContent = `CPC layout: ${this.host.getLayoutName()} · PC keys ${this.host.getMappingName()} · `
        + 'click a key to press it; SHIFT and CONTROL stay down for the next key';
    }
  }

  // Lights up the keys that are down, once per animation frame while open.
  _tick() {
    cancelAnimationFrame(this._raf);
    if (!this.isOpen) return;
    const kb = this.host.keyboard;
    const lines = new Uint8Array(10);
    for (let l = 0; l < 10; l++) lines[l] = kb.peekLine(l);
    for (const { el: k, line, bit } of this.keys) {
      const down = !(lines[line] & (1 << bit));
      if (k.classList.contains('down') !== down) k.classList.toggle('down', down);
    }
    // A latched SHIFT or CONTROL let go some other way (releaseAll on blur).
    for (const pos of this.latched) {
      const [l, b] = pos.split(',').map(Number);
      if (kb.matrix[l] & (1 << b)) this.latched.delete(pos);
    }
    for (const k of this.keys) {
      const latched = this.latched.has(`${k.line},${k.bit}`);
      if (k.el.classList.contains('latched') !== latched) k.el.classList.toggle('latched', latched);
    }
    this._raf = requestAnimationFrame(() => this._tick());
  }
}
