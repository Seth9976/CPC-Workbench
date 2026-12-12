// BASIC editor window (Code > BASIC Editor): the shared EditorWindow plus
// Commit / Commit & Run (types the listing into the real BASIC ROM, see
// Machine.startKeyFeed), Get from CPC (detokenizes the program in memory)
// and Save to disk (writes the tokenized program as NAME.BAS). Lines can be
// hidden from LIST (the eye gutter, F8): Commit puts them inside the length
// of the line before them, so RUN still runs them. The End field sets where
// the program ends for SAVE (BASIC's pointers), so code or data after it is
// saved in the same .BAS; a .BAS that carries such bytes keeps them.
import {
  checkListing, hideLines, basicPointerBase, HIMEM_OFFSET, parseHexAddress, programLength,
} from '../basic/basictext.js';
import { parseFilename, parseHeader, detokenize, basicTokens } from '../emu/emu.js';
import { EditorWindow, wordsRegex, el } from './editorwindow.js';

const SAMPLE = `10 ' Welcome to the BASIC editor.
20 ' F9 types this listing into the CPC, Ctrl+F9 also runs it.
30 MODE 1:BORDER 0:INK 0,0:INK 1,24:INK 2,20:INK 3,6
40 FOR y=1 TO 23
50 PEN 1+(y MOD 3):LOCATE 2+y/2,y:PRINT "Hello from the BASIC editor!"
60 NEXT
70 PEN 1:LOCATE 1,25
`;

const PROGRAM_START = 0x0170;

// The gutter (before the error markers) that flags lines LIST doesn't show;
// a click there hides or shows the line.
const NOTE_GUTTER = 'ed-note-gutter';
const MARKS_DELAY = 200; // ms after the last edit
const hex4 = (v) => `&${v.toString(16).toUpperCase().padStart(4, '0')}`;

function toBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function fromBase64(text) {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}
const HIDDEN_ICON = '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M1 8s2.5-5 7-5 7 5 7 5-2.5 5-7 5-7-5-7-5z" fill="none" stroke="currentColor" stroke-width="1.5"/><circle cx="8" cy="8" r="2" fill="currentColor"/><path d="M2 14L14 2" stroke="currentColor" stroke-width="1.5"/></svg>';

