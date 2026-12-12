// "By position" keyboard mapping: browser KeyboardEvent.code (a physical
// key position, named after the US layout) -> [line, bit] in the CPC's
// 10x8 keyboard matrix, for the CPC key in the same place.
//
// One table serves every layout: the matrix is wired the same on English
// and French CPCs, and the OS ROM decides what each key types (see
// cpckeys.js). So on a French ROM, the AZERTY PC's A key (code KeyQ) is the
// CPC's A key, [8,3], which the ROM types as "a".
//
// The CPC 6128 main block, with the matrix position of the keys that don't
// line up with a PC's by name:
//   ESC 1 2 3 4 5 6 7 8 9 0 -[3,1] ^[3,0] CLR[2,0] DEL[9,7]
//   TAB Q W E R T Y U I O P @[3,2] [[2,1] RETURN[2,2]
//   CAPS A S D F G H J K L :[3,5] ;[3,4] ][2,3]
//   SHIFT Z X C V B N M ,[4,7] .[3,7] /[3,6] \[2,6] SHIFT
//   CTRL COPY[1,1] SPACE ENTER[0,6]
// (English keycaps; the French ones differ, the positions don't.) The PC's
// ; ' [ ] keys therefore give the CPC keys in their place (: ; @ [ on an
// English CPC, m ù ^ * on a French one). The US \ key and the ISO key next
// to Enter both take ], the one left of the PC's 1 takes \. For typing
// symbols by what's printed on the PC's keys, use the "by character"
// mapping instead (keyboard.js).
export default {
  // Letters
  KeyA: [8, 5],
  KeyB: [6, 6],
  KeyC: [7, 6],
  KeyD: [7, 5],
  KeyE: [7, 2],
  KeyF: [6, 5],
  KeyG: [6, 4],
  KeyH: [5, 4],
  KeyI: [4, 3],
  KeyJ: [5, 5],
  KeyK: [4, 5],
  KeyL: [4, 4],
  KeyM: [4, 6],
  KeyN: [5, 6],
  KeyO: [4, 2],
  KeyP: [3, 3],
  KeyQ: [8, 3],
  KeyR: [6, 2],
  KeyS: [7, 4],
  KeyT: [6, 3],
  KeyU: [5, 2],
  KeyV: [6, 7],
  KeyW: [7, 3],
  KeyX: [7, 7],
  KeyY: [5, 3],
  KeyZ: [8, 7],

  // Digits (top row)
  Digit0: [4, 0],
  Digit1: [8, 0],
  Digit2: [8, 1],
  Digit3: [7, 1],
  Digit4: [7, 0],
  Digit5: [6, 1],
  Digit6: [6, 0],
  Digit7: [5, 1],
  Digit8: [5, 0],
  Digit9: [4, 1],

  // Punctuation, by position (see above)
  Minus: [3, 1],
  Equal: [3, 0],
  BracketLeft: [3, 2],
  BracketRight: [2, 1],
  Backslash: [2, 3],
  IntlBackslash: [2, 6],
  Backquote: [2, 6],
  Semicolon: [3, 5],
  Quote: [3, 4],
  Comma: [4, 7],
  Period: [3, 7],
  Slash: [3, 6],
  IntlRo: [2, 6], // the extra key next to right Shift on JIS/ABNT keyboards
  Space: [5, 7],

  // Enter / editing
  Enter: [2, 2],         // main RETURN key
  NumpadEnter: [0, 6],   // small ENTER key
  Backspace: [9, 7],     // DEL
  Delete: [2, 0],        // CLR
  End: [1, 1],           // COPY
  Home: [1, 1],          // COPY

  // Modifiers / control keys
  Escape: [8, 2],
  Tab: [8, 4],
  CapsLock: [8, 6],
  ControlLeft: [2, 7],
  ControlRight: [2, 7],
  ShiftLeft: [2, 5],
  ShiftRight: [2, 5],

  // Cursor keys
  ArrowUp: [0, 0],
  ArrowRight: [0, 1],
  ArrowDown: [0, 2],
  ArrowLeft: [1, 0],

  // Numeric keypad -> the CPC's f0-f9 / f. keys
  Numpad0: [1, 7],
  Numpad1: [1, 5],
  Numpad2: [1, 6],
  Numpad3: [0, 5],
  Numpad4: [2, 4],
  Numpad5: [1, 4],
  Numpad6: [0, 4],
  Numpad7: [1, 2],
  Numpad8: [1, 3],
  Numpad9: [0, 3],
  NumpadDecimal: [0, 7],

  // Function keys -> f1-f9, f0 too (laptops without a keypad; the Plus
  // cartridge menu's "F1 / F2" are these)
  F1: [1, 5],
  F2: [1, 6],
  F3: [0, 5],
  F4: [2, 4],
  F5: [1, 4],
  F6: [0, 4],
  F7: [1, 2],
  F8: [1, 3],
  F9: [0, 3],
  F10: [1, 7],
};
