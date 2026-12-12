import { DEFAULT_MODEL_ID } from './shared/models.js';
import { loadCore } from './emu/emu.js';
import { computeFramesToRun, FRAME_MS, MAX_CATCHUP_FRAMES } from './shared/pacing.js';
import { Keyboard } from './io/keyboard.js';
import { Joystick } from './io/joystick.js';
import { isZip, listZip, readZipEntry, countMatching } from './io/zip.js';
import { MODELS, MAKER_NAMES } from './shared/models.js';
import { isMultifaceRom } from './shared/multiface.js';
import { loadCachedRom, storeRom, loadBoardRoms, storeBoardRom, deleteBoardRom } from './io/romstore.js';
import { prepareUpperRom, parseRomHeader } from './shared/romheader.js';
import { fetchServerRom } from './io/serverroms.js';
import { autorunCommand } from './shared/autorun.js';
import keymap from './io/keymap.js';
import { readKeyTables, detectLayout, charMap, LAYOUT_NAMES, findKeyWorkspace, firmwareCapsLock, firmwareShiftLock, readRamKeyTables } from './io/cpckeys.js';
import { RomLoader } from './io/romloader.js';
import { CartridgeUi } from './io/cartridgeui.js';
import { DiskUi } from './io/diskui.js';
import { TapeUi } from './io/tapeui.js';
import { saveFileAs } from './io/filesave.js';
import { VideoCanvas } from './io/video_canvas.js';
import { Audio } from './io/audio.js';
import { DiskSound } from './io/disksound.js';
import { VideoRecorder } from './io/videorecorder.js';
import { WavRecorder } from './io/wav.js';
import { YmRecorder } from './io/ym.js';
import { Menu } from './ui/menu.js';
import { QuickBar } from './ui/quickbar.js';
import { initUpdateToast } from './ui/updatetoast.js';
import { Ui } from './ui/ui.js';
import { askNumber } from './ui/pickdialog.js';
import { AsmEditor } from './ui/asmeditor.js';
import { CartWindow } from './ui/cartwindow.js';
import { BasicEditor } from './ui/basiceditor.js';
import { PrinterWindow } from './ui/printerwindow.js';
import { SpriteWindow } from './ui/spritewindow.js';
import { SoftSpriteWindow } from './ui/swspritewindow.js';
import { FontWindow } from './ui/fontwindow.js';
import { ScreenWindow } from './ui/screenwindow.js';
import { PaletteWindow } from './ui/palettewindow.js';
import { DiskFilesWindow } from './ui/diskfileswindow.js';
import { SectorWindow } from './ui/sectorwindow.js';
import { DebugWindow } from './ui/debugwindow.js';
import { ProfilerWindow } from './ui/profilerwindow.js';
import { SearchWindow } from './ui/searchwindow.js';
import { KeyboardWindow } from './ui/keyboardwindow.js';
import { RemapWindow } from './ui/remapwindow.js';
import { RomBoardDialog } from './ui/romboard.js';
import { StateSlotsDialog } from './ui/stateslots.js';
import { storeSlot, loadSlots, forgetSlot } from './io/statestore.js';

// The emulation core: the C core compiled to WebAssembly, behind the
// facade in js/emu/ (all the rest of the page uses).
const core = await loadCore().catch((err) => {
  const banner = document.getElementById('error-banner');
  banner.textContent = `The emulator couldn't start: ${err.message}. It needs a browser with WebAssembly.`;
  banner.hidden = false;
  throw err;
});
console.info(`Emulation core: ${core.name}`);

const keyboard = new Keyboard();
keyboard.setLayout(keymap);
keyboard.attach();
const joystick = new Joystick(keyboard);

// Small per-browser preferences (not machine state).
const settings = (() => {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem('cpcemu.settings')) || {}; } catch { /* private mode etc. */ }
  return {
    get: (key, fallback) => (key in saved ? saved[key] : fallback),
    set: (key, value) => {
      saved[key] = value;
      try { localStorage.setItem('cpcemu.settings', JSON.stringify(saved)); } catch { /* ignore */ }
    },
  };
})();

const ui = new Ui();
const videoCanvas = new VideoCanvas(document.getElementById('screen'));
window.__cpcVideo = videoCanvas; // devtools and tools/emu/browser_smoke.mjs, like __cpcEmu
const audio = new Audio();
const diskSound = new DiskSound();
// Real drive recordings (sounds/floppy/README.md); synthesized until loaded.
diskSound.loadSamples('sounds/floppy/35_').catch((err) => console.warn('Disk drive sounds: using the synthesized ones --', err.message));
window.__cpcAudio = audio; // devtools inspection, like __cpcEmu below

let machine = null;
let requiredRomsReady = false;
let cartridgeLoaded = false;
let romsReady = false; // derived: requiredRomsReady || (cartridge loaded on an ASIC model)
let paused = false;
// Set by the BASIC editor while it types a listing in: run as many frames
// as fit in ~12ms per animation frame instead of real-time pacing.
let turbo = false;
// The same fast-forward, toggled by the user (Debug > Warp Speed).
let warp = false;
// Debug > Speed, as a fraction (0.01-4). Sound plays only at 1; other
// speeds drain it like Warp. Not saved: every visit starts at 100%.
let speed = 1;
let monitor = 'colour'; // Machine > Monitor
let stereo = false; // Machine > Sound
// Breakpoints and stepping (Debug > Debugger); follows the machine across
// model switches.
const dbg = new core.Debugger();
window.__cpcDebugger = dbg; // devtools, like __cpcEmu
let debugWindow = null; // DebugWindow, created below
let profilerWindow = null; // ProfilerWindow, created below
let searchWindow = null; // SearchWindow, created below
let spriteWindow = null; // SpriteWindow, created below
let softSpriteWindow = null; // SoftSpriteWindow, created below
let fontWindow = null; // FontWindow, created below
let cartWindow = null; // CartWindow, created below (the Cartridge panel opens it)
let paletteWindow = null; // PaletteWindow, created below

// A loaded cartridge's own bank 0 fully replaces the lower ROM at reset (see
// memory.js/cpr.js) exactly as real Plus/GX4000 hardware boots into a
// cartridge -- so once one is loaded, the internal OS+AMSDOS ROM dump isn't
// actually needed to run (most cartridge games are self-contained and never
// call into the firmware). This mirrors the no-hassle cartridge experience
// other emulators (e.g. WinAPE) have, which comes from THEM bundling
// Amstrad's freely-redistributable ROMs internally rather than not needing
// them -- this project deliberately never bundles ROM binaries (see
// romloader.js), so relaxing this requirement is what gets an equivalent
// experience for cartridge-only play here.
function updateRomsReady() {
  romsReady = machine && machine.model.needsCartridge
    ? cartridgeLoaded
    : requiredRomsReady || (!!machine && machine.model.hasAsic && cartridgeLoaded);
  // A cartridge in a Plus holds the OS, BASIC and AMSDOS: the machine reads
  // none of the ROM files then (memory.c), so the panel is greyed out.
  if (machine) {
    const noRoms = !machine.model.roms.length;
    menu.setSubmenuEnabled('roms-submenu', !noRoms && !(machine.model.hasAsic && cartridgeLoaded),
      noRoms ? `The ${machine.model.label} has no ROMs` : 'A cartridge holds the OS, BASIC and AMSDOS: eject it to use these');
  }
  // The first boot also waits for the Upper ROMs board (a moment).
  if (romsReady && !romBoardLoaded) romsReady = false;
  else if (romsReady) ui.hideRomBanner();
  else if (machine) ui.showRomBanner(machine.model.label, { canUseCartridge: machine.model.hasAsic, cartridgeOnly: !!machine.model.needsCartridge });
}

const machineProxy = {
  insertDiskFromBytes: (buf, drive) => machine.insertDiskFromBytes(buf, drive),
  insertBlankDisk: (drive, format) => machine.insertBlankDisk(drive, format),
  setDiskWriteProtected: (drive, on) => machine.setDiskWriteProtected(drive, on),
  isDiskWriteProtected: (drive) => machine.isDiskWriteProtected(drive),
  diskInfo: (drive) => machine.diskInfo(drive),
  markDiskDirty: (drive) => machine.markDiskDirty(drive),
  ejectDisk: (drive) => machine.ejectDisk(drive),
  saveDiskBytes: (drive) => machine.saveDiskBytes(drive),
  isDiskDirty: (drive) => machine.isDiskDirty(drive),
  clearDiskDirty: (drive) => machine.clearDiskDirty(drive),
  getDiskActivity: () => machine.getDiskActivity(),
};

const romLoader = new RomLoader(document.getElementById('rom-panel'), {
  onRomLoaded: (role, bytes) => {
    if (!machine) return;
    machine.loadRom(role, bytes);
    if (role === 'os') updateKeyLayout();
  },
  onReadyChange: (ready) => {
    requiredRomsReady = ready;
    updateRomsReady();
  },
  // Clear cached ROMs forgets the cartridges too: the server's comes back.
  onCleared: () => { if (machine) cartridgeUi.clearedCache(); },
});

const cartridgeUi = new CartridgeUi(document.getElementById('cartridge-panel'), {
  onCartridgeLoaded: (bytes) => {
    if (machine) machine.loadCartridge(bytes);
    updateKeyLayout();
    cartridgeLoaded = true;
    updateRomsReady();
  },
  onCartridgeEjected: () => {
    if (machine) machine.ejectCartridge();
    updateKeyLayout();
    cartridgeLoaded = false;
    updateRomsReady();
  },
  onReset: () => { if (machine) machine.reset(); },
});

const diskUi = new DiskUi({
  statusEl: document.getElementById('status-disk'),
  activityEl: document.getElementById('disk-activity'),
  onError: (msg) => ui.showError(msg),
  onAction: () => menu._closeAll(),
}, machineProxy);

function setRememberDisks(on) {
  diskUi.setRemember(on);
  settings.set('rememberDisks', on);
  document.getElementById('disk-remember').textContent = `Remember Disks: ${on ? 'On' : 'Off'}`;
}
document.getElementById('disk-remember').addEventListener('click', () => { menu._closeAll(); setRememberDisks(!diskUi.remember); });

