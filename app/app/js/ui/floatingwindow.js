// Movable, resizable in-page window (the Assembler, BASIC editor, Debugger,
// Printer and Disk Files windows): title bar with minimise/close, drag by the title
// bar, resize from the bottom-right grip, geometry kept in localStorage.
// Styled by css/editorwindow.css (.ed-window). Keys typed inside never
// reach the CPC (keyboard.js ignores events from .ed-window).
//
// Pop out (title bar) moves the window's own DOM into a browser window of its
// own, which can go anywhere, a second monitor included; the same objects
// keep driving it, so nothing else changes. The page's stylesheets are
// copied in. Code in a window that needs its document or window (dialogs,
// downloads, activeElement) uses this.root.ownerDocument, not the globals.
// Closing the popup closes the tool, which opens popped out again next time;
// Dock back returns it to the page.
//
// Subclasses build their content, then call _buildChrome(children).

import { saveFileAs } from '../io/filesave.js';

export const storage = {
  get(key) {
    try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode etc. */ }
  },
};

export function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v);
  }
  for (const c of children) e.append(c);
  return e;
}

// Saves `bytes` as a file named `name` (a save dialog where there is one,
// else a download), from `doc` (a popped-out window's own document when the
// click came from there).
export function downloadBytes(name, bytes, type = 'application/octet-stream', doc = document) {
  return saveFileAs(bytes, { name, type, doc }).catch((err) => {
    console.error(`Couldn't save ${name}`, err);
    (doc.defaultView || window).alert(`Couldn't save "${name}": ${err.message}`);
  });
}

// Firefox (seen on Windows, Firefox 156) may not open a <select>'s native
// dropdown in a popped-out window: the control focuses and the arrow keys
// work, but a click shows nothing. Not reproducible on Linux (ESR 140), so
// rather than rely on it, a popped-out window in Firefox gets this list,
// drawn in the page, when a select is clicked; the keyboard keeps using the
// native control. Choosing sets the value and fires input + change, so the
// windows' own listeners run as usual.
const IS_FIREFOX = /\bFirefox\//.test(navigator.userAgent);

function installSelectMenus(doc) {
  const win = doc.defaultView;
  let menu = null;
  const close = () => { menu?.remove(); menu = null; };
  const choose = (sel, i) => {
    close();
    if (sel.selectedIndex !== i) {
      sel.selectedIndex = i;
      sel.dispatchEvent(new Event('input', { bubbles: true }));
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }
    sel.focus();
  };
  doc.addEventListener('mousedown', (e) => {
    if (menu && menu.contains(e.target)) return;
    const sel = e.target.closest?.('select');
    const reopen = menu && menu.select === sel;
    close();
    if (!sel || reopen || sel.disabled || sel.multiple || sel.size > 1 || e.button !== 0) return;
    e.preventDefault(); // no native dropdown
    sel.focus();
    menu = doc.createElement('div');
    menu.className = 'ed-selectmenu';
    menu.select = sel;
    [...sel.options].forEach((o, i) => {
      const item = doc.createElement('div');
      item.textContent = o.textContent;
      if (o.disabled) item.classList.add('disabled');
      else item.addEventListener('click', () => choose(sel, i));
      if (i === sel.selectedIndex) item.classList.add('current');
      menu.append(item);
    });
    doc.body.append(menu);
    const r = sel.getBoundingClientRect();
    menu.style.minWidth = `${r.width}px`;
    const below = win.innerHeight - r.bottom;
    const h = menu.offsetHeight;
    menu.style.left = `${Math.max(0, Math.min(r.left, win.innerWidth - menu.offsetWidth))}px`;
    menu.style.top = `${h <= below || below >= r.top ? r.bottom + 2 : Math.max(0, r.top - h - 2)}px`;
    menu.querySelector('.current')?.scrollIntoView({ block: 'nearest' });
  }, true);
  doc.addEventListener('keydown', (e) => {
    if (!menu) return;
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    else if (e.key === 'Enter' || e.key === 'Tab') close();
  }, true);
  win.addEventListener('blur', close);
  win.addEventListener('resize', close);
  doc.addEventListener('scroll', close, true);
}

let topZ = 100; // clicked windows come to the front
let openedCount = 0; // cascades default positions
const popped = new Set(); // windows in popups (or loading one), closed with the page
window.addEventListener('pagehide', () => {
  for (const w of popped) (w.popup || w._loading)?.close();
});

