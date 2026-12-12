import { clearCachedRole, loadCachedRom, storeRom } from './romstore.js';
import { fetchServerRom } from './serverroms.js';

// Renders the CPC Plus cartridge (.cpr) panel: a single file picker plus an
// eject button. Only meaningful for models with an ASIC (currently just the
// 6128 Plus) -- setModel() hides the panel entirely otherwise. Mirrors
// romloader.js's cache-on-load / status-message pattern, but for a single
// optional slot of variable size rather than a fixed set of required ROMs.
export class CartridgeUi {
  // onReset: the machine starts the new cartridge (after the panel's own
  // picker and buttons; other callers reset themselves).
  constructor(panelEl, { onCartridgeLoaded, onCartridgeEjected, onReset }) {
    this.panelEl = panelEl;
    this.onCartridgeLoaded = onCartridgeLoaded;
    this.onCartridgeEjected = onCartridgeEjected;
    this.onReset = onReset;
    this.model = null;
    this.loaded = false;
    this.hasServerCartridge = false; // shows the System cartridge button
    this._generation = 0;
  }

  // Loads a .cpr File (also used by drag and drop). Needs an ASIC model.
  loadFile(file) {
    return this._handleFile(file, false);
  }

  // Puts in a cartridge that isn't kept (Tools > Cartridge Builder's Run):
  // the cached one stays cached, and setModel() brings it back.
  loadBuilt(bytes) {
    this._generation++;
    try {
      this._applyCartridge(bytes, { source: 'built' });
    } catch (err) {
      this._setStatus(err.message, true);
      throw err;
    }
  }

  // Machine > System ROMs' Clear cached ROMs forgot the cartridges: take the
  // game out and put the server's back, if there is one.
  async clearedCache() {
    if (!this.model?.hasAsic) return;
    if (this.loaded) this.onCartridgeEjected?.();
    await this.setModel(this.model);
    this.onReset?.();
  }

  // The System cartridge button: forgets the cartridges loaded here and puts
  // the server's (the one shipped with the emulator) back in, from reset.
  async restoreSystemCartridge() {
    const generation = ++this._generation;
    try {
      await clearCachedRole('cartridge');
    } catch (err) {
      console.warn('Cartridge cache clear failed', err);
    }
    const bytes = await fetchServerRom(this.model.id, 'cartridge');
    if (generation !== this._generation) return;
    if (!bytes) { this._setStatus('No system cartridge on this server', true); return; }
    try {
      this._applyCartridge(bytes, { source: 'server' });
      this.onReset?.();
    } catch (err) {
      this._setStatus(err.message, true);
    }
  }

  async setModel(model) {
    this.model = model;
    this.loaded = false;
    this._render();

    if (!model.hasAsic) return;
    fetchServerRom(model.id, 'cartridge').then((bytes) => {
      if (this.model !== model || this.hasServerCartridge === !!bytes) return;
      this.hasServerCartridge = !!bytes;
      const btn = this.panelEl.querySelector('.cart-system');
      if (btn) btn.hidden = !bytes;
    });
    // A cartridge loaded while the lookups run (e.g. dropped onto the
    // page right after switching model) wins over the cached one.
    const generation = ++this._generation;
    let cached = null;
    try {
      // The Plus models all take the same cartridges: fall back to the one
      // last used on another of them.
      cached = await loadCachedRom(model.id, 'cartridge') || await loadCachedRom(null, 'cartridge');
    } catch (err) {
      console.warn('Cartridge cache lookup failed', err);
    }
    if (generation !== this._generation) return;
    if (cached) { this._tryApply(cached.data, 'cached'); return; }
    // Else the one in the server's roms/, if its owner put one there.
    const bytes = await fetchServerRom(model.id, 'cartridge');
    if (bytes && generation === this._generation) this._tryApply(bytes, 'server');
  }

  _tryApply(bytes, source) {
    try {
      this._applyCartridge(bytes, { source });
    } catch (err) {
      console.warn(`The ${source} cartridge failed to load`, err);
    }
  }

  _render() {
    this.panelEl.innerHTML = '';
    if (!this.model || !this.model.hasAsic) return;

    const slot = document.createElement('div');
    slot.className = 'rom-slot';

    const label = document.createElement('div');
    label.className = 'rom-slot-label';
    label.textContent = 'Cartridge (.cpr)';
    slot.appendChild(label);

    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.cpr';
    input.addEventListener('change', () => {
      const file = input.files[0];
      if (file) this._handleFile(file, true).then(() => this.onReset?.(), () => {}); // status line shows the error
    });
    slot.appendChild(input);

    const status = document.createElement('div');
    status.className = 'rom-slot-status' + (this.loaded ? '' : ' missing');
    status.textContent = this.loaded ? 'Loaded' : 'None';
    slot.appendChild(status);

    const ejectBtn = document.createElement('button');
    ejectBtn.type = 'button';
    ejectBtn.textContent = 'Eject cartridge';
    ejectBtn.className = 'cart-eject';
    ejectBtn.disabled = !this.loaded;
    ejectBtn.addEventListener('click', () => {
      this.loaded = false;
      this.onCartridgeEjected?.();
      this._render();
    });
    slot.appendChild(ejectBtn);

    const systemBtn = document.createElement('button');
    systemBtn.type = 'button';
    systemBtn.textContent = 'System cartridge';
    systemBtn.title = 'Put back the cartridge that comes with the emulator (forgets the ones loaded here)';
    systemBtn.className = 'cart-system';
    systemBtn.hidden = !this.hasServerCartridge;
    systemBtn.addEventListener('click', () => this.restoreSystemCartridge());
    slot.appendChild(systemBtn);

    this.panelEl.appendChild(slot);
  }

  // fromPicker: the panel's own file input, which then keeps showing the name.
  async _handleFile(file, fromPicker) {
    this._generation++;
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);

    try {
      this._applyCartridge(bytes, { source: 'upload', name: file.name, keepInput: fromPicker });
      storeRom(this.model.id, 'cartridge', bytes).catch((err) => console.warn('Cartridge cache save failed', err));
    } catch (err) {
      this._setStatus(err.message, true);
      throw err;
    }
  }

  // The panel names the cartridge that's in. The file input would otherwise
  // go on showing the last file picked there, after System cartridge, a
  // drop or the Cartridge Builder's Run had put another one in.
  _applyCartridge(bytes, { source, name = '', keepInput = false }) {
    this.onCartridgeLoaded?.(bytes);
    this.loaded = true;
    const eject = this.panelEl.querySelector('.cart-eject');
    if (eject) eject.disabled = false;
    const input = this.panelEl.querySelector('input[type=file]');
    if (input && !keepInput) input.value = '';
    const text = {
      cached: 'Loaded (kept from last time)', server: 'Loaded: system cartridge', built: 'Loaded: built, not kept',
      upload: name ? `Loaded: ${name}` : 'Loaded',
    }[source] || 'Loaded';
    this._setStatus(text, false);
  }

  _setStatus(text, isError) {
    const el = this.panelEl.querySelector('.rom-slot-status');
    if (!el) return;
    el.textContent = text;
    el.classList.toggle('missing', !!isError);
  }
}
