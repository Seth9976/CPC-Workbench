import { el } from './floatingwindow.js';
import { parseRomHeader } from '../shared/romheader.js';

// Machine > Upper ROMs: a modal list of the ROM board's slots 1-15, each
// with the ROM's name (from its header), an On switch, Load and Remove.
// main.js owns the board (getBoard: slot -> { fileName, data, enabled }) and
// does the work in the callbacks; this only draws it. The firmware only
// looks for ROMs at reset, so after a change there's a Reset Now button.
export class RomBoardDialog {
  constructor({ getBoard, getModel, onLoad, onRemove, onToggle, onReset }) {
    Object.assign(this, { getBoard, getModel, onLoad, onRemove, onToggle, onReset });
    this.changed = false; // since the last reset
    this.dialog = null;
  }

  open() {
    if (this.dialog) return;
    this.list = el('div', { class: 'romboard-list' });
    this.note = el('p', { class: 'romboard-note' });
    this.resetBtn = el('button', { type: 'button', class: 'pick-primary', onclick: () => { this.changed = false; this.onReset(); this._render(); } }, 'Reset Now');
    this.dialog = el('dialog', { class: 'pick-dialog romboard-dialog' },
      el('h2', {}, 'Upper ROMs'),
      this.list,
      this.note,
      el('div', { class: 'pick-actions' }, this.resetBtn,
        el('button', { type: 'button', onclick: () => this.dialog.close() }, 'Close')));
    this.dialog.addEventListener('click', (e) => { if (e.target === this.dialog) this.dialog.close(); });
    this.dialog.addEventListener('close', () => { this.dialog.remove(); this.dialog = null; });
    document.body.append(this.dialog);
    this._render();
    this.dialog.showModal();
  }

  // Redraws an open dialog (e.g. after a model switch or a load).
  refresh() {
    if (this.dialog) this._render();
  }

  _render() {
    const model = this.getModel();
    const board = this.getBoard();
    const builtIn = model.upperRomMap || {};
    // The 464's firmware (OS 1.0) only looks at slots 0-7.
    const scanned = model.id === 'cpc464' ? 7 : 15;
    this.list.replaceChildren();
    for (let slot = 1; slot <= 15; slot++) {
      const rec = board.get(slot);
      const name = el('div', { class: 'romboard-name' });
      if (rec) {
        const h = parseRomHeader(rec.data);
        name.append(h ? `${h.name} ${h.version}` : rec.fileName,
          el('span', { class: 'romboard-detail' }, h ? ` ${h.type}${h.commands.length ? `, ${h.commands.length} commands` : ''}` : ' no ROM header'));
        name.title = [rec.fileName, h && h.commands.length ? `|${h.commands.join(' |')}` : ''].filter(Boolean).join('\n');
      } else {
        name.classList.add('empty');
        name.textContent = builtIn[slot] === 'amsdos' ? 'AMSDOS (the machine\'s)' : 'empty';
      }
      if (slot > scanned) {
        name.classList.add('unseen');
        name.title = `${name.title ? `${name.title}\n` : ''}The 464's firmware only looks for ROMs in slots 1-7`;
      }
      const on = el('input', { type: 'checkbox', title: 'Plugged in' });
      on.checked = !!rec?.enabled;
      on.disabled = !rec;
      on.addEventListener('change', () => this._changed(this.onToggle(slot, on.checked)));
      const input = el('input', { type: 'file', accept: '.rom,.bin' });
      input.addEventListener('change', () => {
        const file = input.files[0];
        input.value = '';
        if (file) this._changed(this.onLoad(slot, file));
      });
      const load = el('label', { class: 'romboard-btn', title: `Put a 16K ROM file in slot ${slot}` }, rec ? 'Replace…' : 'Load…', input);
      const remove = el('button', { type: 'button', class: 'romboard-btn', title: `Empty slot ${slot}`, onclick: () => this._changed(this.onRemove(slot)) }, 'Remove');
      remove.disabled = !rec;
      this.list.append(el('div', { class: `romboard-row${rec && !rec.enabled ? ' off' : ''}` },
        el('span', { class: 'romboard-slot' }, String(slot)), on, name, load, remove));
    }
    this.note.textContent = `A ROM board on the expansion port, the same on every model. The firmware looks for ROMs when it resets${this.changed ? ': reset to use the changes' : ''}. ${scanned < 15 ? ' The 464 only looks in slots 1-7.' : ''} Snapshots don't keep ROMs.`;
    this.resetBtn.hidden = !this.changed;
  }

  async _changed(result) {
    if (await result === false) return; // refused (the callback said why)
    this.changed = true;
    this._render();
  }
}
