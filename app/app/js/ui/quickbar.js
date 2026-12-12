// The quick bar: icon buttons in the top bar for the menu items used most.
// Each one stands in for a menu item and clicks it, so the menus stay the
// one place their actions are wired (menu.js, diskui.js, tapeui.js,
// main.js). An icon follows its item: greyed out while the item, or its
// whole menu (Disk and Tape on the GX4000), is disabled, and showing the
// item's current label (Play/Stop, Pause/Resume).

// 24x24, drawn with the current text colour: outlines unless filled.
const FILLED = 'fill="currentColor" stroke="none"';
const FLOPPY = '<path d="M4 5a2 2 0 0 1 2-2h10l4 4v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z"/><path d="M8 3v4h7V3"/>';

// A space invader, 11x8 pixels.
const INVADER = [
  '..X.....X..',
  '...X...X...',
  '..XXXXXXX..',
  '.XX.XXX.XX.',
  'XXXXXXXXXXX',
  'X.XXXXXXX.X',
  'X.X.....X.X',
  '...XX.XX...',
].flatMap((row, y) => [...row].map((c, x) => (c === 'X' ? `M${1 + x * 2} ${4 + y * 2}h2v2h-2z` : ''))).join('');

// A little man, 8x10 pixels: the software Sprite Editor (the invader is
// Plus Sprites).
const WALKER = [
  '...XX...',
  '...XX...',
  '.XXXXXX.',
  'X.XXXX.X',
  'X.XXXX.X',
  '..XXXX..',
  '..X..X..',
  '..X..X..',
  '.XX..XX.',
  '........',
].flatMap((row, y) => [...row].map((c, x) => (c === 'X' ? `M${4 + x * 2} ${2 + y * 2}h2v2h-2z` : ''))).join('');

