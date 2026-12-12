// Tools > Disk Files: the files on the disk in drive A or B, with their
// AMSDOS header (type, load, exec, length); Import from the host (or drop
// files on the window), Export (header kept) / Export raw (header
// stripped) or drag files out of the window (see _dragOut), Rename and
// Delete; double-clicking a file's Type, Load or Exec
// edits its header in place, and its R/O and SYS chips toggle those
// directory attributes. The filesystem work is the emulator's
// (diskFiles, readDiskFile, ...: core/src/amsdosfs.c); this is the UI
// around it.
import { parseHeader, parseFilename, fileContent } from '../emu/emu.js';
import { cpcName } from '../shared/amsdosfs.js';
import { FloatingWindow, el, downloadBytes } from './floatingwindow.js';

const DRIVE_NAMES = ['A', 'B'];
// The Type cell's choices (AMSDOS header byte 18).
const HEADER_TYPES = [0, 1, 2, 3, 4, 6];
const TEXT_EXTS = new Set(['BAS', 'ASM', 'TXT', 'ASC', 'S', 'Z80']);

const hex4 = (n) => `&${n.toString(16).toUpperCase().padStart(4, '0')}`;
const fileName = (f) => `${f.name}${f.ext ? '.' + f.ext : ''}`;
const fileKey = (f) => `${f.user}:${fileName(f)}`;

// Dragging a file out of the page onto the desktop or a folder: the desktop
// app starts a real OS drag (desktop/main.js, cpc:drag-out); Chromium
// browsers have the non-standard DownloadURL drag type, one file per drag;
// Firefox and Safari have no way to do it, so their rows don't drag.
const CHROMIUM = !!navigator.userAgentData?.brands?.some((b) => b.brand === 'Chromium');