// The brand goes to the website: this tab's machine, unsaved editors and
// disks that weren't saved would be lost, so ask first. Ctrl/Cmd/Shift/
// middle-click open a new tab or window and leave this one alone.
// The desktop app opens the website in the browser instead (desktop/main.js).
document.getElementById('brand-link').addEventListener('click', (e) => {
  if (window.cpcDesktop || e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
  if (!confirm('Leave the emulator for the CPC Workbench website? The running machine and any unsaved work (editors, disks not saved) will be lost.')) e.preventDefault();
});
setRememberDisks(settings.get('rememberDisks', true));
// The dev site (cpcworkbench-dev) says so next to the version, like a dev
// build of the desktop app (desktop/Makefile stage patches its copy).
if (/^cpcworkbench-dev\./.test(location.hostname)) {
  const ver = document.querySelector('#menu-bar .version');
  if (ver && !ver.textContent.endsWith('-dev')) ver.textContent += '-dev';
}

// Disk > Fast Disk Loading: flat out while the drive is busy (see
// Machine.isDiskActive), like the tape's Fast Loading.
let fastDisk = false;
function setFastDisk(on) {
  fastDisk = on;
  settings.set('fastDisk', on);
  document.getElementById('disk-fast').textContent = `Fast Disk Loading: ${on ? 'On' : 'Off'}`;
}
document.getElementById('disk-fast').addEventListener('click', () => { menu._closeAll(); setFastDisk(!fastDisk); });
setFastDisk(settings.get('fastDisk', false));

let fastTape = true;
const tapeUi = new TapeUi({
  statusEl: document.getElementById('status-tape'),
  onError: (msg) => ui.showError(msg),
  getMachine: () => machine,
  onFastLoadingChange: (on) => { fastTape = on; settings.set('fastTape', on); },
});
tapeUi.setFastLoading(settings.get('fastTape', true));

function switchModel(modelId) {
  // Disks stay in their drives, and the tape in its deck, across a model
  // switch or power cycle.
  const media = machine ? machine.detachMedia() : null;
  machine = new core.Emu({ modelId, keyboard, ramKB: ramKBFor(modelId), crtcType: crtcSetting, jumpers, media });
  settings.set('model', modelId);
  if (!media) machine.printerConnected = settings.get('printerConnected', false);
  machine.setMonitor(monitor);
  machine.setStereo(stereo);
  if (amxMouseOn) machine.setMouse(true);
  diskSound.attach(machine.driveSource);
  // Debug aid: lets a live browser session be inspected from devtools
  // console the same way headless-repro scripts inspect a Node-side
  // machine, e.g. `__cpcEmu.fields()['gateArray.penIndex']` -- needed when
  // a bug reproduces live but not in a headless script, to compare actual
  // live state against what the headless harness sees instead of guessing.
  window.__cpcEmu = machine;
  machine.attachDebugger(dbg);
  if (profilerWindow) profilerWindow.onMachineChanged();
  if (searchWindow) searchWindow.onMachineChanged();
  applyRomBoard();
  requiredRomsReady = false;
  cartridgeLoaded = false;
  ui.hideError();
  ui.setModelLabel(machine.model.label);
  updateKeyLayout();
  updateMemoryLabel();
  updateCrtcLabel();
  updateJumpersLabel();
  applyMultiface();
  keyboardWindow.setStyle(machine.model.keyboardStyle || '6128');
  remapWindow.setStyle(machine.model.keyboardStyle || '6128');
  menu.setMachineLabel(machine.model.label);
  menu.setSubmenuEnabled('cartridge-submenu', machine.model.hasAsic, 'Cartridges need a Plus model or the GX4000');
  menu.setMenuEnabled('disk', machine.model.fdc !== false, 'The GX4000 has no disk drive');
  menu.setMenuEnabled('tape', machine.model.tape !== false, 'The GX4000 has no tape deck');
  document.getElementById('keyboard-show').disabled = machine.model.keyboard === false;
  updateRomBoardLabel();
  romBoardDialog.refresh();
  updateRomsReady();
  // Resolves once cached ROMs for the new model have been applied.
  return Promise.all([romLoader.setModel(machine.model), cartridgeUi.setModel(machine.model)]);
}

// Machine > CRTC: which 6845 a 464/6128 has (they shipped with types 0, 1
// and 2; a power cycle applies it). The Plus's is part of its ASIC.
let crtcSetting = settings.get('crtcType', 1);
function updateCrtcLabel() {
  document.getElementById('crtc-label').textContent = `Type ${machine.crtcType}`;
  menu.setSubmenuEnabled('crtc-submenu', !machine.model.hasAsic, 'The Plus\'s CRTC is part of its ASIC (type 3)');
}
document.querySelectorAll('[data-crtc-type]').forEach((btn) => {
  btn.addEventListener('click', () => {
    menu._closeAll();
    crtcSetting = Number(btn.dataset.crtcType);
    settings.set('crtcType', crtcSetting);
    if (machine.crtcType !== crtcSetting && !machine.model.hasAsic) switchModel(machine.model.id);
  });
});

// Machine > Jumpers: the port B links a CPC was built with -- LK4 picks
// 50 or 60 Hz, LK1-3 the name shown at power-on. A power cycle applies them.
let jumpers = { refresh50: settings.get('refresh50', true), maker: settings.get('maker', 7) };
function updateJumpersLabel() {
  document.getElementById('jumpers-label').textContent = `${jumpers.refresh50 ? 50 : 60} Hz, ${MAKER_NAMES[jumpers.maker]}`;
}
function setJumpers(change) {
  const next = { ...jumpers, ...change };
  if (next.refresh50 === jumpers.refresh50 && next.maker === jumpers.maker) return;
  jumpers = next;
  settings.set('refresh50', jumpers.refresh50);
  settings.set('maker', jumpers.maker);
  switchModel(machine.model.id);
}
document.querySelectorAll('[data-refresh]').forEach((btn) => btn.addEventListener('click', () => {
  menu._closeAll();
  setJumpers({ refresh50: btn.dataset.refresh === '50' });
}));
document.querySelectorAll('[data-maker]').forEach((btn) => btn.addEventListener('click', () => {
  menu._closeAll();
  setJumpers({ maker: Number(btn.dataset.maker) });
}));

// Machine > Multiface II: the freeze cartridge (core/multiface.js). Its ROM
// is the user's, cached like the others; plugging it in or out needs no
// power cycle. Not on the Plus models, whose ASIC it doesn't know.
let multifaceRom = null;
let multifaceOn = settings.get('multiface', false);
function applyMultiface() {
  const fits = !machine.model.hasAsic;
  const want = multifaceOn && multifaceRom && fits;
  if (want && !machine.hasMultiface) machine.setMultiface(multifaceRom);
  else if (!want && machine.hasMultiface) machine.setMultiface(null);
  menu.setSubmenuEnabled('multiface-submenu', fits, 'The Multiface II is for the CPC 464, 664 and 6128');
  document.getElementById('multiface-label').textContent = !multifaceRom ? 'No ROM' : multifaceOn ? 'On' : 'Off';
  document.getElementById('multiface-toggle').textContent = `Plugged In: ${multifaceOn ? 'On' : 'Off'}`;
  document.getElementById('multiface-toggle').disabled = !multifaceRom;
  document.getElementById('multiface-stop').disabled = !machine.hasMultiface;
}
document.getElementById('multiface-toggle').addEventListener('click', () => {
  menu._closeAll();
  multifaceOn = !multifaceOn;
  settings.set('multiface', multifaceOn);
  applyMultiface();
});
document.getElementById('multiface-rom-input').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  menu._closeAll();
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!isMultifaceRom(bytes)) { ui.showError(`"${file.name}" is not a Multiface II ROM (8K, with "MULTIFACE 2" inside)`); return; }
  multifaceRom = bytes;
  multifaceOn = true;
  settings.set('multiface', true);
  if (machine.hasMultiface) machine.setMultiface(null); // a new ROM: plug it in again
  applyMultiface();
  storeRom('any', 'multiface', bytes).catch((err) => console.warn('Could not cache the Multiface ROM', err));
});
document.getElementById('multiface-stop').addEventListener('click', () => {
  menu._closeAll();
  machine.pressMultifaceStop();
  setPaused(false);
});
// The cached upload, else the one in the server's roms/ (serverroms.js).
loadCachedRom(null, 'multiface')
  .catch((err) => { console.warn('Multiface ROM cache lookup failed', err); return null; })
  .then(async (rec) => {
    const bytes = rec ? rec.data : await fetchServerRom(null, 'multiface');
    if (bytes && isMultifaceRom(bytes) && !multifaceRom) { multifaceRom = bytes; applyMultiface(); }
  });

