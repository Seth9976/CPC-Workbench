import { loadCachedRom, storeRom, clearAllRoms } from './romstore.js';
import { fetchServerRom } from './serverroms.js';

// Renders the "System ROMs" menu panel for the currently selected model, handles
// file selection + size validation, and reports loaded ROM bytes upward.
// ROM bytes come from the user's own file picker, their previously-cached
// upload (IndexedDB), or, failing both, the site's own roms/ directory
// (serverroms.js) when its owner has put ROMs there. ROM binaries never ship
// with this project's source, and uploads never touch a server.
export class RomLoader {
  constructor(panelEl, { onRomLoaded, onReadyChange, onCleared }) {
    this.panelEl = panelEl;
    this.onRomLoaded = onRomLoaded;
    this.onReadyChange = onReadyChange;
    this.onCleared = onCleared;
    this.model = null;
    this.loadedRoles = new Set();
    this._generation = 0;
  }

  async setModel(model) {
    this.model = model;
    this.loadedRoles.clear();
    this._render();
    this._notifyReady();
    await this._loadStored();
  }

  // Applies each of the model's ROMs the user hasn't just picked: their
  // cached upload first, else the server's roms/ one.
  async _loadStored() {
    const model = this.model;
    // A model switch (or a clear) while this runs makes it stale.
    const generation = ++this._generation;
    const current = () => generation === this._generation;
    for (const romDef of model.roms) {
      let cached = null;
      try {
        // AMSDOS is the same ROM on every model, and the Plus models share
        // one 32K OS+BASIC image: reuse one cached for another model.
        const shared = romDef.role === 'amsdos' || (model.hasAsic && romDef.role === 'os');
        cached = await loadCachedRom(model.id, romDef.role)
          || (shared ? await loadCachedRom(null, romDef.role, romDef.sizeBytes) : null);
      } catch (err) {
        // IndexedDB may be unavailable (private browsing etc.) -- non-fatal.
        console.warn('ROM cache lookup failed', err);
      }
      if (!current()) return;
      if (this.loadedRoles.has(romDef.role)) continue; // picked meanwhile
      if (cached && cached.sizeBytes === romDef.sizeBytes) {
        this._applyRom(romDef, cached.data, { source: 'cached' });
        continue;
      }
      const bytes = await fetchServerRom(model.id, romDef.role);
      if (!current() || this.loadedRoles.has(romDef.role)) continue;
      if (bytes && bytes.length === romDef.sizeBytes) this._applyRom(romDef, bytes, { source: 'server' });
      else if (bytes) console.warn(`Server ROM for ${model.id} ${romDef.role}: ${bytes.length} bytes, expected ${romDef.sizeBytes}`);
    }
  }

  isReady() {
    if (!this.model) return false;
    return this.model.roms.every((r) => !r.required || this.loadedRoles.has(r.role));
  }

  _notifyReady() {
    this.onReadyChange?.(this.isReady());
  }

  _render() {
    this.panelEl.innerHTML = '';
    if (!this.model) return;

    for (const romDef of this.model.roms) {
      const slot = document.createElement('div');
      slot.className = 'rom-slot';

      const label = document.createElement('div');
      label.className = 'rom-slot-label';
      label.textContent = `${romDef.label} (${romDef.sizeBytes} bytes)`;
      slot.appendChild(label);

      const input = document.createElement('input');
      input.type = 'file';
      input.accept = '.rom,.bin';
      input.addEventListener('change', () => {
        const file = input.files[0];
        if (file) this._handleFile(romDef, file);
      });
      slot.appendChild(input);

      const status = document.createElement('div');
      status.className = 'rom-slot-status' + (this.loadedRoles.has(romDef.role) ? '' : ' missing');
      status.textContent = this.loadedRoles.has(romDef.role) ? 'Loaded' : 'Missing';
      status.dataset.role = romDef.role;
      slot.appendChild(status);

      this.panelEl.appendChild(slot);
    }

    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.textContent = 'Clear cached ROMs';
    clearBtn.addEventListener('click', async () => {
      await clearAllRoms();
      this.loadedRoles.clear();
      this._render();
      this._notifyReady();
      await this._loadStored(); // the server's roms/ ones, if any
      this.onCleared?.(); // the cartridge was cleared too
    });
    this.panelEl.appendChild(clearBtn);
  }

  async _handleFile(romDef, file) {
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);

    if (bytes.length !== romDef.sizeBytes) {
      this._setStatus(romDef.role, `Expected ${romDef.sizeBytes} bytes, got ${bytes.length} -- wrong file?`, true);
      return;
    }

    this._applyRom(romDef, bytes, { source: 'upload' });
    storeRom(this.model.id, romDef.role, bytes).catch((err) => console.warn('ROM cache save failed', err));
  }

  _applyRom(romDef, bytes, { source }) {
    this.loadedRoles.add(romDef.role);
    this.onRomLoaded?.(romDef.role, bytes);
    this._setStatus(romDef.role, { cached: 'Loaded (cached)', server: 'Loaded (server)' }[source] || 'Loaded', false);
    this._notifyReady();
  }

  _setStatus(role, text, isError) {
    const el = this.panelEl.querySelector(`.rom-slot-status[data-role="${role}"]`);
    if (!el) return;
    el.textContent = text;
    el.classList.toggle('missing', !!isError);
  }
}
