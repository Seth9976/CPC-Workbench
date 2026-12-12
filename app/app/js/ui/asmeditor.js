// Built-in assembler window (Code > Assembler): the shared EditorWindow
// (tabs, files, drag/resize) plus Assemble / Save binary to disk actions
// driving the core's assembler (core/src/asm.c), Load / Save source to
// disk (the text as a headerless ASCII NAME.ASM), a NOPs column: how
// long each line's instructions take, from a quiet assembly after edits,
// and Binary files…: host files attached for INCBIN (js/ui/asmfiles.js
// finds INCBIN's files on the disks first, then among these).
import { assemble, flattenSegments, rangeOf, asmWords, parseFilename, fileContent } from '../emu/emu.js';
import { EditorWindow, wordsRegex, hex, storage, el } from './editorwindow.js';
import { pickFromList } from './pickdialog.js';
import { assembleWithFiles, includeLines } from './asmfiles.js';
import { listAsmFiles, storeAsmFile, forgetAsmFile } from '../io/asmfilestore.js';

const SAMPLE = `; Welcome to the built-in assembler.
; F9 assembles into memory; then CALL &4000 from BASIC.
; The final RET returns to BASIC.

txt_output    equ &BB5A
scr_set_mode  equ &BC0E

        org &4000
        ent start

start   ld a,1
        call scr_set_mode
        ld hl,message
.loop   ld a,(hl)
        or a
        ret z
        call txt_output
        inc hl
        jr .loop

message db "Hello from the assembler!",13,10,0
`;

