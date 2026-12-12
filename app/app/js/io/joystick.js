// CPC joystick 0: keyboard matrix row 9, bits 0-5 (active low) = up, down,
// left, right, fire 2, fire 1. Joystick 1, daisy-chained on joystick 0's
// connector: row 6, the same bits, shared with the keys 6, 5, R, T, G, F
// (so those keys already act as it). Fed from gamepads (Gamepad API,
// polled once per animation frame) and, when enabled, from the arrow keys
// with the physical Z/X keys as fire 1/fire 2 -- positions, like the rest
// of the keyboard mapping, so on AZERTY those are the W/X keys.
//
// The first gamepad is joystick 0 and the second joystick 1; with
// padsOnJoy1 (arrow keys player 1, gamepad player 2) the first gamepad is
// joystick 1 instead.
//
// Writes into Keyboard.overlay rather than the matrix, so the keymaps and
// real key presses on rows 9 (DEL) and 6 are untouched.

const UP = 0x01, DOWN = 0x02, LEFT = 0x04, RIGHT = 0x08, FIRE2 = 0x10, FIRE1 = 0x20;
const ROW = 9, ROW1 = 6;

const KEY_BITS = {
  ArrowUp: UP, ArrowDown: DOWN, ArrowLeft: LEFT, ArrowRight: RIGHT,
  KeyZ: FIRE1, KeyX: FIRE2,
};

// Standard-mapping gamepad buttons: 0 (A/cross) and 2 (X/square) fire 1,
// 1 (B/circle) and 3 (Y/triangle) fire 2, 12-15 the d-pad.
const PAD_BUTTONS = [[0, FIRE1], [2, FIRE1], [1, FIRE2], [3, FIRE2], [12, UP], [13, DOWN], [14, LEFT], [15, RIGHT]];
const AXIS_THRESHOLD = 0.5;

function padBits(pad) {
  let bits = 0;
  for (const [i, bit] of PAD_BUTTONS) if (pad.buttons[i] && pad.buttons[i].pressed) bits |= bit;
  const [x = 0, y = 0] = pad.axes;
  if (x < -AXIS_THRESHOLD) bits |= LEFT;
  if (x > AXIS_THRESHOLD) bits |= RIGHT;
  if (y < -AXIS_THRESHOLD) bits |= UP;
  if (y > AXIS_THRESHOLD) bits |= DOWN;
  return bits;
}

export class Joystick {
  constructor(keyboard) {
    this.keyboard = keyboard;
    this.keysEnabled = false;
    this.padsOnJoy1 = false;
    this._keys = 0;
    this._pad = 0;
    this._pad1 = 0;
    this.padConnected = false;
    keyboard.interceptor = (event, pressed) => this._onKey(event, pressed);
    if (typeof window !== 'undefined') window.addEventListener('blur', () => { this._keys = 0; this._apply(); });
  }

  setKeysEnabled(on) {
    this.keysEnabled = on;
    this._keys = 0;
    this._apply();
  }

  // Arrow keys joystick 0, the first gamepad joystick 1.
  setPadsOnJoy1(on) {
    this.padsOnJoy1 = on;
    this._apply();
  }

  _onKey(event, pressed) {
    if (!this.keysEnabled) return false;
    const bit = KEY_BITS[event.code];
    if (!bit) return false;
    if (pressed) this._keys |= bit;
    else this._keys &= ~bit;
    this._apply();
    return true;
  }

  // Call once per animation frame.
  poll() {
    const bits = [];
    const pads = typeof navigator !== 'undefined' && navigator.getGamepads ? navigator.getGamepads() : [];
    for (const pad of pads) {
      if (!pad || !pad.connected) continue;
      bits.push(padBits(pad));
      if (bits.length === 2) break;
    }
    this.padConnected = bits.length > 0;
    const [p0 = 0, p1 = 0] = bits;
    if (p0 !== this._pad || p1 !== this._pad1) {
      this._pad = p0;
      this._pad1 = p1;
      this._apply();
    }
  }

  _apply() {
    const joy0 = this._keys | (this.padsOnJoy1 ? 0 : this._pad);
    const joy1 = this.padsOnJoy1 ? this._pad | this._pad1 : this._pad1;
    this.keyboard.overlay[ROW] = ~joy0 & 0xff;
    this.keyboard.overlay[ROW1] = ~joy1 & 0xff;
  }
}