export class FloatingWindow {
  // host: { releaseKeys() }
  // opts: { title, storageKey, width, height, minWidth, minHeight, className }
  constructor(host, opts) {
    this.host = host;
    this.opts = { width: 760, height: 560, minWidth: 420, minHeight: 300, ...opts };
    this.root = null;
    this.popup = null; // the browser window it lives in while popped out
  }

  get isOpen() {
    return !!this.root && !this.root.hidden;
  }

  // Builds the window around `children` (the content below the title bar).
  _buildChrome(children) {
    const o = this.opts;
    this.titleEl = el('span', { class: 'ed-title' }, o.title);
    this.popBtn = el('button', { type: 'button', class: 'ed-winbtn ed-popbtn', onclick: () => (this.popup ? this.dockBack() : this.popOut()) });
    // An SVG, not a symbol character: not every system font has one.
    this.popBtn.innerHTML = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="1.75" y="4.75" width="9.5" height="9.5" rx="1"/><path d="M5.75 2.25h7a1 1 0 0 1 1 1v7"/></svg>';
    const minBtn = el('button', { type: 'button', class: 'ed-winbtn ed-minbtn', title: 'Minimise', onclick: () => this.root.classList.toggle('minimized') }, '–');
    const closeBtn = el('button', { type: 'button', class: 'ed-winbtn', title: 'Close', onclick: () => this.close() }, '×');
    this.titleBar = el('div', { class: 'ed-titlebar' }, this.titleEl, el('span', { class: 'ed-spacer' }), this.popBtn, minBtn, closeBtn);
    this._setPopButton();
    this.resizeHandle = el('div', { class: 'ed-resize', title: 'Resize' });
    this.root = el('div', { class: `ed-window ${o.className || ''}`, hidden: '', role: 'dialog', 'aria-label': o.title },
      this.titleBar, ...children, this.resizeHandle);
    this.root.style.minWidth = `${o.minWidth}px`;
    this.root.style.minHeight = `${o.minHeight}px`;
    document.body.appendChild(this.root);

    this._restoreGeometry();
    this._wireDragAndResize();
    this.root.addEventListener('focusin', () => this.host.releaseKeys());
    this.root.addEventListener('pointerdown', () => this._toFront(), true);
    window.addEventListener('resize', () => this._clampToViewport());
  }

  // Shows the window (the subclass builds it on first open). One that was
  // popped out when last used opens popped out again (this runs from a menu
  // click, so the browser allows the new window).
  _show() {
    if (!this.popup && !this._popping && storage.get(`${this.opts.storageKey}.popped`)) {
      this.popOut(() => this._showInPage()); // in the page if no window opens
    }
    if (this.popup) {
      this.root.hidden = false;
      this._raisePopup();
      return;
    }
    if (!this._popping) this._showInPage();
  }

  // Brings the popup in front of the page. Browsers may ignore focus() on
  // another window (Firefox does by default), so if the page still has the
  // focus a moment later, the popup is opened again where it was: a new
  // window comes up in front (still inside the menu click's activation).
  _raisePopup() {
    const win = this.popup;
    win.focus();
    setTimeout(() => {
      if (this.popup !== win || this._popping || win.closed) return;
      let raised = true;
      try {
        raised = win.document.hasFocus() || !document.hasFocus();
      } catch { /* mid-navigation: leave it */ }
      if (raised) return;
      const old = this._detachPopup();
      this.root.hidden = true;
      old.close();
      this.popOut(() => this._showInPage());
    }, 150);
  }

  _showInPage() {
    this.root.hidden = false;
    this.root.classList.remove('minimized');
    this._toFront();
    this._saveGeometry();
    this._clampToViewport();
  }

  close() {
    if (!this.root) return;
    if (this.popup) {
      const win = this._detachPopup();
      this.root.hidden = true;
      win.close();
      return;
    }
    this.root.hidden = true;
    this._saveGeometry();
  }

  // --- popping out ----------------------------------------------------------

