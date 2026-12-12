// CPC keyboard matrix: 10 lines (0-9), 8 columns (bits 0-7) per line.
// A bit value of 0 means "pressed" (the real matrix is active-low).
//
// Mapping is keyed by KeyboardEvent.code (physical key position), not by
// KeyboardEvent.key: see keymap.js. What each CPC key then types is up to
// the OS ROM (English or French, see cpckeys.js).
//
// A key tapped between two keyboard scans (the firmware reads the matrix
// once per frame) would be missed, so a release is held back until the
// CPU has read that key's line at least once while it was pressed.
//
// Two mappings:
//  - 'position': every key by position (keymap.js).
//  - 'character': keys that type a character (event.key) type that
//    character on the CPC, via the ROM's character map (cpckeys.js) and
//    the KeyTyper, which forces the CPC's SHIFT as the character needs --
//    so a US PC types " on a French CPC, and AltGr combinations work. Keys
//    that don't type a character (arrows, Enter, DEL, Esc, Shift, Ctrl,
//    the keypad, F-keys, Ctrl+letter) stay by position.
// Pasted text (typeText) goes through the KeyTyper in either mode.

import { KeyTyper } from './keytyper.js';

export class Keyboard {
  constructor() {
    this.matrix = new Uint8Array(10).fill(0xff);
    // ANDed into the matrix on read: other inputs wired to the same lines
    // (the joystick on row 9 -- see joystick.js).
    this.overlay = new Uint8Array(10).fill(0xff);
    // Optional (event, pressed) => true to consume a key before the matrix.
    this.interceptor = null;
    this.layout = null; // { [code]: [line, bit] }
    this.userMap = {}; // Remap Keys: { [code]: [line, bit] }, see setUserMap
    this.mode = 'position';
    this.charMap = null; // Map<char, { line, bit, shift }>, see cpckeys.js
    this.typer = new KeyTyper();
    this._typedCodes = new Set(); // PC keys currently typing via the typer
    // Called with a character the CPC keyboard can't type.
    this.onUntypable = null;
    this._unread = new Uint8Array(10); // pressed bits not yet read by the CPU
    this._pendingRelease = new Uint8Array(10); // released, waiting for that read
    this._onKeyDown = (e) => this._handleKey(e, true);
    this._onKeyUp = (e) => this._handleKey(e, false);
    this._onBlur = () => this.releaseAll();
    this._onVisibility = () => { if (document.hidden) this.releaseAll(); };
  }

  attach(target = window) {
    target.addEventListener('keydown', this._onKeyDown);
    target.addEventListener('keyup', this._onKeyUp);
    window.addEventListener('blur', this._onBlur);
    document.addEventListener('visibilitychange', this._onVisibility);
  }

  detach(target = window) {
    target.removeEventListener('keydown', this._onKeyDown);
    target.removeEventListener('keyup', this._onKeyUp);
    window.removeEventListener('blur', this._onBlur);
    document.removeEventListener('visibilitychange', this._onVisibility);
  }

  setLayout(layoutTable) {
    this.layout = layoutTable;
    this.releaseAll();
  }

  setMode(mode) {
    this.mode = mode === 'character' ? 'character' : 'position';
    this.releaseAll();
  }

  setCharMap(map) {
    this.charMap = map;
  }

  // Keyboard > Remap Keys: { [PC code]: [line, bit] }, looked up before the
  // by-position table (By Position only).
  setUserMap(map) {
    this.userMap = map || {};
    this.releaseAll();
  }

  // Releases every key (pasted text carries on typing).
  releaseAll() {
    this.matrix.fill(0xff);
    this._unread.fill(0);
    this._pendingRelease.fill(0);
    this.typer.releaseHeld();
    this._typedCodes.clear();
  }

  // Queues text to be typed; returns the characters that can't be (they
  // are skipped). CR LF / CR / LF are RETURN.
  typeText(text) {
    const skipped = [];
    const map = this.charMap || new Map();
    for (const ch of text.replace(/\r\n?/g, '\n')) {
      const k = map.get(ch);
      if (k) this.typer.push(k);
      else skipped.push(ch);
    }
    return skipped;
  }

  cancelTyping() {
    this.typer.cancel();
  }

  // Once per emulated frame (Machine.runFrame).
  onFrame() {
    if (this.typer.wantsFrames) this.typer.onFrame();
  }

