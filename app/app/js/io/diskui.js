import { isZip, extractChoice } from './zip.js';
import { pickFromList, askChoice } from '../ui/pickdialog.js';
import { storeDrive, forgetDrive, forgetAllDrives, loadDrives } from './diskstore.js';
import { canPickSource, openFile, sourceOfFile, saveFile, saveFileAs } from './filesave.js';

const DRIVE_NAMES = ['A', 'B'];

// Wires the Disk menu (a flyout per drive: insert / new blank / eject /
// save / save as) to Machine's disk API and keeps the status bar's disk indicator
// up to date. insertFile() is also used by drag and drop. onAction (the
// menu's close) runs after each menu action.
//
// With "Remember Disks" on, the disks in both drives are kept in IndexedDB
// (diskstore.js) a second after they last change, and put back by restore()
// on the next visit.
//
// Save writes the disk back to the file it was inserted from, when that is
// known (filesave.js: always in the desktop app, in Chrome/Edge when it was
// opened from the menu); otherwise it asks where, like Save As.
//
// Ejecting a disk with unsaved changes (" *"), or replacing it with another
// disk or a blank one, first asks: Cancel, Eject/Replace without saving, or
// Save and eject/replace (which leaves the disk in if the save is cancelled).
export class DiskUi {
  constructor({ statusEl, activityEl, onError, onAction }, machine) {
    this.machine = machine;
    this.statusEl = statusEl;
    this.activityEl = activityEl;
    this.onError = onError || ((msg) => console.error(msg));
    const done = onAction || (() => {});
    this.filenames = [null, null];
    this.sources = [null, null]; // filesave.js sources, for Save
    this._lastStatus = '';
    this.remember = true;
    this._restored = false; // nothing is stored before restore() has run
    this._stored = [null, null]; // signature of what each drive's record holds
    this._storeTimers = [null, null];
    const flush = () => { for (let d = 0; d < 2; d++) if (this._storeTimers[d]) this._store(d); };
    document.addEventListener('visibilitychange', () => { if (document.hidden) flush(); });
    window.addEventListener('pagehide', flush);

    for (let drive = 0; drive < 2; drive++) {
      const q = (attr) => document.querySelector(`[${attr}="${drive}"]`);
      const input = q('data-disk-input');
      // In Chrome/Edge an open dialog that keeps the file's handle, so Save
      // can write back to it.
      input.addEventListener('click', async (e) => {
        if (!canPickSource()) return;
        e.preventDefault();
        done();
        try {
          const picked = await openFile(['.dsk', '.zip']);
          if (picked) await this.insertFile(drive, picked.file, picked.source);
        } catch (err) {
          this.onError(`Couldn't open the disk: ${err.message}`);
        }
      });
      input.addEventListener('change', async () => {
        const file = input.files[0];
        input.value = '';
        if (!file) return;
        done();
        await this.insertFile(drive, file);
      });
      document.querySelectorAll(`[data-disk-blank="${drive}"]`).forEach((btn) => btn.addEventListener('click', async () => {
        done();
        if (!await this._confirmDiscard(drive, 'replace')) return;
        this.machine.insertBlankDisk(drive, btn.dataset.format);
        this.filenames[drive] = btn.dataset.format === 'unformatted' ? 'unformatted.dsk' : 'blank.dsk';
        this.sources[drive] = null;
        this._updateStatus();
      }));
      q('data-disk-protect').addEventListener('click', () => {
        done();
        this.machine.setDiskWriteProtected(drive, !this.machine.isDiskWriteProtected(drive));
        this._updateStatus();
      });
      q('data-disk-eject').addEventListener('click', async () => {
        done();
        if (!await this._confirmDiscard(drive, 'eject')) return;
        this.machine.ejectDisk(drive);
        this.filenames[drive] = null;
        this.sources[drive] = null;
        this._updateStatus();
      });
      q('data-disk-save').addEventListener('click', () => { done(); this.saveDisk(drive); });
      q('data-disk-saveas').addEventListener('click', () => { done(); this.saveDisk(drive, { as: true }); });
    }
  }

