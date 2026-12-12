// The UI's table of cross-model (464 / 664 / 6128, 464 Plus / 6128 Plus /
// GX4000) differences: labels, ROMs, keyboard style, and the hardware
// fields the menus need. Nothing in the UI should branch on "which model"
// -- it should read configuration from here instead. The core has its own
// table (MODELS in core/src/machine.c); tools/emu/facade_test.mjs fails if
// the fields both have (RAM, ASIC, CRTC, FDC/tape/keyboard, ROM slots)
// disagree.

// The names the firmware shows at power-on, by port B links LK1-3.
export const MAKER_NAMES = ['Isp', 'Triumph', 'Saisho', 'Solavox', 'Awa', 'Schneider', 'Orion', 'Amstrad'];

const PLUS_ASIC = {
  paletteBits: 12,
  paletteEntries: 32,
  spriteCount: 16,
  spriteSize: 16,
  dmaChannels: 3,
};

export const MODELS = {
  cpc464: {
    id: 'cpc464',
    label: 'Amstrad CPC 464',
    ramBanks: 4,              // 4 x 16KB = 64KB
    hasAsic: false,
    crtcType: 1, // UM6845R
    diskDrives: 0,            // no built-in FDC on a stock 464; drive still usable if attached
    roms: [
      { role: 'os',    label: 'OS ROM (Lower)',       sizeBytes: 16384, required: true },
      { role: 'basic', label: 'BASIC ROM (Upper 0)',  sizeBytes: 16384, required: true },
      // A DDI-1 disk interface: the FDC is always decoded, and AMSDOS in
      // slot 7 is what the DDI-1 added. Without it a 464 has no way to load.
      { role: 'amsdos', label: 'AMSDOS ROM (Upper 7, optional: DDI-1 disk interface)', sizeBytes: 16384, required: false },
    ],
    upperRomMap: { 0: 'basic', 7: 'amsdos' },
    keyboardStyle: '464',
  },

  cpc664: {
    id: 'cpc664',
    label: 'Amstrad CPC 664',
    ramBanks: 4,              // 64KB, with the disc drive built in
    hasAsic: false,
    crtcType: 1,
    diskDrives: 1,
    roms: [
      { role: 'os',     label: 'OS ROM (Lower, 664)',       sizeBytes: 16384, required: true },
      { role: 'basic',  label: 'BASIC 1.1 ROM (Upper 0, 664)', sizeBytes: 16384, required: true },
      { role: 'amsdos', label: 'AMSDOS ROM (Upper 7)',      sizeBytes: 16384, required: true },
    ],
    upperRomMap: { 0: 'basic', 7: 'amsdos' },
    keyboardStyle: '464', // the 464's key arrangement, cursor keys in a cross
  },

  cpc6128: {
    id: 'cpc6128',
    label: 'Amstrad CPC 6128',
    ramBanks: 8,              // 8 x 16KB = 128KB
    hasAsic: false,
    crtcType: 1, // UM6845R
    diskDrives: 1,
    roms: [
      { role: 'os',     label: 'OS ROM (Lower)',       sizeBytes: 16384, required: true },
      { role: 'basic',  label: 'BASIC ROM (Upper 0)',  sizeBytes: 16384, required: true },
      { role: 'amsdos', label: 'AMSDOS ROM (Upper 7)', sizeBytes: 16384, required: true },
    ],
    upperRomMap: { 0: 'basic', 7: 'amsdos' },
    keyboardStyle: '6128',
  },

  cpc6128plus: {
    id: 'cpc6128plus',
    label: 'Amstrad CPC 6128 Plus',
    ramBanks: 8,
    hasAsic: true,
    crtcType: 3, // AMS40489, integrated in the ASIC
    diskDrives: 1,
    roms: [
      { role: 'os',     label: 'OS+BASIC ROM (Plus combined, 32KB)', sizeBytes: 32768, required: true },
      { role: 'amsdos', label: 'AMSDOS ROM',                         sizeBytes: 16384, required: true },
    ],
    // A 32KB combined image is split at load time: first 16KB -> lower OS,
    // second 16KB -> upper bank 0 (BASIC).
    upperRomMap: { 0: 'os', 7: 'amsdos' },
    keyboardStyle: '6128',
    asic: PLUS_ASIC,
  },

  cpc464plus: {
    id: 'cpc464plus',
    label: 'Amstrad CPC 464 Plus',
    ramBanks: 4,
    hasAsic: true,
    crtcType: 3,
    diskDrives: 0,            // a tape deck instead
    roms: [
      { role: 'os',     label: 'OS+BASIC ROM (Plus combined, 32KB)', sizeBytes: 32768, required: true },
      { role: 'amsdos', label: 'AMSDOS ROM (optional: disk interface)', sizeBytes: 16384, required: false },
    ],
    upperRomMap: { 0: 'os', 7: 'amsdos' },
    keyboardStyle: '6128',
    asic: PLUS_ASIC,
  },

  // The console: a Plus without keyboard, tape or disk, which runs
  // cartridges only.
  gx4000: {
    id: 'gx4000',
    label: 'Amstrad GX4000',
    ramBanks: 4,
    hasAsic: true,
    crtcType: 3,
    diskDrives: 0,
    roms: [],
    upperRomMap: {},
    needsCartridge: true,
    keyboard: false,          // only the joystick ports (matrix line 9)
    fdc: false,
    tape: false,
    asic: PLUS_ASIC,
  },
};

export function getModel(id) {
  const model = MODELS[id];
  if (!model) throw new Error(`Unknown model id: ${id}`);
  return model;
}

export const DEFAULT_MODEL_ID = 'cpc6128';
