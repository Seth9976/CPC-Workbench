// Top menu bar: dropdown open/close behavior plus wiring for the
// model/keyboard/reset/power/pause/fullscreen controls. Disk and ROM panel
// contents are populated/handled by diskui.js and romloader.js respectively.
export class Menu {
  constructor({ onModelSelect, onReset, onPowerCycle, onPauseToggle, onFullscreenToggle }) {
    document.querySelectorAll('.menu').forEach((menuEl) => {
      const btn = menuEl.querySelector('.menu-btn');
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const wasOpen = menuEl.classList.contains('open');
        this._closeAll();
        if (!wasOpen) menuEl.classList.add('open');
      });
    });

    document.querySelectorAll('.menu-panel').forEach((panel) => {
      panel.addEventListener('click', (e) => e.stopPropagation());
    });

    document.addEventListener('click', () => this._closeAll());

    // Flyouts open on hover or click and stay open until another flyout
    // opens or the menu closes -- a flyout with a file picker must survive
    // the pointer leaving it for the OS file dialog.
    document.querySelectorAll('.submenu').forEach((sub) => {
      const open = () => {
        if (sub.classList.contains('disabled')) return;
        sub.parentElement.querySelectorAll(':scope > .submenu.open').forEach((s) => { if (s !== sub) s.classList.remove('open'); });
        if (sub.classList.contains('open')) return;
        sub.classList.add('open');
        sub.classList.remove('flip');
        const panel = sub.querySelector(':scope > .submenu-panel');
        if (panel && panel.getBoundingClientRect().right > window.innerWidth) sub.classList.add('flip');
      };
      sub.addEventListener('mouseenter', open);
      sub.querySelector(':scope > .submenu-label').addEventListener('click', open);
    });

    document.querySelectorAll('[data-model]').forEach((btn) => {
      btn.addEventListener('click', () => { onModelSelect(btn.dataset.model); this._closeAll(); });
    });

    const item = (id, fn) => document.getElementById(id).addEventListener('click', () => { this._closeAll(); fn(); });
    item('btn-reset', onReset);
    item('btn-power', onPowerCycle);
    item('btn-pause', onPauseToggle);
    document.getElementById('btn-fullscreen').addEventListener('click', onFullscreenToggle);
  }

  _closeAll() {
    document.querySelectorAll('.menu.open, .submenu.open').forEach((m) => m.classList.remove('open'));
  }

  // Greys out a Machine flyout that doesn't apply to the current model.
  setSubmenuEnabled(id, enabled, disabledTitle = '') {
    const sub = document.getElementById(id);
    sub.classList.toggle('disabled', !enabled);
    sub.classList.remove('open');
    sub.title = enabled ? '' : disabledTitle;
  }

  // Greys out a whole top-level menu (e.g. Disk on the GX4000).
  setMenuEnabled(name, enabled, disabledTitle = '') {
    const menuEl = document.querySelector(`.menu[data-menu="${name}"]`);
    const btn = menuEl.querySelector('.menu-btn');
    btn.disabled = !enabled;
    btn.title = enabled ? '' : disabledTitle;
    if (!enabled) menuEl.classList.remove('open');
  }

  setMachineLabel(text) { document.getElementById('machine-label').textContent = text; }
  setKeyboardLabel(text) { document.getElementById('keyboard-label').textContent = text; }
  setPauseLabel(text) { document.getElementById('btn-pause').textContent = text; }
}