  // Accepts a .dsk, or a .zip holding one or more (the user picks which).
  // Returns false on failure or when the pick is cancelled. `source` is
  // where the file lives (filesave.js), if known beyond the File itself.
  async insertFile(drive, file, source = sourceOfFile(file)) {
    let bytes = new Uint8Array(await file.arrayBuffer());
    let name = file.name;
    try {
      if (isZip(bytes)) {
        const inner = await extractChoice(bytes, ['.dsk'],
          (names) => pickFromList(`Drive ${DRIVE_NAMES[drive]}: choose a disk from ${file.name}`, names));
        if (!inner) throw new Error('no .dsk file inside');
        if (inner.cancelled) return false;
        ({ bytes, name } = inner);
        source = null; // Save can't write back into the zip
      }
      if (!await this._confirmDiscard(drive, 'replace')) return false;
      this.machine.insertDiskFromBytes(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), drive);
      this.filenames[drive] = name;
      this.sources[drive] = source;
      this._updateStatus();
      return true;
    } catch (err) {
      console.error('Failed to load disk image', err);
      this.onError(`Couldn't insert "${file.name}" in drive ${DRIVE_NAMES[drive]}: ${err.message}`);
      return false;
    }
  }

  // Save (back to the disk's file when known, else asking where) or, with
  // `as`, Save As. Resolves true once saved (a browser download included),
  // false when cancelled, failed, or the disk changed meanwhile.
  async saveDisk(drive, { as = false } = {}) {
    const bytes = this.machine.saveDiskBytes(drive);
    if (!bytes) return false;
    const before = this.machine.diskInfo(drive);
    const current = this.filenames[drive];
    const name = current ? current.replace(/\.dsk$/i, '') + '.dsk' : 'disk.dsk';
    let saved;
    try {
      saved = as ? await saveFileAs(bytes, { name }) : await saveFile(bytes, { name, source: this.sources[drive] });
    } catch (err) {
      this.onError(`Couldn't save the disk in drive ${DRIVE_NAMES[drive]}: ${err.message}`);
      return false;
    }
    const now = this.machine.diskInfo(drive);
    if (!saved || !now || now.id !== before.id) return false; // cancelled, or another disk by now
    if (saved.source) {
      this.sources[drive] = saved.source;
      this.filenames[drive] = saved.name;
    }
    // Only clean if the CPC didn't write again while the dialog was open.
    if (now.generation === before.generation) this.machine.clearDiskDirty(drive);
    this._updateStatus();
    return true;
  }

  // Before ejecting or replacing (verb 'eject' / 'replace') the disk in
  // `drive`: true when it may go -- unchanged, saved, or the user chose to
  // lose the changes.
  async _confirmDiscard(drive, verb) {
    if (!this.machine.diskInfo(drive) || !this.machine.isDiskDirty(drive)) return true;
    const letter = DRIVE_NAMES[drive];
    const name = this.filenames[drive] || `The disk in drive ${letter}`;
    const doing = verb === 'eject' ? 'Ejecting' : 'Replacing';
    const choice = await askChoice(`Unsaved changes in drive ${letter}`,
      `${name} has changes that haven't been saved. ${doing} it loses them.`, [
        { label: 'Cancel', value: null },
        { label: `${verb === 'eject' ? 'Eject' : 'Replace'} without saving`, value: 'discard' },
        { label: `Save and ${verb}`, value: 'save', primary: true },
      ]);
    if (choice === 'discard') return true;
    if (choice === 'save') return this.saveDisk(drive);
    return false;
  }

  _updateStatus() {
    const parts = [];
    for (let drive = 0; drive < 2; drive++) {
      const name = this.filenames[drive];
      const label = name ? `${name}${this.machine.isDiskDirty(drive) ? ' *' : ''}` : 'empty';
      const el = document.querySelector(`[data-disk-label="${drive}"]`);
      if (el && el.textContent !== label) el.textContent = label;
      const protect = document.querySelector(`[data-disk-protect="${drive}"]`);
      const protectLabel = `Write Protect: ${this.machine.isDiskWriteProtected(drive) ? 'On' : 'Off'}`;
      if (protect && protect.textContent !== protectLabel) protect.textContent = protectLabel;
      if (protect) protect.disabled = !name;
      const empty = !this.machine.diskInfo(drive);
      for (const attr of ['data-disk-eject', 'data-disk-save', 'data-disk-saveas']) {
        const btn = document.querySelector(`[${attr}="${drive}"]`);
        if (btn && btn.disabled !== empty) btn.disabled = empty;
      }
      if (name || drive === 0) parts.push(`${DRIVE_NAMES[drive]}: ${label}`);
    }
    const text = `Disk ${parts.join(' · ')}`;
    if (text !== this._lastStatus) {
      this.statusEl.textContent = text;
      this._lastStatus = text;
    }
  }

  tick() {
    this._updateStatus();
    this._updateActivity();
    this._storeChanges();
  }

  // --- Remember Disks -----------------------------------------------------

  setRemember(on) {
    this.remember = !!on;
    if (this.remember) this._stored = [null, null]; // store the current disks
    else {
      this._storeTimers.forEach((t) => clearTimeout(t));
      this._storeTimers = [null, null];
      forgetAllDrives().catch((err) => console.warn('Could not clear the stored disks', err));
    }
  }

  // Puts back the disks stored on the last visit, into drives still empty.
  async restore() {
    try {
      if (!this.remember) return;
      for (const rec of await loadDrives()) {
        if (this.machine.diskInfo(rec.drive)) continue;
        const bytes = rec.bytes;
        this.machine.insertDiskFromBytes(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), rec.drive);
        this.machine.setDiskWriteProtected(rec.drive, rec.writeProtected);
        if (rec.dirty) this.machine.markDiskDirty(rec.drive);
        this.filenames[rec.drive] = rec.name;
        this.sources[rec.drive] = rec.source || null;
      }
    } catch (err) {
      console.warn('Could not restore the stored disks', err);
    } finally {
      this._restored = true;
      this._updateStatus();
    }
  }

  _signature(drive) {
    const info = this.machine.diskInfo(drive);
    if (!info) return 'empty';
    const src = this.sources[drive];
    return [info.id, this.filenames[drive], src?.path || src?.handle?.name || '', info.generation,
      this.machine.isDiskDirty(drive), info.writeProtected].join('|');
  }

  _storeChanges() {
    if (!this.remember || !this._restored) return;
    for (let drive = 0; drive < 2; drive++) {
      const sig = this._signature(drive);
      if (sig === this._stored[drive]) continue;
      this._stored[drive] = sig;
      clearTimeout(this._storeTimers[drive]);
      this._storeTimers[drive] = setTimeout(() => this._store(drive), 1000);
    }
  }

  async _store(drive) {
    clearTimeout(this._storeTimers[drive]);
    this._storeTimers[drive] = null;
    try {
      const info = this.machine.diskInfo(drive);
      if (!info) { await forgetDrive(drive); return; }
      await storeDrive({
        drive,
        name: this.filenames[drive] || 'disk.dsk',
        bytes: new Uint8Array(this.machine.saveDiskBytes(drive)),
        dirty: this.machine.isDiskDirty(drive),
        writeProtected: info.writeProtected,
        source: this.sources[drive],
      });
    } catch (err) {
      console.warn(`Could not store the disk in drive ${DRIVE_NAMES[drive]}`, err);
    }
  }

  // Real drive LEDs are wired to the motor relay, not to individual register
  // accesses -- mirror that here (motorOn && phase !== 'idle', or a seek)
  // rather than flashing on every MSR poll. This also doubles as a debugging aid: a
  // loader stuck spinning on FDC status will latch this solid (motor stays
  // on, phase never returns to idle) instead of the brief flicker a normal
  // command produces, and the tooltip exposes the live phase without
  // needing devtools.
  _updateActivity() {
    if (!this.activityEl) return;
    const {
      motorOn, phase, seeking, lastCommandName, lastResultBytes, seekHistory, lastReadIdTrackInfo, diskNumTracks,
      commandHistory, execProgress,
    } = this.machine.getDiskActivity();
    const active = (motorOn && phase !== 'idle') || seeking;
    this.activityEl.classList.toggle('active', active);

    let title = `Disk: ${seeking ? 'seeking' : phase}${motorOn ? ' (motor on)' : ''}`;
    if (lastCommandName) {
      title += ` -- last: ${lastCommandName} ${this._formatResultBytes(lastResultBytes)}`;
    }
    if (execProgress) {
      // Live byte-transfer position within the CURRENTLY in-progress
      // execution phase -- compare this across two readings a moment apart
      // to tell "still actively transferring a big sector" (index keeps
      // climbing) from "genuinely frozen" (index never changes).
      title += ` -- ${execProgress.mode} ${execProgress.index}/${execProgress.length} bytes`;
    }
    if (seekHistory && seekHistory.length) {
      title += ` -- seeks: ${seekHistory.join(',')}`;
    }
    if (lastReadIdTrackInfo) {
      const { cylinder, requestedCylinder, trackExists, sectorCount } = lastReadIdTrackInfo;
      const trackDesc = trackExists ? `${sectorCount} sector(s)` : 'no track data';
      // cylinder (headCylinder) is where data actually comes from -- the
      // drive's real physical position; requestedCylinder (currentCylinder,
      // the FDC's own PCN) is what the CPU last asked to SEEK to. These can
      // legitimately disagree after an out-of-range SEEK (see fdc765.js's
      // _doSeek()) -- showing both is the point of this diagnostic.
      const mismatch = requestedCylinder !== cylinder ? ` (FDC believes ${requestedCylinder})` : '';
      title += ` -- head@${cylinder}${mismatch}: ${trackDesc} (disk has ${diskNumTracks} tracks)`;
    }
    if (commandHistory && commandHistory.length) {
      // Full command+params+result trace (READ_ID/READ_DATA/etc, NOT
      // SEEK/RECALIBRATE -- those are in seekHistory above already), since
      // the single "last command" snapshot can't show whether a data
      // command for an oddly-shaped sector (unusual N/EOT/DTL) ever actually
      // ran, or what it returned, if something else ran after it.
      const cmds = commandHistory
        .map((c) => `${c.name}(${c.params.map((p) => p.toString(16).padStart(2, '0')).join(' ')})->${this._formatResultBytes(c.result)}`)
        .join(' | ');
      title += ` -- cmds: ${cmds}`;
    }
    this.activityEl.title = title;
  }

  // Data commands/READ_TRACK report a 7-byte ST0/ST1/ST2/C/H/R/N result;
  // other commands (SENSE_DRIVE_STATUS, SEEK's SENSE_INTERRUPT_STATUS, ...)
  // have shorter, differently-shaped results -- fall back to a plain hex
  // byte list for those rather than mislabeling them.
  _formatResultBytes(bytes) {
    if (!bytes || bytes.length === 0) return '';
    const hex = (n) => n.toString(16).padStart(2, '0');
    if (bytes.length === 7) {
      const [st0, st1, st2, c, h, r, n] = bytes;
      return `ST0=${hex(st0)} ST1=${hex(st1)} ST2=${hex(st2)} CHRN=${c}/${h}/${r}/${n}`;
    }
    return bytes.map(hex).join(' ');
  }
}
