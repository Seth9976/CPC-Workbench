import { isZip, extractFirst } from './zip.js';
import { saveFileAs } from './filesave.js';

const TAPE_TYPES = ['.cdt', '.tzx', '.csw', '.wav'];

// Wires the Tape menu (insert / play-stop / rewind / eject / recording /
// fast loading) to the machine's tape deck and shows the tape counter in the
// status bar. insertFile() is also used by drag and drop.
export class TapeUi {
  constructor({ statusEl, onError, getMachine, onFastLoadingChange }) {
    this.statusEl = statusEl;
    this.onError = onError;
    this.getMachine = getMachine;
    this.onFastLoadingChange = onFastLoadingChange;
    this.fastLoading = true;
    this._lastStatus = null;
    const $ = (id) => document.getElementById(id);
    this.el = {
      input: $('tape-input'), play: $('tape-play'), rewind: $('tape-rewind'), eject: $('tape-eject'),
      save: $('tape-save-recording'), clear: $('tape-clear-recording'), fast: $('tape-fast'),
    };
    this.el.input.addEventListener('change', async () => {
      const file = this.el.input.files[0];
      this.el.input.value = '';
      if (file) await this.insertFile(file);
    });
    this.el.play.addEventListener('click', () => {
      const m = this.getMachine();
      const st = m.tapeState();
      if (!st.loaded) return;
      if (!st.playing && st.atEnd) m.rewindTape();
      m.setTapePlaying(!st.playing);
      this.tick();
    });
    this.el.rewind.addEventListener('click', () => { this.getMachine().rewindTape(); this.tick(); });
    this.el.eject.addEventListener('click', () => { this.getMachine().ejectTape(); this.tick(); });
    this.el.save.addEventListener('click', () => this.saveRecording());
    this.el.clear.addEventListener('click', () => { this.getMachine().clearTapeRecording(); this.tick(); });
    this.el.fast.addEventListener('click', () => this.setFastLoading(!this.fastLoading));
  }

  setFastLoading(on) {
    this.fastLoading = on;
    this.el.fast.textContent = `Fast Loading: ${on ? 'On' : 'Off'}`;
    if (this.onFastLoadingChange) this.onFastLoadingChange(on);
  }

  // Accepts a .cdt/.tzx/.csw/.wav, or a .zip holding one.
  async insertFile(file) {
    let bytes = new Uint8Array(await file.arrayBuffer());
    let name = file.name;
    try {
      if (isZip(bytes)) {
        const inner = await extractFirst(bytes, TAPE_TYPES);
        if (!inner) throw new Error('no .cdt/.tzx/.csw/.wav file inside');
        ({ bytes, name } = inner);
      }
      const { skippedBlocks } = this.getMachine().insertTape(bytes, name);
      if (skippedBlocks) console.warn(`${name}: ${skippedBlocks} unsupported block(s) skipped`);
      this.tick();
      return true;
    } catch (err) {
      console.error('Failed to load tape', err);
      this.onError(`Couldn't insert "${file.name}": ${err.message}`);
      return false;
    }
  }

  saveRecording() {
    if (!this.getMachine().getTapeRecording().length) return;
    saveFileAs(this.getMachine().getTapeRecordingCdt(), { name: 'recording.cdt' })
      .catch((err) => this.onError(`Couldn't save the recording: ${err.message}`));
  }

  // Once per animation frame: menu state and the status bar counter.
  tick() {
    const st = this.getMachine().tapeState();
    const { loaded, recorded } = st;
    let status = '';
    if (loaded) {
      const state = !st.playing ? 'stopped' : st.motorOn ? 'playing' : 'motor off';
      status = `Tape: ${st.name} ${Math.floor(st.progress * 100)}% (${state})`;
    } else if (recorded) {
      status = 'Tape: recording';
    }
    const key = `${status}|${loaded}|${st.playing}|${recorded}`;
    if (key === this._lastStatus) return;
    this._lastStatus = key;
    this.statusEl.hidden = !status;
    this.statusEl.textContent = status;
    this.el.play.disabled = this.el.rewind.disabled = this.el.eject.disabled = !loaded;
    this.el.play.textContent = st.playing ? 'Stop' : 'Play';
    this.el.save.disabled = this.el.clear.disabled = !recorded;
  }
}

export function isTapeFile(name) {
  const lower = name.toLowerCase();
  return TAPE_TYPES.some((ext) => lower.endsWith(ext));
}
