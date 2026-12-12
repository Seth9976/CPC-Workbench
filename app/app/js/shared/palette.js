// Colour tables and display constants for the UI (debugger, palette and
// sprite editors). The core has the same tables (core/src/palette.c);
// tools/emu/facade_test.mjs fails if they differ.

const CHAR_PIXEL_WIDTH = 16; // raster pixels per CRTC character (gatearray.js)

// What a monitor shows: a fixed window, 48 characters by 272 lines, that the
// standard overscan (R1=48 R2=50 R6=34 R7=35: x 16..783, y 16..287) fills
// exactly. The standard 40x25 picture (R0=63 R2=46 R3=14 R4=38 R7=30 puts it
// at x 80..719, y 56..255) has 4 characters of border left and right, 40
// lines above and 32 below. (It was centred on the standard picture, 36 and
// 36, until 2026-10-04, which cut 4 lines off every overscan screen; a Shaker
// screen checked against a photo of a real CTM can't tell 4 lines apart at
// the bezel.) Fixed rather than measured per frame, so the canvas doesn't
// change size when a program reprograms the CRTC, and the picture moves like
// it does on a monitor when R2/R7 move the syncs.
export const DISPLAY_X = 16;
export const DISPLAY_Y = 16;
export const DISPLAY_WIDTH = 48 * CHAR_PIXEL_WIDTH;
export const DISPLAY_HEIGHT = 272;

// --- Palette -----------------------------------------------------------
//
// The CPC gate array's colour DAC produces each of R/G/B at one of three
// intensity levels (0%/50%/100%). The 5-bit hardware colour value (0-31)
// written to the "set pen colour" function indexes directly into the table
// below. Verified against cpcwiki.eu's Gate Array page ("Palette sorted by
// Hardware Colour Numbers" table) -- confirmed to match all 32 entries
// exactly. (An older comment here cited cpctech.cpcwiki.de, which is now
// dead/squatted; that citation was unverifiable, but the table itself turns
// out to have been correct all along.) Several of the 32 hardware indices
// are documented duplicates of each other, matching real silicon.
const LEVEL = [0x00, 0x80, 0xff];
const PCT = { 0: 0, 50: 1, 100: 2 };
function rgb(rPct, gPct, bPct) { return [LEVEL[PCT[rPct]], LEVEL[PCT[gPct]], LEVEL[PCT[bPct]]]; }

export const PALETTE = [
  rgb(50, 50, 50),   // 0  White
  rgb(50, 50, 50),   // 1  White
  rgb(0, 100, 50),   // 2  Sea Green
  rgb(100, 100, 50), // 3  Pastel Yellow
  rgb(0, 0, 50),     // 4  Blue
  rgb(100, 0, 50),   // 5  Purple
  rgb(0, 50, 50),    // 6  Cyan
  rgb(100, 50, 50),  // 7  Pink
  rgb(100, 0, 50),   // 8  Purple
  rgb(100, 100, 50), // 9  Pastel Yellow
  rgb(100, 100, 0),  // 10 Bright Yellow
  rgb(100, 100, 100),// 11 Bright White
  rgb(100, 0, 0),    // 12 Bright Red
  rgb(100, 0, 100),  // 13 Bright Magenta
  rgb(100, 50, 0),   // 14 Orange
  rgb(100, 50, 100), // 15 Pastel Magenta
  rgb(0, 0, 50),     // 16 Blue
  rgb(0, 100, 50),   // 17 Sea Green
  rgb(0, 100, 0),    // 18 Bright Green
  rgb(0, 100, 100),  // 19 Bright Cyan
  rgb(0, 0, 0),      // 20 Black
  rgb(0, 0, 100),    // 21 Bright Blue
  rgb(0, 50, 0),     // 22 Green
  rgb(0, 50, 100),   // 23 Sky Blue
  rgb(50, 0, 50),    // 24 Magenta
  rgb(50, 100, 50),  // 25 Pastel Green
  rgb(50, 100, 0),   // 26 Lime
  rgb(50, 100, 100), // 27 Pastel Cyan
  rgb(50, 0, 0),     // 28 Red
  rgb(50, 0, 100),   // 29 Mauve
  rgb(50, 50, 0),    // 30 Yellow
  rgb(50, 50, 100),  // 31 Pastel Blue
];

// Monochrome monitors (GT64/GT65 green, or grey) show brightness only. The
// CPC's brightness order is its firmware colour number, 3R + 9G + B out of
// 26 (MAME amstrad_green_palette: "the green brightness is equal to the
// firmware colour index"); the same weighting works for the Plus's 4-bit
// levels.
export const MONITORS = ['colour', 'green', 'grey'];
export function monitorRgb(monitor, rgb) {
  if (monitor === 'colour') return rgb;
  const v = Math.round((3 * rgb[0] + 9 * rgb[1] + rgb[2]) / 13);
  return monitor === 'green' ? [0, v, 0] : [v, v, v];
}

// Hardware colour index -> 4-bit R,G,B as the ASIC stores it (MAME
// amstrad_palette levels 0x00/0x60/0xFF -> nibbles 0/6/F).
export const HW_COLOUR_RGB4 = [
  [6, 6, 6], [6, 6, 6], [0, 15, 6], [15, 15, 6], [0, 0, 6], [15, 0, 6], [0, 6, 6], [15, 6, 6],
  [15, 0, 6], [15, 15, 6], [15, 15, 0], [15, 15, 15], [15, 0, 0], [15, 0, 15], [15, 6, 0], [15, 6, 15],
  [0, 0, 6], [0, 15, 6], [0, 15, 0], [0, 15, 15], [0, 0, 0], [0, 0, 15], [0, 6, 0], [0, 6, 15],
  [6, 0, 6], [6, 15, 6], [6, 15, 0], [6, 15, 15], [6, 0, 0], [6, 0, 15], [6, 6, 0], [6, 6, 15],
];
