// Debug > Memory Search: narrows down where a program keeps a value (lives,
// energy, a timer, a string) over core/src/search.c. Start a new search,
// let the program change the value, then keep what "decreased" (or "=" a
// known value, "unchanged" while nothing happened...); repeat until a few
// addresses are left. Click a value to poke it (does the lives counter
// change on screen?); "Who writes it?" sets a write watchpoint in the
// Debugger, which stops at the instruction that changes it.
//
// Addresses are RAM offsets: the base 64K reads as &0000-&FFFF, the extra
// banks of a 128K+ machine as "bank N +&XXXX" (offset in the bank).
import { FloatingWindow, el, storage } from './floatingwindow.js';

const OPS = [
  ['eq', '= value', true], ['ne', '≠ value', true], ['lt', '< value', true], ['gt', '> value', true],
  ['changed', 'changed', false], ['unchanged', 'unchanged', false], ['increased', 'increased', false], ['decreased', 'decreased', false],
  ['incBy', 'increased by', true], ['decBy', 'decreased by', true],
];
const MAX_ROWS = 200;
const HINT = 'New Search, then let the program change the value (lose a life) and Search for "decreased". '
  + 'While it stays the same, Search for "unchanged". Know the value? Search "= value". Repeat until a few addresses are left.';

// Decimal unless marked hex (&FF #FF $FF 0xFF FFh) or binary (%101): the
// values here are counts (lives), unlike the Debugger's hex addresses.
export function parseNumber(text) {
  const t = String(text).trim();
  let m;
  if ((m = /^\d+$/.exec(t))) return Number(t);
  if ((m = /^(?:&|#|\$|0x)([0-9a-f]+)$/i.exec(t)) || (m = /^([0-9a-f]+)h$/i.exec(t))) return parseInt(m[1], 16);
  if ((m = /^%([01]+)$/.exec(t))) return parseInt(m[1], 2);
  return null;
}

const hex = (n, d) => n.toString(16).toUpperCase().padStart(d, '0');
const printable = (c) => { c &= 0x7f; return c >= 32 && c < 127 ? String.fromCharCode(c) : '·'; };

export function formatRamAddress(offset) {
  return offset < 0x10000 ? `&${hex(offset, 4)}` : `bank ${offset >> 14} +&${hex(offset & 0x3fff, 4)}`;
}

export class SearchWindow extends FloatingWindow {
  // host: { getMachine(), showMemory(addr), watchWrites(addr), releaseKeys() }
  constructor(host) {
    super(host, { title: 'Memory Search', storageKey: 'cpcemu.memsearch', width: 640, height: 520, minWidth: 460, minHeight: 320, className: 'msearch-window' });
    this.op = storage.get('cpcemu.memsearch.op') || 'decreased';
    if (!OPS.some(([o]) => o === this.op)) this.op = 'decreased';
    this._reset();
  }

  get machine() {
    return this.host.getMachine();
  }

  _reset() {
    this.active = false;
    this.steps = 0;
    this.text = null; // the text of a text search, for its rows
    this.message = '';
    this.editing = null;
    this._last = 0;
  }

  open() {
    if (!this.root) this._build();
    this._show();
    this._syncScope();
    this._render();
  }

  // From the frame loop: the values as they change.
  tick() {
    if (!this.isOpen || !this.active || this.editing !== null) return;
    const now = performance.now();
    if (now - this._last < 500) return;
    this._last = now;
    this._renderRows();
  }

  // A new machine (model change): the search went with the old one.
  onMachineChanged() {
    this._reset();
    if (this.isOpen) { this._syncScope(); this._render(); }
  }

  // --- build ----------------------------------------------------------------

  _build() {
    this.sizeSel = el('select', { class: 'dbg-input', title: 'A byte, or a word (two bytes, low byte first)' },
      el('option', { value: '1' }, 'Byte'), el('option', { value: '2' }, 'Word'));
    this.sizeSel.value = storage.get('cpcemu.memsearch.size') === '2' ? '2' : '1';
    this.scopeSel = el('select', { class: 'dbg-input', title: 'The base 64K, or all RAM with the extra banks' });
    const newBtn = el('button', { type: 'button', class: 'ed-btn', title: 'Every address is a candidate again; remembers the RAM as it is now', onclick: () => this._start() }, 'New Search');
    this.opSel = el('select', { class: 'dbg-input', title: 'Keep the addresses where this holds (changes are since the last step)' },
      ...OPS.map(([o, l]) => el('option', { value: o }, l)));
    this.opSel.value = this.op;
    this.opSel.addEventListener('change', () => {
      this.op = this.opSel.value;
      storage.set('cpcemu.memsearch.op', this.op);
      this._syncOp();
    });
    this.valueIn = el('input', { class: 'dbg-input msearch-value', spellcheck: 'false', placeholder: 'value',
      title: 'Decimal, or hex as &FF / #FF / $FF, or binary as %101' });
    this.valueIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') this._filter(); });
    this.searchBtn = el('button', { type: 'button', class: 'ed-btn ed-primary', onclick: () => this._filter() }, 'Search');
    this.undoBtn = el('button', { type: 'button', class: 'ed-btn', title: 'Back to before the last step', onclick: () => this._undo() }, 'Undo');
    const toolbar = el('div', { class: 'ed-toolbar' }, newBtn, this.sizeSel, this.scopeSel, el('span', { class: 'ed-sep' }),
      this.opSel, this.valueIn, this.searchBtn, this.undoBtn);

    this.textIn = el('input', { class: 'dbg-input msearch-text', spellcheck: 'false', placeholder: 'text in memory',
      title: 'Finds where these characters are in RAM (replaces the candidates)' });
    this.textIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') this._findText(); });
    this.caseBox = el('input', { type: 'checkbox' });
    this.caseBox.checked = storage.get('cpcemu.memsearch.ignoreCase') !== '0';
    this.caseBox.addEventListener('change', () => storage.set('cpcemu.memsearch.ignoreCase', this.caseBox.checked ? '1' : '0'));
    const textBar = el('div', { class: 'ed-toolbar msearch-textbar' }, this.textIn,
      el('label', { class: 'dbg-check', title: 'Also ignores bit 7, which ends many CPC strings' }, this.caseBox, ' ignore case'),
      el('button', { type: 'button', class: 'ed-btn', onclick: () => this._findText() }, 'Find Text'));

    this.statusEl = el('div', { class: 'msearch-status' });
    this.head = el('div', { class: 'msearch-row msearch-head' });
    this.rows = el('div', { class: 'msearch-rows' });
    this.rows.addEventListener('click', (e) => this._onRowClick(e));
    const body = el('div', { class: 'msearch-body' }, this.statusEl, this.head, this.rows);
    this._buildChrome([toolbar, textBar, body]);
    this._syncOp();
  }

  _syncOp() {
    const needsValue = OPS.find(([o]) => o === this.op)[2];
    this.valueIn.hidden = !needsValue;
  }

  _syncScope() {
    const kb = this.machine.ramKB;
    const keep = this.scopeSel.value || storage.get('cpcemu.memsearch.scope') || 'base';
    this.scopeSel.replaceChildren(el('option', { value: 'base' }, 'Base 64K'),
      ...(kb > 64 ? [el('option', { value: 'all' }, `All RAM (${kb}K)`)] : []));
    this.scopeSel.value = kb > 64 && keep === 'all' ? 'all' : 'base';
  }

  // --- actions --------------------------------------------------------------

  _start() {
    const size = Number(this.sizeSel.value);
    const all = this.scopeSel.value === 'all';
    storage.set('cpcemu.memsearch.size', String(size));
    storage.set('cpcemu.memsearch.scope', all ? 'all' : 'base');
    const n = this.machine.searchStart(size, all);
    if (n < 0) { this.message = 'Not enough memory for the search.'; this._render(); return; }
    this.active = true;
    this.steps = 0;
    this.text = null;
    this.message = `New search: every ${size === 2 ? 'word' : 'byte'} of ${all ? 'all RAM' : 'the base 64K'}. Now let the value change, then Search.`;
    this._render();
  }

  _filter() {
    const [, label, needsValue] = OPS.find(([o]) => o === this.op);
    if (!this.active) {
      // Changes need a "before": this one is it.
      this._start();
      if (!['eq', 'ne', 'lt', 'gt'].includes(this.op)) return;
    }
    let value = 0;
    if (needsValue) {
      value = parseNumber(this.valueIn.value);
      const max = this.machine.searchSize === 2 ? 0xffff : 0xff;
      const bad = value === null || value > max;
      this.valueIn.classList.toggle('dbg-bad', bad);
      if (bad) { this.valueIn.title = `A number from 0 to ${max}`; this.valueIn.focus(); return; }
    }
    this.machine.searchFilter(this.op, value);
    this.steps++;
    this.text = null;
    this.message = `Step ${this.steps}: ${label}${needsValue ? ` ${value}` : ''}.`;
    this._render();
  }

  _findText() {
    const text = this.textIn.value;
    if (!text) return;
    if (!this.active || this.machine.searchCount() < 0) {
      if (this.machine.searchStart(1, this.scopeSel.value === 'all') < 0) return;
      this.active = true;
      this.steps = 0;
    }
    this.machine.searchText(text, this.caseBox.checked);
    this.steps++;
    this.text = text;
    this.message = `Text "${text}"${this.caseBox.checked ? ', ignoring case' : ''}.`;
    this._render();
  }

  _undo() {
    if (this.machine.searchUndo() < 0) return;
    this.steps = Math.max(0, this.steps - 1);
    this.text = null;
    this.message = 'Undone: back to before the last step.';
    this._render();
  }

  _onRowClick(e) {
    const t = e.target.closest('[data-act]');
    if (!t) return;
    const offset = Number(t.closest('[data-off]').dataset.off);
    if (t.dataset.act === 'mem') this.host.showMemory(offset);
    else if (t.dataset.act === 'who') this.host.watchWrites(offset);
    else if (t.dataset.act === 'edit') this._edit(t, offset);
  }

  // Click a value: type a new one, Enter pokes it into RAM.
  _edit(cell, offset) {
    const size = this.machine.searchSize || 1;
    const input = el('input', { class: 'dbg-input msearch-edit', value: String(this.machine.peekRam(offset, size)), spellcheck: 'false' });
    this.editing = offset;
    const done = (poke) => {
      if (this.editing === null) return;
      if (poke) {
        const v = parseNumber(input.value);
        if (v === null || v > (size === 2 ? 0xffff : 0xff)) { input.classList.add('dbg-bad'); return; }
        this.machine.pokeRam(offset, v, size);
      }
      this.editing = null;
      this._renderRows();
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') done(true);
      else if (e.key === 'Escape') { e.stopPropagation(); done(false); }
    });
    input.addEventListener('blur', () => done(false));
    cell.replaceChildren(input);
    input.focus();
    input.select();
  }

  // --- render ---------------------------------------------------------------

  _render() {
    if (!this.root) return;
    const count = this.active ? this.machine.searchCount() : -1;
    this.undoBtn.disabled = !this.active || !this.machine.searchCanUndo;
    if (count < 0) {
      this.statusEl.replaceChildren(el('span', { class: 'msearch-hint' }, this.message || HINT));
    } else {
      const what = count === 1 ? '1 address left' : `${count.toLocaleString('en')} addresses left`;
      const more = count > MAX_ROWS ? ` (showing the first ${MAX_ROWS}: keep narrowing)` : count === 0 ? ' (nothing matches: Undo, or start a New Search)' : '';
      this.statusEl.replaceChildren(el('span', {}, this.message, ' '), el('b', {}, what), more);
    }
    this._renderRows();
  }

  _renderRows() {
    if (!this.root) return;
    if (!this.active || this.machine.searchCount() <= 0) {
      this.head.hidden = true;
      this.rows.replaceChildren();
      return;
    }
    this.head.hidden = false;
    const size = this.machine.searchSize || 1;
    const textMode = this.text !== null;
    this.head.replaceChildren(el('span', { class: 'msearch-addr' }, 'Address'),
      el('span', { class: 'msearch-now' }, textMode ? 'Memory' : 'Now'),
      ...(textMode ? [] : [el('span', { class: 'msearch-was' }, 'At last step')]), el('span', { class: 'msearch-acts' }));
    const fmt = (v) => `${v} (&${hex(v, size * 2)})`;
    const results = this.machine.searchResults(MAX_ROWS);
    this.rows.replaceChildren(...results.map(({ offset, value, prev }) => {
      const base = offset < 0x10000;
      let nowCell;
      if (textMode) {
        let s = '';
        for (let i = 0; i < Math.max(this.text.length + 8, 16); i++) {
          const c = this.machine.peekRam(offset + i);
          if (c < 0) break;
          s += printable(c);
        }
        nowCell = el('span', { class: 'msearch-now msearch-mem', title: 'From this address on' }, s);
      } else {
        nowCell = el('span', { class: 'msearch-now msearch-val', 'data-act': 'edit', title: 'Click to change it' }, fmt(value));
        if (prev >= 0 && prev !== value) nowCell.classList.add('msearch-changed');
      }
      return el('div', { class: 'msearch-row', 'data-off': String(offset) },
        el('span', { class: 'msearch-addr' }, formatRamAddress(offset)),
        nowCell,
        ...(textMode ? [] : [el('span', { class: 'msearch-was' }, prev >= 0 ? fmt(prev) : '')]),
        el('span', { class: 'msearch-acts' },
          base ? el('button', { type: 'button', class: 'msearch-link', 'data-act': 'mem', title: 'Show it in the Debugger\'s memory pane' }, 'Memory') : '',
          base ? el('button', { type: 'button', class: 'msearch-link', 'data-act': 'who', title: 'A write watchpoint in the Debugger: the next write stops at the instruction that does it' }, 'Who writes it?') : ''));
    }));
  }
}