  // Opens popout.html (synchronously, inside the click, for the popup
  // blocker) and moves the window in once that page has loaded; onFail runs
  // if no window comes.
  popOut(onFail) {
    if (this.popup || this._popping) return;
    const key = this.opts.storageKey;
    if (!this.root.hidden) this._saveGeometry();
    // Where it was last popped out, else where it is on the page.
    const g = storage.get(`${key}.popout`);
    const inPage = storage.get(`${key}.geometry`) || { x: 40, y: 80, w: this.opts.width, h: this.opts.height };
    const chromeTop = window.outerHeight - window.innerHeight;
    const w = Math.round(g?.w || inPage.w);
    const h = Math.round(g?.h || inPage.h);
    const x = Math.round(g ? g.x : window.screenX + inPage.x);
    const y = Math.round(g ? g.y : window.screenY + chromeTop + inPage.y);
    const win = window.open('popout.html', `cpc-${key}`, `popup,width=${w},height=${h},left=${x},top=${y}`);
    if (!win) {
      this._titleNote('pop-ups are blocked for this site');
      onFail?.();
      return;
    }
    // Wait for popout.html itself: the window starts on about:blank, and a
    // load listener added now would belong to that document.
    this._popping = true;
    this._loading = win;
    popped.add(this);
    const start = performance.now();
    const wait = () => {
      let ready = false;
      try {
        ready = !win.closed && win.document.readyState === 'complete' && win.location.pathname.endsWith('/popout.html');
      } catch { /* mid-navigation */ }
      if (ready) {
        this._popping = false;
        this._loading = null;
        this._moveInto(win);
      } else if (win.closed || performance.now() - start > 5000) {
        this._popping = false;
        this._loading = null;
        popped.delete(this);
        if (!win.closed) win.close();
        this._titleNote('could not open a window');
        onFail?.();
      } else setTimeout(wait, 20);
    };
    wait();
  }

  _titleNote(text) {
    const before = this.titleEl.textContent;
    const note = `${before} (${text})`;
    this.titleEl.textContent = note;
    setTimeout(() => { if (this.titleEl.textContent === note) this.titleEl.textContent = before; }, 4000);
  }

  _moveInto(win) {
    const key = this.opts.storageKey;
    const d = win.document;
    d.head.querySelectorAll('link, style').forEach((n) => n.remove());
    d.body.replaceChildren(); // a reused window may still hold an old copy
    // The copied links load asynchronously (CodeMirror's from cdnjs); editors
    // measure again once they have (below).
    const loads = [];
    for (const n of document.querySelectorAll('link[rel="stylesheet"], style')) {
      const c = d.importNode(n, true);
      if (n.href) {
        c.href = n.href;
        loads.push(new Promise((resolve) => {
          c.addEventListener('load', resolve);
          c.addEventListener('error', resolve);
          setTimeout(resolve, 3000);
        }));
      }
      d.head.append(c);
    }
    d.body.append(this.root);
    if (IS_FIREFOX) installSelectMenus(d);
    this.root.hidden = false;
    this.root.classList.add('ed-popped');
    this.root.classList.remove('minimized');
    this.popup = win;
    popped.add(this);
    storage.set(`${key}.popped`, true);
    this._syncTitle();
    this._titleObserver = new MutationObserver(() => this._syncTitle());
    this._titleObserver.observe(this.titleEl, { childList: true, characterData: true, subtree: true });
    this._setPopButton();
    const save = () => this._savePopupGeometry();
    win.addEventListener('resize', () => { save(); this._onResized(); });
    // Closed by the OS: the tool closes (and opens popped out next time).
    const gone = () => {
      if (this.popup !== win) return;
      this._detachPopup();
      this.root.hidden = true;
    };
    win.addEventListener('pagehide', gone);
    this._closedPoll = setInterval(() => { if (win.closed) gone(); else save(); }, 1000);
    win.focus();
    // Let the popup lay out before editors measure themselves.
    win.requestAnimationFrame(() => this._onResized());
    // And again once the stylesheets and fonts are in: measured without
    // codemirror.css, the line-number gutter overlaps the text.
    Promise.all(loads)
      .then(() => d.fonts?.ready)
      .then(() => {
        if (this.popup === win) win.requestAnimationFrame(() => this._onResized());
      });
  }

  dockBack() {
    if (!this.popup) return;
    const win = this._detachPopup();
    storage.set(`${this.opts.storageKey}.popped`, false);
    win.close();
    this.root.hidden = false;
    this._toFront();
    this._clampToViewport();
    this._onResized();
    window.focus();
  }