// Machine > Upper ROMs: a ROM board on the expansion port (core
// cpc_load_upper_rom), slots 1-15, the same on every model and kept in
// this browser (romstore.js). switchModel() plugs it into each new machine
// before its first frame; changes reach the firmware at the next reset.
const romBoard = new Map(); // slot -> { slot, fileName, data, enabled }
let romBoardLoaded = false;
const hasExpansionPort = () => machine.model.keyboard !== false; // not the GX4000
function applyRomBoard() {
  if (!hasExpansionPort()) return;
  for (let slot = 1; slot <= 15; slot++) {
    const rec = romBoard.get(slot);
    machine.setUpperRom(slot, rec?.enabled ? rec.data : null);
  }
}
function updateRomBoardLabel() {
  const on = [...romBoard.values()].filter((r) => r.enabled).length;
  document.getElementById('romboard-label').textContent = on ? ` (${on})` : '';
  const btn = document.getElementById('romboard-open');
  btn.disabled = !hasExpansionPort();
  btn.title = btn.disabled ? 'The GX4000 has no expansion port' : 'Plug your own ROMs (Maxam, Protext, Utopia...) into upper ROM slots 1-15';
}
const romBoardDialog = new RomBoardDialog({
  getBoard: () => romBoard,
  getModel: () => machine.model,
  onLoad: async (slot, file) => {
    let data;
    try {
      data = prepareUpperRom(new Uint8Array(await file.arrayBuffer()));
    } catch (err) {
      ui.showError(`"${file.name}" isn't an upper ROM: ${err.message}`);
      return false;
    }
    const rec = { slot, fileName: file.name, data, enabled: true };
    romBoard.set(slot, rec);
    machine.setUpperRom(slot, data);
    updateRomBoardLabel();
    storeBoardRom(rec).catch((err) => console.warn('Could not keep the upper ROM', err));
    if (!parseRomHeader(data)) console.warn(`${file.name}: no ROM header at &C000, the firmware won't see it`);
    return true;
  },
  onRemove: (slot) => {
    romBoard.delete(slot);
    machine.setUpperRom(slot, null);
    updateRomBoardLabel();
    deleteBoardRom(slot).catch((err) => console.warn('Could not remove the upper ROM', err));
  },
  onToggle: (slot, on) => {
    const rec = romBoard.get(slot);
    rec.enabled = on;
    machine.setUpperRom(slot, on ? rec.data : null);
    updateRomBoardLabel();
    storeBoardRom(rec).catch((err) => console.warn('Could not keep the upper ROM', err));
  },
  onReset: () => machine.reset(),
});
document.getElementById('romboard-open').addEventListener('click', () => { menu._closeAll(); romBoardDialog.open(); });
loadBoardRoms()
  .catch((err) => { console.warn('Upper ROM lookup failed', err); return []; })
  .then((recs) => {
    for (const r of recs) if (r.slot >= 1 && r.slot <= 15 && r.data?.length === 16384) romBoard.set(r.slot, r);
    romBoardLoaded = true;
    if (machine) { applyRomBoard(); updateRomBoardLabel(); updateRomsReady(); }
  });

// Machine > Light Pen: while on, holding the mouse button (or a finger) on
// the screen puts a light pen there. The canvas shows the Gate Array's
// fixed monitor window, so the pointer maps linearly onto raster pixels.
let lightPenOn = false;
function setLightPen(on) {
  if (on && amxMouseOn) setAmxMouse(false);
  lightPenOn = on;
  document.getElementById('lightpen-toggle').textContent = `Light Pen (mouse): ${on ? 'On' : 'Off'}`;
  document.getElementById('screen').classList.toggle('lightpen', on);
  if (!on && machine) machine.setLightPen(null);
}
document.getElementById('lightpen-toggle').addEventListener('click', () => { menu._closeAll(); setLightPen(!lightPenOn); });
{
  const screen = document.getElementById('screen');
  const aim = (e) => {
    const frame = machine.getFrameBuffer();
    const r = screen.getBoundingClientRect();
    const x = Math.floor(frame.offsetX + ((e.clientX - r.left) / r.width) * frame.visibleWidth);
    const y = Math.floor(frame.offsetY + ((e.clientY - r.top) / r.height) * frame.visibleHeight);
    machine.setLightPen({ x, y });
  };
  screen.addEventListener('pointerdown', (e) => {
    if (!lightPenOn || !machine || e.button !== 0) return;
    screen.setPointerCapture(e.pointerId);
    aim(e);
  });
  screen.addEventListener('pointermove', (e) => { if (lightPenOn && machine && screen.hasPointerCapture(e.pointerId)) aim(e); });
  const lift = () => { if (machine) machine.setLightPen(null); };
  screen.addEventListener('pointerup', lift);
  screen.addEventListener('pointercancel', lift);
}

// Machine > AMX Mouse: the PC mouse as an AMX mouse on the joystick port
// (core/src/amxmouse.c turns moves into pulses on line 9). Clicking the
// screen locks the pointer to it; Esc gives it back. Each 2 px of movement
// is a mickey; the left, right and middle buttons are line 9 bits 4, 5, 6.
// Not with the light pen, which also takes the mouse on the screen.
const MOUSE_PX_PER_MICKEY = 2;
let amxMouseOn = false;
function setAmxMouse(on, quiet = false) {
  if (on && lightPenOn) setLightPen(false);
  amxMouseOn = on;
  settings.set('amxMouse', on);
  document.getElementById('amxmouse-toggle').textContent = `AMX Mouse: ${on ? 'On' : 'Off'}`;
  document.getElementById('screen').classList.toggle('amxmouse', on);
  if (machine) machine.setMouse(on);
  if (!on && document.pointerLockElement) document.exitPointerLock();
  if (on && !quiet) flashKeyboardNote('click the screen to use the mouse, Esc gives it back');
}
document.getElementById('amxmouse-toggle').addEventListener('click', () => { menu._closeAll(); setAmxMouse(!amxMouseOn); });
setAmxMouse(settings.get('amxMouse', false), true);
{
  const screen = document.getElementById('screen');
  const BUTTON_BITS = [0x10, 0x40, 0x20]; // MouseEvent.button 0 left, 1 middle, 2 right
  let restX = 0, restY = 0, buttons = 0;
  const locked = () => amxMouseOn && document.pointerLockElement === screen;
  const setButtons = (b) => { buttons = b; if (machine) machine.mouseButtons(b); };
  screen.addEventListener('click', () => {
    if (amxMouseOn && !document.pointerLockElement) screen.requestPointerLock();
  });
  screen.addEventListener('contextmenu', (e) => { if (amxMouseOn) e.preventDefault(); });
  document.addEventListener('pointerlockchange', () => {
    restX = restY = 0;
    if (!locked()) setButtons(0);
  });
  document.addEventListener('mousemove', (e) => {
    if (!locked() || !machine) return;
    restX += e.movementX;
    restY += e.movementY;
    const dx = Math.trunc(restX / MOUSE_PX_PER_MICKEY), dy = Math.trunc(restY / MOUSE_PX_PER_MICKEY);
    restX -= dx * MOUSE_PX_PER_MICKEY;
    restY -= dy * MOUSE_PX_PER_MICKEY;
    if (dx || dy) machine.mouseMove(dx, dy);
  });
  document.addEventListener('mousedown', (e) => { if (locked()) setButtons(buttons | (BUTTON_BITS[e.button] || 0)); });
  document.addEventListener('mouseup', (e) => { if (locked()) setButtons(buttons & ~(BUTTON_BITS[e.button] || 0)); });
}

// Machine > Memory: total RAM with an expansion fitted, 0 for the model's
// own (a power cycle applies it). Expansion pages include a 6128's own
// second 64K, so the sizes are 128K (464 only), 320K and 576K.
let ramSetting = settings.get('ramKB', 0);
function ramKBFor(modelId) {
  return Math.max(MODELS[modelId].ramBanks * 16, ramSetting);
}
function updateMemoryLabel() {
  document.getElementById('memory-label').textContent = `${machine.ramKB}K`;
  document.querySelector('[data-ram-kb="128"]').disabled = machine.model.ramBanks !== 4;
}
document.querySelectorAll('[data-ram-kb]').forEach((btn) => {
  btn.addEventListener('click', () => {
    menu._closeAll();
    ramSetting = Number(btn.dataset.ramKb);
    settings.set('ramKB', ramSetting);
    if (machine.ramKB !== ramKBFor(machine.model.id)) switchModel(machine.model.id);
  });
});

// The CPC's keyboard layout comes from its firmware's key tables (see
// io/cpckeys.js), so it follows whichever OS ROM or Plus cartridge is in.
let keyLayoutName = 'no ROM';
// The firmware's key workspace in RAM (CAPS LOCK, SHIFT LOCK, the RAM key tables).
let keyWorkspace = null;
keyboard.typer.capsLock = () => !!machine && firmwareCapsLock((a) => machine.readBase(a), keyWorkspace);
keyboard.typer.shiftLock = () => !!machine && firmwareShiftLock((a) => machine.readBase(a), keyWorkspace);

// The layout comes from the ROM's key tables; what each key types (By
// Character, Paste, the on-screen keycaps) from the firmware's RAM copy
// while it is intact, so KEY DEF is followed (refreshKeyTables, checked
// twice a second), from the ROM's otherwise.
let romKeyTables = null;
let keyLayout = 'en';
let keyTablesSig = null;
function updateKeyLayout() {
  romKeyTables = machine ? readKeyTables(machine.keyTableSource()) : null;
  keyWorkspace = machine ? findKeyWorkspace(machine.keyTableSource()) : null;
  keyLayout = detectLayout(romKeyTables);
  keyLayoutName = romKeyTables ? LAYOUT_NAMES[keyLayout] : 'no ROM';
  keyTablesSig = null;
  refreshKeyTables();
  document.getElementById('keyboard-layout-note').textContent = `CPC layout: ${keyLayoutName}`;
  updateKeyboardStatus();
}
function refreshKeyTables() {
  const ram = machine ? readRamKeyTables((a) => machine.readBase(a), keyWorkspace) : null;
  const tables = ram || romKeyTables;
  const sig = tables ? `${tables.normal}|${tables.shift}` : '';
  if (sig === keyTablesSig) return;
  keyTablesSig = sig;
  keyboard.setCharMap(charMap(tables, keyLayout));
  keyboardWindow.setTables(tables, keyLayout);
  remapWindow.setTables(tables, keyLayout);
}

// Keyboard > By Position / By Character (see io/keyboard.js).
const KEY_MAPPING_LABELS = { position: 'By Position', character: 'By Character' };
function setKeyMapping(mode) {
  if (!(mode in KEY_MAPPING_LABELS)) mode = 'position';
  keyboard.setMode(mode);
  menu.setKeyboardLabel(KEY_MAPPING_LABELS[mode]);
  settings.set('keyMapping', mode);
  updateKeyboardStatus();
  if (keyboardWindow.isOpen) keyboardWindow.open();
}

const keyboardWindow = new KeyboardWindow({
  keyboard,
  releaseKeys: () => keyboard.releaseAll(),
  getLayoutName: () => keyLayoutName,
  getMappingName: () => (keyboard.mode === 'character' ? 'type by character' : 'by position'),
  getKeyboardStyle: () => (machine && machine.model.keyboardStyle) || '6128',
});
// Keyboard > Remap Keys: PC key -> CPC key, kept in the settings.
const remapWindow = new RemapWindow({
  releaseKeys: () => keyboard.releaseAll(),
  getKeyboardStyle: () => (machine && machine.model.keyboardStyle) || '6128',
  getMap: () => settings.get('keyRemap', {}),
  setMap: (map) => { settings.set('keyRemap', map); keyboard.setUserMap(map); },
});
keyboard.setUserMap(settings.get('keyRemap', {}));

