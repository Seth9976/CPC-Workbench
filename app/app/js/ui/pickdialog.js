import { el } from './floatingwindow.js';

// Modal list chooser (a native <dialog>): resolves with the index of the
// name picked, or null on Cancel, Esc or a click outside. Used when a .zip
// holds several disks, and by the Assembler's Load source from disk (`doc`:
// a popped-out window's own document). Keys typed in it never reach the CPC
// (keyboard.js ignores events from a dialog).
export function pickFromList(title, names, doc = document) {
  return new Promise((resolve) => {
    let choice = null;
    const done = (i) => { choice = i; dialog.close(); };
    const list = el('div', { class: 'pick-list' });
    names.forEach((name, i) => {
      const base = name.split('/').pop();
      const btn = el('button', { type: 'button', onclick: () => done(i) }, base);
      if (base !== name) btn.title = name;
      list.append(btn);
    });
    const dialog = el('dialog', { class: 'pick-dialog' },
      el('h2', {}, title),
      list,
      el('div', { class: 'pick-actions' }, el('button', { type: 'button', onclick: () => done(null) }, 'Cancel')));
    // A click on the backdrop lands on the dialog element itself.
    dialog.addEventListener('click', (e) => { if (e.target === dialog) done(null); });
    dialog.addEventListener('close', () => { dialog.remove(); resolve(choice); });
    doc.body.append(dialog); // adopted into doc
    dialog.showModal();
    list.firstChild?.focus();
  });
}

// Modal number prompt: a box and a slider from min to max, kept in step.
// Resolves with the number (an integer in range) on OK or Enter, or null
// on Cancel, Esc or a click outside.
export function askNumber(title, message, { value, min, max, unit = '' }) {
  return new Promise((resolve) => {
    let result = null;
    const clamp = (v) => Math.min(max, Math.max(min, Math.round(v)));
    const box = el('input', { type: 'number', class: 'pick-number', min, max, step: 1, value });
    const slider = el('input', { type: 'range', class: 'pick-range', min, max, step: 1, value });
    box.addEventListener('input', () => { if (box.value !== '') slider.value = clamp(Number(box.value)); });
    slider.addEventListener('input', () => { box.value = slider.value; });
    const ok = () => {
      const v = Number(box.value);
      if (box.value === '' || !Number.isFinite(v)) { box.focus(); return; }
      result = clamp(v);
      dialog.close();
    };
    box.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); ok(); } });
    const dialog = el('dialog', { class: 'pick-dialog' },
      el('h2', {}, title),
      el('p', {}, message),
      el('div', { class: 'pick-number-row' }, slider, box, unit),
      el('div', { class: 'pick-actions' },
        el('button', { type: 'button', onclick: () => dialog.close() }, 'Cancel'),
        el('button', { type: 'button', class: 'pick-primary', onclick: ok }, 'OK')));
    dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });
    dialog.addEventListener('close', () => { dialog.remove(); resolve(result); });
    document.body.append(dialog);
    dialog.showModal();
    box.focus();
    box.select();
  });
}

// Modal question with a button per choice ({ label, value, primary }):
// resolves with the value of the button clicked, or null on Esc or a click
// outside. The primary choice has the focus.
export function askChoice(title, message, choices) {
  return new Promise((resolve) => {
    let choice = null;
    const done = (v) => { choice = v; dialog.close(); };
    const buttons = choices.map((c) => el('button', { type: 'button', class: c.primary ? 'pick-primary' : '', onclick: () => done(c.value) }, c.label));
    const dialog = el('dialog', { class: 'pick-dialog' },
      el('h2', {}, title),
      el('p', {}, message),
      el('div', { class: 'pick-actions' }, ...buttons));
    dialog.addEventListener('click', (e) => { if (e.target === dialog) done(null); });
    dialog.addEventListener('close', () => { dialog.remove(); resolve(choice); });
    document.body.append(dialog);
    dialog.showModal();
    (buttons[choices.findIndex((c) => c.primary)] || buttons[0])?.focus();
  });
}
