// Keyboard > Remap Keys: choose which PC key presses a CPC key (or a
// joystick direction or button), for games. Click a CPC key, then press
// the PC key for it; a PC key can only press one CPC key, and a CPC key may
// have several PC keys. The map is kept in the settings and applies in By
// Position mode, before the usual by-position table (keyboard.setUserMap).
//
// The window is an .ed-window, so keys pressed in it never reach the CPC.
import { FloatingWindow, el } from './floatingwindow.js';
import { codeToChar } from '../io/cpckeys.js';
import { forEachKey } from './cpclayouts.js';

const Q = 4; // grid columns per key unit
// Joystick 0 is matrix line 9: up, down, left, right, fire 2, fire 1;
// joystick 1 the same bits of line 6 (the keys 6, 5, R, T, G, F).
const JOYSTICK = [[0, 'Up'], [1, 'Down'], [2, 'Left'], [3, 'Right'], [5, 'Fire 1'], [4, 'Fire 2']];

// 'KeyA' -> 'A', 'Digit1' -> '1', 'ArrowUp' -> 'Up', others as they are.
function pcKeyName(code) {
  return code.replace(/^Key/, '').replace(/^Digit/, '').replace(/^Arrow/, '').replace(/^Numpad/, 'Num ')
    .replace(/(Left|Right)$/, (m) => ` ${m[0]}`);
}

export class RemapWindow extends FloatingWindow {
  // host: { releaseKeys(), getKeyboardStyle(), getMap(), setMap(map) }
  constructor(host) {
    super(host, { title: 'Remap Keys', storageKey: 'cpcemu.remap', width: 820, height: 400, minWidth: 460, minHeight: 230, className: 'kb-window remap-window' });
    this.tables = null;
    this.layout = 'en';
    this.keys = []; // { el, line, bit, name }
    this.style = null;
    this.selected = null; // 'line,bit'
  }

  open() {
    if (!this.root) this._build();
    this._show();
    this._layoutKeys();
    this.body.focus();
  }

  setTables(tables, layout) {
    this.tables = tables;
    this.layout = layout;
    if (this.root) this._relabel();
  }

  setStyle(style) {
    if (this.root && this.isOpen) this._layoutKeys(style);
  }

  _build() {
    this.grid = el('div', { class: 'kb-grid' });
    const joyRow = (line, label) => {
      const row = el('div', { class: 'remap-joy' }, el('span', { class: 'remap-joy-label' }, label));
      for (const [bit, name] of JOYSTICK) row.append(this._makeKey(line, bit, name, 'kb-key kb-named remap-joykey'));
      return row;
    };
    this.joy = joyRow(9, 'Joystick 0');
    this.joy1 = joyRow(6, 'Joystick 1');
    this.info = el('div', { class: 'kb-info' });
    this.clearBtn = el('button', { type: 'button', onclick: () => this._clearSelected() }, 'Clear Key');
    const reset = el('button', { type: 'button', onclick: () => { this.host.setMap({}); this._select(null); } }, 'Reset All');
    this.body = el('div', { class: 'kb-body remap-body', tabindex: '0' }, this.grid);
    this.body.addEventListener('keydown', (e) => this._onKey(e));
    this._buildChrome([this.body, this.joy, this.joy1, el('div', { class: 'remap-bar' }, this.info, this.clearBtn, reset)]);
  }

  _makeKey(line, bit, name, cls) {
    const k = el('div', { class: cls, 'data-pos': `${line},${bit}` });
    k.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      this._select(this.selected === `${line},${bit}` ? null : `${line},${bit}`);
      this.body.focus();
    });
    this.keys.push({ el: k, line, bit, name });
    return k;
  }

  _layoutKeys(style = this.host.getKeyboardStyle()) {
    if (style === this.style) { this._relabel(); return; }
    this.style = style;
    this.grid.replaceChildren();
    this.keys = this.keys.filter((k) => k.el.classList.contains('remap-joykey'));
    const size = forEachKey(style, ({ line, bit, name, col, row, width, rows, pad }) => {
      const k = this._makeKey(line, bit, name, `kb-key${name !== undefined ? ' kb-named' : ''}${pad ? ' kb-pad' : ''}`);
      k.style.gridColumn = `${Math.round(col * Q) + 1} / span ${Math.round(width * Q)}`;
      k.style.gridRow = `${row + 1} / span ${rows}`;
      this.grid.append(k);
    });
    this.grid.style.gridTemplateColumns = `repeat(${Math.round(size.width * Q)}, 1fr)`;
    this.grid.style.gridTemplateRows = `repeat(${size.height}, minmax(0, 1fr))`;
    this.grid.style.height = `min(100%, ${(42 * (size.height / 5) * (18.75 / size.width)).toFixed(1)}cqw)`;
    this._relabel();
  }

  _select(pos) {
    this.selected = pos;
    this._relabel();
  }

  _onKey(e) {
    if (e.repeat) return;
    e.preventDefault();
    e.stopPropagation();
    if (!this.selected) return;
    if (e.code === 'Escape') { this._select(null); return; }
    const [line, bit] = this.selected.split(',').map(Number);
    this.host.setMap({ ...this.host.getMap(), [e.code]: [line, bit] });
    this._select(null);
  }

  _clearSelected() {
    if (!this.selected) return;
    const map = { ...this.host.getMap() };
    for (const [code, [l, b]] of Object.entries(map)) if (`${l},${b}` === this.selected) delete map[code];
    this.host.setMap(map);
    this._relabel();
  }

  _relabel() {
    const t = this.tables;
    const bound = new Map(); // 'line,bit' -> [PC key names]
    for (const [code, [l, b]] of Object.entries(this.host.getMap())) {
      const pos = `${l},${b}`;
      if (!bound.has(pos)) bound.set(pos, []);
      bound.get(pos).push(pcKeyName(code));
    }
    for (const { el: k, line, bit, name } of this.keys) {
      const pos = `${line},${bit}`;
      let legend = name;
      if (legend === undefined) {
        const i = line * 8 + bit;
        const normal = t ? codeToChar(t.normal[i], this.layout) : null;
        legend = normal ? normal.toUpperCase() : '';
      }
      const pcKeys = bound.get(pos);
      k.replaceChildren(el('span', { class: 'kb-top' }, legend), el('span', { class: 'kb-bottom remap-pc' }, pcKeys ? pcKeys.join(' ') : ''));
      k.classList.toggle('latched', this.selected === pos);
      k.classList.toggle('remap-bound', !!pcKeys);
      k.title = pcKeys ? `PC: ${pcKeys.join(', ')}` : '';
    }
    this.clearBtn.disabled = !this.selected;
    this.info.textContent = this.selected
      ? 'Now press the PC key for it (Esc: cancel)'
      : 'Click a CPC key or joystick control, then press a PC key · applies By Position';
  }
}