// Status bar: layout and mapping, or what's left of a paste.
let keyStatusNote = null;
let keyStatusNoteTimer = 0;
let lastTypingLeft = 0;
function updateKeyboardStatus() {
  const left = keyboard.typer.remaining;
  if (left > 0) ui.setKeyboardLabel(`typing, ${left} left (Esc stops)`);
  else if (keyStatusNote) ui.setKeyboardLabel(keyStatusNote);
  else ui.setKeyboardLabel(`${keyLayoutName}, ${KEY_MAPPING_LABELS[keyboard.mode].toLowerCase()}`);
}
function flashKeyboardNote(text) {
  keyStatusNote = text;
  clearTimeout(keyStatusNoteTimer);
  keyStatusNoteTimer = setTimeout(() => { keyStatusNote = null; updateKeyboardStatus(); }, 2500);
  updateKeyboardStatus();
}
keyboard.onUntypable = (ch) => flashKeyboardNote(`no CPC key for "${ch}"`);

async function pasteText() {
  let text = null;
  try {
    text = await navigator.clipboard.readText();
  } catch {
    // Clipboard reading blocked or unsupported: ask instead.
    text = window.prompt('Text to type on the CPC keyboard:');
  }
  if (!text) return;
  const skipped = keyboard.typeText(text);
  if (skipped.length) flashKeyboardNote(`skipped ${skipped.length} character${skipped.length > 1 ? 's' : ''} with no CPC key`);
  document.getElementById('screen')?.focus?.();
  updateKeyboardStatus();
}

new QuickBar(document.getElementById('quick-bar'));
initUpdateToast();
const menu = new Menu({
  onModelSelect: (id) => switchModel(id),
  onReset: () => machine && machine.reset(),
  onPowerCycle: () => machine && switchModel(machine.model.id),
  onPauseToggle: () => setPaused(!paused),
  onFullscreenToggle: () => {
    const wrapper = document.getElementById('screen-wrapper');
    if (!document.fullscreenElement) wrapper.requestFullscreen?.();
    else document.exitFullscreen?.();
  },
});

function setPaused(value) {
  // Resuming where the debugger stopped must not stop on the same
  // breakpoint again straight away.
  if (paused && !value && machine) dbg.resume();
  paused = value;
  // Whatever the worklet still holds would play later (or as the tab closes).
  if (paused && audio.ready) audio.reset();
  menu.setPauseLabel(paused ? 'Resume' : 'Pause');
  refreshPausedViews();
}

// The windows that show the machine as it stands, after a pause or a step.
function refreshPausedViews() {
  // Break (or Pause) with the debugger open: its beam view, if ticked.
  if (paused && machine && debugWindow?.isOpen) drawPausedFrame();
  if (debugWindow) debugWindow.refresh({ follow: true });
  if (spriteWindow) spriteWindow.refresh();
  if (softSpriteWindow) softSpriteWindow.refresh();
  if (fontWindow) fontWindow.refresh();
  if (paletteWindow) paletteWindow.refresh();
}

// The menu item is commented out in index.html for now.
const warpBtn = document.getElementById('btn-warp');
function setWarp(value) {
  warp = value;
  if (warpBtn) warpBtn.textContent = warp ? 'Normal Speed' : 'Warp Speed';
}
warpBtn?.addEventListener('click', () => { menu._closeAll(); setWarp(!warp); });

// Debug > Speed: 1-400%. Off 100% the sound is drained, not played (its
// pitch would follow the speed); recordings still get it at true pitch.
const SPEED_MIN = 1;
const SPEED_MAX = 400;
function setSpeed(percent) {
  const pct = Math.min(SPEED_MAX, Math.max(SPEED_MIN, Math.round(Number(percent)) || 100));
  const wasNormal = speed === 1;
  speed = pct / 100;
  document.getElementById('speed-label').textContent = `${pct}%`;
  ui.setSpeed(pct);
  // The worklet's ring and the latency steering start clean either way.
  if (wasNormal !== (speed === 1) && audio.ready) audio.reset();
}
document.querySelectorAll('[data-speed]').forEach((btn) => {
  btn.addEventListener('click', () => { menu._closeAll(); setSpeed(btn.dataset.speed); });
});
document.getElementById('speed-custom').addEventListener('click', async () => {
  menu._closeAll();
  const pct = await askNumber('Speed', `Emulation speed, ${SPEED_MIN} to ${SPEED_MAX}% (the sound plays only at 100%)`,
    { value: Math.round(speed * 100), min: SPEED_MIN, max: SPEED_MAX, unit: '%' });
  if (pct !== null) setSpeed(pct);
});

// Debug > Frame Advance (also the quick bar and the Debugger's Frame
// button): pauses if running, else runs one frame -- to the end of the
// current one if the debugger stopped mid-frame. Run from the click, like
// the Debugger's steps: Firefox throttles requestAnimationFrame hard for a
// window that isn't focused or is covered (a popped-out Debugger has the
// focus), so a step left to frameLoop() could wait seconds.
function frameAdvance() {
  if (!machine || !romsReady) return;
  if (!paused) { setPaused(true); return; }
  stepOneFrame();
}
document.getElementById('btn-frame-advance').addEventListener('click', () => { menu._closeAll(); frameAdvance(); });

const MONITOR_LABELS = { colour: 'Colour', green: 'Green', grey: 'Grey' };
function setMonitor(mode) {
  if (!(mode in MONITOR_LABELS)) mode = 'colour';
  monitor = mode;
  if (machine) machine.setMonitor(mode);
  document.getElementById('monitor-label').textContent = MONITOR_LABELS[mode];
  settings.set('monitor', mode);
}
document.querySelectorAll('[data-key-mapping]').forEach((btn) => {
  btn.addEventListener('click', () => { menu._closeAll(); setKeyMapping(btn.dataset.keyMapping); });
});
document.getElementById('keyboard-paste').addEventListener('click', () => { menu._closeAll(); pasteText(); });
document.getElementById('keyboard-show').addEventListener('click', () => { menu._closeAll(); keyboardWindow.open(); });
document.getElementById('keyboard-remap').addEventListener('click', () => { menu._closeAll(); remapWindow.open(); });
setKeyMapping(settings.get('keyMapping', 'position'));

// Machine > Sound: the internal speaker (mono) or the stereo jack.
function setSound(mode) {
  stereo = mode === 'stereo';
  if (machine) machine.setStereo(stereo);
  document.getElementById('sound-label').textContent = stereo ? 'Stereo' : 'Mono';
  settings.set('sound', stereo ? 'stereo' : 'mono');
}
// speed given: at that speed, as many samples as the frame makes (normal
// play, see audio.js); otherwise exactly sampleCount (fast-forward).
function renderAudio(sampleCount, speed = null) {
  const rate = audio.sampleRate;
  let samples;
  if (speed !== null) {
    const max = audio.maxFrameSamples;
    samples = stereo ? machine.renderAudioStereoPaced(speed, rate, max) : machine.renderAudioPaced(speed, rate, max);
  } else {
    samples = stereo ? machine.renderAudioStereo(sampleCount, rate) : machine.renderAudioSamples(sampleCount, rate);
  }
  diskSound.mix(samples, audio.sampleRate);
  return samples;
}
document.querySelectorAll('[data-sound]').forEach((btn) => {
  btn.addEventListener('click', () => { menu._closeAll(); setSound(btn.dataset.sound); });
});
setSound(settings.get('sound', 'mono'));

// Machine > Sound > Mute (also the quick bar's first icon).
function setMuted(on) {
  audio.setMuted(on);
  document.getElementById('sound-mute-toggle').textContent = on ? 'Unmute' : 'Mute';
  settings.set('muted', on);
}
document.getElementById('sound-mute-toggle').addEventListener('click', () => { menu._closeAll(); setMuted(!audio.muted); });
setMuted(settings.get('muted', false));

// Machine > Sound > Disk Drive Sounds: motor hum and head steps (disksound.js).
function setDiskSounds(on) {
  diskSound.enabled = on;
  document.getElementById('disk-sounds-toggle').textContent = `Disk Drive Sounds: ${on ? 'On' : 'Off'}`;
  document.getElementById('disk-volume').closest('.menu-slider').classList.toggle('disabled', !on);
  settings.set('diskSounds', on);
}
document.getElementById('disk-sounds-toggle').addEventListener('click', () => { menu._closeAll(); setDiskSounds(!diskSound.enabled); });
setDiskSounds(settings.get('diskSounds', false));

// Machine > Sound > Drive Volume: 0-200% of the drive sounds' own level.
const diskVolume = document.getElementById('disk-volume');
function setDiskVolume(percent) {
  const p = Math.max(0, Math.min(200, Math.round(Number(percent) || 0)));
  diskSound.volume = p / 100;
  diskVolume.value = p;
  document.getElementById('disk-volume-label').textContent = `${p}%`;
  settings.set('diskVolume', p);
}
diskVolume.addEventListener('input', () => setDiskVolume(diskVolume.value));
// Hand the keys back to the CPC once the slider is let go.
diskVolume.addEventListener('change', () => diskVolume.blur());
setDiskVolume(settings.get('diskVolume', 100));

document.querySelectorAll('[data-monitor]').forEach((btn) => {
  btn.addEventListener('click', () => { menu._closeAll(); setMonitor(btn.dataset.monitor); });
});
setMonitor(settings.get('monitor', 'colour'));

// Machine > Screen: Fit or Integer scaling (video_canvas.js), and Screen
// Only, which hides the menu and status bars until the pointer reaches the
// top edge.
const FILTER_LABELS = { none: '', scanlines: 'Scanlines', crt: 'CRT', tv: 'TV' };
function updateScreenLabel() {
  const f = videoCanvas.filtersAvailable ? FILTER_LABELS[videoCanvas.filter] : '';
  document.getElementById('scaling-label').textContent = (videoCanvas.scaling === 'fit' ? 'Fit' : 'Integer') + (f ? `, ${f}` : '');
}
function setScaling(mode) {
  if (mode !== 'integer') mode = 'fit';
  videoCanvas.setScaling(mode);
  updateScreenLabel();
  settings.set('scaling', mode);
}
document.querySelectorAll('[data-scaling]').forEach((btn) => {
  btn.addEventListener('click', () => { menu._closeAll(); setScaling(btn.dataset.scaling); });
});
setScaling(settings.get('scaling', 'fit'));

