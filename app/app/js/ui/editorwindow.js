// Shared floating editor window used by the Assembler and the BASIC editor:
// a FloatingWindow (floatingwindow.js) with Notepad-style tabs (persisted in
// localStorage), host file open/save, an output panel with clickable
// line references, error gutter markers and a small in-window prompt.
// CodeMirror 5 is loaded from cdnjs on first open; if that fails the editor
// falls back to a plain textarea. Its scrollbars are the simplescrollbars
// addon's drawn ones: with overlay scrollbars (Firefox, macOS...) CodeMirror's
// native ones stop taking the mouse a second after each update, so the
// horizontal one was hard to find.
//
// Subclasses pass a config (see constructor) and add their own actions.

import { FloatingWindow, storage, el } from './floatingwindow.js';
import { saveFileAs } from '../io/filesave.js';

export { storage, el };

const CM_BASE = 'https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.16/';
const CM_SCRIPTS = [
  'codemirror.min.js',
  'addon/mode/simple.min.js',
  'addon/selection/active-line.min.js',
  'addon/edit/matchbrackets.min.js',
  'addon/dialog/dialog.min.js',
  'addon/search/searchcursor.min.js',
  'addon/search/search.min.js',
  'addon/search/jump-to-line.min.js',
  'addon/scroll/simplescrollbars.min.js',
];
const CM_STYLES = ['codemirror.min.css', 'addon/dialog/dialog.min.css', 'addon/scroll/simplescrollbars.min.css'];

export const hex = (n, w = 4) => '&' + n.toString(16).toUpperCase().padStart(w, '0');

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error(`failed to load ${src}`));
    document.head.appendChild(s);
  });
}

let codeMirrorPromise = null;
function loadCodeMirror() {
  if (!codeMirrorPromise) {
    codeMirrorPromise = (async () => {
      for (const f of CM_STYLES) {
        const l = document.createElement('link');
        l.rel = 'stylesheet';
        l.href = CM_BASE + f;
        document.head.appendChild(l);
      }
      await loadScript(CM_BASE + CM_SCRIPTS[0]);
      for (const f of CM_SCRIPTS.slice(1)) await loadScript(CM_BASE + f);
      return window.CodeMirror;
    })().catch((err) => {
      console.warn('CodeMirror unavailable, using plain editor', err);
      return null;
    });
  }
  return codeMirrorPromise;
}

