import { el } from './floatingwindow.js';
import { askChoice } from './pickdialog.js';

export const SLOT_COUNT = 10;

// Snapshot > State Slots: a modal grid of the 10 save-state slots, each with
// its thumbnail, date, model and drive A's disk, and Save / Load / Delete.
// main.js owns the slots (getSlots: slot -> record, see io/statestore.js)
// and does the work in the callbacks; this only draws them.
export class StateSlotsDialog {
  constructor({ getSlots, getDisk, getNote, onSave, onLoad, onDelete }) {
    Object.assign(this, { getSlots, getDisk, getNote, onSave, onLoad, onDelete });
    this.dialog = null;
  }

  open() {
    if (this.dialog) return;
    this.grid = el('div', { class: 'slots-grid' });
    this.note = el('p', { class: 'slots-note' });
    this.dialog = el('dialog', { class: 'pick-dialog slots-dialog' },
      el('h2', {}, 'State Slots'),
      this.grid,
      this.note,
      el('div', { class: 'pick-actions' },
        el('button', { type: 'button', onclick: () => this.dialog.close() }, 'Close')));
    this.dialog.addEventListener('click', (e) => { if (e.target === this.dialog) this.dialog.close(); });
    this.dialog.addEventListener('close', () => { this.dialog.remove(); this.dialog = null; });
    document.body.append(this.dialog);
    this._render();
    this.dialog.showModal();
  }

  close() {
    if (this.dialog) this.dialog.close();
  }

  // Redraws an open dialog (after a save, a delete, the first load).
  refresh() {
    if (this.dialog) this._render();
  }

  _render() {
    // Redrawing removes the focused button, and with the focus on the page
    // the CPC would take the keys (Esc included): put it back afterwards.
    const buttons = () => [...this.grid.querySelectorAll('button')];
    const focused = buttons().indexOf(this.dialog.ownerDocument.activeElement);
    const slots = this.getSlots();
    const disk = this.getDisk();
    this.grid.replaceChildren();
    for (let slot = 1; slot <= SLOT_COUNT; slot++) {
      const rec = slots.get(slot);
      const pic = el('div', { class: 'slot-thumb' });
      if (rec?.thumb) {
        pic.append(el('img', { src: rec.thumb, alt: `Slot ${slot}` }));
      } else {
        pic.textContent = 'empty';
      }
      const info = el('div', { class: 'slot-info' });
      if (rec) {
        info.append(
          el('div', {}, new Date(rec.savedAt).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })),
          el('div', {}, `${rec.modelLabel}${rec.ramKB > 128 ? ` ${rec.ramKB}K` : ''}`),
          el('div', { class: 'slot-disk' }, rec.disk || 'no disk'));
        info.lastChild.title = rec.disk ? `Drive A held ${rec.disk}` : 'Drive A was empty';
      }
      const save = el('button', { type: 'button', title: rec ? `Replace slot ${slot} with the machine's state now` : `Save the machine's state in slot ${slot}`, onclick: () => this._save(slot, rec) }, 'Save');
      const load = el('button', { type: 'button', class: 'pick-primary', onclick: () => { this.close(); this.onLoad(rec); } }, 'Load');
      load.title = rec && rec.disk !== disk
        ? `Saved with ${rec.disk || 'no disk'} in drive A; the disk isn't part of the state`
        : `Load slot ${slot}`;
      const del = el('button', { type: 'button', title: `Empty slot ${slot}`, onclick: () => this._delete(slot) }, 'Delete');
      load.disabled = del.disabled = !rec;
      this.grid.append(el('div', { class: `slot-card${rec ? '' : ' empty'}` },
        el('div', { class: 'slot-num' }, slot === 1 ? '1 (quick)' : String(slot)),
        pic, info,
        el('div', { class: 'slot-actions' }, save, load, del)));
    }
    this.note.textContent = this.getNote();
    if (focused >= 0) {
      const b = buttons()[focused];
      (b && !b.disabled ? b : buttons()[focused - focused % 3]).focus();
    }
  }

  async _save(slot, rec) {
    if (rec) {
      const ok = await askChoice(`Replace slot ${slot}?`, `It holds a ${rec.modelLabel} state from ${new Date(rec.savedAt).toLocaleString()}.`,
        [{ label: 'Replace', value: true, primary: true }, { label: 'Cancel', value: false }]);
      if (!ok) return;
    }
    await this.onSave(slot);
    this.refresh();
  }

  async _delete(slot) {
    await this.onDelete(slot);
    this.refresh();
  }
}