// Machine > Screen > Filter and Phosphor Persistence (video_gl.js, WebGL2;
// greyed out without it).
function setFilter(name) {
  videoCanvas.setFilter(name);
  updateScreenLabel();
  settings.set('filter', videoCanvas.filter);
}
function setPersistence(on) {
  videoCanvas.setPersistence(on);
  document.getElementById('persistence-toggle').textContent = `Phosphor Persistence: ${on ? 'On' : 'Off'}`;
  settings.set('persistence', !!on);
}
{
  const glOk = videoCanvas.filtersAvailable;
  const buttons = [...document.querySelectorAll('[data-filter]:not([data-filter="none"])'), document.getElementById('persistence-toggle')];
  for (const b of buttons) {
    b.disabled = !glOk;
    if (!glOk) b.title = 'Needs WebGL2, which this browser has turned off';
  }
}
document.querySelectorAll('[data-filter]').forEach((btn) => {
  btn.addEventListener('click', () => { menu._closeAll(); setFilter(btn.dataset.filter); });
});
document.getElementById('persistence-toggle').addEventListener('click', () => {
  menu._closeAll();
  setPersistence(!videoCanvas.persistence);
});
setFilter(settings.get('filter', 'none'));
setPersistence(settings.get('persistence', false));

function setScreenOnly(on) {
  document.body.classList.toggle('screen-only', on);
  document.getElementById('screen-only-toggle').textContent = `Screen Only: ${on ? 'On' : 'Off'}`;
  settings.set('screenOnly', on);
}
document.getElementById('screen-only-toggle').addEventListener('click', () => {
  menu._closeAll();
  setScreenOnly(!document.body.classList.contains('screen-only'));
});
{
  const bar = document.getElementById('menu-bar');
  document.getElementById('menu-reveal').addEventListener('pointerenter', () => bar.classList.add('peek'));
  // Not pointerleave: the bar slides in under a pointer that hasn't moved,
  // so it may never have been "entered".
  document.addEventListener('pointermove', (e) => {
    if (bar.classList.contains('peek') && e.clientY > bar.getBoundingClientRect().bottom + 8) bar.classList.remove('peek');
  });
}
setScreenOnly(settings.get('screenOnly', false));

// Debug > Frame Timing: the pacing figures after FPS, for stutter reports.
// They keep counting while hidden, so turning this on shows them since start-up.
function setFrameTiming(on) {
  ui.statusPacing.hidden = !on;
  document.getElementById('frame-timing-toggle').textContent = `Frame Timing: ${on ? 'On' : 'Off'}`;
  settings.set('frameTiming', on);
}
document.getElementById('frame-timing-toggle').addEventListener('click', () => {
  menu._closeAll();
  setFrameTiming(ui.statusPacing.hidden);
});
ui.statusFps.addEventListener('click', () => setFrameTiming(ui.statusPacing.hidden));
setFrameTiming(settings.get('frameTiming', false));

document.getElementById('tool-screenshot').addEventListener('click', () => {
  menu._closeAll();
  videoCanvas.snapshotCanvas().toBlob((blob) => {
    if (!blob) return;
    const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');
    saveFileAs(blob, { name: `cpc-${stamp}.png`, type: 'image/png' })
      .catch((err) => ui.showError(`Couldn't save the screenshot: ${err.message}`));
  }, 'image/png');
});

