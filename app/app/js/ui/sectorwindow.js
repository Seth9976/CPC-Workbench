// Tools > Sector Editor: a hex editor for the sectors of the disk in drive
// A or B. It works on physical sectors (side, track, the sector's place in
// the track's ID list), so any disk works, copy-protected ones too; on an
// AMSDOS Data or System disk it also jumps to a block and says which file
// a sector belongs to. Edits are kept in the window until Write sector
// (Ctrl+S). The sector work is the emulator's (diskTrack, readSector,
// writeSector, setSectorId: core/include/cpc.h); this is the UI around it.
import { FloatingWindow, el } from './floatingwindow.js';

const DRIVE_NAMES = ['A', 'B'];
const ROW = 16;
// AMSDOS formats (docs/DISK.md): first sector number, reserved tracks,
// blocks of 1K (two sectors).
const AMSDOS = {
  DATA: { first: 0xc1, reserved: 0, blocks: 180 },
  SYSTEM: { first: 0x41, reserved: 2, blocks: 171 },
};

const hex2 = (n) => n.toString(16).toUpperCase().padStart(2, '0');
const hex3 = (n) => n.toString(16).toUpperCase().padStart(3, '0');
const fileName = (f) => `${f.name}${f.ext ? '.' + f.ext : ''}`;