const ICONS = {
  volume: '<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="M15.5 9a4 4 0 0 1 0 6M18.5 6.5a7.5 7.5 0 0 1 0 11"/>',
  volumeOff: '<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="M15.5 9.5l5 5M20.5 9.5l-5 5"/>',
  reset: '<path d="M3 12a9 9 0 1 0 2.6-6.4L3 8"/><path d="M3 3v5h5"/>',
  power: '<path d="M12 2v10"/><path d="M18.4 6.6a9 9 0 1 1-12.8 0"/>',
  diskInsert: `${FLOPPY}<path d="M12 10v8M8.5 14.5 12 18l3.5-3.5"/>`,
  diskNew: `${FLOPPY}<path d="M12 10.5v7M8.5 14h7"/>`,
  diskSave: `${FLOPPY}<rect x="7.5" y="12" width="9" height="6" rx="1"/>`,
  eject: '<path d="M4 14.5h16L12 5z"/><path d="M4 19h16"/>',
  tape: '<rect x="2" y="5" width="20" height="14" rx="2"/><circle cx="8" cy="11" r="2"/><circle cx="16" cy="11" r="2"/><path d="M10 11h4"/><path d="M6.5 19l1.5-3.5h8l1.5 3.5"/>',
  play: `<path ${FILLED} d="M7 4.5v15l12.5-7.5z"/>`,
  stop: `<rect ${FILLED} x="6" y="6" width="12" height="12" rx="1.5"/>`,
  rewind: `<path ${FILLED} d="M11.5 5.5v13L3 12zM21 5.5v13L12.5 12z"/>`,
  record: `<circle cx="12" cy="12" r="9"/><circle ${FILLED} cx="12" cy="12" r="5"/>`,
  pause: `<rect ${FILLED} x="6" y="4.5" width="4" height="15" rx="1"/><rect ${FILLED} x="14" y="4.5" width="4" height="15" rx="1"/>`,
  frameAdvance: `<rect ${FILLED} x="3.5" y="5" width="3.5" height="14" rx="1"/><rect ${FILLED} x="9" y="5" width="3.5" height="14" rx="1"/><path ${FILLED} d="M15 5.5v13l6.5-6.5z"/>`,
  debugger: '<ellipse cx="12" cy="14" rx="5" ry="6.5"/><path d="M9.5 7.5a2.5 2.5 0 0 1 5 0M12 8v12.5M9.5 5.5 8 3M14.5 5.5 16 3M7 11.5H3.5M7 15H3M7.5 18.5l-3 2M17 11.5h3.5M17 15h3.5M16.5 18.5l3 2"/>',
  assembler: '<rect x="6" y="6" width="12" height="12" rx="1.5"/><path d="M9.5 2.5V6M14.5 2.5V6M9.5 18v3.5M14.5 18v3.5M2.5 9.5H6M2.5 14.5H6M18 9.5h3.5M18 14.5h3.5"/>',
  basic: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="M6 9l3 3-3 3M11.5 15H17"/>',
  diskFiles: '<path d="M8 6h13M8 12h13M8 18h13"/><path d="M3.5 6h.5M3.5 12h.5M3.5 18h.5"/>',
  swSprites: `<path ${FILLED} d="${WALKER}"/>`,
  sprites: `<path ${FILLED} d="${INVADER}"/>`,
  font: '<rect x="3" y="3" width="18" height="18" rx="1.5"/><path d="M8 17l4-10 4 10M9.6 13h4.8"/>',
  screenConv: '<rect x="2.5" y="4" width="19" height="14" rx="1.5"/><path d="M5.5 15l4-4.5 3 3 2-2 4 3.5"/><circle cx="15.5" cy="8" r="1.4"/><path d="M8 21h8"/>',
  cartBuild: '<path d="M5 3.5h14v11H5z"/><path d="M7 14.5v5h10v-5M9.5 17.5h1M13.5 17.5h1"/><path d="M9 7.5h6M12 5.5v4"/>',
  palette: `<path d="M12 3a9 9 0 1 0 0 18c1 0 1.7-.8 1.7-1.7 0-.5-.2-.9-.5-1.2-.3-.3-.5-.7-.5-1.2 0-.9.8-1.7 1.7-1.7H16a5 5 0 0 0 5-5c0-4-4-7.2-9-7.2z"/><circle ${FILLED} cx="7.5" cy="11" r="1.4"/><circle ${FILLED} cx="10.5" cy="7" r="1.4"/><circle ${FILLED} cx="15.5" cy="7.5" r="1.4"/>`,
  screenshot: '<path d="M4 7h3l2-3h6l2 3h3a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1z"/><circle cx="12" cy="13" r="4"/>',
  fullscreen: '<path d="M3 8V3h5M16 3h5v5M21 16v5h-5M8 21H3v-5"/>',
  fullscreenExit: '<path d="M8 3v5H3M21 8h-5V3M16 21v-5h5M3 16h5v5"/>',
};