// Tools > Record Video / Record Sound: frameLoop() hands each emulated
// frame's picture and sound to the recorders (videorecorder.js, wav.js);
// stopping one saves its file. Record Music (ym.js) takes the PSG's
// registers after every emulated frame, fast-forwarded ones included.
let videoRec = null;
let soundRec = null;
let ymRec = null;
let videoRecStarting = false;
const recVideoBtn = document.getElementById('tool-record-video');
const recSoundBtn = document.getElementById('tool-record-sound');
const recMusicBtn = document.getElementById('tool-record-music');
const recStatus = document.getElementById('status-rec');
const recStamp = () => new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');
function recClock(seconds) {
  const s = Math.floor(seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
let recShown = '';
function updateRecStatus() {
  const parts = [];
  if (videoRec) parts.push(`video ${recClock(videoRec.seconds)}`);
  if (soundRec) parts.push(`sound ${recClock(soundRec.seconds)}`);
  if (ymRec) parts.push(`music ${recClock(ymRec.seconds)}`);
  const text = parts.length ? `\u25cf REC ${parts.join(' \u00b7 ')}` : '';
  if (text === recShown) return;
  recShown = text;
  recStatus.textContent = text;
  recStatus.hidden = !text;
}
// Tools > Video Format: the file Record Video saves.
const VIDEO_FORMAT_LABELS = { webm: 'WebM', mp4: 'MP4' };
let videoFormat = 'webm';
function setVideoFormat(format) {
  if (!(format in VIDEO_FORMAT_LABELS)) format = 'webm';
  videoFormat = format;
  document.getElementById('video-format-label').textContent = VIDEO_FORMAT_LABELS[format];
  settings.set('videoFormat', format);
}
document.querySelectorAll('[data-video-format]').forEach((btn) => {
  btn.addEventListener('click', () => { menu._closeAll(); setVideoFormat(btn.dataset.videoFormat); });
});
setVideoFormat(settings.get('videoFormat', 'webm'));
if (!VideoRecorder.supported) {
  recVideoBtn.disabled = true;
  recVideoBtn.title = 'Needs WebCodecs, which this browser lacks';
}
async function startVideoRecording() {
  if (videoRec || videoRecStarting) return;
  videoRecStarting = true;
  try {
    videoRec = await VideoRecorder.start({ sampleRate: audio.sampleRate, format: videoFormat });
    recVideoBtn.textContent = 'Stop Video Recording';
    if (videoRec.fellBack) ui.showError("This browser can't encode H.264 video: recording as WebM instead of MP4");
  } catch (err) {
    ui.showError(`Couldn't record a video: ${err.message}`);
  } finally {
    videoRecStarting = false;
  }
  updateRecStatus();
}
async function stopVideoRecording() {
  const rec = videoRec;
  if (!rec) return;
  videoRec = null;
  recVideoBtn.textContent = 'Record Video';
  updateRecStatus();
  try {
    const blob = await rec.stop();
    if (rec.dropped) console.info(`Video recording: ${rec.dropped} frames dropped (the encoder fell behind)`);
    await saveFileAs(blob, { name: `cpc-${recStamp()}.${rec.extension}`, type: rec.mimeType });
  } catch (err) {
    ui.showError(`Couldn't save the video: ${err.message}`);
  }
}
function startSoundRecording() {
  if (soundRec) return;
  soundRec = new WavRecorder({ sampleRate: audio.sampleRate, stereo });
  recSoundBtn.textContent = 'Stop Sound Recording';
  updateRecStatus();
}
function stopSoundRecording() {
  const rec = soundRec;
  if (!rec) return;
  soundRec = null;
  recSoundBtn.textContent = 'Record Sound';
  updateRecStatus();
  saveFileAs(new Blob(rec.finish(), { type: 'audio/wav' }), { name: `cpc-${recStamp()}.wav`, type: 'audio/wav' })
    .catch((err) => ui.showError(`Couldn't save the sound: ${err.message}`));
}
function startMusicRecording() {
  if (ymRec) return;
  machine.psgFrame(); // clear an R13 write from before
  ymRec = new YmRecorder();
  recMusicBtn.textContent = 'Stop Music Recording';
  updateRecStatus();
}
function stopMusicRecording() {
  const rec = ymRec;
  if (!rec) return;
  ymRec = null;
  recMusicBtn.textContent = 'Record Music (.YM)';
  updateRecStatus();
  if (!rec.frames.length) { ui.showError('No music was recorded: the sound chip stayed silent.'); return; }
  const disk = diskUi.filenames[0];
  const name = disk ? disk.replace(/\.[^.]*$/, '') : 'CPC recording';
  saveFileAs(new Blob(rec.finish({ name }), { type: 'application/octet-stream' }), { name: `cpc-${recStamp()}.ym`, type: 'application/octet-stream' })
    .catch((err) => ui.showError(`Couldn't save the music: ${err.message}`));
}
// After each emulated frame at normal speed, before its samples go to the
// audio worklet (which takes their buffers).
function recordFrame(samples) {
  if (videoRec) {
    videoRec.frame(machine.getFrameBuffer(), samples);
    if (videoRec.error) {
      const err = videoRec.error;
      videoRec.cancel();
      videoRec = null;
      recVideoBtn.textContent = 'Record Video';
      ui.showError(`Video recording stopped: ${err.message}`);
    }
  }
  if (soundRec) soundRec.add(samples);
}
recVideoBtn.addEventListener('click', () => {
  menu._closeAll();
  if (videoRec) stopVideoRecording(); else startVideoRecording();
});
recSoundBtn.addEventListener('click', () => {
  menu._closeAll();
  if (soundRec) stopSoundRecording(); else startSoundRecording();
});
recMusicBtn.addEventListener('click', () => {
  menu._closeAll();
  if (ymRec) stopMusicRecording(); else startMusicRecording();
});
recStatus.addEventListener('click', () => {
  recStatus.blur();
  stopVideoRecording();
  stopSoundRecording();
  stopMusicRecording();
});

const JOYSTICK_LABELS = { off: 'Gamepad only', keys: 'Arrow keys', keys2: 'Arrow keys + gamepad 2P' };
function setJoystickMode(mode) {
  if (!(mode in JOYSTICK_LABELS)) mode = 'off';
  joystick.setKeysEnabled(mode !== 'off');
  joystick.setPadsOnJoy1(mode === 'keys2');
  document.getElementById('joystick-label').textContent = JOYSTICK_LABELS[mode];
  settings.set('joystick', mode);
}
document.querySelectorAll('[data-joystick]').forEach((btn) => {
  btn.addEventListener('click', () => { menu._closeAll(); setJoystickMode(btn.dataset.joystick); });
});
setJoystickMode(settings.get('joystick', 'off'));

debugWindow = new DebugWindow({
  getMachine: () => machine,
  isPaused: () => paused,
  pause: () => setPaused(true),
  resume: () => setPaused(false),
  frameAdvance: () => frameAdvance(),
  redraw: () => drawPausedFrame(),
  releaseKeys: () => keyboard.releaseAll(),
}, dbg);
document.getElementById('btn-debugger').addEventListener('click', () => {
  menu._closeAll();
  debugWindow.open();
});

profilerWindow = new ProfilerWindow({
  getMachine: () => machine,
  labelFor: (addr) => debugWindow.labelFor(addr),
  showCode: (addr) => debugWindow.showCode(addr),
  showMemory: (addr) => debugWindow.showMemory(addr),
  releaseKeys: () => keyboard.releaseAll(),
});
document.getElementById('tool-profiler').addEventListener('click', () => {
  menu._closeAll();
  profilerWindow.open();
});

searchWindow = new SearchWindow({
  getMachine: () => machine,
  showMemory: (addr) => debugWindow.showMemory(addr),
  watchWrites: (addr) => debugWindow.watchWrites(addr),
  releaseKeys: () => keyboard.releaseAll(),
});
document.getElementById('tool-memsearch').addEventListener('click', () => {
  menu._closeAll();
  searchWindow.open();
});

// The picture while the debugger has the CPC paused. With its "beam" box
// ticked: what the monitor shows at this instant (the frame being drawn up
// to the beam, the last one after it), the beam's line inverted and a tick
// where the next character goes. Otherwise the last completed frame.
function drawPausedFrame() {
  if (!debugWindow.beamView) {
    videoCanvas.blit(debugWindow.decorateFrame(machine.getFrameBuffer()));
    return;
  }
  const fb = machine.getLiveFrameBuffer();
  const data = fb.data.slice();
  const { x, y } = machine.getBeam();
  const invert = (px, py) => {
    if (px < 0 || px >= fb.width || py < 0 || py >= fb.height) return;
    const o = (py * fb.width + px) * 4;
    data[o] = 255 - data[o]; data[o + 1] = 255 - data[o + 1]; data[o + 2] = 255 - data[o + 2];
  };
  if (y >= 0) {
    for (let px = fb.offsetX; px < fb.offsetX + fb.visibleWidth; px++) invert(px, y);
    for (let dy = -4; dy <= 4; dy++) {
      if (dy) for (let px = x; px < x + 16; px++) invert(px, y + dy);
    }
  }
  videoCanvas.blit(debugWindow.decorateFrame({ ...fb, data }, { beamY: y, owned: true }));
}

// The frame just completed, with the debugger's Writes marks when they're
// on.
function showFrame() {
  const fb = machine.getFrameBuffer();
  videoCanvas.blit(debugWindow ? debugWindow.decorateFrame(fb) : fb);
}

// Machine.runFrame() returned false: the debugger stopped at an instruction.
function onDebugBreak() {
  setPaused(true);
  drawPausedFrame();
  debugWindow.onBreak(dbg.lastBreak);
}

const editorHost = {
  getMachine: () => machine,
  isRomsReady: () => romsReady,
  setPaused,
  setTurbo: (on) => { turbo = on; },
  releaseKeys: () => keyboard.releaseAll(),
  onAssembled: (symbols) => debugWindow.setSymbols(symbols),
};
const asmEditor = new AsmEditor(editorHost);
const basicEditor = new BasicEditor(editorHost);
document.getElementById('tool-assembler').addEventListener('click', () => {
  menu._closeAll();
  asmEditor.open();
});
document.getElementById('tool-basic').addEventListener('click', () => {
  menu._closeAll();
  basicEditor.open();
});
const printerWindow = new PrinterWindow({
  getMachine: () => machine,
  releaseKeys: () => keyboard.releaseAll(),
  onConnectedChange: (on) => { machine.printerConnected = on; settings.set('printerConnected', on); printerWindow.refresh(true); },
});
const diskFilesWindow = new DiskFilesWindow({
  getMachine: () => machine,
  releaseKeys: () => keyboard.releaseAll(),
  getDiskName: (drive) => diskUi.filenames[drive],
});
document.getElementById('tool-diskfiles').addEventListener('click', () => {
  menu._closeAll();
  diskFilesWindow.open();
});
document.querySelectorAll('[data-disk-files]').forEach((btn) => btn.addEventListener('click', () => {
  menu._closeAll();
  diskFilesWindow.open(Number(btn.dataset.diskFiles));
}));
const sectorWindow = new SectorWindow({
  getMachine: () => machine,
  releaseKeys: () => keyboard.releaseAll(),
  getDiskName: (drive) => diskUi.filenames[drive],
});
document.getElementById('tool-sectors').addEventListener('click', () => {
  menu._closeAll();
  sectorWindow.open();
});
document.querySelectorAll('[data-disk-sectors]').forEach((btn) => btn.addEventListener('click', () => {
  menu._closeAll();
  sectorWindow.open(Number(btn.dataset.diskSectors));
}));
document.getElementById('tool-printer').addEventListener('click', () => {
  menu._closeAll();
  printerWindow.open();
});
const openInAssembler = async (name, text) => { await asmEditor.open(); asmEditor.openText(name, text); };
const openInBasic = async (name, text) => { await basicEditor.open(); basicEditor.openText(name, text); };
paletteWindow = new PaletteWindow({
  getMachine: () => machine,
  releaseKeys: () => keyboard.releaseAll(),
  openInAssembler,
  openInBasic,
});
document.getElementById('tool-palette').addEventListener('click', () => {
  menu._closeAll();
  paletteWindow.open();
});
spriteWindow = new SpriteWindow({
  getMachine: () => machine,
  isPaused: () => paused,
  setPaused,
  releaseKeys: () => keyboard.releaseAll(),
  openInAssembler,
  openInBasic,
  openPalette: (entry) => paletteWindow.open(entry),
});
document.getElementById('tool-sprites').addEventListener('click', () => {
  menu._closeAll();
  spriteWindow.open();
});
softSpriteWindow = new SoftSpriteWindow({
  getMachine: () => machine,
  isPaused: () => paused,
  setPaused,
  releaseKeys: () => keyboard.releaseAll(),
  openInAssembler,
  openInBasic,
  openPalette: (entry) => paletteWindow.open(entry),
});
document.getElementById('tool-swsprites').addEventListener('click', () => {
  menu._closeAll();
  softSpriteWindow.open();
});
fontWindow = new FontWindow({
  getMachine: () => machine,
  isPaused: () => paused,
  setPaused,
  setTurbo: (on) => { turbo = on; },
  releaseKeys: () => keyboard.releaseAll(),
  openInAssembler,
  openInBasic,
});
document.getElementById('tool-font').addEventListener('click', () => {
  menu._closeAll();
  fontWindow.open();
});
const screenWindow = new ScreenWindow({
  getMachine: () => machine,
  isPaused: () => paused,
  setPaused,
  releaseKeys: () => keyboard.releaseAll(),
  openInAssembler,
});
document.getElementById('tool-screenconv').addEventListener('click', () => {
  menu._closeAll();
  screenWindow.open();
});
cartWindow = new CartWindow({
  getMachine: () => machine,
  releaseKeys: () => keyboard.releaseAll(),
  assemblerSource: () => {
    const tab = asmEditor.activeTab;
    return tab ? { name: tab.name, text: asmEditor.source() } : null;
  },
  // Run: the built cartridge in (on a Plus or the GX4000), from reset.
  runCartridge: async (bytes, modelId) => {
    if (modelId && modelId !== machine.model.id) await switchModel(modelId);
    cartridgeUi.loadBuilt(bytes);
    machine.reset();
    if (paused) setPaused(false);
  },
  // Disc cartridges: candidates for the Plus system cartridge, the one kept
  // in this browser first, then the server's.
  systemCartridges: async () => {
    const out = [];
    for (const id of ['cpc6128plus', 'cpc464plus', null]) {
      const r = await loadCachedRom(id, 'cartridge').catch(() => null);
      if (r && !out.some((o) => o.bytes.length === r.data.length && o.bytes.every((v, i) => v === r.data[i]))) out.push({ bytes: r.data, source: 'the cartridge kept in this browser' });
    }
    const server = await fetchServerRom('cpc6128plus', 'cartridge').catch(() => null);
    if (server) out.push({ bytes: server, source: 'the server\'s system cartridge' });
    return out;
  },
  // Put back the cartridge kept in this browser (or none).
  restoreCartridge: async () => {
    if (machine.model.hasAsic) machine.ejectCartridge();
    cartridgeLoaded = false;
    await cartridgeUi.setModel(machine.model);
    updateKeyLayout();
    updateRomsReady();
    machine.reset();
  },
});
document.getElementById('tool-cartbuilder').addEventListener('click', () => {
  menu._closeAll();
  cartWindow.open();
});

// --- Run Disk: reset, then type what starts the disk in drive A ----------
function runDisk() {
  if (!machine.hasDisk(0)) { ui.showError('Run Disk: there is no disk in drive A.'); return false; }
  let listing = null;
  try { listing = machine.diskFiles(0); } catch { /* not an AMSDOS disk */ }
  const command = autorunCommand(listing);
  if (!command) { ui.showError('Run Disk: no program found on this disk -- type CAT to see what is on it.'); return false; }
  ui.hideError();
  machine.reset();
  machine.typeWhenReady(`${command}\r`);
  setPaused(false);
  return true;
}
document.getElementById('disk-run').addEventListener('click', () => { menu._closeAll(); runDisk(); });

// --- Snapshots (.sna) ---------------------------------------------------
async function openSnapshot(bytes) {
  const info = core.snapshotInfo(bytes);
  // A snapshot calls into its own model's firmware: switch to it first, and
  // fit the RAM expansion it needs.
  const needsRam = info.ramKB > machine.ramKB;
  if (needsRam) {
    ramSetting = info.ramKB;
    settings.set('ramKB', ramSetting);
  }
  if ((info.modelId && info.modelId !== machine.model.id) || needsRam) {
    await switchModel(info.modelId || machine.model.id);
    if (!romsReady) throw new Error(`it needs a ${machine.model.label}: load that model's ROMs (Machine > System ROMs), then try again`);
  }
  machine.loadSnapshot(bytes);
  ui.hideError();
  setPaused(false);
}

function snapshotName() {
  const disk = diskUi.filenames[0];
  return `${disk ? disk.replace(/\.(dsk|zip)$/i, '') : 'cpc'}.sna`;
}

document.getElementById('snapshot-input').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  menu._closeAll();
  if (!file) return;
  try {
    await openDroppedFile(file);
  } catch (err) {
    ui.showError(`Couldn't load the snapshot: ${err.message}`);
  }
});
document.getElementById('snapshot-save').addEventListener('click', () => {
  menu._closeAll();
  try {
    const bytes = machine.saveSnapshot();
    saveFileAs(bytes, { name: snapshotName() })
      .catch((err) => ui.showError(`Couldn't save a snapshot: ${err.message}`));
  } catch (err) {
    ui.showError(`Couldn't save a snapshot: ${err.message}`);
  }
});
// Snapshot > State Slots: 10 saved states with a thumbnail each, kept in
// IndexedDB (io/statestore.js); Quick Save / Quick Load use slot 1. Without
// browser storage (private mode) they live in `stateSlots` for the session.
const stateSlots = new Map(); // slot -> record
let slotsStored = true; // IndexedDB works
const quickLoadBtn = document.getElementById('snapshot-quickload');