function defineBasicMode(CM) {
  const end = '(?![A-Za-z0-9.])';
  const tokens = basicTokens();
  const keywords = Object.values(tokens.keywords).flatMap((k) => k.split(' ')).filter((k) => /^[A-Z]/.test(k) && k !== 'REM');
  const keyword = wordsRegex(keywords, end);
  const fn = wordsRegex(Object.values(tokens.functions), end);
  CM.defineSimpleMode('cpcbasic', {
    start: [
      { regex: /\s*\d+/, sol: true, token: 'def' },
      { regex: /rem(?!ain).*/i, token: 'comment' },
      { regex: /'.*/, token: 'comment' },
      { regex: /"[^"]*"?/, token: 'string' },
      { regex: /\|[A-Za-z][A-Za-z0-9.]*/, token: 'atom' },
      { regex: /&x[01]+|&h?[0-9a-f]+|(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/i, token: 'number' },
      { regex: fn, token: 'builtin' },
      { regex: keyword, token: 'keyword' },
      { regex: /[A-Za-z][A-Za-z0-9.]*[$%!]?/, token: 'variable' },
      { regex: /[-+*/^\\=<>]+/, token: 'operator' },
    ],
    meta: { lineComment: "'" },
  });
}

// A file from the host may be a plain listing or a tokenized .BAS, with or
// without its 128-byte AMSDOS header (as copied off a disk image).
function looksTokenized(b) {
  if (b.length < 7) return false;
  const len = b[0] | (b[1] << 8);
  return len >= 5 && len <= b.length && b[len - 1] === 0 && b.some((x) => x >= 0x80 || x < 0x09);
}

export class BasicEditor extends EditorWindow {
  constructor(host) {
    super(host, {
      title: 'BASIC Editor',
      storageKey: 'cpcemu.basic',
      mode: 'cpcbasic',
      defineMode: defineBasicMode,
      sampleName: 'hello.bas',
      sample: SAMPLE,
      accept: '.bas,.asc,.txt',
      defaultExt: 'bas',
      indentUnit: 2,
      leadGutters: [NOTE_GUTTER],
      readyHint: 'F9 types the listing into the CPC, Ctrl+F9 also runs it; F8 hides a line from LIST.',
      toolbar: (btn, sep) => [
        btn('Commit', 'Type this listing into the CPC\'s BASIC, replacing its program (F9)', () => this.commit(false), 'ed-primary'),
        btn('Commit & Run', 'Commit, then RUN (Ctrl+F9)', () => this.commit(true), 'ed-primary'),
        sep(),
        btn('Get from CPC', 'Open the program in the CPC\'s memory in a new tab', () => this.getFromCpc()),
        sep(),
        btn('Hide line', 'Hide the line at the cursor (or the selected lines) from LIST, or show it again; RUN still runs it (F8, or click the eye column)', () => this.toggleHidden()),
        sep(),
        this._endField(),
        sep(),
        btn('Save to disk…', 'Commit and save the tokenized program as a .BAS file on the disk in drive A', () => this.saveToDisk()),
      ],
      onKey: (e, ctrl) => {
        if (e.key === 'F8') {
          this.toggleHidden();
          return true;
        }
        if (e.key !== 'F9') return false;
        this.commit(ctrl);
        return true;
      },
    });
    this._busy = false;
  }

  decodeFile(bytes, name) {
    this._fileNotes = [];
    this._fileExtra = null;
    let body = bytes;
    let start = PROGRAM_START;
    const header = parseHeader(bytes);
    if (header) {
      body = bytes.subarray(128, 128 + header.length);
      start = header.load || PROGRAM_START;
      if (header.type !== 0 && header.type !== 1) throw new Error('this is an AMSDOS binary file, not a BASIC program');
      if (header.type === 1) throw new Error('this BASIC program is protected (saved with ,P)');
    }
    if (looksTokenized(body)) {
      const text = detokenize(body, start, this._fileNotes);
      const own = programLength(body);
      if (own && body.length > own) {
        this._fileExtra = { name, from: PROGRAM_START + own, bytes: Uint8Array.from(body.subarray(own)) };
      }
      return text;
    }
    let text = new TextDecoder('latin1').decode(body);
    text = text.replace(/\x1a[\s\S]*$/, '').replace(/\r\n?/g, '\n');
    if (/[\x00-\x08\x0e-\x1f]/.test(text)) throw new Error(`${name} doesn't look like a BASIC listing`);
    return text;
  }

  onFileOpened() {
    const tab = this.activeTab;
    const x = this._fileExtra;
    tab.extra = x ? { from: x.from, bytes: x.bytes } : null;
    tab.end = x ? x.from + x.bytes.length : null;
    this._showEnd();
    const out = this.applyNotes(tab, this._fileNotes || []);
    if (x) {
      out.unshift({ text: `${x.name} carries ${x.bytes.length} bytes after its program (${hex4(x.from)}-${hex4(tab.end - 1)}): kept, put back at Commit and saved with it (End ${hex4(tab.end)}).`, kind: 'info' });
    }
    return out;
  }

  // --- end of program -----------------------------------------------------

  _endField() {
    this.endInput = el('input', {
      type: 'text', class: 'ed-end', placeholder: 'auto', maxlength: '6', spellcheck: 'false',
      'aria-label': 'End of program (hex)',
    });
    this.endInput.addEventListener('change', () => this.setEnd(this.endInput.value));
    return el('label', {
      class: 'ed-check',
      title: 'End of the program, in hex: Commit sets BASIC\'s end-of-program pointers there (as LOAD would), so the code or data between the program and it is saved with it, by Save to disk and by BASIC\'s own SAVE, and variables go after it. Empty: the program\'s own end.',
    }, 'End &', this.endInput);
  }

  _showEnd() {
    const tab = this.activeTab;
    if (this.endInput && tab) this.endInput.value = tab.end ? tab.end.toString(16).toUpperCase().padStart(4, '0') : '';
  }

  // Sets the active tab's end from the End field's text (empty: none).
  setEnd(text) {
    const tab = this.activeTab;
    if (!tab) return;
    const lines = [];
    if (String(text).trim() === '') {
      if (tab.extra) lines.push({ text: `End cleared: the ${tab.extra.bytes.length} bytes kept after the program were dropped.`, kind: 'info' });
      else lines.push({ text: 'End cleared: Save to disk writes the program alone.', kind: 'info' });
      tab.end = null;
      tab.extra = null;
    } else {
      const end = parseHexAddress(text);
      if (end === null || end <= PROGRAM_START + 2 || end > 0xc000) {
        this.setOutput([{ text: `End: "${String(text).trim()}" isn't an address between &0173 and &C000 (hex, like 8817 or &8817).`, kind: 'error' }]);
        this._showEnd();
        return;
      }
      tab.end = end;
      if (tab.extra && tab.extra.from + tab.extra.bytes.length > end) {
        const keep = Math.max(0, end - tab.extra.from);
        lines.push({ text: `${tab.extra.bytes.length - keep} kept bytes past ${hex4(end - 1)} were dropped.`, kind: 'info' });
        tab.extra = keep ? { from: tab.extra.from, bytes: tab.extra.bytes.slice(0, keep) } : null;
      }
      lines.unshift({ text: `End ${hex4(end)}: Commit sets BASIC's end-of-program pointers there; Save to disk writes &0170-${hex4(end - 1)}.`, kind: 'info' });
    }
    this._showEnd();
    this._persistTabs();
    this.setOutput(lines);
  }

  // After a Commit typed the program (ending at progEnd, its 00 00
  // included): puts back what was between it and the tab's end (before,
  // copied from &0170 into before: NEW zeroes everything up to HIMEM), then
  // the kept bytes over it, and moves BASIC's pointers to the end. Returns
  // output lines; the first error stops it.
  _applyEnd(machine, tab, progEnd, before) {
    if (!tab.end) return [];
    const word = (a) => machine.readBase(a) | (machine.readBase(a + 1) << 8);
    const base = basicPointerBase(machine.model.id);
    if (tab.end < progEnd) {
      return [{ text: `End ${hex4(tab.end)} not applied: the program itself ends at ${hex4(progEnd)}. Raise End or clear it.`, kind: 'error' }];
    }
    const himem = word(base + HIMEM_OFFSET);
    if (word(base) === progEnd && tab.end > himem + 1) {
      return [{ text: `End ${hex4(tab.end)} not applied: it is above HIMEM (${hex4(himem)}), where BASIC can't keep a program.`, kind: 'error' }];
    }
    const out = [];
    if (before && before.length > progEnd - PROGRAM_START) {
      machine.writeBaseBytes(progEnd, before.subarray(progEnd - PROGRAM_START, tab.end - PROGRAM_START));
    }
    const x = tab.extra;
    if (x) {
      const from = Math.max(x.from, progEnd);
      const to = Math.min(tab.end, x.from + x.bytes.length);
      if (to > from) machine.writeBaseBytes(from, x.bytes.subarray(from - x.from, to - x.from));
      if (progEnd > x.from) {
        out.push({ text: `The program now ends at ${hex4(progEnd)}, past where the kept bytes start (${hex4(x.from)}): their first ${progEnd - x.from} bytes were left out.`, kind: 'warn' });
      }
    }
    if (word(base) !== progEnd) {
      out.push({ text: `BASIC's pointers weren't found where this ROM should keep them (${hex4(base)}): End not set on the CPC. Save to disk still writes up to it.`, kind: 'warn' });
      return out;
    }
    for (let i = 0; i < 4; i++) machine.writeBaseBytes(base + 2 * i, [tab.end & 0xff, tab.end >> 8]);
    out.unshift({ text: `Program ends at ${hex4(progEnd)}; BASIC now ends it at ${hex4(tab.end)}, so SAVE keeps the ${tab.end - progEnd} bytes after it${x ? ' (the kept bytes are back)' : ''}.`, kind: 'ok' });
    return out;
  }

  // --- hidden lines -----------------------------------------------------

  // Per tab: hidden (Set of BASIC line numbers to hide from LIST) and notes
  // (Map line number -> the detokenizer's other findings, like stray bytes).
  _tabHidden(tab) {
    if (!tab.hidden) tab.hidden = new Set();
    if (!tab.notes) tab.notes = new Map();
    return tab.hidden;
  }

  tabState(tab) {
    const out = {};
    if (tab.hidden && tab.hidden.size) out.hidden = [...tab.hidden].sort((a, b) => a - b);
    if (tab.notes && tab.notes.size) out.notes = [...tab.notes];
    if (tab.end) out.end = tab.end;
    if (tab.extra) out.extra = { from: tab.extra.from, bytes: toBase64(tab.extra.bytes) };
    return out;
  }

  restoreTabState(tab, saved) {
    tab.hidden = new Set(Array.isArray(saved.hidden) ? saved.hidden.filter(Number.isInteger) : []);
    tab.notes = new Map(Array.isArray(saved.notes) ? saved.notes.filter((n) => Array.isArray(n) && Array.isArray(n[1])) : []);
    tab.end = Number.isInteger(saved.end) && saved.end > PROGRAM_START && saved.end <= 0xc000 ? saved.end : null;
    tab.extra = null;
    if (tab.end && saved.extra && Number.isInteger(saved.extra.from) && typeof saved.extra.bytes === 'string') {
      try {
        tab.extra = { from: saved.extra.from, bytes: fromBase64(saved.extra.bytes) };
      } catch {
        tab.extra = null;
      }
    }
  }

  // Takes the detokenizer's notes ({ index, text, hidden? }) for the listing
  // just put in the tab (replacing what it had): hidden lines go into
  // tab.hidden, the rest into tab.notes, both by line number, and shown in
  // the gutter. Without CodeMirror, returns them
  // as output lines instead.
  applyNotes(tab, notes) {
    const hidden = this._tabHidden(tab);
    hidden.clear();
    tab.notes.clear();
    const listing = this.tabText(tab).split('\n');
    for (const n of notes) {
      if (n.hidden !== undefined) {
        hidden.add(n.hidden);
        continue;
      }
      const m = /^\s*(\d+)/.exec(listing[n.index] || '');
      if (m) tab.notes.set(Number(m[1]), [...(tab.notes.get(Number(m[1])) || []), n.text]);
    }
    this._persistTabs();
    this.refreshMarks();
    if (this.cm) return [];
    return notes.map((n) => ({ text: `Line ${n.index + 1}: ${n.text}`, kind: 'warn', line: n.index + 1 }));
  }

  // The BASIC line numbers of the editor lines at the cursor or selection.
  _selectedNumbers() {
    const lines = [];
    if (this.cm) {
      for (const r of this.cm.listSelections()) {
        const a = Math.min(r.anchor.line, r.head.line);
        const b = Math.max(r.anchor.line, r.head.line);
        const end = r.from().line !== r.to().line && r.to().ch === 0 ? b - 1 : b;
        for (let n = a; n <= end; n++) lines.push(this.cm.getLine(n));
      }
    } else if (this.textarea) {
      const v = this.textarea.value;
      const a = v.lastIndexOf('\n', this.textarea.selectionStart - 1) + 1;
      let b = v.indexOf('\n', Math.max(this.textarea.selectionEnd - 1, a));
      if (b < 0) b = v.length;
      lines.push(...v.slice(a, b).split('\n'));
    }
    return lines.map((l) => /^\s*(\d+)/.exec(l)).filter(Boolean).map((m) => Number(m[1]));
  }

  // Hides the given lines (default: the cursor's or the selection's) from
  // LIST, or shows them again when they all are hidden already.
  toggleHidden(nums = this._selectedNumbers()) {
    const tab = this.activeTab;
    if (!tab) return;
    if (!nums.length) {
      this.setOutput([{ text: 'Put the cursor on a numbered line to hide it from LIST.', kind: 'info' }]);
      return;
    }
    const hidden = this._tabHidden(tab);
    const show = nums.every((n) => hidden.has(n));
    for (const n of nums) {
      if (show) hidden.delete(n);
      else hidden.add(n);
    }
    this._persistTabs();
    this.refreshMarks();
    const list = nums.join(', ');
    const lines = [{ text: show
      ? `Line${nums.length > 1 ? 's' : ''} ${list} will show in LIST again (on the next Commit).`
      : `Line${nums.length > 1 ? 's' : ''} ${list} will be hidden from LIST on the next Commit; RUN still runs ${nums.length > 1 ? 'them' : 'it'}.`, kind: 'info' }];
    if (!this.cm && hidden.size) lines.push({ text: `Hidden lines: ${[...hidden].sort((a, b) => a - b).join(', ')}.`, kind: 'info' });
    this.setOutput(lines);
  }

  _onEdited() {
    super._onEdited();
    clearTimeout(this._marksTimer);
    this._marksTimer = setTimeout(() => this.refreshMarks(), MARKS_DELAY);
  }

  switchTab(i) {
    super.switchTab(i);
    this._showEnd();
    if (this.cm && !this._gutterWatching) {
      this._gutterWatching = true;
      this.cm.on('gutterClick', (cm, line, gutter) => {
        if (gutter !== NOTE_GUTTER) return;
        const m = /^\s*(\d+)/.exec(cm.getLine(line));
        if (m) this.toggleHidden([Number(m[1])]);
      });
    }
    clearTimeout(this._marksTimer);
    this.refreshMarks();
  }

  // Redraws the eye column from the tab's hidden set and notes: an amber
  // crossed-out eye on hidden lines (dimmed text), the notes' icon where
  // there are notes, a faint eye on the other numbered lines (shown on
  // hover, to click).
  refreshMarks() {
    const tab = this.activeTab;
    if (!this.cm || !tab || tab.doc !== this.cm.getDoc()) return;
    const hidden = this._tabHidden(tab);
    const cm = this.cm;
    const nums = [];
    cm.eachLine((h) => {
      const m = /^\s*(\d+)\s*\S/.exec(h.text);
      nums.push(m ? Number(m[1]) : null);
    });
    // The line each hidden one goes inside: the visible line before it, by number.
    const sorted = [...new Set(nums.filter((n) => n !== null))].sort((a, b) => a - b);
    const hostOf = new Map();
    let host = null;
    for (const n of sorted) {
      if (hidden.has(n)) hostOf.set(n, host);
      else host = n;
    }
    cm.operation(() => {
      cm.clearGutter(NOTE_GUTTER);
      nums.forEach((num, i) => {
        cm.removeLineClass(i, 'text', 'ed-hidden-line');
        if (num === null) return;
        const notes = tab.notes.get(num) || [];
        const isHidden = hidden.has(num);
        const tips = [];
        if (isHidden) {
          const h = hostOf.get(num);
          tips.push(h === null
            ? `Line ${num} can't be hidden: it's the first line, and a hidden line goes inside the line before it.`
            : `Line ${num} is hidden inside line ${h}: LIST skips it, RUN runs it.`);
        }
        tips.push(...notes);
        tips.push(isHidden ? 'Click to show it in LIST again.' : `Click to hide line ${num} from LIST.`);
        const cls = isHidden ? 'ed-note-marker ed-hidden' : notes.length ? 'ed-note-marker' : 'ed-note-marker ed-eye-off';
        const marker = el('div', { class: cls, title: tips.join('\n') });
        marker.innerHTML = HIDDEN_ICON;
        cm.setGutterMarker(i, NOTE_GUTTER, marker);
        if (isHidden) cm.addLineClass(i, 'text', 'ed-hidden-line');
      });
    });
  }

  // Saving a tab as a text file keeps only the listing.
  async saveTabToFile() {
    const saved = await super.saveTabToFile();
    const tab = this.activeTab;
    if (saved && tab && tab.hidden && tab.hidden.size) {
      this.setOutput([{ text: 'Saved as a text listing, which can\'t hold hidden lines (they are kept in this tab). Save to disk writes a .BAS that keeps them hidden.', kind: 'info' }]);
    }
    return saved;
  }

  // What a Commit puts in the CPC besides the text (Save to disk's
  // "already committed" check compares it).
  _stateKey(tab) {
    const x = tab.extra;
    return `${[...this._tabHidden(tab)].sort((a, b) => a - b).join(',')}|${tab.end || ''}|${x ? `${x.from}+${x.bytes.length}` : ''}`;
  }

  _machineReady() {
    const machine = this.host.getMachine();
    if (!machine || !this.host.isRomsReady()) {
      this.setOutput([{ text: 'Load the ROMs first (Machine > System ROMs): the CPC\'s own BASIC does the work.', kind: 'error' }]);
      return null;
    }
    return machine;
  }

  // Types the listing into BASIC. Resolves true once BASIC has taken it all.
  async commit(run) {
    if (this._busy) return false;
    const machine = this._machineReady();
    if (!machine) return false;
    const tab = this.activeTab;
    const text = this.source();
    const check = checkListing(text, [...this._tabHidden(tab)]);
    this.clearErrorMarks();
    if (check.errors.length) {
      this.showErrors(check.errors, 'nothing was sent to the CPC.');
      return false;
    }
    if (!check.lines.length) {
      this.setOutput([{ text: 'Nothing to commit: the listing has no numbered lines.', kind: 'warn' }]);
      return false;
    }
    const warnings = this.issueLines(check.warnings, 'warn', 'warning: ');

    this._busy = true;
    // NEW clears memory up to HIMEM: keep what lies before the End.
    const before = tab.end ? machine.readBaseBytes(PROGRAM_START, tab.end - PROGRAM_START) : null;
    const feedText = `NEW\r${check.feedText}`;
    const lineStarts = [];
    for (let i = 0; i < feedText.length; i++) if (feedText[i] === '\r') lineStarts.push(i);
    const total = check.lines.length;
    const bar = document.createElement('div');
    const progressRow = (done, waiting) => {
      const lines = [{ text: waiting ? 'Waiting for BASIC\'s Ready prompt… (is a program still running?)' : `Typing line ${done} of ${total}…`, kind: 'info',
        action: { label: 'Cancel', fn: () => { this._cancelled = true; } } }];
      this.setOutput(lines);
      const p = document.createElement('div');
      p.className = 'ed-progress';
      bar.style.width = `${Math.round((100 * done) / total)}%`;
      p.appendChild(bar);
      this.output.appendChild(p);
    };
    this._cancelled = false;
    this.host.setPaused(false);
    machine.startKeyFeed(feedText, { quiet: true });
    this.host.setTurbo(true);
    progressRow(0, false);

    const outcome = await new Promise((resolve) => {
      let lastPos = -1;
      let stalledSince = performance.now();
      const tick = () => {
        if (this.host.getMachine() !== machine) return resolve('machine');
        if (this._cancelled) return resolve('cancelled');
        const st = machine.getKeyFeedState();
        if (!st) return resolve('cancelled');
        if (st.done) return resolve('done');
        if (st.pos !== lastPos) { lastPos = st.pos; stalledSince = performance.now(); }
        const typed = Math.max(0, lineStarts.filter((i) => i < st.pos).length - 1);
        progressRow(typed, st.pos === 0 && performance.now() - stalledSince > 1500);
        setTimeout(tick, 100);
      };
      tick();
    });
    this.host.setTurbo(false);
    this._busy = false;

    if (outcome !== 'done') {
      if (outcome === 'cancelled') machine.cancelKeyFeed();
      this.setOutput([{ text: outcome === 'machine' ? 'Stopped: the machine was switched or reset.' : 'Cancelled. The CPC\'s program may be partly entered.', kind: 'warn' }]);
      return false;
    }
    const program = machine.readBasicProgram();
    const lines = [{ text: `Committed ${total} line${total === 1 ? '' : 's'} (${program.bytes.length} bytes) to the CPC's memory.`, kind: 'ok' }];
    tab.hidden = new Set(check.hidden); // forget lines that are gone
    this._persistTabs();
    if (check.hidden.length) {
      const hide = hideLines(program.bytes, check.hidden);
      for (const p of hide.patches) machine.writeBaseBytes(program.start + p.offset, [p.length & 0xff, p.length >> 8]);
      for (const e of hide.errors) lines.push({ text: `Not hidden: ${e}.`, kind: 'warn' });
      if (hide.count) lines.push({ text: `Hid ${hide.count} line${hide.count === 1 ? '' : 's'} from LIST (${check.hidden.join(', ')}); RUN runs ${hide.count === 1 ? 'it' : 'them'}.`, kind: 'ok' });
    }
    const endLines = this._applyEnd(machine, tab, program.start + program.bytes.length, before);
    lines.push(...endLines);
    if (endLines.some((l) => l.kind === 'error')) {
      this.setOutput([...lines, ...warnings]);
      return false;
    }
    tab.committed = { text, hidden: this._stateKey(tab), machine };
    if (run) {
      machine.startKeyFeed('RUN\r');
      lines.push({ text: 'Running. Click the CPC screen to give it the keyboard.', kind: 'ok' });
      const active = this.root.ownerDocument.activeElement;
      if (active && active.blur) active.blur();
    }
    this.setOutput([...lines, ...warnings]);
    return true;
  }

  getFromCpc() {
    const machine = this._machineReady();
    if (!machine) return;
    const { bytes, start } = machine.readBasicProgram();
    if (bytes.length <= 2) {
      this.setOutput([{ text: 'There is no BASIC program in the CPC\'s memory.', kind: 'info' }]);
      return;
    }
    let text;
    const notes = [];
    try {
      text = detokenize(bytes, start, notes);
    } catch (e) {
      this.setOutput([{ text: `Couldn't read the program: ${e.message}`, kind: 'error' }]);
      return;
    }
    const count = text.split('\n').length;
    this.newTab('cpc.bas', `${text}\n`);
    const tab = this.activeTab;
    // A program end past its own (a long .BAS loaded, or End set): keep
    // what lies between, as opening the file would.
    const progEnd = start + bytes.length;
    const base = basicPointerBase(machine.model.id);
    const pEnd = machine.readBase(base) | (machine.readBase(base + 1) << 8);
    tab.end = null;
    tab.extra = null;
    if (pEnd > progEnd && pEnd <= 0xc000) {
      tab.end = pEnd;
      tab.extra = { from: progEnd, bytes: Uint8Array.from(machine.readBaseBytes(progEnd, pEnd - progEnd)) };
    }
    this._showEnd();
    const out = this.applyNotes(tab, notes);
    if (tab.end) out.unshift({ text: `BASIC ends this program at ${hex4(pEnd)}: the ${pEnd - progEnd} bytes after it (${hex4(progEnd)}-${hex4(pEnd - 1)}) are kept with the tab (End).`, kind: 'info' });
    tab.committed = { text: this.source(), hidden: this._stateKey(tab), machine };
    this.setOutput([{ text: `Read ${count} line${count === 1 ? '' : 's'} (${bytes.length} bytes) from the CPC's memory.`, kind: 'ok' }, ...out]);
  }

  async saveToDisk() {
    const machine = this._machineReady();
    if (!machine) return;
    if (!machine.hasDisk(0)) {
      this.setOutput([{ text: 'No disk in drive A. Insert one or create a blank disk from the Disk menu first.', kind: 'error' }]);
      return;
    }
    const check = checkListing(this.source(), [...this._tabHidden(this.activeTab)]);
    if (check.errors.length) {
      this.clearErrorMarks();
      this.showErrors(check.errors, 'nothing was saved.');
      return;
    }
    const name = await this.prompt('Save this program to disk as:', this.suggestedCpcName('BAS'));
    if (!name) return;
    try {
      parseFilename(name, 'BAS');
    } catch (e) {
      this.setOutput([{ text: e.message, kind: 'error' }]);
      return;
    }
    const tab = this.activeTab;
    const upToDate = tab.committed && tab.committed.machine === machine && tab.committed.text === this.source() &&
      tab.committed.hidden === this._stateKey(tab);
    if (!upToDate && !(await this.commit(false))) return;
    const program = machine.readBasicProgram();
    const start = program.start;
    const bytes = tab.end ? Uint8Array.from(machine.readBaseBytes(start, tab.end - start)) : program.bytes;
    await this.waitForDiskIdle(machine);
    try {
      const res = machine.saveFileToDisk(name, bytes, { type: 0, load: start, exec: 0 });
      const base = res.name.replace(/\.BAS$/, '');
      this.setOutput([
        { text: `Saved ${res.name} to disk (${bytes.length} bytes)${res.backedUp ? '; the old copy was kept as .BAK' : ''}.`, kind: 'ok' },
        { text: `On the CPC: RUN"${base}" or LOAD"${base}". Use Disk > Save Disk to write the updated .dsk.`, kind: 'info' },
      ]);
    } catch (e) {
      this.setOutput([{ text: `Not saved: ${e.message}`, kind: 'error' }]);
    }
  }
}
