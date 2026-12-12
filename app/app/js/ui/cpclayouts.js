// Physical keyboard layouts for the on-screen keyboard and the Remap Keys
// window, by model.keyboardStyle: the 6128's (also the Plus's), and the
// 464's (also the 664's), with the cursor keys in a cross around COPY
// above the keypad. Matrix positions are the same on both.
//
// Each block is placed at (col, row) in key units; a key is
// [line, bit, width = 1, name?, rows = 1], and [null, null, width] is a gap.
// A key without a name shows its ROM legends.

const R1 = [[8, 2, 1, 'ESC'], [8, 0], [8, 1], [7, 1], [7, 0], [6, 1], [6, 0], [5, 1], [5, 0], [4, 1], [4, 0], [3, 1], [3, 0], [2, 0, 1, 'CLR']];
const LETTERS_Q = [[8, 3], [7, 3], [7, 2], [6, 2], [6, 3], [5, 3], [5, 2], [4, 3], [4, 2], [3, 3], [3, 2], [2, 1]];
const LETTERS_A = [[8, 5], [7, 4], [7, 5], [6, 5], [6, 4], [5, 4], [5, 5], [4, 5], [4, 4], [3, 5], [3, 4], [2, 3]];
const LETTERS_Z = [[8, 7], [7, 7], [7, 6], [6, 7], [6, 6], [5, 6], [4, 6], [4, 7], [3, 7], [3, 6], [2, 6]];

const MAIN_6128 = [
  [...R1, [9, 7, 1, 'DEL']],
  [[8, 4, 1.5, 'TAB'], ...LETTERS_Q, [2, 2, 1.5, 'RETURN', 2]],
  [[8, 6, 1.5, 'CAPS LOCK'], ...LETTERS_A],
  [[2, 5, 2, 'SHIFT'], ...LETTERS_Z, [2, 5, 2, 'SHIFT']],
  [[2, 7, 2, 'CONTROL'], [1, 1, 2, 'COPY'], [5, 7, 8, ''], [0, 6, 3, 'ENTER']],
];
const PAD_6128 = [
  [[1, 2, 1, 'f7'], [1, 3, 1, 'f8'], [0, 3, 1, 'f9']],
  [[2, 4, 1, 'f4'], [1, 4, 1, 'f5'], [0, 4, 1, 'f6']],
  [[1, 5, 1, 'f1'], [1, 6, 1, 'f2'], [0, 5, 1, 'f3']],
  [[1, 7, 1, 'f0'], [0, 0, 1, '↑'], [0, 7, 1, 'f.']],
  [[1, 0, 1, '←'], [0, 2, 1, '↓'], [0, 1, 1, '→']],
];

const MAIN_464 = [
  [...R1, [9, 7, 1.5, 'DEL']],
  [[8, 4, 1.75, 'TAB'], ...LETTERS_Q, [2, 2, 1.75, 'RETURN', 2]],
  [[8, 6, 1.75, 'CAPS LOCK'], ...LETTERS_A],
  [[2, 5, 2.25, 'SHIFT'], ...LETTERS_Z, [2, 5, 2.25, 'SHIFT']],
  [[null, null, 3], [5, 7, 9.5, ''], [2, 7, 1, 'CTRL']],
];
const CURSOR_464 = [
  [[null, null, 1], [0, 0, 1, '↑']],
  [[1, 0, 1, '←'], [1, 1, 1, 'COPY'], [0, 1, 1, '→']],
  [[null, null, 1], [0, 2, 1, '↓']],
];
const PAD_464 = [
  [[1, 2, 1, 'f7'], [1, 3, 1, 'f8'], [0, 3, 1, 'f9']],
  [[2, 4, 1, 'f4'], [1, 4, 1, 'f5'], [0, 4, 1, 'f6']],
  [[1, 5, 1, 'f1'], [1, 6, 1, 'f2'], [0, 5, 1, 'f3']],
  [[1, 7, 1, 'f0'], [0, 7, 1, 'f.'], [0, 6, 1, 'ENTER']],
];

export const KEYBOARD_LAYOUTS = {
  6128: { width: 18.75, height: 5, blocks: [{ col: 0, row: 0, rows: MAIN_6128 }, { col: 15.75, row: 0, rows: PAD_6128, pad: true }] },
  464: {
    width: 19,
    height: 7,
    blocks: [
      { col: 0, row: 2, rows: MAIN_464 },
      { col: 16, row: 0, rows: CURSOR_464, pad: true },
      { col: 16, row: 3, rows: PAD_464, pad: true },
    ],
  },
};

// Calls place({ line, bit, name, col, row, width, rows, pad }) for every key
// of the layout (key units, 0-based), and returns the layout's size.
export function forEachKey(style, place) {
  const layout = KEYBOARD_LAYOUTS[style] || KEYBOARD_LAYOUTS[6128];
  for (const block of layout.blocks) {
    block.rows.forEach((keys, r) => {
      let col = block.col;
      for (const [line, bit, width = 1, name, rows = 1] of keys) {
        if (line !== null) place({ line, bit, name, col, row: block.row + r, width, rows, pad: !!block.pad });
        col += width;
      }
    });
  }
  return { width: layout.width, height: layout.height };
}
