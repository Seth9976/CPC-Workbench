// Debug > Profiler: records where the CPU spends its time and which memory
// it reads and writes (core/src/profiler.c), shown as a 64K heat map (one
// pixel per address, one row per 256 bytes) and a list of the hottest
// addresses. Clicking either opens the Debugger there. "Screen writers"
// counts writes into a range (the screen by default) per writing
// instruction: who draws what.
//
// Recording goes on while the window is closed (the Debugger's heat column
// uses it too); Stop or Reset here.
import { FloatingWindow, el, storage } from './floatingwindow.js';
import { parseValue } from './debugwindow.js';

const VIEWS = [
  ['time', 'Time (T-states)'], ['exec', 'Executions'], ['reads', 'Memory reads'], ['writes', 'Memory writes'], ['writers', 'Range writers'],
];
const UNITS = { time: 'T-states', exec: 'runs', reads: 'reads', writes: 'writes', writers: 'writes' };
const TOP = 30;

const hex4 = (n) => '&' + (n & 0xffff).toString(16).toUpperCase().padStart(4, '0');
const fmt = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)}G` : n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e4 ? `${(n / 1e3).toFixed(1)}k` : String(Math.round(n)));
const pct = (v, total) => (total ? `${((v / total) * 100).toFixed(v / total < 0.1 ? 2 : 1)}%` : '');

// Log-scaled heat 0..1 -> [r, g, b]: deep blue, red, yellow, white.
const STOPS = [[0, [40, 50, 140]], [0.35, [210, 40, 70]], [0.7, [250, 200, 40]], [1, [255, 255, 255]]];
export function heatColour(t) {
  t = Math.max(0, Math.min(1, t));
  for (let i = 1; i < STOPS.length; i++) {
    const [t1, c1] = STOPS[i];
    const [t0, c0] = STOPS[i - 1];
    if (t <= t1) {
      const k = (t - t0) / (t1 - t0);
      return c0.map((c, j) => Math.round(c + (c1[j] - c) * k));
    }
  }
  return STOPS[STOPS.length - 1][1];
}
export const heatLevel = (v, max) => (v > 0 && max > 0 ? Math.log1p(v) / Math.log1p(max) : 0);

export class ProfilerWindow extends FloatingWindow {
  // host: { getMachine(), labelFor(addr), showCode(addr), showMemory(addr), releaseKeys() }
  constructor(host) {
    super(host, { title: 'Profiler', storageKey: 'cpcemu.profiler', width: 980, height: 640, minWidth: 620, minHeight: 420, className: 'prof-window' });
    this.view = storage.get('cpcemu.profiler.view') || 'time';
    if (!VIEWS.some(([v]) => v === this.view)) this.view = 'time';
    this.rangeText = storage.get('cpcemu.profiler.range') || '&C000-&FFFF';
    this.recording = false; // wanted: re-applied to a new machine
    this.profile = null;
    this._last = 0;
  }

  get machine() {
    return this.host.getMachine();
  }

  open() {
    if (!this.root) this._build();
    this._show();
    this.refresh();
  }

  // From the frame loop: live updates while recording.
  tick() {
    if (!this.isOpen || !this.recording) return;
    const now = performance.now();
    if (now - this._last < 500) return;
    this._last = now;
    this.refresh();
  }

  // A new machine (model change): the counts went with the old one.
  onMachineChanged() {
    this._applyRange();
    if (this.recording) this.machine.profileStart();
    if (this.isOpen) this.refresh();
  }

  // --- build ----------------------------------------------------------------

  _build() {
    this.recBtn = el('button', { type: 'button', class: 'ed-btn ed-primary prof-rec', onclick: () => this._toggleRecording() });
    const resetBtn = el('button', { type: 'button', class: 'ed-btn', title: 'Clear the counts', onclick: () => { this.machine.profileReset(); this.refresh(); } }, 'Reset');
    this.viewSel = el('select', { class: 'dbg-input', title: 'What the map and the list show' }, ...VIEWS.map(([v, l]) => el('option', { value: v }, l)));
    this.viewSel.value = this.view;
    this.viewSel.addEventListener('change', () => {
      this.view = this.viewSel.value;
      storage.set('cpcemu.profiler.view', this.view);
      this._render();
    });
    this.rangeInput = el('input', { class: 'dbg-input prof-range', value: this.rangeText, spellcheck: 'false',
      title: 'Range writers: writes into this range are counted per writing instruction (setting it clears those counts)' });
    this.rangeInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') this._setRange(); });
    this.rangeInput.addEventListener('change', () => this._setRange());
    this.rangeLabel = el('label', { class: 'prof-range-label' }, 'range ', this.rangeInput);
    this.statusEl = el('span', { class: 'dbg-status' });
    const toolbar = el('div', { class: 'ed-toolbar' }, this.recBtn, resetBtn, el('span', { class: 'ed-sep' }), this.viewSel, this.rangeLabel,
      el('span', { class: 'ed-sep' }), this.statusEl);

    this.canvas = el('canvas', { class: 'prof-map', width: '256', height: '256' });
    this.ctx2d = this.canvas.getContext('2d');
    const axis = el('div', { class: 'prof-axis' });
    for (let i = 0; i < 16; i++) axis.append(el('span', {}, `${i.toString(16).toUpperCase()}000`));
    this.infoEl = el('div', { class: 'prof-info' }, 'Point at the map for an address; click to open it in the Debugger.');
    this.legendEl = el('div', { class: 'prof-legend' });
    this.canvas.addEventListener('mousemove', (e) => this._hover(this._addrAt(e)));
    this.canvas.addEventListener('mouseleave', () => this._hover(null));
    this.canvas.addEventListener('click', (e) => this._open(this._addrAt(e)));
    const mapPane = el('div', { class: 'prof-map-pane' }, el('div', { class: 'prof-map-wrap' }, axis, this.canvas), this.legendEl, this.infoEl);

    this.listHead = el('div', { class: 'dbg-pane-head' });
    this.listRows = el('div', { class: 'prof-list' });
    const listPane = el('div', { class: 'dbg-pane prof-list-pane' }, this.listHead, this.listRows);

    this._buildChrome([toolbar, el('div', { class: 'prof-main' }, mapPane, listPane)]);
  }

  _toggleRecording() {
    if (this.recording) {
      this.machine.profileStop();
      this.recording = false;
    } else {
      this._applyRange();
      this.recording = this.machine.profileStart();
    }
    this.refresh();
  }

  _parseRange(text) {
    const [a, b] = String(text).split(/\s*[-–]\s*/);
    const lo = parseValue(a);
    const hi = b === undefined ? lo : parseValue(b);
    return lo === null || hi === null ? null : [Math.min(lo, hi), Math.max(lo, hi)];
  }

  _applyRange() {
    const r = this._parseRange(this.rangeText);
    if (r) this.machine.setProfileWriterRange(r[0], r[1]);
  }

  _setRange() {
    const r = this._parseRange(this.rangeInput.value);
    this.rangeInput.classList.toggle('dbg-bad', !r);
    if (!r) return;
    this.rangeText = `${hex4(r[0])}-${hex4(r[1])}`;
    this.rangeInput.value = this.rangeText;
    storage.set('cpcemu.profiler.range', this.rangeText);
    this.machine.setProfileWriterRange(r[0], r[1]);
    this.refresh();
  }

  // --- data -----------------------------------------------------------------

  refresh() {
    if (!this.root) return;
    this.recording = this.machine.isProfiling();
    this.profile = this.machine.getProfile();
    this._render();
  }

  _values() {
    const p = this.profile;
    if (!p) return null;
    return { time: p.cycles, exec: p.exec, reads: p.reads, writes: p.writes, writers: p.writers }[this.view];
  }

  _render() {
    if (!this.root) return;
    this.recBtn.textContent = this.recording ? '■ Stop' : '● Record';
    this.recBtn.classList.toggle('prof-recording', this.recording);
    this.rangeLabel.hidden = this.view !== 'writers';
    const p = this.profile;
    const t = p ? p.totals : null;
    if (!t || !t.tstates) {
      this.statusEl.textContent = this.recording ? 'Recording…' : 'Press Record, let the program run, then look at the map.';
    } else {
      this.statusEl.textContent = `${this.recording ? 'Recording · ' : ''}${t.frames} frames (${(t.frames / 50).toFixed(1)} s) · `
        + `${fmt(t.tstates)} T-states · ${fmt(t.instructions)} instructions · halted ${pct(t.halted, t.tstates)} · interrupts ${pct(t.intAck, t.tstates)}`;
    }
    const values = this._values();
    let max = 0;
    let total = 0;
    if (values) for (let a = 0; a < 0x10000; a++) { const v = values[a]; total += v; if (v > max) max = v; }
    this.max = max;
    this.total = this.view === 'time' && t ? t.tstates : total;
    this._drawMap(values, max);
    this._drawLegend(max);
    this._renderList(values);
  }

  _drawMap(values, max) {
    const img = this.ctx2d.createImageData(256, 256);
    const d = img.data;
    for (let a = 0; a < 0x10000; a++) {
      const v = values ? values[a] : 0;
      const o = a * 4;
      if (v > 0) {
        const [r, g, b] = heatColour(heatLevel(v, max));
        d[o] = r; d[o + 1] = g; d[o + 2] = b;
      } else {
        // 16K banks in alternating shades, so the map can be read.
        const shade = (a >> 14) & 1 ? 26 : 20;
        d[o] = shade; d[o + 1] = shade; d[o + 2] = shade + 8;
      }
      d[o + 3] = 255;
    }
    this.ctx2d.putImageData(img, 0, 0);
  }

  _drawLegend(max) {
    const stops = Array.from({ length: 11 }, (_, i) => `rgb(${heatColour(i / 10).join(',')}) ${i * 10}%`).join(', ');
    this.legendEl.replaceChildren(
      el('span', {}, '1'),
      el('span', { class: 'prof-ramp', style: `background: linear-gradient(to right, ${stops})` }),
      el('span', {}, max ? `${fmt(max)} ${UNITS[this.view]} (log scale)` : 'nothing yet'));
  }

  _renderList(values) {
    const title = { time: 'Hottest instructions (time)', exec: 'Most run instructions', reads: 'Most read addresses',
      writes: 'Most written addresses', writers: `Instructions writing ${this.rangeText}` }[this.view];
    this.listHead.replaceChildren(el('span', { class: 'dbg-pane-title' }, title));
    if (!values || !this.max) {
      this.listRows.replaceChildren(el('div', { class: 'dbg-empty' }, 'Nothing recorded yet.'));
      return;
    }
    const idx = [];
    for (let a = 0; a < 0x10000; a++) if (values[a]) idx.push(a);
    idx.sort((a, b) => values[b] - values[a]);
    const code = this.view === 'time' || this.view === 'exec' || this.view === 'writers';
    const m = this.machine;
    const label = (a) => this.host.labelFor(a);
    this.listRows.replaceChildren(...idx.slice(0, TOP).map((a) => {
      const v = values[a];
      const name = label(a);
      let detail;
      if (code) detail = m.disassemble(a, { label }).text;
      else if (this.view === 'writes' && this.profile.lastWriter) detail = `last by ${label(this.profile.lastWriter[a]) || hex4(this.profile.lastWriter[a])}`;
      else detail = '';
      const [r, g, b] = heatColour(heatLevel(v, this.max));
      const row = el('div', { class: 'prof-row', title: `${hex4(a)}: ${v} ${UNITS[this.view]} — click to open in the Debugger` },
        el('span', { class: 'prof-swatch', style: `background: rgb(${r},${g},${b})` }),
        el('span', { class: 'dbg-addr' }, hex4(a).slice(1)),
        el('span', { class: 'dbg-label prof-name' }, name || ''),
        el('span', { class: 'prof-detail' }, detail),
        el('span', { class: 'prof-val' }, fmt(v)),
        el('span', { class: 'prof-pct' }, pct(v, this.total)));
      row.addEventListener('click', () => this._open(a));
      return row;
    }));
  }

  // --- pointing -------------------------------------------------------------

  _addrAt(e) {
    const r = this.canvas.getBoundingClientRect();
    const x = Math.floor(((e.clientX - r.left) / r.width) * 256);
    const y = Math.floor(((e.clientY - r.top) / r.height) * 256);
    if (x < 0 || y < 0 || x > 255 || y > 255) return null;
    return y * 256 + x;
  }

  _hover(a) {
    if (a === null) { this.infoEl.textContent = 'Point at the map for an address; click to open it in the Debugger.'; return; }
    const p = this.profile;
    const values = this._values();
    const parts = [hex4(a)];
    const name = this.host.labelFor(a);
    if (name) parts.push(name);
    if (values) {
      const v = values[a];
      parts.push(`${v ? fmt(v) : 0} ${UNITS[this.view]}${v ? ` (${pct(v, this.total)})` : ''}`);
    }
    if (p) {
      if (this.view !== 'exec' && p.exec[a]) parts.push(`runs ${fmt(p.exec[a])}`);
      if (p.where[a]) parts.push(`code from ${p.where[a] === 3 ? 'ROM and RAM' : p.where[a] === 1 ? 'ROM' : 'RAM'}`);
      if (p.writes[a]) parts.push(`last written by ${this.host.labelFor(p.lastWriter[a]) || hex4(p.lastWriter[a])}`);
    }
    this.infoEl.textContent = parts.join(' · ');
  }

  _open(a) {
    if (a === null) return;
    if (this.view === 'reads' || this.view === 'writes') this.host.showMemory(a);
    else this.host.showCode(a);
  }
}