// Case-insensitive whole-word alternation for CodeMirror simple modes.
export function wordsRegex(words, suffix = "(?![A-Za-z0-9_.@?'])") {
  const sorted = [...new Set(words)].sort((a, b) => b.length - a.length)
    .map((w) => w.replace(/[.*+?^${}()|[\]\\']/g, '\\$&'));
  return new RegExp(`(?:${sorted.join('|')})${suffix}`, 'i');
}

export class EditorWindow extends FloatingWindow {
  // host: { getMachine(), isRomsReady(), setPaused(bool), releaseKeys() }
  // config: {
  //   title, storageKey (tabs/geometry prefix), mode, defineMode(CM),
  //   sampleName, sample, accept (file input), defaultExt, readyHint,
  //   toolbar(btn, sep) -> elements after New/Open/Save,
  //   gutters (extra CodeMirror gutters, after the line numbers),
  //   leadGutters (extra gutters before the error markers),
  //   onKey(event, ctrl) -> true if handled,
  // }
  constructor(host, config) {
    super(host, { title: config.title, storageKey: config.storageKey });
    this.config = config;
    this.cm = null;
    this.textarea = null;
    this.tabs = [];
    this.active = -1;
    this.errorLines = [];
    this.built = false;
    this._saveTimer = null;
  }

  // --- window -------------------------------------------------------------

  async open() {
    if (!this.built) await this._build();
    this._show();
    if (this.cm) this.cm.refresh();
    this.focusEditor();
  }

  _onResized() {
    if (this.cm) this.cm.refresh();
  }

  // Dragging a scrollbar thumb. The simplescrollbars addon follows the drag
  // with mousemove on the main page's document, which never sees the moves
  // in a popped-out window; pointer capture works in either, and taking
  // pointerdown suppresses the addon's mousedown. Clicks on the track
  // (paging) stay the addon's.
  _wireScrollThumbs() {
    const cm = this.cm;
    cm.getWrapperElement().addEventListener('pointerdown', (e) => {
      const thumb = e.target;
      const bar = thumb.parentElement;
      const horiz = bar && bar.classList.contains('CodeMirror-simplescroll-horizontal');
      if (e.button !== 0 || (!horiz && !(bar && bar.classList.contains('CodeMirror-simplescroll-vertical')))) return;
      e.preventDefault();
      thumb.setPointerCapture(e.pointerId);
      const info = cm.getScrollInfo();
      const start = horiz ? e.clientX : e.clientY;
      const from = horiz ? info.left : info.top;
      const ratio = horiz ? info.width / bar.clientWidth : info.height / bar.clientHeight;
      const move = (ev) => {
        const pos = from + ((horiz ? ev.clientX : ev.clientY) - start) * ratio;
        if (horiz) cm.scrollTo(pos, null);
        else cm.scrollTo(null, pos);
      };
      const end = () => {
        thumb.removeEventListener('pointermove', move);
        thumb.removeEventListener('pointerup', end);
        thumb.removeEventListener('pointercancel', end);
      };
      thumb.addEventListener('pointermove', move);
      thumb.addEventListener('pointerup', end);
      thumb.addEventListener('pointercancel', end);
    }, true);
  }

  async _build() {
    this.built = true;
    const c = this.config;
    this.fileInput = el('input', { type: 'file', accept: c.accept, hidden: '' });
    this.fileInput.addEventListener('change', () => this._onFileChosen());

    this.tabBar = el('div', { class: 'ed-tabs' });

    const btn = (label, title, fn, cls = '') => el('button', { type: 'button', class: `ed-btn ${cls}`, title, onclick: fn }, label);
    const sep = () => el('span', { class: 'ed-sep' });
    this.toolbar = el('div', { class: 'ed-toolbar' },
      btn('New', 'New tab', () => this.newTab()),
      btn('Open…', 'Open a file from this computer (Ctrl+O)', () => this.fileInput.click()),
      btn('Save', 'Save this tab to a file (Ctrl+S)', () => this.saveTabToFile()),
      sep(),
      ...c.toolbar(btn, sep),
    );

    this.editorHost = el('div', { class: 'ed-editor-host' });
    this.output = el('div', { class: 'ed-output', role: 'log' });
    this.promptBox = el('div', { class: 'ed-prompt', hidden: '' });

    this._buildChrome([this.tabBar, this.toolbar, this.editorHost, this.output, this.promptBox, this.fileInput]);
    this.root.querySelector('.ed-winbtn:last-child').title = 'Close (tabs are kept)';
    this.root.addEventListener('keydown', (e) => this._onKeyDown(e));

    this.setOutput([{ text: 'Loading editor…', kind: 'info' }]);
    const CM = await loadCodeMirror();
    if (CM) {
      this.CM = CM;
      if (!CM.modes[c.mode]) c.defineMode(CM);
      this.cm = CM(this.editorHost, {
        mode: c.mode,
        theme: 'cpc-dark',
        lineNumbers: true,
        gutters: [...(c.leadGutters || []), 'ed-error-gutter', 'CodeMirror-linenumbers', ...(c.gutters || [])],
        styleActiveLine: true,
        matchBrackets: true,
        scrollbarStyle: 'simple',
        indentUnit: c.indentUnit || 8,
        tabSize: 8,
        indentWithTabs: false,
        extraKeys: {
          Tab: (cm) => cm.execCommand(cm.somethingSelected() ? 'indentMore' : 'insertSoftTab'),
          'Shift-Tab': 'indentLess',
        },
      });
      this.cm.setSize('100%', '100%');
      this._wireScrollThumbs();
      this.cm.on('changes', () => this._onEdited());
    } else {
      this.textarea = el('textarea', { class: 'ed-fallback', spellcheck: 'false', wrap: 'off' });
      this.textarea.addEventListener('input', () => this._onEdited());
      this.editorHost.appendChild(this.textarea);
    }

    this._restoreTabs();
    this.setOutput([{ text: `Ready. ${c.readyHint}${this.cm ? '' : ' (Offline: plain editor without highlighting.)'}`, kind: 'info' }]);
  }

  _onKeyDown(e) {
    const ctrl = e.ctrlKey || e.metaKey;
    if (this.config.onKey && this.config.onKey(e, ctrl)) {
      e.preventDefault();
    } else if (ctrl && (e.key === 's' || e.key === 'S')) {
      e.preventDefault();
      this.saveTabToFile();
    } else if (ctrl && (e.key === 'o' || e.key === 'O')) {
      e.preventDefault();
      this.fileInput.click();
    } else if (e.key === 'Escape' && !this.promptBox.hidden) {
      this._closePrompt(null);
    }
  }

  // --- tabs ---------------------------------------------------------------

  _restoreTabs() {
    const saved = storage.get(`${this.config.storageKey}.tabs`);
    const list = saved && Array.isArray(saved.tabs) && saved.tabs.length
      ? saved.tabs
      : [{ name: this.config.sampleName, content: this.config.sample }];
    for (const t of list) {
      const i = this._addTab(String(t.name || `untitled.${this.config.defaultExt}`), String(t.content || ''), !!t.dirty);
      this.restoreTabState(this.tabs[i], t);
    }
    this.switchTab(Math.min(Math.max(0, (saved && saved.active) | 0), this.tabs.length - 1));
  }

  _persistTabs() {
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => {
      storage.set(`${this.config.storageKey}.tabs`, {
        active: this.active,
        tabs: this.tabs.map((t) => ({ ...this.tabState(t), name: t.name, content: this.tabText(t), dirty: t.dirty })),
      });
    }, 300);
  }

  // Subclasses may keep more per tab than its text: tabState returns what to
  // store with it, restoreTabState gets it back (the stored tab object).
  tabState() {
    return {};
  }

  restoreTabState() {}

  tabText(tab) {
    if (tab.doc) return tab.doc.getValue();
    if (this.tabs[this.active] === tab && this.textarea) return this.textarea.value;
    return tab.content;
  }

  get activeTab() {
    return this.tabs[this.active];
  }

  _addTab(name, content, dirty = false) {
    const tab = { name, content, dirty, doc: this.CM ? new this.CM.Doc(content, this.config.mode) : null };
    this.tabs.push(tab);
    return this.tabs.length - 1;
  }

  newTab(name = null, content = '', dirty = false) {
    let n = 1;
    const taken = new Set(this.tabs.map((t) => t.name.toLowerCase()));
    if (name && taken.has(name.toLowerCase())) {
      const [base, ext] = name.includes('.') ? [name.slice(0, name.lastIndexOf('.')), name.slice(name.lastIndexOf('.'))] : [name, ''];
      while (taken.has(`${base}-${n}${ext}`.toLowerCase())) n++;
      name = `${base}-${n}${ext}`;
    }
    while (!name || taken.has(name.toLowerCase())) name = `untitled${n++}.${this.config.defaultExt}`;
    const i = this._addTab(name, content, dirty);
    this.switchTab(i);
    this._persistTabs();
    return i;
  }

  switchTab(i) {
    const prev = this.tabs[this.active];
    if (prev && this.textarea) prev.content = this.textarea.value;
    this.active = i;
    const tab = this.tabs[i];
    this.clearErrorMarks();
    if (this.cm) this.cm.swapDoc(tab.doc);
    else if (this.textarea) this.textarea.value = tab.content;
    this._renderTabs();
    this._persistTabs();
    this.focusEditor();
  }

  closeTab(i) {
    const tab = this.tabs[i];
    if (tab.dirty && !this.root.ownerDocument.defaultView.confirm(`"${tab.name}" has unsaved changes. Close it anyway?`)) return;
    this.tabs.splice(i, 1);
    if (!this.tabs.length) this._addTab(`untitled1.${this.config.defaultExt}`, '');
    const next = Math.min(i <= this.active ? Math.max(0, this.active - 1) : this.active, this.tabs.length - 1);
    this.active = -1;
    this.switchTab(next);
  }

  renameTab(i) {
    const tab = this.tabs[i];
    const name = this.root.ownerDocument.defaultView.prompt('Rename tab', tab.name);
    if (name && name.trim()) {
      tab.name = name.trim();
      this._renderTabs();
      this._persistTabs();
    }
  }

  _renderTabs() {
    this.tabBar.replaceChildren();
    this.tabs.forEach((tab, i) => {
      const close = el('span', { class: 'ed-tab-close', title: 'Close tab' }, '×');
      close.addEventListener('click', (e) => { e.stopPropagation(); this.closeTab(i); });
      const t = el('div', {
        class: `ed-tab${i === this.active ? ' active' : ''}${tab.dirty ? ' dirty' : ''}`,
        title: `${tab.name} (double-click to rename)`,
      }, el('span', { class: 'ed-tab-name' }, tab.name), el('span', { class: 'ed-tab-dot' }, '●'), close);
      t.addEventListener('click', () => { if (i !== this.active) this.switchTab(i); });
      t.addEventListener('dblclick', () => this.renameTab(i));
      t.addEventListener('auxclick', (e) => { if (e.button === 1) this.closeTab(i); });
      this.tabBar.appendChild(t);
    });
    this.tabBar.appendChild(el('button', { type: 'button', class: 'ed-tab-new', title: 'New tab', onclick: () => this.newTab() }, '+'));
    const tab = this.activeTab;
    this.titleEl.textContent = tab ? `${this.config.title} — ${tab.name}` : this.config.title;
  }

  _onEdited() {
    const tab = this.activeTab;
    if (!tab) return;
    if (this.textarea) tab.content = this.textarea.value;
    if (!tab.dirty) {
      tab.dirty = true;
      this._renderTabs();
    }
    this.clearErrorMarks();
    this._persistTabs();
  }

  focusEditor() {
    if (this.cm) this.cm.focus();
    else if (this.textarea) this.textarea.focus();
  }

  source() {
    return this.tabText(this.activeTab);
  }

  // --- host files ---------------------------------------------------------

  // Subclasses may override to decode non-text files (e.g. tokenized BASIC).
  decodeFile(bytes) {
    return new TextDecoder().decode(bytes);
  }

  // Called once the file decodeFile just read is in its tab; returns extra
  // output lines (the BASIC editor marks hidden lines in the gutter).
  onFileOpened() {
    return [];
  }

  async _onFileChosen() {
    const file = this.fileInput.files[0];
    this.fileInput.value = '';
    if (file) await this.openFile(file);
  }

  // Opens a host File in a new tab (also used by drag and drop).
  async openFile(file) {
    await this.open();
    let text;
    try {
      text = this.decodeFile(new Uint8Array(await file.arrayBuffer()), file.name);
    } catch (e) {
      this.setOutput([{ text: `Couldn't open ${file.name}: ${e.message}`, kind: 'error' }]);
      return;
    }
    this.openText(file.name, text);
    this.setOutput([{ text: `Opened ${file.name}.`, kind: 'info' }, ...this.onFileOpened()]);
  }

  // Opens text in a new tab, reusing an untouched empty tab if there is one.
  openText(name, text) {
    const cur = this.activeTab;
    if (cur && !cur.dirty && this.tabText(cur).trim() === '') {
      cur.name = name;
      if (cur.doc) cur.doc.setValue(text);
      else { cur.content = text; this.textarea.value = text; }
      cur.dirty = false;
      this._renderTabs();
      this._persistTabs();
    } else {
      this.newTab(name, text);
    }
  }

  // Resolves true once the tab is saved.
  async saveTabToFile() {
    const tab = this.activeTab;
    if (!tab) return false;
    const name = /\.[^.]+$/.test(tab.name) ? tab.name : `${tab.name}.${this.config.defaultExt}`;
    let saved;
    try {
      saved = await saveFileAs(this.source(), { name, type: 'text/plain', doc: this.root.ownerDocument });
    } catch (err) {
      this.setOutput([{ text: `Couldn't save ${name}: ${err.message}`, kind: 'error' }]);
      return false;
    }
    if (!saved) return false;
    tab.dirty = false;
    this._renderTabs();
    this._persistTabs();
    return true;
  }

  // Default 8.3 CPC filename for the active tab.
  suggestedCpcName(ext) {
    const base = this.activeTab.name.replace(/\.[^.]*$/, '').toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 8);
    return `${base || 'PROGRAM'}.${ext}`;
  }

  // --- output and error marks --------------------------------------------

  issueLines(list, kind, prefix = '') {
    return list.map((w) => ({ text: `Line ${w.line}: ${prefix}${w.message}`, kind, line: w.line }));
  }

  showErrors(errors, what) {
    const lines = this.issueLines(errors.slice(0, 100), 'error');
    const count = errors.length;
    lines.unshift({ text: `${count} error${count === 1 ? '' : 's'}; ${what}`, kind: 'error' });
    if (count > 100) lines.push({ text: `…and ${count - 100} more.`, kind: 'error' });
    this.setOutput(lines);
    this.markErrors(errors);
    if (errors.length) this.gotoLine(errors[0].line);
  }

  markErrors(errors) {
    if (!this.cm) return;
    const byLine = new Map();
    for (const e of errors) {
      const list = byLine.get(e.line) || [];
      list.push(e.message);
      byLine.set(e.line, list);
    }
    for (const [line, messages] of byLine) {
      const n = line - 1;
      if (n < 0 || n >= this.cm.lineCount()) continue;
      const marker = el('div', { class: 'ed-error-marker', title: messages.join('\n') }, '●');
      const handle = this.cm.setGutterMarker(n, 'ed-error-gutter', marker);
      this.cm.addLineClass(handle, 'background', 'ed-error-line');
      this.errorLines.push(handle);
    }
  }

  clearErrorMarks() {
    if (!this.cm || !this.errorLines.length) return;
    this.cm.operation(() => {
      for (const h of this.errorLines) this.cm.removeLineClass(h, 'background', 'ed-error-line');
      this.cm.clearGutter('ed-error-gutter');
    });
    this.errorLines = [];
  }

  gotoLine(line) {
    const n = Math.max(0, line - 1);
    if (this.cm) {
      this.cm.setCursor({ line: n, ch: 0 });
      this.cm.scrollIntoView({ line: n, ch: 0 }, 60);
      this.cm.focus();
    } else if (this.textarea) {
      const lines = this.textarea.value.split('\n');
      let pos = 0;
      for (let k = 0; k < n && k < lines.length; k++) pos += lines[k].length + 1;
      this.textarea.focus();
      this.textarea.setSelectionRange(pos, pos + (lines[n] || '').length);
    }
  }

  setOutput(lines) {
    this.output.replaceChildren(...lines.map((l) => {
      const row = el('div', { class: `ed-out ed-out-${l.kind}` }, l.text);
      if (l.line) {
        row.classList.add('ed-out-link');
        row.title = 'Go to line';
        row.addEventListener('click', () => this.gotoLine(l.line));
      }
      if (l.action) {
        const b = el('button', { type: 'button', class: 'ed-btn ed-out-action' }, l.action.label);
        b.addEventListener('click', l.action.fn);
        row.append(' ', b);
      }
      return row;
    }));
  }

  // Waits until the FDC is idle, so a disk image isn't changed under a command.
  async waitForDiskIdle(machine) {
    for (let i = 0; i < 40 && machine.isDiskBusy(); i++) await new Promise((r) => setTimeout(r, 50));
  }

  // --- small in-window prompt --------------------------------------------

  prompt(message, value, okLabel = 'Save') {
    return new Promise((resolve) => {
      const input = el('input', { type: 'text', class: 'ed-prompt-input', value, spellcheck: 'false', maxlength: '12' });
      const ok = el('button', { type: 'button', class: 'ed-btn ed-primary' }, okLabel);
      const cancel = el('button', { type: 'button', class: 'ed-btn' }, 'Cancel');
      const form = el('form', { class: 'ed-prompt-card' },
        el('div', { class: 'ed-prompt-msg' }, message), input, el('div', { class: 'ed-prompt-actions' }, cancel, ok));
      form.addEventListener('submit', (e) => { e.preventDefault(); this._closePrompt(input.value.trim()); });
      ok.addEventListener('click', () => this._closePrompt(input.value.trim()));
      cancel.addEventListener('click', () => this._closePrompt(null));
      this._promptResolve = resolve;
      this.promptBox.replaceChildren(form);
      this.promptBox.hidden = false;
      input.focus();
      input.select();
    });
  }

  _closePrompt(value) {
    this.promptBox.hidden = true;
    this.promptBox.replaceChildren();
    const resolve = this._promptResolve;
    this._promptResolve = null;
    if (resolve) resolve(value || null);
    this.focusEditor();
  }
}