// The screen as a 192-pixel-wide PNG data URL. Not toBlob: Chrome runs it
// at low priority, over a second late while the emulator is busy.
function thumbnail() {
  const src = videoCanvas.snapshotCanvas();
  if (!src.width) return null;
  const out = document.createElement('canvas');
  out.width = 192;
  out.height = Math.max(1, Math.round(src.height * 192 / src.width));
  out.getContext('2d').drawImage(src, 0, 0, out.width, out.height);
  return out.toDataURL('image/png');
}

async function saveStateSlot(slot) {
  try {
    const rec = {
      slot,
      sna: machine.saveSnapshot(),
      thumb: thumbnail(),
      savedAt: Date.now(),
      modelId: machine.model.id,
      modelLabel: machine.model.label,
      ramKB: machine.ramKB,
      disk: diskUi.filenames[0] || null,
    };
    stateSlots.set(slot, rec);
    quickLoadBtn.disabled = !stateSlots.has(1);
    if (slotsStored) {
      await storeSlot(rec).catch((err) => {
        slotsStored = false;
        console.warn('State slots: no browser storage, keeping them for this session only', err);
      });
    }
  } catch (err) {
    ui.showError(`Couldn't save a snapshot: ${err.message}`);
  }
}

async function loadStateSlot(rec) {
  if (!rec) return;
  try {
    await openSnapshot(rec.sna);
  } catch (err) {
    ui.showError(`Couldn't load the snapshot: ${err.message}`);
  }
}

const stateSlotsDialog = new StateSlotsDialog({
  getSlots: () => stateSlots,
  getDisk: () => diskUi.filenames[0] || null,
  getNote: () => (slotsStored
    ? 'Kept in this browser. A state holds the machine, not the disks: insert the same disk before loading one that uses it.'
    : 'This browser won\'t store them (private window?): the slots last until the page closes.'),
  onSave: saveStateSlot,
  onLoad: loadStateSlot,
  onDelete: async (slot) => {
    stateSlots.delete(slot);
    quickLoadBtn.disabled = !stateSlots.has(1);
    if (slotsStored) await forgetSlot(slot).catch(() => {});
  },
});
document.getElementById('snapshot-slots').addEventListener('click', () => { menu._closeAll(); stateSlotsDialog.open(); });
document.getElementById('snapshot-quicksave').addEventListener('click', () => {
  menu._closeAll();
  saveStateSlot(1);
});
quickLoadBtn.addEventListener('click', () => {
  menu._closeAll();
  loadStateSlot(stateSlots.get(1));
});
loadSlots().then((recs) => {
  for (const r of recs) if (r.slot >= 1 && r.slot <= 10 && r.sna) stateSlots.set(r.slot, r);
  quickLoadBtn.disabled = !stateSlots.has(1);
  stateSlotsDialog.refresh();
}).catch((err) => {
  slotsStored = false;
  console.warn('State slots: no browser storage, keeping them for this session only', err);
});

// Drag and drop: disks go to drive A (drive B with Shift held), tapes into
// the deck, snapshots load (switching model if needed), cartridges switch
// to the Plus if needed, BASIC and assembly sources open in their editors. A .zip is opened on its first entry of a known type,
// except that one holding several disks asks which disk to insert.
const DROP_TYPES = ['.dsk', '.sna', '.cdt', '.tzx', '.csw', '.wav', '.cpr', '.bas', '.asm', '.z80', '.s'];
const typeOf = (name) => DROP_TYPES.find((ext) => name.toLowerCase().endsWith(ext)) || null;

async function openDroppedFile(file, { toDriveB = false } = {}) {
  if (!typeOf(file.name)) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!isZip(bytes)) throw new Error(`don't know what to do with "${file.name}" (expected ${DROP_TYPES.join(', ')} or a .zip)`);
    if (countMatching(bytes, ['.dsk']) > 1) {
      await diskUi.insertFile(toDriveB ? 1 : 0, file);
      return;
    }
    const entry = listZip(bytes).find((e) => typeOf(e.name));
    if (!entry) throw new Error(`"${file.name}" has nothing usable inside (expected ${DROP_TYPES.join(', ')})`);
    file = new File([await readZipEntry(bytes, entry)], entry.name.split('/').pop());
  }
  switch (typeOf(file.name)) {
    case '.dsk':
      await diskUi.insertFile(toDriveB ? 1 : 0, file);
      break;
    case '.cdt':
    case '.tzx':
    case '.csw':
    case '.wav':
      await tapeUi.insertFile(file);
      break;
    case '.sna':
      await openSnapshot(new Uint8Array(await file.arrayBuffer()));
      break;
    case '.cpr':
      if (!machine.model.hasAsic) switchModel('cpc6128plus');
      await cartridgeUi.loadFile(file);
      machine.reset();
      break;
    case '.bas':
      await basicEditor.openFile(file);
      break;
    default:
      await asmEditor.openFile(file);
  }
}

window.addEventListener('dragover', (e) => {
  if (!e.dataTransfer || !Array.from(e.dataTransfer.types).includes('Files')) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
  document.body.classList.add('drop-target');
});
window.addEventListener('dragleave', (e) => {
  if (e.relatedTarget === null) document.body.classList.remove('drop-target');
});
window.addEventListener('drop', async (e) => {
  document.body.classList.remove('drop-target');
  if (!e.dataTransfer || !e.dataTransfer.files.length) return;
  e.preventDefault();
  const files = Array.from(e.dataTransfer.files);
  for (let i = 0; i < files.length; i++) {
    try {
      // Two disks dropped together fill drives A and B.
      await openDroppedFile(files[i], { toDriveB: e.shiftKey || i === 1 });
    } catch (err) {
      ui.showError(`Couldn't open the dropped file: ${err.message}`);
    }
  }
});

// Browsers keep audio locked until a user gesture; any click or key will do
// (listeners stay until the AudioContext actually starts, so a failure is
// retried on the next gesture, and a context the browser suspended on its
// own, e.g. iOS after an interruption, is resumed).
function unlockAudio() {
  audio.init()
    .then(() => audio.resume())
    .then(() => {
      if (audio.ctx.state === 'running') {
        for (const type of ['pointerdown', 'keydown']) document.removeEventListener(type, unlockAudio, true);
      }
    })
    .catch((err) => console.warn('Audio init failed', err));
}
for (const type of ['pointerdown', 'keydown']) document.addEventListener(type, unlockAudio, true);
document.addEventListener('visibilitychange', () => {
  if (!audio.ready) return;
  if (document.hidden) audio.suspend();
  else { audio.reset(); audio.resume(); }
});
// Closing (or leaving) the page: stop the audio at once, or Firefox can go
// on playing what the worklet holds while the tab closes. A page restored
// from the back-forward cache reloads, for a fresh AudioContext.
window.addEventListener('pagehide', () => audio.close());
window.addEventListener('pageshow', (e) => { if (e.persisted) location.reload(); });

// URL parameters, for links that start something: model=464|664|6128|plus|464plus|gx4000,
// disk=, disk2=, tape=, sna=, cpr= (URLs, .zip allowed), and autorun=1 to
// Run Disk once the ROMs are loaded.
const params = new URLSearchParams(location.search);
const MODEL_PARAM = { 464: 'cpc464', 664: 'cpc664', 6128: 'cpc6128', plus: 'cpc6128plus', '464plus': 'cpc464plus', gx4000: 'gx4000' };
let pendingAutorun = false;
async function openFromUrl(url, { toDriveB = false } = {}) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  const name = decodeURIComponent(new URL(url, location.href).pathname.split('/').pop() || 'file');
  await openDroppedFile(new File([await response.arrayBuffer()], name), { toDriveB });
}
async function applyUrlParams() {
  for (const [key, opts] of [['cpr', {}], ['disk', {}], ['disk2', { toDriveB: true }], ['tape', {}], ['sna', {}]]) {
    const url = params.get(key);
    if (!url) continue;
    try {
      await openFromUrl(url, opts);
    } catch (err) {
      ui.showError(`Couldn't open ${key}=${url}: ${err.message}`);
    }
  }
  pendingAutorun = params.get('autorun') === '1';
}

const savedModel = settings.get('model', DEFAULT_MODEL_ID);
switchModel(MODEL_PARAM[params.get('model')] || (savedModel in MODELS ? savedModel : DEFAULT_MODEL_ID));
// Last visit's disks first, so a disk= link still replaces drive A.
diskUi.restore().then(applyUrlParams);