// target: the menu item clicked (a file input opens its picker). states:
// icon and title by the item's current label.
const GROUPS = [
  // Mute first, set apart from Power (Machine > Sound > Mute).
  ['Sound', [
    { target: '#sound-mute-toggle', states: { Mute: ['volume', 'Mute the sound'], Unmute: ['volumeOff', 'Unmute the sound'] } },
  ]],
  // One group per menu, in the menus' order (Disk is Drive A's flyout).
  ['Power', [
    { target: '#btn-reset', icon: 'reset', title: 'Reset' },
    { target: '#btn-power', icon: 'power', title: 'Power cycle' },
  ]],
  ['Disk', [
    { target: '[data-disk-input="0"]', icon: 'diskInsert', title: 'Insert disk in drive A' },
    { target: '[data-disk-blank="0"][data-format="data"]', icon: 'diskNew', title: 'New blank disk in drive A (data format)' },
    { target: '[data-disk-eject="0"]', icon: 'eject', title: 'Eject the disk in drive A' },
    { target: '[data-disk-save="0"]', icon: 'diskSave', title: 'Save the disk in drive A' },
  ]],
  ['Tape', [
    { target: '#tape-input', icon: 'tape', title: 'Insert tape' },
    { target: '#tape-play', states: { Play: ['play', 'Play the tape'], Stop: ['stop', 'Stop the tape'] } },
    { target: '#tape-rewind', icon: 'rewind', title: 'Rewind the tape' },
    { target: '#tape-eject', icon: 'eject', title: 'Eject the tape' },
  ]],
  ['Debug', [
    { target: '#btn-pause', states: { Pause: ['pause', 'Pause'], Resume: ['play', 'Resume'] } },
    { target: '#btn-frame-advance', icon: 'frameAdvance', title: 'Frame advance: pause, then one frame per click' },
    { target: '#btn-debugger', icon: 'debugger', title: 'Debugger' },
  ]],
  ['Code', [
    { target: '#tool-assembler', icon: 'assembler', title: 'Assembler' },
    { target: '#tool-basic', icon: 'basic', title: 'BASIC editor' },
  ]],
  ['Graphics', [
    { target: '#tool-swsprites', icon: 'swSprites', title: 'Sprite editor' },
    { target: '#tool-sprites', icon: 'sprites', title: 'Plus sprite editor' },
    { target: '#tool-palette', icon: 'palette', title: 'Palette editor' },
    { target: '#tool-font', icon: 'font', title: 'Font editor' },
    { target: '#tool-screenconv', icon: 'screenConv', title: 'Screen converter' },
  ]],
  ['Tools', [
    { target: '#tool-diskfiles', icon: 'diskFiles', title: 'Disk files' },
    { target: '#tool-cartbuilder', icon: 'cartBuild', title: 'Cartridge builder' },
    { target: '#tool-screenshot', icon: 'screenshot', title: 'Save a screenshot' },
    { target: '#tool-record-video', states: { 'Record Video': ['record', 'Record a video'], 'Stop Video Recording': ['stop', 'Stop recording the video'] } },
  ]],
  // Wired by menu.js like the rest of the top bar (btn-fullscreen).
  ['Screen', [
    { id: 'btn-fullscreen', icon: 'fullscreen', title: 'Fullscreen' },
  ]],
];

const svg = (name) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;

export class QuickBar {
  // Built before the Menu, which wires btn-fullscreen.
  constructor(container) {
    this.items = [];
    for (const [name, items] of GROUPS) {
      const group = document.createElement('div');
      group.className = 'quick-group';
      group.setAttribute('role', 'group');
      group.setAttribute('aria-label', name);
      for (const spec of items) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'quick-btn';
        if (spec.id) btn.id = spec.id;
        // A focused button would be clicked again by the CPC's Space or Enter.
        btn.addEventListener('click', () => {
          btn.blur();
          const target = spec.target && document.querySelector(spec.target);
          if (target && !target.disabled) target.click();
        });
        group.appendChild(btn);
        this.items.push({ spec, btn, shown: null });
      }
      container.appendChild(group);
    }
    // Every state change shows in the menus first.
    const observer = new MutationObserver(() => this.sync());
    document.querySelectorAll('#menu-bar .menu').forEach((el) => observer.observe(el, {
      subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['disabled'],
    }));
    document.addEventListener('fullscreenchange', () => this.sync());
    this.sync();
  }

  sync() {
    for (const item of this.items) {
      const { spec, btn } = item;
      let icon = spec.icon;
      let title = spec.title;
      let disabled = false;
      const target = spec.target && document.querySelector(spec.target);
      if (target) {
        const menuBtn = target.closest('.menu')?.querySelector('.menu-btn');
        disabled = target.disabled || !!menuBtn?.disabled;
        if (spec.states) [icon, title] = spec.states[target.textContent.trim()] || Object.values(spec.states)[0];
        if (menuBtn?.disabled && menuBtn.title) title = `${title} (${menuBtn.title})`;
      } else if (spec.id === 'btn-fullscreen' && document.fullscreenElement) {
        icon = 'fullscreenExit';
        title = 'Leave fullscreen';
      }
      if (btn.disabled !== disabled) btn.disabled = disabled;
      if (btn.title !== title) { btn.title = title; btn.setAttribute('aria-label', title); }
      if (item.shown !== icon) { btn.innerHTML = svg(icon); item.shown = icon; }
    }
  }
}