function defineZ80Mode(CM) {
  const words = asmWords(); // the core's assembler's
  const keyword = wordsRegex(words.mnemonics);
  const directive = wordsRegex([...words.directives, 'DEFM', 'DEFS']);
  const register = wordsRegex(words.registers);
  const condition = wordsRegex(words.conditions);
  CM.defineSimpleMode('z80', {
    start: [
      { regex: /;.*/, token: 'comment' },
      { regex: /\*.*/, sol: true, token: 'comment' },
      // A column-0 word that isn't followed by a keyword-looking operand is a label.
      { regex: new RegExp(`${keyword.source}(?=\\s|$)`, 'i'), sol: true, token: 'keyword' },
      { regex: new RegExp(`${directive.source}(?=\\s|$)`, 'i'), sol: true, token: 'builtin' },
      { regex: /[A-Za-z_.@][A-Za-z0-9_.@?]*:?/, sol: true, token: 'def' },
      { regex: /[A-Za-z_.@][A-Za-z0-9_.@?]*:/, token: 'def' },
      { regex: /af'/i, token: 'variable-2' },
      { regex: /"[^"]*"?/, token: 'string' },
      { regex: /'[^']*'?/, token: 'string' },
      { regex: /(?:[&#][0-9a-f]+|\$[0-9a-f]+|%[01]+|0x[0-9a-f]+|[0-9][0-9a-f]*h|[01]+b|[0-9]+)(?![A-Za-z0-9_])/i, token: 'number' },
      { regex: keyword, token: 'keyword' },
      { regex: directive, token: 'builtin' },
      { regex: register, token: 'variable-2' },
      { regex: condition, token: 'atom' },
      { regex: /\$/, token: 'atom' },
      { regex: /[-+*/%&|^~<>=!]+/, token: 'operator' },
      { regex: /[A-Za-z_.@][A-Za-z0-9_.@?]*/, token: 'variable' },
    ],
    meta: { lineComment: ';' },
  });
}

const NOPS_GUTTER = 'ed-nops-gutter';
const NOPS_KEY = 'cpcemu.asm.nops';
const NOPS_DELAY = 300; // ms after the last edit

export class AsmEditor extends EditorWindow {
  constructor(host) {
    super(host, {
      title: 'Assembler',
      storageKey: 'cpcemu.asm',
      mode: 'z80',
      defineMode: defineZ80Mode,
      sampleName: 'hello.asm',
      sample: SAMPLE,
      accept: '.asm,.s,.z80,.a80,.inc,.txt',
      defaultExt: 'asm',
      readyHint: 'F9 assembles into memory.',
      gutters: storage.get(NOPS_KEY) === false ? [] : [NOPS_GUTTER],
      toolbar: (btn, sep) => [
        btn('Assemble', 'Assemble into memory (F9)', () => this.assembleIntoMemory(), 'ed-primary'),
        sep(),
        btn('Save binary to disk\u2026', 'Assemble and write a binary file to the disk in drive A', () => this.saveBinaryToDisk()),
        btn('Load source from disk\u2026', 'Open a text file from the disk in drive A or B in a new tab', () => this.loadSourceFromDisk()),
        btn('Save source to disk\u2026', 'Write this source as an ASCII file (NAME.ASM) to the disk in drive A', () => this.saveSourceToDisk()),
        btn('Binary files\u2026', 'Files from your computer for INCBIN "NAME" (it looks on the disks in drives A and B first)', () => this.manageBinaryFiles()),
        sep(),
        this._nopsToggle(),
        this.nopsSum = el('span', { class: 'ed-nops-sum', title: 'How long the selected lines take, in NOPs (microseconds)' }),
      ],
      onKey: (e, ctrl) => {
        if (e.key !== 'F9' || ctrl) return false;
        this.assembleIntoMemory();
        return true;
      },
    });
    this.timings = new Map(); // line (1-based) -> { nops, alt }, the active tab's
    this._nopsTimer = null;
    this._incFiles = null; // INCBIN's files from the last assembly, for the NOPs column
  }

  // --- NOPs column --------------------------------------------------------

  _nopsToggle() {
    const box = el('input', { type: 'checkbox' });
    box.checked = storage.get(NOPS_KEY) !== false;
    box.addEventListener('change', () => {
      storage.set(NOPS_KEY, box.checked);
      if (!this.cm) return;
      this.cm.setOption('gutters', ['ed-error-gutter', 'CodeMirror-linenumbers', ...(box.checked ? [NOPS_GUTTER] : [])]);
      if (box.checked) this._refreshNops();
      this._showSelectionNops();
    });
    return el('label', { class: 'ed-check', title: 'Show how long each instruction takes on a CPC, in NOPs (microseconds); a/b: b when a condition fails or a block instruction ends' }, box, 'NOPs');
  }

  get _nopsShown() {
    return !!this.cm && this.cm.getOption('gutters').includes(NOPS_GUTTER);
  }

  _onEdited() {
    super._onEdited();
    clearTimeout(this._nopsTimer);
    if (this._nopsShown) this._nopsTimer = setTimeout(() => this._refreshNops(), NOPS_DELAY);
  }

  switchTab(i) {
    super.switchTab(i);
    if (this.cm && !this._nopsWatching) {
      this._nopsWatching = true;
      this.cm.on('cursorActivity', () => this._showSelectionNops());
    }
    clearTimeout(this._nopsTimer);
    this._refreshNops();
  }

  _refreshNops() {
    if (!this._nopsShown) return;
    try {
      this._showNops(assemble(this.source(), this._incFiles));
    } catch (e) {
      console.error('NOPs column', e);
    }
  }

  // Lines that didn't assemble keep no figure; the rest are timed even
  // when other lines have errors.
  _showNops(result) {
    this.timings = new Map(result.timings.map((t) => [t.line, t]));
    if (!this.cm) return;
    const cm = this.cm;
    cm.operation(() => {
      cm.clearGutter(NOPS_GUTTER);
      for (const { line, nops, alt } of result.timings) {
        if (line < 1 || line > cm.lineCount()) continue;
        const text = alt === nops ? String(nops) : `${nops}/${alt}`;
        const title = alt === nops
          ? `${nops} NOP${nops === 1 ? '' : 's'}`
          : `${nops} NOPs, or ${alt} when the condition fails / the block instruction ends`;
        cm.setGutterMarker(line - 1, NOPS_GUTTER, el('div', { class: 'ed-nops', title }, text));
      }
    });
    this._showSelectionNops();
  }

  // The selected lines' total, when the selection spans more than one line.
  _showSelectionNops() {
    if (!this.nopsSum) return;
    let text = '';
    if (this._nopsShown && this.cm.somethingSelected()) {
      let nops = 0, alt = 0, lines = 0;
      for (const r of this.cm.listSelections()) {
        const [a, b] = r.anchor.line < r.head.line || (r.anchor.line === r.head.line && r.anchor.ch <= r.head.ch) ? [r.anchor, r.head] : [r.head, r.anchor];
        const last = b.ch === 0 && b.line > a.line ? b.line - 1 : b.line;
        for (let n = a.line; n <= last; n++) {
          lines++;
          const t = this.timings.get(n + 1);
          if (t) { nops += t.nops; alt += t.alt; }
        }
      }
      if (lines > 1) text = `Selection: ${alt === nops ? nops : `${alt}\u2013${nops}`} NOPs`;
    }
    this.nopsSum.textContent = text;
  }

  // The result, with .included (output lines for INCBIN's files); null
  // after showing why there is nothing to write.
  async _assemble() {
    const run = await assembleWithFiles(this.source(), this.host.getMachine());
    const { result } = run;
    this._incFiles = run.files;
    clearTimeout(this._nopsTimer);
    if (this._nopsShown) this._showNops(result);
    this.clearErrorMarks();
    const included = includeLines(run);
    if (!result.ok) {
      this.showErrors(result.errors, 'nothing was written to memory.');
      if (included.length) this.output.append(...included.map((l) => el('div', { class: `ed-out ed-out-${l.kind}` }, l.text)));
      return null;
    }
    if (!result.segments.length) {
      this.setOutput([{ text: 'Nothing to assemble: the source produced no bytes.', kind: 'warn' }]);
      return null;
    }
    result.included = included;
    return result;
  }

  async assembleIntoMemory() {
    const machine = this.host.getMachine();
    const result = await this._assemble();
    if (!result || !machine) return;
    for (const s of result.segments) machine.writeMemoryBytes(s.addr, s.bytes);
    if (this.host.onAssembled) this.host.onAssembled(result.symbols); // labels for the debugger
    const total = result.segments.reduce((n, s) => n + s.bytes.length, 0);
    const ranges = result.segments.map((s) => `${hex(s.addr)}-${hex(s.addr + s.bytes.length - 1)}`).join(', ');
    const lines = [{ text: `Assembled ${total} byte${total === 1 ? '' : 's'} into memory: ${ranges}. Entry ${hex(result.entry)}.`, kind: 'ok' }];
    const saved = result.saves.length ? await this._writeSaves(machine, result) : [];
    this.setOutput([...lines, ...saved, ...result.included, ...this.issueLines(result.warnings, 'warn', 'warning: ')]);
  }

  // WRITE "name" / SAVE "name",start,length: each file onto the disk in
  // drive A (binary, AMSDOS header; the old copy kept as .BAK), as Save
  // binary to disk does. Output lines.
  async _writeSaves(machine, result) {
    const what = result.saves.map((s) => s.name).join(', ');
    if (!machine.hasDisk(0)) return [{ text: `Not saved (${what}): no disk in drive A. Insert one or create a blank disk from the Disk menu.`, kind: 'warn' }];
    if (machine.isDiskWriteProtected(0)) return [{ text: `Not saved (${what}): the disk in drive A is write-protected (Disk > Drive A > Write Protect).`, kind: 'warn' }];
    await this.waitForDiskIdle(machine);
    const out = [];
    const whole = flattenSegments(result.segments);
    for (const s of result.saves) {
      const start = s.length === null ? whole.start : s.start;
      const bytes = s.length === null ? whole.bytes : rangeOf(result.segments, s.start, s.length);
      const end = start + bytes.length;
      const exec = result.entry !== null && result.entry >= start && result.entry < end ? result.entry : start;
      try {
        parseFilename(s.name);
        const res = machine.saveFileToDisk(s.name, bytes, { load: start, exec });
        out.push({ text: `Saved ${res.name} to drive A: ${bytes.length} byte${bytes.length === 1 ? '' : 's'} at ${hex(start)}, entry ${hex(exec)}${res.backedUp ? ' (old copy kept as .BAK)' : ''}.`, kind: 'ok', line: s.line });
      } catch (e) {
        out.push({ text: `Line ${s.line}: ${s.name} not saved: ${e.message}`, kind: 'error', line: s.line });
      }
    }
    if (out.some((l) => l.kind === 'ok')) out.push({ text: 'Use Disk > Save Disk to write the updated .dsk.', kind: 'info' });
    return out;
  }

  async saveBinaryToDisk() {
    const machine = this.host.getMachine();
    const result = await this._assemble();
    if (!result || !machine) return;
    if (!machine.hasDisk(0)) {
      this.setOutput([{ text: 'No disk in drive A. Insert one or create a blank disk from the Disk menu first.', kind: 'error' }]);
      return;
    }
    const { start, bytes } = flattenSegments(result.segments);
    const name = await this.prompt(`Save ${bytes.length} bytes (${hex(start)}-${hex(start + bytes.length - 1)}) to disk as:`, this.suggestedCpcName('BIN'));
    if (!name) return;
    try {
      parseFilename(name);
    } catch (e) {
      this.setOutput([{ text: e.message, kind: 'error' }]);
      return;
    }
    await this.waitForDiskIdle(machine);
    try {
      const res = machine.saveFileToDisk(name, bytes, { load: start, exec: result.entry });
      const base = res.name.replace(/\.BIN$/, '');
      this.setOutput([
        { text: `Saved ${res.name} to disk: ${bytes.length} bytes at ${hex(start)}, entry ${hex(result.entry)}${res.backedUp ? ' (old copy kept as .BAK)' : ''}.`, kind: 'ok' },
        { text: `On the CPC: RUN"${base}" or LOAD"${base}". Use Disk > Save Disk to write the updated .dsk.`, kind: 'info' },
        ...result.included,
        ...this.issueLines(result.warnings, 'warn', 'warning: '),
      ]);
    } catch (e) {
      this.setOutput([{ text: `Not saved: ${e.message}`, kind: 'error' }]);
    }
  }

  // A text file from a disk (headerless, or with an ASCII-type header) in a
  // new tab: header stripped or cut at the first &1A, latin1, CRLF to LF.
  async loadSourceFromDisk() {
    const machine = this.host.getMachine();
    if (!machine) return;
    const drives = [0, 1].filter((d) => machine.hasDisk(d));
    if (!drives.length) {
      this.setOutput([{ text: 'No disk in drive A. Insert one from the Disk menu first.', kind: 'error' }]);
      return;
    }
    const choices = [];
    try {
      for (const drive of drives) {
        const files = machine.diskFiles(drive).files
          .filter((f) => !f.header || ((f.header.type >> 1) & 7) === 3)
          .map((f) => ({ drive, user: f.user, name: f.ext ? `${f.name}.${f.ext}` : f.name }))
          .sort((a, b) => a.name.localeCompare(b.name) || a.user - b.user);
        choices.push(...files);
      }
    } catch (e) {
      this.setOutput([{ text: `Couldn't read the disk: ${e.message}`, kind: 'error' }]);
      return;
    }
    if (!choices.length) {
      this.setOutput([{ text: `No text files on the disk${drives.length > 1 ? 's' : ''}.`, kind: 'info' }]);
      return;
    }
    const labels = choices.map((c) => `${drives.length > 1 ? `${'AB'[c.drive]}: ` : ''}${c.name}${c.user ? ` [user ${c.user}]` : ''}`);
    const i = await pickFromList('Load source from disk', labels, this.root.ownerDocument);
    if (i === null) return;
    const c = choices[i];
    let text;
    try {
      const bytes = machine.readDiskFile(c.drive, c.name, { user: c.user });
      if (!bytes) throw new Error('the file is gone');
      text = new TextDecoder('latin1').decode(fileContent(bytes)).replace(/\r\n?/g, '\n');
    } catch (e) {
      this.setOutput([{ text: `Couldn't read ${c.name}: ${e.message}`, kind: 'error' }]);
      return;
    }
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) {
      this.setOutput([{ text: `${c.name} doesn't look like a text file; nothing was opened.`, kind: 'error' }]);
      return;
    }
    this.openText(c.name, text);
    const lines = text.replace(/\n$/, '').split('\n').length;
    this.setOutput([{ text: `Opened ${c.name} from drive ${'AB'[c.drive]} (${lines} line${lines === 1 ? '' : 's'}).`, kind: 'info' }]);
  }

  // The source as a CPC text file: CRLF line ends, one byte per character
  // (latin1, as files are read back), no AMSDOS header; the core pads the
  // last record with &1A.
  async saveSourceToDisk() {
    const machine = this.host.getMachine();
    if (!machine) return;
    if (!machine.hasDisk(0)) {
      this.setOutput([{ text: 'No disk in drive A. Insert one or create a blank disk from the Disk menu first.', kind: 'error' }]);
      return;
    }
    const text = this.source().replace(/\r\n?/g, '\n');
    if (!text.trim()) {
      this.setOutput([{ text: 'Nothing to save: the source is empty.', kind: 'warn' }]);
      return;
    }
    const wide = text.split('\n').findIndex((l) => /[^\x00-\xff]/.test(l));
    if (wide >= 0) {
      this.clearErrorMarks();
      this.showErrors([{ line: wide + 1, message: 'a character the CPC can\'t store (only codes up to 255)' }], 'nothing was saved.');
      return;
    }
    const crlf = text.replace(/\n/g, '\r\n');
    const bytes = Uint8Array.from(crlf, (c) => c.charCodeAt(0));
    const name = await this.prompt(`Save the source (${bytes.length} bytes) to disk as:`, this.suggestedCpcName('ASM'));
    if (!name) return;
    try {
      parseFilename(name, 'ASM');
    } catch (e) {
      this.setOutput([{ text: e.message, kind: 'error' }]);
      return;
    }
    if (machine.isDiskWriteProtected(0)) {
      this.setOutput([{ text: 'Not saved: the disk in drive A is write-protected (Disk > Drive A > Write Protect).', kind: 'error' }]);
      return;
    }
    await this.waitForDiskIdle(machine);
    try {
      const res = machine.writeRawDiskFile(0, name, bytes, { defaultExt: 'ASM' });
      this.setOutput([
        { text: `Saved ${res.name} to disk (${bytes.length} bytes)${res.backedUp ? '; the old copy was kept as .BAK' : ''}.`, kind: 'ok' },
        { text: 'Use Disk > Save Disk to write the updated .dsk.', kind: 'info' },
      ]);
    } catch (e) {
      this.setOutput([{ text: `Not saved: ${e.message}`, kind: 'error' }]);
    }
  }

  // --- Binary files… (INCBIN's attached files) ----------------------------

  // A dialog listing the attached files: Add… (or drop files on it),
  // Insert (an INCBIN line at the cursor), Remove.
  async manageBinaryFiles() {
    const doc = this.root.ownerDocument;
    const list = el('div', { class: 'pick-list asm-files-list' });
    const note = el('p', {}, 'INCBIN "NAME" looks for NAME on the disks in drives A and B, then here. Files stay in this browser. An AMSDOS header is skipped.');
    const input = el('input', { type: 'file', multiple: '', hidden: '' });
    const render = async () => {
      const files = await listAsmFiles();
      if (!files.length) {
        list.replaceChildren(el('p', { class: 'asm-files-empty' }, 'No files attached yet.'));
        return;
      }
      list.replaceChildren(...files.map((f) => el('div', { class: 'asm-files-row' },
        el('span', { class: 'asm-files-name', title: f.name }, f.name),
        el('span', { class: 'asm-files-size' }, `${f.bytes.length} bytes`),
        el('button', { type: 'button', title: `Put incbin "${f.name}" at the cursor`, onclick: () => { dialog.close(); this._insertIncbin(f.name); } }, 'Insert'),
        el('button', { type: 'button', title: 'Forget this file', onclick: async () => { await forgetAsmFile(f.name); render(); } }, 'Remove'))));
    };
    const add = async (fileList) => {
      for (const file of fileList) await storeAsmFile(file.name, new Uint8Array(await file.arrayBuffer()));
      render();
    };
    input.addEventListener('change', () => { add([...input.files]); input.value = ''; });
    const dialog = el('dialog', { class: 'pick-dialog asm-files-dialog' },
      el('h2', {}, 'Binary files for INCBIN'),
      note, list, input,
      el('div', { class: 'pick-actions' },
        el('button', { type: 'button', onclick: () => input.click() }, 'Add\u2026'),
        el('button', { type: 'button', class: 'pick-primary', onclick: () => dialog.close() }, 'Close')));
    dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });
    dialog.addEventListener('dragover', (e) => { e.preventDefault(); e.stopPropagation(); });
    dialog.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation(); // not the page's drop (a disk or snapshot)
      if (e.dataTransfer?.files?.length) add([...e.dataTransfer.files]);
    });
    dialog.addEventListener('close', () => { dialog.remove(); this.focusEditor(); });
    doc.body.append(dialog);
    await render();
    dialog.showModal();
  }

  _insertIncbin(name) {
    if (!this.cm) return;
    const cur = this.cm.getCursor();
    const line = this.cm.getLine(cur.line);
    const text = `        incbin "${name}"`;
    if (line.trim()) this.cm.replaceRange(`\n${text}`, { line: cur.line, ch: line.length });
    else this.cm.replaceRange(text, { line: cur.line, ch: 0 }, { line: cur.line, ch: line.length });
  }
}