// "&C1", "#C1", "0xC1", "$C1" or "C1" (hex) -> number, or NaN.
function parseHexByte(text) {
  const t = String(text).trim().replace(/^(&|#|\$|0x)/i, '');
  return /^[0-9a-f]{1,2}$/i.test(t) ? parseInt(t, 16) : NaN;
}

// "12" (decimal) or "&0C" (hex) -> number, or NaN.
function parseNumber(text) {
  const t = String(text).trim();
  if (/^(&|#|\$|0x)[0-9a-f]+$/i.test(t)) return parseInt(t.replace(/^(&|#|\$|0x)/i, ''), 16);
  return /^\d+$/.test(t) ? parseInt(t, 10) : NaN;
}

// The recorded status bytes, as the FDC would report them.
function statusText(s) {
  const flags = [];
  if (s.st1 & 0x01) flags.push('missing address mark');
  if (s.st2 & 0x01) flags.push('missing data mark');
  if (s.st1 & 0x20) flags.push(s.st2 & 0x20 ? 'data CRC error' : 'ID CRC error');
  else if (s.st2 & 0x20) flags.push('data CRC error');
  if (s.st2 & 0x40) flags.push('deleted data');
  if (s.st1 & 0x04) flags.push('no data');
  const text = `ST1 &${hex2(s.st1)} ST2 &${hex2(s.st2)}`;
  return flags.length ? `${text} (${flags.join(', ')})` : text;
}

export class SectorWindow extends FloatingWindow {
  // host: { getMachine(), releaseKeys(), getDiskName(drive) }
  constructor(host) {
    super(host, { title: 'Sector Editor', storageKey: 'cpcemu.sectors', width: 640, height: 560, minWidth: 560, minHeight: 300 });
    this.drive = 0;
    this.side = 0;
    this.track = 0;
    this.index = 0;
    this.copy = 0;
    this.cursor = 0;
    this.nibble = 0;
    this.column = 'hex';
    this.trackInfo = null;
    this.orig = null; // the sector as on the disk (every weak copy)
    this.work = null; // with this window's edits
    this.amsdos = null; // { format, layout, owners: Map(block -> [file, n]) }
    this._signature = null;
    this._busy = false;
  }

  open(drive) {
    if (!this.root) this._build();
    this._show();
    if ((drive === 0 || drive === 1) && drive !== this.drive) this._go({ drive, side: 0, track: 0, index: 0 });
    else this.refresh(true);
  }

  close() {
    if (!this.root || !this._dirty()) return super.close();
    this._leave().then((ok) => { if (ok) super.close(); });
  }

  _build() {
    const btn = (label, title, fn) => el('button', { type: 'button', class: 'ed-btn', title, onclick: fn }, label);
    const nav = (label, title, fn) => el('button', { type: 'button', class: 'ed-btn se-nav', title, onclick: fn }, label);
    this.driveSelect = el('select', { class: 'df-drive', title: 'Drive' },
      el('option', { value: '0' }, 'Drive A'), el('option', { value: '1' }, 'Drive B'));
    this.driveSelect.addEventListener('change', () => this._go({ drive: Number(this.driveSelect.value), side: 0, track: 0, index: 0 }));
    this.sideSelect = el('select', { class: 'df-drive', title: 'Side' },
      el('option', { value: '0' }, 'Side 0'), el('option', { value: '1' }, 'Side 1'));
    this.sideSelect.addEventListener('change', () => this._go({ side: Number(this.sideSelect.value), index: 0 }));
    this.trackInput = el('input', { type: 'text', class: 'ed-prompt-input se-num', title: 'Track (Enter to go; &hex works)', spellcheck: 'false' });
    this.trackInput.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      const t = parseNumber(this.trackInput.value);
      if (Number.isNaN(t)) this._setStatus('A track is a number, e.g. 12 or &0C.', true);
      else this._go({ track: t, index: 0 });
    });
    this.sectorSelect = el('select', { class: 'df-drive se-sector', title: 'Sector, in the order they pass the head' });
    this.sectorSelect.addEventListener('change', () => this._go({ index: Number(this.sectorSelect.value) }));
    this.blockInput = el('input', { type: 'text', class: 'ed-prompt-input se-num', title: 'AMSDOS block (1K, two sectors; Enter to go)', spellcheck: 'false' });
    this.blockInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') this._goBlock(this.blockInput.value); });
    this.blockLabel = el('label', { class: 'se-label' }, 'Block ', this.blockInput);
    const toolbar = el('div', { class: 'ed-toolbar' },
      this.driveSelect, this.sideSelect, el('span', { class: 'ed-sep' }),
      el('label', { class: 'se-label' }, 'Track '),
      nav('◀', 'Previous track', () => this._go({ track: this.track - 1, index: 0 })), this.trackInput,
      nav('▶', 'Next track', () => this._go({ track: this.track + 1, index: 0 })),
      el('span', { class: 'ed-sep' }),
      nav('◀', 'Previous sector (Ctrl+PgUp)', () => this._step(-1)), this.sectorSelect,
      nav('▶', 'Next sector (Ctrl+PgDn)', () => this._step(1)),
      el('span', { class: 'ed-sep' }), this.blockLabel);

    this.writeBtn = btn('Write sector', 'Write your changes to the disk (Ctrl+S)', () => this._writeSector());
    this.writeBtn.classList.add('ed-primary');
    this.revertBtn = btn('Revert', 'Drop your changes to this sector', () => this._revert());
    this.idBtn = btn('Edit ID…', "Change the sector's ID (C, H, R) and recorded status bytes", () => this._editId());
    this.copySelect = el('select', { class: 'df-drive', title: 'A weak sector stores several copies; the FDC serves them in turn' });
    this.copySelect.addEventListener('change', () => { this.copy = Number(this.copySelect.value); this._renderBytes(); });
    this.info = el('div', { class: 'se-info' });
    this.owner = el('div', { class: 'se-owner' });
    const infoBar = el('div', { class: 'se-infobar' },
      el('div', { class: 'se-infotext' }, this.info, this.owner),
      el('span', { class: 'ed-spacer' }), this.copySelect, this.idBtn, this.revertBtn, this.writeBtn);

    this.rows = el('div', { class: 'se-rows', tabindex: '0' });
    this.rows.addEventListener('mousedown', (e) => this._click(e));
    this.rows.addEventListener('keydown', (e) => this._key(e));
    this.message = el('div', { class: 'df-message', hidden: '' });
    this.scroll = el('div', { class: 'df-scroll se-scroll' }, this.rows, this.message);
    this.status = el('div', { class: 'df-status' });
    this.modal = el('div', { class: 'ed-prompt', hidden: '' });
    this._buildChrome([toolbar, infoBar, this.scroll, this.status, this.modal]);
    this.root.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !this.modal.hidden) this._closeModal(null);
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && this.modal.hidden) {
        e.preventDefault();
        this._writeSector();
      }
    });
  }

  // --- state ------------------------------------------------------------------

  _dirty() {
    if (!this.work || !this.orig) return false;
    for (let i = 0; i < this.work.length; i++) if (this.work[i] !== this.orig[i]) return true;
    return false;
  }

  // The bytes shown: the whole sector, or one weak copy of it.
  _view() {
    const s = this._sector();
    if (!s || !this.work) return { start: 0, len: 0 };
    const len = s.versions > 1 ? Math.floor(s.size / s.versions) : this.work.length;
    return { start: this.copy * len, len };
  }

  _sector() {
    return this.trackInfo ? this.trackInfo.sectors[this.index] || null : null;
  }

  // Moves to another sector (any of drive, side, track, index), asking
  // first when there are unwritten changes.
  async _go(to) {
    if (this._dirty() && !await this._leave()) {
      this.driveSelect.value = String(this.drive);
      this.sideSelect.value = String(this.side);
      this.sectorSelect.value = String(this.index);
      this.trackInput.value = String(this.track);
      return false;
    }
    if (to.drive !== undefined) this.drive = to.drive;
    if (to.side !== undefined) this.side = to.side;
    if (to.track !== undefined) this.track = to.track;
    if (to.index !== undefined) this.index = to.index;
    this.cursor = to.cursor || 0;
    this.nibble = 0;
    this.copy = 0;
    this.work = null;
    this._setStatus('');
    this.refresh(true);
    return true;
  }

  // The next or previous sector, on to the next or previous track.
  _step(delta) {
    const count = this.trackInfo ? this.trackInfo.sectors.length : 0;
    const i = this.index + delta;
    if (i >= 0 && i < count) return this._go({ index: i });
    const g = this.host.getMachine().diskGeometry(this.drive);
    if (!g) return;
    if (delta > 0 && this.track + 1 < g.tracks) return this._go({ track: this.track + 1, index: 0 });
    if (delta < 0 && this.track > 0) {
      const prev = this.host.getMachine().diskTrack(this.drive, this.side, this.track - 1);
      return this._go({ track: this.track - 1, index: Math.max(0, (prev ? prev.sectors.length : 1) - 1) });
    }
  }

  // Called from the frame loop; reloads only when the disk changed (a new
  // disk, or a write by the CPC or by this window).
  refresh(force = false) {
    if (!this.isOpen) return;
    const machine = this.host.getMachine();
    const info = machine.diskInfo(this.drive);
    let sig = info ? `${info.id}|${info.generation}|${info.writeProtected}` : 'empty';
    sig += `|${this.drive}|${this.host.getDiskName(this.drive) || ''}`;
    if (!force && sig === this._signature) return;
    this._signature = sig;
    if (!force && this._dirty()) {
      this._setStatus('The disk changed under your edits: Write sector overwrites it, Revert shows the new contents.', true);
      return;
    }
    this._load(info);
  }

  _load(info) {
    const machine = this.host.getMachine();
    const letter = DRIVE_NAMES[this.drive];
    this.driveSelect.value = String(this.drive);
    const g = info && machine.diskGeometry(this.drive);
    this.amsdos = info ? this._readAmsdos(machine) : null;
    this.sideSelect.hidden = !g || g.sides < 2;
    if (g) {
      this.side = Math.min(Math.max(this.side, 0), g.sides - 1);
      this.track = Math.min(Math.max(this.track, 0), Math.max(g.tracks - 1, 0));
    }
    this.sideSelect.value = String(this.side);
    this.trackInput.value = String(this.track);
    this.blockLabel.hidden = !this.amsdos;
    this.trackInfo = g ? machine.diskTrack(this.drive, this.side, this.track) : null;
    const sectors = this.trackInfo ? this.trackInfo.sectors : [];
    this.index = Math.min(Math.max(this.index, 0), Math.max(sectors.length - 1, 0));
    this.sectorSelect.replaceChildren(...sectors.map((s, i) =>
      el('option', { value: String(i) }, `#${i + 1}  R=&${hex2(s.R)}  C${s.C} H${s.H} N${s.N}  ${s.size}`)));
    this.sectorSelect.value = String(this.index);

    let error = null;
    if (!info) error = `No disk in drive ${letter}.`;
    else if (!this.trackInfo) error = `Track ${this.track} isn't on this disk.`;
    else if (!sectors.length) error = `Track ${this.track} is unformatted.`;
    const s = error ? null : this._sector();
    this.orig = s ? machine.readSector(this.drive, this.side, this.track, this.index) : null;
    this.work = this.orig ? this.orig.slice() : null;
    if (s && this.copy >= s.versions) this.copy = 0;
    this.copySelect.hidden = !s || s.versions < 2;
    if (s) this.copySelect.replaceChildren(...Array.from({ length: s.versions }, (_, i) => el('option', { value: String(i) }, `Copy ${i + 1} of ${s.versions}`)));
    this.copySelect.value = String(this.copy);

    this.message.hidden = !error;
    this.message.textContent = error || '';
    this.rows.hidden = !!error;
    const canWrite = !!(s && info && !info.writeProtected);
    this.idBtn.disabled = !canWrite;
    this.root.classList.toggle('se-readonly', !canWrite);
    this._renderInfo(info);
    this._renderBytes();
  }

  // The AMSDOS view of the disk, or null when it isn't a Data/System disk.
  _readAmsdos(machine) {
    try {
      const listing = machine.diskFiles(this.drive);
      const layout = listing && AMSDOS[listing.format];
      if (!layout) return null;
      const owners = new Map();
      for (const f of listing.files) {
        f.blocks.forEach((b, n) => owners.set(b, [f.user ? `${f.user}:${fileName(f)}` : fileName(f), n]));
      }
      return { format: listing.format, layout, owners };
    } catch {
      return null;
    }
  }

  // The block (and which half of it) the current sector is, or a reason
  // it's outside the filesystem.
  _amsdosPlace(s) {
    const a = this.amsdos;
    if (!a || this.side !== 0) return null;
    const { first, reserved, blocks } = a.layout;
    if (this.track < reserved) return { text: 'Reserved track (boot sector, CP/M)' };
    if (s.R < first || s.R > first + 8) return { text: 'Not an AMSDOS sector (its R is outside the format)' };
    const logical = (this.track - reserved) * 9 + (s.R - first);
    const block = logical >> 1;
    if (block >= blocks) return { text: 'Past the last block' };
    const half = logical & 1 ? 'second' : 'first';
    if (block < 2) return { block, text: `Block ${block} (${half} half) · Directory` };
    const owner = a.owners.get(block);
    return { block, text: owner ? `Block ${block} (${half} half) · ${owner[0]}, its block ${owner[1] + 1}` : `Block ${block} (${half} half) · Free` };
  }

  _goBlock(text) {
    const a = this.amsdos;
    const block = parseNumber(text);
    if (!a) return;
    if (Number.isNaN(block) || block < 0 || block >= a.layout.blocks) {
      this._setStatus(`A block is 0 to ${a.layout.blocks - 1} on a ${a.format} disk.`, true);
      return;
    }
    const logical = a.layout.reserved * 9 + block * 2;
    const track = Math.floor(logical / 9);
    const R = a.layout.first + (logical % 9);
    const t = this.host.getMachine().diskTrack(this.drive, 0, track);
    const index = t ? t.sectors.findIndex((s) => s.R === R) : -1;
    if (index < 0) {
      this._setStatus(`Track ${track} has no sector &${hex2(R)}.`, true);
      return;
    }
    this._go({ side: 0, track, index });
  }

  _renderInfo(info) {
    const s = this._sector();
    if (!s) {
      const name = this.host.getDiskName(this.drive);
      this.info.textContent = name || '';
      this.owner.textContent = '';
      return;
    }
    const t = this.trackInfo;
    const nominal = s.N > 7 ? null : 128 << s.N;
    let size = `${s.size} bytes`;
    if (s.versions > 1) size = `${s.versions} weak copies of ${Math.floor(s.size / s.versions)} bytes`;
    else if (nominal !== null && s.size < nominal) size += ` stored of ${nominal} (short)`;
    else if (nominal !== null && s.size > nominal) size += ` (longer than ${nominal})`;
    this.info.textContent = `Track ${this.track}${this.sideSelect.hidden ? '' : ` side ${this.side}`}, sector ${this.index + 1} of ${t.sectors.length}` +
      ` · C${s.C} H${s.H} R&${hex2(s.R)} N${s.N} · ${size} · ${statusText(s)} · GAP3 &${hex2(t.gap3)} filler &${hex2(t.filler)}`;
    const place = this._amsdosPlace(s);
    const parts = [];
    if (this.amsdos) parts.push(`${this.amsdos.format} disk`);
    if (place) parts.push(place.text);
    if (info && info.writeProtected) parts.push('write-protected');
    this.owner.textContent = parts.join(' · ');
    if (place && place.block !== undefined && document.activeElement !== this.blockInput) this.blockInput.value = String(place.block);
  }

  // --- the hex view -------------------------------------------------------------

  _renderBytes() {
    const { start, len } = this._view();
    this.cursor = Math.min(this.cursor, Math.max(len - 1, 0));
    this.hexSpans = [];
    this.ascSpans = [];
    this._cursorSpans = [];
    const rows = [];
    for (let r = 0; r < len; r += ROW) {
      const hex = el('span', { class: 'se-hex' });
      const asc = el('span', { class: 'se-asc' });
      for (let i = r; i < Math.min(r + ROW, len); i++) {
        const h = el('span', { class: 'se-b', 'data-i': String(i) });
        const c = el('span', { class: 'se-c', 'data-i': String(i) });
        hex.appendChild(h);
        asc.appendChild(c);
        this.hexSpans.push(h);
        this.ascSpans.push(c);
      }
      rows.push(el('div', { class: 'se-row' }, el('span', { class: 'se-off' }, `&${hex3(start + r)}`), hex, asc));
    }
    this.rows.replaceChildren(...rows);
    for (let i = 0; i < len; i++) this._paintByte(i);
    this._paintCursor(false);
    this._renderButtons();
  }

  _paintByte(i) {
    const at = this._view().start + i;
    const b = this.work[at];
    const changed = b !== this.orig[at];
    this.hexSpans[i].textContent = hex2(b);
    this.ascSpans[i].textContent = b >= 32 && b < 127 ? String.fromCharCode(b) : '·';
    this.hexSpans[i].classList.toggle('se-changed', changed);
    this.ascSpans[i].classList.toggle('se-changed', changed);
  }

  // The cursor: on the byte in both columns, the one typed into stronger
  // (se-active), the low nibble next after a first hex digit (se-nib).
  _paintCursor(scroll = true) {
    for (const span of this._cursorSpans || []) span.classList.remove('se-cursor', 'se-active', 'se-nib');
    const h = this.hexSpans[this.cursor];
    const c = this.ascSpans[this.cursor];
    this._cursorSpans = h ? [h, c] : [];
    if (!h) return;
    h.classList.add('se-cursor');
    c.classList.add('se-cursor');
    (this.column === 'hex' ? h : c).classList.add('se-active');
    if (this.column === 'hex' && this.nibble === 1) h.classList.add('se-nib');
    if (scroll) h.scrollIntoView({ block: 'nearest' });
  }

  _renderButtons() {
    const dirty = this._dirty();
    const info = this.host.getMachine().diskInfo(this.drive);
    this.writeBtn.disabled = !dirty || !info || info.writeProtected;
    this.revertBtn.disabled = !dirty;
    this.titleEl.textContent = dirty ? 'Sector Editor *' : 'Sector Editor';
  }

  _click(e) {
    const span = e.target.closest('.se-b, .se-c');
    if (!span) return;
    e.preventDefault();
    this.rows.focus();
    this.cursor = Number(span.dataset.i);
    this.column = span.classList.contains('se-b') ? 'hex' : 'ascii';
    this.nibble = 0;
    this._paintCursor();
  }

  _key(e) {
    if (!this.work || !this.modal.hidden) return;
    const { len } = this._view();
    const move = (to) => {
      this.cursor = Math.min(Math.max(to, 0), len - 1);
      this.nibble = 0;
      this._paintCursor();
    };
    const page = ROW * 16;
    const ctrl = e.ctrlKey || e.metaKey;
    let handled = true;
    if (ctrl && e.key === 'PageUp') this._step(-1);
    else if (ctrl && e.key === 'PageDown') this._step(1);
    else if (ctrl && e.key === 'Home') move(0);
    else if (ctrl && e.key === 'End') move(len - 1);
    else if (ctrl || e.altKey) handled = false;
    else if (e.key === 'ArrowLeft') move(this.cursor - 1);
    else if (e.key === 'ArrowRight') move(this.cursor + 1);
    else if (e.key === 'ArrowUp') move(this.cursor - ROW);
    else if (e.key === 'ArrowDown') move(this.cursor + ROW);
    else if (e.key === 'PageUp') move(this.cursor - page);
    else if (e.key === 'PageDown') move(this.cursor + page);
    else if (e.key === 'Home') move(this.cursor - (this.cursor % ROW));
    else if (e.key === 'End') move(this.cursor - (this.cursor % ROW) + ROW - 1);
    else if (e.key === 'Tab') {
      this.column = this.column === 'hex' ? 'ascii' : 'hex';
      this.nibble = 0;
      this._paintCursor();
    } else if (e.key.length === 1 && this.root.classList.contains('se-readonly')) {
      this._setStatus('The disk is write-protected (Disk menu > Write Protect).', true);
    } else if (this.column === 'hex' && /^[0-9a-f]$/i.test(e.key)) {
      const at = this._view().start + this.cursor;
      const d = parseInt(e.key, 16);
      this.work[at] = this.nibble ? (this.work[at] & 0xf0) | d : (this.work[at] & 0x0f) | (d << 4);
      this._paintByte(this.cursor);
      if (this.nibble) move(this.cursor + 1);
      else {
        this.nibble = 1;
        this._paintCursor();
      }
      this._renderButtons();
    } else if (this.column === 'ascii' && e.key.length === 1 && e.key.charCodeAt(0) >= 32 && e.key.charCodeAt(0) < 127) {
      this.work[this._view().start + this.cursor] = e.key.charCodeAt(0);
      this._paintByte(this.cursor);
      move(this.cursor + 1);
      this._renderButtons();
    } else handled = false;
    if (handled) e.preventDefault();
  }

  // --- writing --------------------------------------------------------------------

  _setStatus(text, isError = false) {
    this.status.textContent = text;
    this.status.classList.toggle('df-error', isError);
  }

  // Runs fn(machine, drive) as a change to the disk: refused on a write-protected
  // disk, after waiting for the FDC to be idle (as Disk Files does).
  async _write(fn) {
    if (this._busy) return false;
    this._busy = true;
    try {
      const machine = this.host.getMachine();
      const info = machine.diskInfo(this.drive);
      if (!info) throw new Error(`No disk in drive ${DRIVE_NAMES[this.drive]}.`);
      if (info.writeProtected) throw new Error('The disk is write-protected (Disk menu > Write Protect).');
      for (let i = 0; i < 40 && machine.isDiskBusy(); i++) await new Promise((r) => setTimeout(r, 50));
      if (machine.isDiskBusy()) throw new Error('The CPC is using the disk drive; try again in a moment.');
      const now = this.host.getMachine().diskInfo(this.drive);
      if (this.host.getMachine() !== machine || !now || now.id !== info.id) throw new Error('The disk was changed.');
      if (!fn(machine, this.drive)) throw new Error('That sector is no longer on the disk.');
      return true;
    } catch (e) {
      this._setStatus(e.message, true);
      return false;
    } finally {
      this._busy = false;
    }
  }

  async _writeSector() {
    if (!this._dirty()) return true;
    const s = this._sector();
    const work = this.work;
    const ok = await this._write((machine, drive) => machine.writeSector(drive, this.side, this.track, this.index, 0, work));
    if (ok) {
      const cursor = this.cursor;
      this.work = null;
      this.refresh(true);
      this.cursor = cursor;
      this._paintCursor(false);
      this._setStatus(`Wrote track ${this.track} sector &${hex2(s.R)}.`);
    }
    return ok;
  }

  _revert() {
    const cursor = this.cursor;
    this.work = null;
    this._setStatus('');
    this.refresh(true);
    this.cursor = cursor;
    this._paintCursor(false);
  }

  // Before leaving a sector with changes: write them, drop them, or stay.
  async _leave() {
    const choice = await this._ask(`Track ${this.track} sector &${hex2(this._sector().R)} has changes that aren't written to the disk.`,
      [['cancel', 'Cancel'], ['discard', 'Discard'], ['write', 'Write', true]]);
    if (choice === 'write') return this._writeSector();
    if (choice === 'discard') {
      this.work = this.orig.slice();
      return true;
    }
    return false;
  }

  async _editId() {
    const s = this._sector();
    if (!s) return;
    const field = (label, value) => {
      const input = el('input', { type: 'text', class: 'ed-prompt-input se-num', value: `&${hex2(value)}`, spellcheck: 'false', maxlength: '4' });
      return [input, el('label', { class: 'se-label' }, `${label} `, input)];
    };
    const [c, cl] = field('C', s.C);
    const [h, hl] = field('H', s.H);
    const [r, rl] = field('R', s.R);
    const [s1, s1l] = field('ST1', s.st1);
    const [s2, s2l] = field('ST2', s.st2);
    const id = await this._form([
      el('div', { class: 'ed-prompt-msg' }, `Sector ${this.index + 1} of track ${this.track}: its ID and the status bytes the FDC reports for it`),
      el('div', { class: 'se-idform' }, cl, hl, rl, s1l, s2l),
      el('div', { class: 'df-note' }, `N (${s.N}) sets the size and stays. ST1 &20 + ST2 &20 is a data CRC error, ST2 &40 deleted data.`),
    ], 'Change', c, () => {
      const v = [c, h, r, s1, s2].map((i) => parseHexByte(i.value));
      if (v.some(Number.isNaN)) throw new Error('Each value is a hex byte, e.g. &C1.');
      return { C: v[0], H: v[1], R: v[2], st1: v[3], st2: v[4] };
    });
    if (!id) return;
    if (this._dirty() && !await this._writeSector()) return;
    const ok = await this._write((machine, drive) => machine.setSectorId(drive, this.side, this.track, this.index, id));
    if (ok) {
      this.refresh(true);
      this._setStatus(`Sector ${this.index + 1} of track ${this.track} is now C${id.C} H${id.H} R&${hex2(id.R)}.`);
    }
  }

  // --- in-window dialogs ------------------------------------------------------

  // Buttons [value, label, primary]; resolves with the value clicked, or
  // null on Escape.
  _ask(message, choices) {
    return new Promise((resolve) => {
      const buttons = choices.map(([value, label, primary]) =>
        el('button', { type: 'button', class: `ed-btn${primary ? ' ed-primary' : ''}`, onclick: () => this._closeModal(value) }, label));
      const card = el('div', { class: 'ed-prompt-card' }, el('div', { class: 'ed-prompt-msg' }, message), el('div', { class: 'ed-prompt-actions' }, ...buttons));
      this._openModal(card, resolve);
      const primary = choices.findIndex((c) => c[2]);
      buttons[primary < 0 ? 0 : primary].focus();
    });
  }

  // Shows `body` with Cancel / okLabel; resolves with getResult()'s value,
  // or null when cancelled. getResult may throw to keep the form open.
  _form(body, okLabel, focusEl, getResult) {
    return new Promise((resolve) => {
      const error = el('div', { class: 'df-form-error' });
      const ok = el('button', { type: 'submit', class: 'ed-btn ed-primary' }, okLabel);
      const cancel = el('button', { type: 'button', class: 'ed-btn', onclick: () => this._closeModal(null) }, 'Cancel');
      const form = el('form', { class: 'ed-prompt-card' }, ...body, error, el('div', { class: 'ed-prompt-actions' }, cancel, ok));
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        try { this._closeModal(getResult()); } catch (err) { error.textContent = err.message; }
      });
      this._openModal(form, resolve);
      focusEl.focus();
      focusEl.select();
    });
  }

  _openModal(card, resolve) {
    if (this._modalResolve) this._modalResolve(null);
    this._modalResolve = resolve;
    this.modal.replaceChildren(card);
    this.modal.hidden = false;
  }

  _closeModal(value) {
    this.modal.hidden = true;
    this.modal.replaceChildren();
    const resolve = this._modalResolve;
    this._modalResolve = null;
    if (resolve) resolve(value);
    if (this.work) this.rows.focus();
  }
}