  // A CPC key down or up (also used by the on-screen keyboard).
  setKey(line, bit, pressed) {
    if (line < 0 || line > 9) return;
    const mask = 1 << bit;
    if (pressed) {
      this.matrix[line] &= ~mask & 0xff;
      this._unread[line] |= mask;
      this._pendingRelease[line] &= ~mask;
    } else if (this._unread[line] & mask) {
      this._pendingRelease[line] |= mask;
    } else {
      this.matrix[line] |= mask;
    }
  }

  _handleKey(event, pressed) {
    if (!this.layout) return;
    // Typing in an editor window, a dialog or any text field must not reach the CPC.
    // Whoever owns that field calls releaseAll() on focus so no key sticks.
    const t = event.target;
    if (t && t.closest && t.closest('.ed-window, dialog, input, textarea, select, [contenteditable="true"]')) return;
    // macOS sends no keyup for keys released while Cmd is down.
    if (!pressed && (event.key === 'Meta' || event.code === 'MetaLeft' || event.code === 'MetaRight')) {
      this.releaseAll();
      return;
    }
    if (this.interceptor && this.interceptor(event, pressed)) {
      event.preventDefault();
      return;
    }
    // Esc stops a paste.
    if (pressed && event.code === 'Escape' && this.typer.remaining > 0) {
      this.typer.cancel();
      event.preventDefault();
      return;
    }
    if (this.mode === 'character' && this.charMap && this._handleCharacter(event, pressed)) return;
    const entry = (this.mode === 'position' && this.userMap[event.code]) || this.layout[event.code];
    if (!entry) return;
    event.preventDefault();
    if (pressed && event.repeat) return; // the CPC repeats keys itself
    this.setKey(entry[0], entry[1], pressed);
  }

  // Character mapping; true if the event was dealt with here.
  _handleCharacter(event, pressed) {
    if (!pressed) {
      if (!this._typedCodes.delete(event.code)) return false;
      this.typer.release(event.code);
      event.preventDefault();
      return true;
    }
    // A dead key (^ or ¨ on AZERTY) types nothing until the next key.
    if (event.key === 'Dead') return true;
    const ch = typedCharacter(event);
    if (ch === null) {
      // Enter, DEL, arrows...: by position, but queued behind characters
      // still being typed, so a quick "run" + Enter keeps its order.
      const entry = this.layout[event.code];
      if (!entry || !this.typer.busy || MODIFIERS.has(event.code) || event.repeat) return false;
      event.preventDefault();
      this._typedCodes.add(event.code);
      this.typer.push({ line: entry[0], bit: entry[1], shift: (this.matrix[2] & 0x20) === 0 }, event.code);
      return true;
    }
    event.preventDefault();
    if (event.repeat) return true; // held down: the CPC repeats it itself
    const k = this.charMap.get(ch);
    if (!k) {
      if (this.onUntypable) this.onUntypable(ch);
      return true;
    }
    this._typedCodes.add(event.code);
    this.typer.push(k, event.code);
    return true;
  }

  // A matrix line as the CPU would read it now, without reading it (for
  // the on-screen keyboard's display).
  peekLine(line) {
    return this.typer.peek(line, this.matrix[line] & this.overlay[line]);
  }

  // Called (indirectly, via the PSG's ioPortAReadProvider) when firmware
  // reads the keyboard matrix for the row currently selected on PPI Port C.
  readColumnForLine(line) {
    if (line < 0 || line > 9) return 0xff;
    let value = this.matrix[line] & this.overlay[line];
    if (this.typer.busy || line === 2) value = this.typer.apply(line, value);
    this._unread[line] = 0;
    if (this._pendingRelease[line]) {
      this.matrix[line] |= this._pendingRelease[line];
      this._pendingRelease[line] = 0;
    }
    return value;
  }
}

const MODIFIERS = new Set(['ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight']);

// The character a key event types, or null for keys that don't type one
// (named keys, the keypad, Ctrl/Cmd combinations; AltGr, which Windows
// reports as Ctrl+Alt, and macOS Option do type characters).
function typedCharacter(event) {
  const k = event.key;
  if (typeof k !== 'string' || [...k].length !== 1) return null;
  if (event.code && event.code.startsWith('Numpad')) return null;
  if (event.metaKey) return null;
  const altGraph = event.getModifierState ? event.getModifierState('AltGraph') : false;
  if (event.ctrlKey && !event.altKey && !altGraph) return null;
  return k;
}