// "&4000", "#4000", "0x4000", "$4000" or "4000" (hex) -> number, or NaN.
export function parseHex(text) {
  const t = String(text).trim().replace(/^(&|#|\$|0x)/i, '');
  if (!/^[0-9a-f]{1,4}$/i.test(t)) return NaN;
  return parseInt(t, 16);
}

export function typeLabel(header) {
  if (!header) return 'ASCII';
  const kind = ['BASIC', 'Binary', 'Screen', 'ASCII'][(header.type >> 1) & 7] || `Type ${header.type}`;
  return header.type & 1 ? `${kind} (protected)` : kind;
}

function looksLikeText(bytes) {
  for (const b of bytes) if (b < 0x20 && b !== 9 && b !== 10 && b !== 13 && b !== 0x1a) return false;
  return bytes.every((b) => b < 0x80);
}

export class DiskFilesWindow extends FloatingWindow {
  // host: { getMachine(), releaseKeys(), getDiskName(drive) }
  constructor(host) {
    super(host, { title: 'Disk Files', storageKey: 'cpcemu.diskfiles', width: 640, height: 440, minWidth: 460, minHeight: 240 });
    this.drive = 0;
    this.files = [];
    this.selected = new Set();
    this._signature = null;
    this._busy = false;
    this._editing = false;
  }

  open(drive) {
    if (!this.root) this._build();
    if (drive === 0 || drive === 1) this._setDrive(drive);
    this._show();
    this.refresh(true);
  }

  _build() {
    const btn = (label, title, fn) => el('button', { type: 'button', class: 'ed-btn', title, onclick: fn }, label);
    this.driveSelect = el('select', { class: 'df-drive', title: 'Drive' },
      el('option', { value: '0' }, 'Drive A'), el('option', { value: '1' }, 'Drive B'));
    this.driveSelect.addEventListener('change', () => this._setDrive(Number(this.driveSelect.value)));
    this.fileInput = el('input', { type: 'file', multiple: '', hidden: '' });
    this.fileInput.addEventListener('change', () => {
      const files = [...this.fileInput.files];
      this.fileInput.value = '';
      this._importFiles(files);
    });
    this.importBtn = btn('Import…', 'Copy files from your computer onto the disk (or drop them on this window)', () => this.fileInput.click());
    this.exportBtn = btn('Export', `Download the selected files as stored on the disk, AMSDOS header included${this._dragBridge() || CHROMIUM ? ' (or drag them out of the window)' : ''}`, () => this._export(false));
    this.rawBtn = btn('Export raw', 'Download the selected files without their AMSDOS header (ASCII files end at the first &1A)', () => this._export(true));
    this.renameBtn = btn('Rename…', 'Rename the selected file', () => this._rename());
    this.deleteBtn = btn('Delete', 'Erase the selected files', () => this._delete());
    this.info = el('span', { class: 'pr-info' });
    const toolbar = el('div', { class: 'ed-toolbar' },
      this.driveSelect, el('span', { class: 'ed-sep' }),
      this.importBtn, this.exportBtn, this.rawBtn, this.renameBtn, this.deleteBtn,
      el('span', { class: 'ed-spacer' }), this.info);

    this.allBox = el('input', { type: 'checkbox', title: 'Select all' });
    this.allBox.addEventListener('change', () => {
      this.selected = new Set(this.allBox.checked ? this.files.map(fileKey) : []);
      this._renderSelection();
    });
    const th = (text, cls = '') => el('th', { class: cls }, text);
    this.tbody = el('tbody');
    this.table = el('table', { class: 'df-table' },
      el('thead', {}, el('tr', {},
        el('th', { class: 'df-check' }, this.allBox), th('User', 'df-num'), th('Name'), th('Type'),
        th('Load', 'df-num'), th('Exec', 'df-num'), th('Length', 'df-num'), th('Size', 'df-num'), th('Attr'))),
      this.tbody);
    this.message = el('div', { class: 'df-message', hidden: '' });
    this.scroll = el('div', { class: 'df-scroll' }, this.table, this.message);
    this.status = el('div', { class: 'df-status' });
    this.modal = el('div', { class: 'ed-prompt', hidden: '' });
    this._buildChrome([toolbar, this.scroll, this.status, this.modal, this.fileInput]);

    // Files dropped here go onto the disk, not through the page-wide drop
    // handler (which would insert a .dsk into a drive).
    // A drag out of the window (_dragOut) passes over it too: not an import.
    this.root.addEventListener('dragover', (e) => { if (this._draggingOut) return; e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect = 'copy'; this.root.classList.add('df-drop'); });
    this.root.addEventListener('dragleave', (e) => { if (!this.root.contains(e.relatedTarget)) this.root.classList.remove('df-drop'); });
    this.root.addEventListener('drop', (e) => {
      if (this._draggingOut) return;
      e.preventDefault();
      e.stopPropagation();
      this.root.classList.remove('df-drop');
      document.body.classList.remove('drop-target');
      this._importFiles([...e.dataTransfer.files]);
    });
    this.root.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !this.modal.hidden) this._closeModal(null);
      else if (e.key === 'Delete' && this.modal.hidden && e.target.tagName !== 'INPUT' && e.target.tagName !== 'SELECT') this._delete();
    });
  }

  _setDrive(drive) {
    this.drive = drive;
    this.driveSelect.value = String(drive);
    this.selected.clear();
    this._setStatus('');
    this.refresh(true);
  }

  // Called from the frame loop; rebuilds only when the disk changed (a new
  // disk, or a write by the CPC or by this window).
  refresh(force = false) {
    if (!this.isOpen || (this._editing && !force)) return;
    const info = this.host.getMachine().diskInfo(this.drive);
    let sig = info ? `${info.id}|${info.generation}|${info.writeProtected}` : 'empty';
    sig += `|${this.drive}|${this.host.getDiskName(this.drive) || ''}`;
    if (!force && sig === this._signature) return;
    this._signature = sig;
    this._render(info);
  }

  _render(info) {
    const letter = DRIVE_NAMES[this.drive];
    this.files = [];
    let error = null;
    let space = null;
    let format = null;
    if (!info) error = `No disk in drive ${letter}.`;
    else {
      try {
        const listing = this.host.getMachine().diskFiles(this.drive);
        format = listing.format;
        this.files = listing.files.sort((a, b) => a.user - b.user || fileName(a).localeCompare(fileName(b)));
        space = listing;
      } catch (e) {
        error = `Can't read the files on this disk: ${e.message}`;
      }
    }
    const keys = new Set(this.files.map(fileKey));
    this.selected = new Set([...this.selected].filter((k) => keys.has(k)));

    this._canWrite = !!(info && !error && !info.writeProtected); // before the rows: _row reads it
    this.tbody.replaceChildren(...this.files.map((f) => this._row(f)));
    this.table.hidden = !!error;
    this.message.hidden = !error && this.files.length > 0;
    this.message.textContent = error || 'This disk is empty. Import files, or drop them on this window.';

    const name = this.host.getDiskName(this.drive);
    const parts = [];
    if (name) parts.push(name);
    if (format) parts.push(format);
    if (space) parts.push(`${space.freeK}K free of ${space.totalK}K`);
    if (info && info.writeProtected) parts.push('write-protected');
    this.info.textContent = parts.join(' · ');
    this._renderSelection();
  }

  _row(f) {
    const box = el('input', { type: 'checkbox' });
    const key = fileKey(f);
    box.addEventListener('change', () => {
      if (box.checked) this.selected.add(key); else this.selected.delete(key);
      this._renderSelection();
    });
    const h = f.header;
    const td = (text, cls = '') => el('td', { class: cls }, text);
    // Type, Load and Exec: double-click to edit the header (not on an ASCII
    // file, which has none, or a disk that can't be written).
    const headerCell = (field, text, cls = '') => {
      const cell = td(text, cls);
      cell.dataset.field = field;
      if (!h) cell.title = 'No AMSDOS header to edit';
      else if (this._canWrite) {
        cell.classList.add('df-editable');
        cell.title = 'Double-click to edit';
      }
      return cell;
    };
    const row = el('tr', { 'data-key': key },
      el('td', { class: 'df-check' }, box), td(String(f.user), 'df-num'), td(fileName(f), 'df-name'), headerCell('type', typeLabel(h)),
      headerCell('load', h && h.type >> 1 !== 3 ? hex4(h.load) : '', 'df-num'), headerCell('exec', h && h.type >> 1 !== 3 ? hex4(h.exec) : '', 'df-num'),
      td(h ? hex4(h.length) : '', 'df-num'), td(`${f.blocks.length}K`, 'df-num'),
      el('td', { class: 'df-attrs' }, this._attrChip(f, 'readOnly'), this._attrChip(f, 'system')));
    row.title = h ? `${h.length} bytes` : `${f.size} bytes on disk`;
    row.addEventListener('click', (e) => {
      if (e.target === box || e.target.closest('.df-cell-input, .df-attr')) return;
      if (e.ctrlKey || e.metaKey) {
        if (this.selected.has(key)) this.selected.delete(key); else this.selected.add(key);
      } else this.selected = new Set([key]);
      this._renderSelection();
    });
    if (this._dragBridge() || CHROMIUM) {
      row.draggable = true;
      row.addEventListener('dragstart', (e) => this._dragOut(e, f, key));
      row.addEventListener('dragend', () => { this._draggingOut = false; });
    }
    row.addEventListener('dblclick', (e) => {
      if (e.target.closest('.df-cell-input, .df-attr')) return;
      const cell = e.target.closest('.df-editable');
      if (cell && !this._editing) { this._editCell(f, cell.dataset.field, cell); return; }
      this.selected = new Set([key]); this._renderSelection(); this._export(false);
    });
    return row;
  }

  // The R/O or SYS chip of the Attr cell: lit when set, a click toggles it
  // in the directory (disabled, and only shown when set, on a disk that
  // can't be written).
  _attrChip(f, attr) {
    const [label, what] = attr === 'readOnly'
      ? ['R/O', 'Read-only: AMSDOS refuses to erase or overwrite it']
      : ['SYS', 'System: hidden from CAT and DIR'];
    const chip = el('button', { type: 'button', class: `df-attr${f[attr] ? ' df-on' : ''}`, 'data-attr': attr,
      title: this._canWrite ? `${what} (click to ${f[attr] ? 'clear' : 'set'})` : what }, label);
    chip.disabled = !this._canWrite;
    chip.addEventListener('click', async () => {
      const next = { readOnly: f.readOnly, system: f.system, [attr]: !f[attr] };
      const ok = await this._write((machine, drive) => machine.setDiskFileAttributes(drive, fileName(f), { user: f.user, ...next }));
      if (!ok) return;
      const name = fileName(f);
      this._setStatus(attr === 'readOnly'
        ? (next.readOnly ? `${name} is now read-only.` : `${name} is no longer read-only.`)
        : (next.system ? `${name} is now a system file (hidden from CAT).` : `${name} is no longer a system file.`));
    });
    return chip;
  }

  // Replaces a Type/Load/Exec cell with a select or hex input; Enter, a
  // change of type or leaving the cell writes the header, Escape cancels.
  _editCell(f, field, cell) {
    const h = f.header;
    const original = [...cell.childNodes];
    let editor;
    if (field === 'type') {
      const types = HEADER_TYPES.includes(h.type) ? HEADER_TYPES : [...HEADER_TYPES, h.type];
      editor = el('select', { class: 'df-cell-input' }, ...types.map((t) => el('option', { value: String(t) }, typeLabel({ type: t }))));
      editor.value = String(h.type);
    } else {
      editor = el('input', { type: 'text', class: 'df-cell-input df-hex', value: hex4(h[field]), spellcheck: 'false', maxlength: '6' });
    }
    let done = false;
    const finish = () => {
      done = true;
      this._editing = false;
      cell.replaceChildren(...original);
    };
    // An invalid address keeps the editor open on Enter, cancels on blur.
    const commit = async (leaving = false) => {
      if (done) return;
      const value = field === 'type' ? Number(editor.value) : parseHex(editor.value);
      if (Number.isNaN(value)) {
        this._setStatus('Load and exec are hex addresses, e.g. &4000.', true);
        if (leaving) finish();
        return;
      }
      finish();
      if (value === h[field]) return;
      const next = { type: h.type, load: h.load, exec: h.exec, [field]: value };
      const ok = await this._write((machine, drive) => machine.setDiskFileHeader(drive, fileName(f), { user: f.user, ...next }));
      if (ok) this._setStatus(`Set ${fileName(f)}'s ${field} to ${field === 'type' ? typeLabel({ type: value }) : hex4(value)}.`);
    };
    editor.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); commit(); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(); this._setStatus(''); }
    });
    editor.addEventListener('change', () => { if (field === 'type') commit(); });
    editor.addEventListener('blur', () => commit(true));
    this._editing = true;
    cell.replaceChildren(editor);
    editor.focus();
    if (editor.select) editor.select();
  }

  _renderSelection() {
    for (const row of this.tbody.children) {
      const on = this.selected.has(row.dataset.key);
      row.classList.toggle('df-selected', on);
      row.querySelector('input').checked = on;
    }
    const n = this.selected.size;
    this.allBox.checked = n > 0 && n === this.files.length;
    this.allBox.indeterminate = n > 0 && n < this.files.length;
    this.exportBtn.disabled = this.rawBtn.disabled = n === 0;
    this.importBtn.disabled = !this._canWrite;
    this.renameBtn.disabled = !this._canWrite || n !== 1;
    this.deleteBtn.disabled = !this._canWrite || n === 0;
  }

  _selectedFiles() {
    return this.files.filter((f) => this.selected.has(fileKey(f)));
  }

  _setStatus(text, isError = false) {
    this.status.textContent = text;
    this.status.classList.toggle('df-error', isError);
  }

  // Runs fn(machine, drive) as a change to the disk: refused on a write-protected
  // disk, after waiting for the FDC to be idle, then marked dirty (the " *"
  // in the Disk menu, Remember Disks).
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
      const result = fn(machine, this.drive);
      return result === undefined ? true : result;
    } catch (e) {
      this._setStatus(e.message, true);
      return false;
    } finally {
      this._busy = false;
      this.refresh(true);
    }
  }

  // --- Import ---------------------------------------------------------------

  async _importFiles(files) {
    if (!files.length) return;
    if (!this._canWrite) {
      this._setStatus(this.host.getMachine().hasDisk(this.drive) ? 'The disk is write-protected (Disk menu > Write Protect).' : `No disk in drive ${DRIVE_NAMES[this.drive]}.`, true);
      return;
    }
    const done = [];
    for (const file of files) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const plan = await this._importForm(file.name, bytes, files.length > 1 ? `${done.length + 1} of ${files.length}: ` : '');
      if (!plan) continue;
      const { name, ext } = parseFilename(plan.name, '');
      const target = `${name}${ext ? '.' + ext : ''}`;
      let replace = false;
      if (this.files.some((f) => f.user === 0 && fileName(f) === target)) {
        replace = await this._confirm(`${target} is already on the disk. Replace it?`, 'Replace');
        if (!replace) continue;
      }
      const ok = await this._write((machine, drive) => {
        if (plan.mode === 'raw') machine.writeRawDiskFile(drive, target, bytes, { replace });
        else machine.writeDiskFile(drive, target, bytes, { type: plan.mode === 'basic' ? 0 : 2, load: plan.load, exec: plan.exec, replace });
      });
      if (ok) done.push(target);
      else return;
    }
    if (done.length) {
      this.selected = new Set(done.map((n) => `0:${n}`));
      this._renderSelection();
      this._setStatus(`Imported ${done.join(', ')}.`);
    }
  }

  // Asks how to write a host file: as-is when it already has an AMSDOS
  // header, otherwise as Binary (load/exec), tokenized BASIC or ASCII.
  _importForm(hostName, bytes, prefix) {
    const header = parseHeader(bytes);
    const nameInput = el('input', { type: 'text', class: 'ed-prompt-input', value: cpcName(hostName), spellcheck: 'false', maxlength: '12' });
    const body = [el('div', { class: 'ed-prompt-msg' }, `${prefix}Import ${hostName} (${bytes.length} bytes) as:`), nameInput];
    let getMode = () => 'raw';
    let loadInput = null;
    let execInput = null;
    if (header) {
      const where = header.type >> 1 === 3 ? '' : `, load ${hex4(header.load)}, exec ${hex4(header.exec)}`;
      body.push(el('div', { class: 'df-note' }, `It has an AMSDOS header (${typeLabel(header)}${where}, ${header.length} bytes): it is copied as it is.`));
    } else {
      const ext = hostName.includes('.') ? hostName.slice(hostName.lastIndexOf('.') + 1).toUpperCase() : '';
      // Over 64K only ASCII fits: a header's length and LOAD stop at 64K.
      const big = bytes.length > 0x10000;
      const initial = big || (TEXT_EXTS.has(ext) && looksLikeText(bytes)) ? 'raw' : 'binary';
      const radio = (value, label, title) => {
        const r = el('input', { type: 'radio', name: 'df-mode', value });
        if (value === initial) r.checked = true;
        if (big && value !== 'raw') {
          r.disabled = true;
          title = 'Over 64K: only an ASCII file can be this big';
        }
        r.addEventListener('change', sync);
        return el('label', { class: 'df-radio', title }, r, ` ${label}`);
      };
      loadInput = el('input', { type: 'text', class: 'ed-prompt-input df-hex', value: '&4000', spellcheck: 'false', maxlength: '6' });
      execInput = el('input', { type: 'text', class: 'ed-prompt-input df-hex', value: '&4000', spellcheck: 'false', maxlength: '6' });
      const addr = el('div', { class: 'df-addr' }, el('label', {}, 'Load ', loadInput), el('label', {}, 'Exec ', execInput));
      const radios = el('div', { class: 'df-modes' },
        radio('binary', 'Binary', 'Adds a binary AMSDOS header: LOAD"NAME",addr or RUN"NAME"'),
        radio('basic', 'Tokenized BASIC', 'Adds a BASIC header (load &0170): for a tokenized program without its header'),
        radio('raw', 'ASCII (no header)', 'Written as it is: a text listing, source or data file'));
      getMode = () => radios.querySelector('input:checked').value;
      function sync() {
        const mode = getMode();
        addr.hidden = mode !== 'binary';
      }
      body.push(radios, addr);
      sync();
    }
    return this._modal(body, 'Import', nameInput, () => {
      parseFilename(nameInput.value, ''); // throws with a readable message
      const mode = getMode();
      const plan = { name: nameInput.value.trim(), mode, load: 0, exec: 0 };
      if (mode === 'binary') {
        plan.load = parseHex(loadInput.value);
        plan.exec = parseHex(execInput.value);
        if (Number.isNaN(plan.load) || Number.isNaN(plan.exec)) throw new Error('Load and exec are hex addresses, e.g. &4000.');
        if (bytes.length > 0x10000 - plan.load) throw new Error(`${bytes.length} bytes don't fit in memory from ${hex4(plan.load)}.`);
      } else if (mode === 'basic') {
        plan.load = 0x0170;
      }
      return plan;
    });
  }

  // --- Export, rename, delete --------------------------------------------------

  _export(raw) {
    const machine = this.host.getMachine();
    const files = this._selectedFiles();
    if (!machine.hasDisk(this.drive) || !files.length) return;
    try {
      for (const f of files) downloadBytes(fileName(f), this._fileBytes(machine, f, raw), undefined, this.root.ownerDocument);
      this._setStatus(`Exported ${files.map(fileName).join(', ')}${raw ? ' without header' : ''}.`);
    } catch (e) {
      this._setStatus(e.message, true);
    }
  }

  _fileBytes(machine, f, raw = false) {
    const bytes = machine.readDiskFile(this.drive, fileName(f), { user: f.user });
    return raw ? fileContent(bytes) : bytes;
  }

  // The desktop app's drag-out, from the window the rows are in (a popped-out
  // window has its own preload, and the OS drag must start from it).
  _dragBridge() {
    const bridge = this.root?.ownerDocument.defaultView?.cpcDesktop || window.cpcDesktop;
    return bridge?.startDrag ? bridge : null;
  }

  // A row dragged out of the window exports the file as Export does (header
  // kept). Dragging a selected row takes the whole selection in the desktop
  // app; a browser drag carries one file, the one under the pointer.
  _dragOut(e, f, key) {
    if (e.target.closest?.('input, select, .df-cell-input, .df-attr')) { e.preventDefault(); return; }
    const machine = this.host.getMachine();
    if (!machine.hasDisk(this.drive)) { e.preventDefault(); return; }
    if (!this.selected.has(key)) { this.selected = new Set([key]); this._renderSelection(); }
    try {
      const bridge = this._dragBridge();
      if (bridge) {
        e.preventDefault();
        const files = this._selectedFiles();
        bridge.startDrag(files.map((g) => ({ name: fileName(g), bytes: this._fileBytes(machine, g) })));
        this._setStatus(`Dragging ${files.map(fileName).join(', ')}.`);
        return;
      }
      const view = this.root.ownerDocument.defaultView || window;
      const url = view.URL.createObjectURL(new view.Blob([this._fileBytes(machine, f)], { type: 'application/octet-stream' }));
      e.dataTransfer.setData('DownloadURL', `application/octet-stream:${fileName(f)}:${url}`);
      e.dataTransfer.effectAllowed = 'copy';
      this._draggingOut = true;
      // The drop target fetches the URL after dragend; give it time.
      e.currentTarget.addEventListener('dragend', () => setTimeout(() => view.URL.revokeObjectURL(url), 60000), { once: true });
      this._setStatus(this.selected.size > 1 ? `Dragging ${fileName(f)} (one file per drag in a browser; Export takes them all).` : `Dragging ${fileName(f)}.`);
    } catch (err) {
      e.preventDefault();
      this._setStatus(err.message, true);
    }
  }

  async _rename() {
    const [f] = this._selectedFiles();
    if (!f || !this._canWrite) return;
    const input = el('input', { type: 'text', class: 'ed-prompt-input', value: fileName(f), spellcheck: 'false', maxlength: '12' });
    const to = await this._modal([el('div', { class: 'ed-prompt-msg' }, `Rename ${fileName(f)} to:`), input], 'Rename', input, () => {
      parseFilename(input.value, '');
      return input.value.trim();
    });
    if (!to) return;
    const ok = await this._write((machine, drive) => machine.renameDiskFile(drive, fileName(f), to, { user: f.user }));
    if (ok) {
      const { name, ext } = parseFilename(to, '');
      this.selected = new Set([`${f.user}:${name}${ext ? '.' + ext : ''}`]);
      this._renderSelection();
      this._setStatus(`Renamed ${fileName(f)} to ${name}${ext ? '.' + ext : ''}.`);
    }
  }

  async _delete() {
    const files = this._selectedFiles();
    if (!files.length || !this._canWrite) return;
    const what = files.length === 1 ? fileName(files[0]) : `these ${files.length} files`;
    if (!await this._confirm(`Erase ${what} from the disk?`, 'Delete')) return;
    const ok = await this._write((machine, drive) => { for (const f of files) machine.deleteDiskFile(drive, fileName(f), { user: f.user }); });
    if (ok) this._setStatus(`Deleted ${files.map(fileName).join(', ')}.`);
  }

  // --- in-window dialogs ------------------------------------------------------

  _confirm(message, okLabel) {
    return this._modal([el('div', { class: 'ed-prompt-msg' }, message)], okLabel, null, () => true).then(Boolean);
  }

  // Shows `body` with Cancel / okLabel; resolves with getResult()'s value,
  // or null when cancelled. getResult may throw to keep the dialog open
  // with the error shown.
  _modal(body, okLabel, focusEl, getResult) {
    return new Promise((resolve) => {
      const error = el('div', { class: 'df-form-error' });
      const ok = el('button', { type: 'submit', class: 'ed-btn ed-primary' }, okLabel);
      const cancel = el('button', { type: 'button', class: 'ed-btn' }, 'Cancel');
      const form = el('form', { class: 'ed-prompt-card' }, ...body, error, el('div', { class: 'ed-prompt-actions' }, cancel, ok));
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        try { this._closeModal(getResult()); } catch (err) { error.textContent = err.message; }
      });
      cancel.addEventListener('click', () => this._closeModal(null));
      this._modalResolve = resolve;
      this.modal.replaceChildren(form);
      this.modal.hidden = false;
      (focusEl || ok).focus();
      if (focusEl) focusEl.select();
    });
  }

  _closeModal(value) {
    this.modal.hidden = true;
    this.modal.replaceChildren();
    const resolve = this._modalResolve;
    this._modalResolve = null;
    if (resolve) resolve(value);
  }
}