  // Moves the window back into the page (hidden or not, as it was) and
  // forgets the popup; returns it for the caller to close.
  _detachPopup() {
    const win = this.popup;
    this._savePopupGeometry();
    this.popup = null;
    popped.delete(this);
    clearInterval(this._closedPoll);
    this._titleObserver?.disconnect();
    this.root.classList.remove('ed-popped');
    document.body.appendChild(this.root);
    this._setPopButton();
    this._restoreGeometry();
    return win;
  }

  _savePopupGeometry() {
    const win = this.popup;
    if (!win || win.closed || !win.innerWidth) return;
    storage.set(`${this.opts.storageKey}.popout`, { x: win.screenX, y: win.screenY, w: win.innerWidth, h: win.innerHeight });
  }

  _syncTitle() {
    if (this.popup) this.popup.document.title = this.titleEl.textContent;
  }

  _setPopButton() {
    this.popBtn.title = this.popup ? 'Dock back into the page' : 'Pop out into a window of its own';
    this.popBtn.classList.toggle('ed-docked', !this.popup);
  }

  // Called after a drag-resize; subclasses relayout (e.g. CodeMirror).
  _onResized() {}

  _toFront() {
    this.root.style.zIndex = String(++topZ);
  }

  _wireDragAndResize() {
    const drag = (handle, onMove) => {
      handle.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || e.target.closest('button') || this.popup) return;
        e.preventDefault();
        const start = { x: e.clientX, y: e.clientY, rect: this.root.getBoundingClientRect() };
        handle.setPointerCapture(e.pointerId);
        const move = (ev) => onMove(ev.clientX - start.x, ev.clientY - start.y, start.rect);
        const up = () => {
          handle.removeEventListener('pointermove', move);
          handle.removeEventListener('pointerup', up);
          handle.removeEventListener('pointercancel', up);
          this._saveGeometry();
          this._onResized();
        };
        handle.addEventListener('pointermove', move);
        handle.addEventListener('pointerup', up);
        handle.addEventListener('pointercancel', up);
      });
    };
    drag(this.titleBar, (dx, dy, r) => {
      this._place(r.left + dx, r.top + dy, r.width, r.height);
    });
    drag(this.resizeHandle, (dx, dy, r) => {
      this._place(r.left, r.top, Math.max(this.opts.minWidth, r.width + dx), Math.max(this.opts.minHeight, r.height + dy));
      this._onResized();
    });
    this.titleBar.addEventListener('dblclick', (e) => {
      if (!e.target.closest('button') && !this.popup) this.root.classList.toggle('minimized');
    });
  }

  // Keeps the title bar reachable: never under the menu bar (read live: it
  // wraps on narrow screens), its right end (the close button) always on
  // screen, and at least 80px of it when dragged off to the left.
  _place(x, y, w, h) {
    if (this.popup) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const bar = document.getElementById('menu-bar');
    const minY = bar ? Math.ceil(bar.getBoundingClientRect().bottom) : 0;
    w = Math.min(w, vw);
    h = Math.min(h, vh - minY);
    x = Math.min(Math.max(x, 80 - w), vw - w);
    y = Math.min(Math.max(y, minY), vh - 32);
    Object.assign(this.root.style, { left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${h}px` });
  }

  _clampToViewport() {
    if (!this.root || this.root.hidden || this.popup) return;
    const r = this.root.getBoundingClientRect();
    this._place(r.left, r.top, parseFloat(this.root.style.width) || r.width, parseFloat(this.root.style.height) || r.height);
  }

  _restoreGeometry() {
    const g = storage.get(`${this.opts.storageKey}.geometry`);
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    if (g && g.w && g.h) this._place(g.x, g.y, g.w, g.h);
    else {
      const w = Math.min(this.opts.width, vw - 32);
      const h = Math.min(this.opts.height, vh - 80);
      const offset = 32 * (openedCount++ % 4);
      this._place(Math.max(16, vw - w - 24 - offset), 64 + offset, w, h);
    }
  }

  _saveGeometry() {
    if (!this.root || this.popup) return;
    const r = this.root.getBoundingClientRect();
    storage.set(`${this.opts.storageKey}.geometry`, {
      x: r.left, y: r.top,
      w: parseFloat(this.root.style.width) || r.width,
      h: parseFloat(this.root.style.height) || r.height,
    });
  }
}