let lastFpsTime = performance.now();
let lastKeyTablesCheck = 0;
let frameCount = 0;
let fpsAcc = 0; // frameTimeAcc when the FPS window began
// The FPS tooltip's pacing counters, since the page loaded: emulated frames
// run but never shown (2+ on one rAF tick), wall-clock time the catch-up cap
// threw away, and the longest gap between two rAF ticks.
// Only at 100% speed (above it, several frames a tick is the point), and
// not across a hidden tab's pause (rAF stops there) or while another window
// has the focus (an unfocused or covered app window gets its rAF throttled
// on some systems while still "visible"), nor in the first
// PACING_WARMUP_MS of running: start-up's first layout, paint and code
// compilation stall one tick by ~80-100 ms (more on a cold app launch),
// which would otherwise stay the Gap for good.
const pacingStats = { unshown: 0, lostMs: 0, maxGapMs: 0 };
const PACING_WARMUP_MS = 2000;
let runningSince = null;
// Per FPS window: rAF ticks, ms spent in runFrame + audio, ms in showFrame
// and the frames it showed, and the ticks' JS time (sum and longest).
// Refresh below 50 with a short tick means the display or compositor is the
// limit; a tick near one refresh means the computer is.
let ticks = 0, coreMs = 0, drawMs = 0, shown = 0, busyMs = 0, busyMaxMs = 0;
let pageWasHidden = false; // or unfocused: the tick after is skipped too
document.addEventListener('visibilitychange', () => { if (document.hidden) pageWasHidden = true; });
window.addEventListener('blur', () => { pageWasHidden = true; });
let lastFrameTime = null;
let frameTimeAcc = 0;
let pcRangeMin = null;
let pcRangeMax = null;

function frameLoop(now) {
  requestAnimationFrame(frameLoop);
  const tickStart = performance.now();
  ticks++;

  if (lastFrameTime === null) lastFrameTime = now;
  const elapsedMs = now - lastFrameTime;
  lastFrameTime = now;

  joystick.poll();
  if (!machine || !romsReady || paused) { frameTimeAcc = 0; return; }
  if (runningSince === null) runningSince = now;
  const countPacing = speed === 1 && !pageWasHidden && document.hasFocus()
    && now - runningSince >= PACING_WARMUP_MS;
  pageWasHidden = false;
  if (countPacing) pacingStats.maxGapMs = Math.max(pacingStats.maxGapMs, elapsedMs);
  if (pendingAutorun) {
    pendingAutorun = false;
    runDisk();
  }

  // Pace runFrame() (each a fixed 20ms/50Hz slice of emulated time) against
  // real elapsed wall-clock time rather than the browser's rAF callback rate
  // -- see computeFramesToRun()'s comment in shared/pacing.js for why this matters.
  // Debug > Speed stretches or shrinks the 20ms; the catch-up cap grows
  // with it so 400% keeps up on a slow display.
  let { framesToRun, acc, lostMs } = computeFramesToRun(frameTimeAcc, elapsedMs, FRAME_MS / speed,
    Math.max(MAX_CATCHUP_FRAMES, Math.ceil(MAX_CATCHUP_FRAMES * speed)));
  frameTimeAcc = acc;

  let stopped = false; // by the debugger
  try {
    const tapeWarp = fastTape && machine.isTapeRunning();
    const diskWarp = fastDisk && machine.isDiskActive();
    const coreStart = performance.now();
    if (turbo || warp || tapeWarp || diskWarp) {
      // Fast-forward: audio is drained but not played. The BASIC editor's
      // feed, a running tape and disk loading end it as soon as they finish.
      const start = performance.now();
      framesToRun = 0;
      while (performance.now() - start < 12 && framesToRun < 250) {
        if (!machine.runFrame()) { stopped = true; break; }
        if (ymRec) ymRec.add(machine.psgFrame());
        renderAudio(Math.round(audio.sampleRate / 50));
        framesToRun++;
        if (warp) continue;
        const feed = machine.getKeyFeedState();
        const feeding = turbo && feed && !feed.done;
        if (!feeding && !(fastTape && machine.isTapeRunning()) && !(fastDisk && machine.isDiskActive())) break;
      }
      frameTimeAcc = 0;
    } else {
      for (let i = 0; i < framesToRun; i++) {
        if (!machine.runFrame()) { stopped = true; break; }
        if (ymRec) ymRec.add(machine.psgFrame());
        // Always drain the PSG's output, even before a gesture has unlocked
        // the AudioContext (audio.ready): its ring buffer only holds ~65ms,
        // so skipping frames would make the next real render skip ahead.
        // At the speed audio.speed() steers (see audio.js). Off 100%
        // (Debug > Speed): a frame's worth at true pitch, recorded but
        // not played.
        if (speed !== 1) {
          const samples = renderAudio(Math.round(audio.sampleRate / 50));
          if (videoRec || soundRec) recordFrame(samples);
          continue;
        }
        const samples = renderAudio(0, audio.speed());
        if (videoRec || soundRec) recordFrame(samples);
        if (audio.ready) audio.pushSamples(samples);
      }
      if (countPacing) {
        if (framesToRun > 1) pacingStats.unshown += framesToRun - 1;
        pacingStats.lostMs += lostMs;
      }
    }
    coreMs += performance.now() - coreStart;
    if (stopped) onDebugBreak();
    else if (framesToRun > 0) {
      const drawStart = performance.now();
      showFrame();
      drawMs += performance.now() - drawStart;
      shown++;
    }
  } catch (err) {
    console.error(err);
    ui.showError(`Emulation error: ${err.message}`);
    paused = true;
    menu.setPauseLabel('Resume');
  }

  if (videoRec || soundRec || ymRec) updateRecStatus();
  diskUi.tick();
  tapeUi.tick();
  printerWindow.refresh();
  diskFilesWindow.refresh();
  sectorWindow.refresh();
  debugWindow.tick();
  profilerWindow.tick();
  searchWindow.tick();
  spriteWindow.tick();
  softSpriteWindow.tick();
  fontWindow.tick();
  paletteWindow.tick();

  // Track how far the PC wanders within each ~1s window (reset alongside the
  // FPS counter below): a tight busy-loop samples as a narrow range even
  // though the raw PC value itself changes between ticks, while genuine
  // ongoing execution (or real, if slow, computation) ranges widely. Useful
  // for telling apart "stuck spinning on one thing" from "still working"
  // when the CPU status shows "running" rather than a clean halt/deadlock.
  //
  // CPU/IO/CRTC, GA (mode/Δpx/acks/MISSED) and SEG debug rows are all
  // disabled for now -- they served the Strider/Skate Crazy interrupt-timing
  // hunt. Re-enable together with the #status-bar-debug* rows in index.html.
  // const cpuState = machine.getCpuState();
  // if (pcRangeMin === null || cpuState.pc < pcRangeMin) pcRangeMin = cpuState.pc;
  // if (pcRangeMax === null || cpuState.pc > pcRangeMax) pcRangeMax = cpuState.pc;
  // // A narrow enough range is almost certainly one small loop's worth of
  // // code -- dump its raw bytes so a stuck-but-not-deadlocked busy-loop (the
  // // "running"/IRQ-on case, which pcRangeMin/Max alone can't explain) can be
  // // read by eye instead of guessed at (a handful of Z80 opcodes is usually
  // // enough to recognize IN/OUT, CP, JR/DJNZ). +4 covers the last
  // // instruction's own bytes past pcRangeMax.
  // const loopBytes = pcRangeMin !== null && pcRangeMax !== null && pcRangeMax - pcRangeMin <= 32
  //   ? machine.readMemoryBytes(pcRangeMin, pcRangeMax - pcRangeMin + 4)
  //   : null;
  // ui.setCpuStatus({ ...cpuState, pcRangeMin, pcRangeMax, loopBytes });
  // ui.setIoStatus(machine.getTopIoAccess());
  // ui.setCrtcStatus(machine.getCrtcState());
  // const gateArrayState = machine.getGateArrayState();
  // ui.setGateArrayStatus(gateArrayState);
  // ui.setSegmentStatus(gateArrayState.instructionSegmentHistory);

  const typingLeft = keyboard.typer.remaining;
  if (typingLeft !== lastTypingLeft) {
    lastTypingLeft = typingLeft;
    updateKeyboardStatus();
  }

  if (now - lastKeyTablesCheck >= 500) {
    lastKeyTablesCheck = now;
    refreshKeyTables();
  }

  frameCount += framesToRun;
  const tickMs = performance.now() - tickStart;
  busyMs += tickMs;
  busyMaxMs = Math.max(busyMaxMs, tickMs);
  if (now - lastFpsTime >= 1000) {
    // Emulated time over wall time, not the frame count: the window ends on
    // a rAF tick, up to one tick past 1s, and the accumulator holds up to a
    // frame not yet run, so a plain count read 49-51 at a true 50.
    const frameMs = FRAME_MS / speed;
    ui.setFps(Math.round((frameCount + (frameTimeAcc - fpsAcc) / frameMs) * 1000 / (now - lastFpsTime)));
    if (!ui.statusPacing.hidden) ui.setPacingStats({
      ...pacingStats,
      refreshHz: ticks * 1000 / (now - lastFpsTime),
      coreMs: frameCount ? coreMs / frameCount : null,
      drawMs: shown ? drawMs / shown : null,
      busyMs: busyMs / ticks,
      busyMaxMs,
    });
    ticks = 0;
    coreMs = 0;
    drawMs = 0;
    shown = 0;
    busyMs = 0;
    busyMaxMs = 0;
    frameCount = 0;
    fpsAcc = frameTimeAcc;
    lastFpsTime = now;
    pcRangeMin = null;
    pcRangeMax = null;
  }
}

// Frame Advance while paused: one frame, its sound recorded but not
// played, then the paused views refreshed.
function stepOneFrame() {
  dbg.cancelStepping();
  dbg.resume(); // don't stop on the breakpoint we're paused at
  try {
    if (!machine.runFrame()) { onDebugBreak(); return; }
    if (ymRec) ymRec.add(machine.psgFrame());
    const samples = renderAudio(Math.round(audio.sampleRate / 50));
    if (videoRec || soundRec) recordFrame(samples);
    if (videoRec || soundRec || ymRec) updateRecStatus();
    showFrame();
    frameCount++;
  } catch (err) {
    console.error(err);
    ui.showError(`Emulation error: ${err.message}`);
    return;
  }
  refreshPausedViews();
}

requestAnimationFrame(frameLoop);
