// Types characters on the CPC keyboard one key at a time, for the "by
// character" mapping and for pasted text (see keyboard.js).
//
// Each queued key is held down until the CPU has read its matrix line in
// SCANS different frames (the firmware scans once per frame and debounces
// over two scans), with SHIFT and CTRL forced to what that character needs,
// whatever the PC's own modifier keys are doing. The same key
// twice in a row is first seen released for SCANS frames too, or the
// firmware sees one long press. Timing is in emulated frames (onFrame(),
// called by Machine.runFrame), so it is the same headless, at any speed.
//
// When a key needs a different SHIFT state from the one the CPU last saw,
// SHIFT changes one scan before the key goes down (as a typist's finger
// would): the firmware would otherwise see the new key with the old SHIFT.
//
// With the CPC's CAPS LOCK on, a-z come out as capitals (the firmware
// converts them when it reads the key), so before a lowercase letter the
// typer taps CAPS LOCK off, as a typist would. The firmware handles that
// tap in order with the keys around it, so from then on the typer assumes
// CAPS LOCK is off rather than re-reading the flag, until the flag agrees
// (the program has read the tap) or it has been idle for 2 seconds.
//
// SHIFT LOCK (toggled by CTRL+CAPS LOCK) makes the firmware take the shift
// table for every key, so before an unshifted character whose shifted code
// differs (entry.plain: digits, letters, most punctuation) the typer taps
// CTRL+CAPS LOCK, with the same assumption rule. CTRL, like SHIFT, changes
// one scan before the key goes down. With both locks on, a lowercase
// letter gets both taps, SHIFT LOCK first.
//
// A key typed on the PC is queued "held": it stays down while the PC key
// does (so the CPC's own auto-repeat and games work), but lets go as soon
// as a later key is waiting.

const SCANS = 2; // frames in which the line was read
const MAX_FRAMES = 10; // give up waiting if nothing reads the line
const SHIFT = 0x20; // line 2
const CTRL = 0x80; // line 2
const CAPS_LOCK = { line: 8, bit: 6 };
const tap = (ctrl) => ({ ...CAPS_LOCK, shift: false, ctrl, lower: false, plain: false, id: null, held: false,
  frames: 0, scans: 0, seen: false, lead: false, leadSeen: false });

export class KeyTyper {
  constructor() {
    this.queue = [];
    this.current = null;
    this.gap = null; // { line, bit, frames, scans, seen }: released, being seen so
    this.lastShift = false; // SHIFT as the CPU last read it
    this.lastCtrl = false; // CTRL as the CPU last read it
    this.capsLock = () => false; // the firmware's CAPS LOCK state, if known
    this.shiftLock = () => false; // the firmware's SHIFT LOCK state, if known
    this._capsAssumed = null; // what CAPS LOCK will be once our taps are read
    this._shiftAssumed = null; // the same for SHIFT LOCK
    this._idleFrames = 0;
  }

  // onFrame() is still wanted while idle, to settle the lock assumptions.
  get wantsFrames() {
    return this.busy || this._capsAssumed !== null || this._shiftAssumed !== null;
  }

  get busy() {
    return this.current !== null || this.queue.length > 0;
  }

  // Characters still to type from pasted text.
  get remaining() {
    return this.queue.filter((e) => !e.held).length + (this.current && !this.current.held ? 1 : 0);
  }

  // entry { line, bit, shift, ctrl }. id: the PC key holding it down (released
  // by release(id)), or null for a one-off press.
  push(entry, id = null) {
    this.queue.push({ line: entry.line, bit: entry.bit, shift: !!entry.shift, ctrl: !!entry.ctrl, lower: !!entry.lower,
      plain: !!entry.plain, id, held: id !== null,
      frames: 0, scans: 0, seen: false, lead: false, leadSeen: false });
    if (!this.current) this._next();
  }

  // Returns false if no queued key belongs to id.
  release(id) {
    let found = false;
    for (const e of [this.current, ...this.queue]) {
      if (e && e.id === id) { e.held = false; found = true; }
    }
    return found;
  }

  releaseHeld() {
    for (const e of [this.current, ...this.queue]) if (e) e.held = false;
  }

  cancel() {
    this.queue = [];
    this.current = null;
    this.gap = null;
    this._capsAssumed = null;
    this._shiftAssumed = null;
  }

  onFrame() {
    if (this.gap) count(this.gap);
    const c = this.current;
    if (c && c.lead) {
      if (c.leadSeen) c.lead = false;
      c.leadSeen = false;
      if (++c.frames >= MAX_FRAMES) c.lead = false;
      if (!c.lead) c.frames = 0;
    } else if (c) {
      count(c);
      if (seenEnough(c) && (!c.held || this.queue.length)) {
        this.gap = { line: c.line, bit: c.bit, frames: 0, scans: 0, seen: false };
        this.current = null;
      }
    }
    if (!this.current) this._next();
    if (this._capsAssumed !== null || this._shiftAssumed !== null) {
      this._idleFrames = this.busy ? 0 : this._idleFrames + 1;
      const settled = (assumed, now) => assumed === null || this._idleFrames >= 100 || (!this.busy && now() === assumed);
      if (settled(this._capsAssumed, this.capsLock)) this._capsAssumed = null;
      if (settled(this._shiftAssumed, this.shiftLock)) this._shiftAssumed = null;
    }
  }

  _next() {
    let e = this.queue[0];
    if (!e) return;
    // One tap at a time: once it has gone, the key comes back here.
    if (e.plain && (this._shiftAssumed ?? this.shiftLock())) {
      e = tap(true);
      this.queue.unshift(e);
      this._shiftAssumed = false;
    } else if (e.lower && (this._capsAssumed ?? this.capsLock())) {
      e = tap(false);
      this.queue.unshift(e);
      this._capsAssumed = false;
    }
    const g = this.gap;
    if (g && g.line === e.line && g.bit === e.bit && !seenEnough(g)) return;
    this.queue.shift();
    e.lead = e.shift !== this.lastShift || e.ctrl !== this.lastCtrl;
    this.current = e;
    this.gap = null;
  }

  // The matrix line as the CPU reads it, with the typed key applied.
  // Like apply(), without counting as a read (for display).
  peek(line, value) {
    const c = this.current;
    if (!c) return value;
    if (line === 2) value = modifiers(value, c);
    if (line === c.line && !c.lead) value &= ~(1 << c.bit) & 0xff;
    return value;
  }

  // Called for every read while busy, and for line 2 (SHIFT) always.
  apply(line, value) {
    if (this.gap && this.gap.line === line) this.gap.seen = true;
    const c = this.current;
    if (c && line === 2) {
      value = modifiers(value, c);
      if (c.lead) c.leadSeen = true;
    }
    if (line === 2) {
      this.lastShift = (value & SHIFT) === 0;
      this.lastCtrl = (value & CTRL) === 0;
    }
    if (!c || c.lead) return value;
    if (line === c.line) {
      value &= ~(1 << c.bit) & 0xff;
      c.seen = true;
    }
    return value;
  }
}

// Line 2 with SHIFT and CTRL as the typed key needs them.
function modifiers(value, c) {
  value = c.shift ? value & ~SHIFT : value | SHIFT;
  return c.ctrl ? value & ~CTRL : value | CTRL;
}

function count(state) {
  state.frames++;
  if (state.seen) state.scans++;
  state.seen = false;
}

function seenEnough(state) {
  return state.scans >= SCANS || state.frames >= MAX_FRAMES;
}
