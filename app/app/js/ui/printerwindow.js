// Tools > Printer: what the CPC printed (printer.js), as text, with a
// "Printer connected" switch, Save as a text file, Copy and Clear.
import { FloatingWindow, el, downloadBytes } from './floatingwindow.js';

// Printer bytes -> display text: CR LF, lone CR and lone LF all end a line,
// form feed marks a page break, other control codes are dropped.
export function printerText(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 13) { out += '\n'; if (bytes[i + 1] === 10) i++; }
    else if (b === 10) out += '\n';
    else if (b === 12) out += '\n──────── page ────────\n';
    else if (b === 9) out += '\t';
    else if (b >= 32) out += String.fromCharCode(b);
  }
  return out;
}

export class PrinterWindow extends FloatingWindow {
  // host: { getMachine(), releaseKeys(), onConnectedChange(bool) }
  constructor(host) {
    super(host, { title: 'Printer', storageKey: 'cpcemu.printer', width: 560, height: 420, minWidth: 340, minHeight: 220 });
    this._shownLength = -1;
  }

  open() {
    if (!this.root) this._build();
    this._show();
    this.refresh(true);
  }

  _build() {
    const btn = (label, title, fn) => el('button', { type: 'button', class: 'ed-btn', title, onclick: fn }, label);
    this.connected = el('input', { type: 'checkbox' });
    this.connected.addEventListener('change', () => this.host.onConnectedChange(this.connected.checked));
    this.info = el('span', { class: 'pr-info' });
    const toolbar = el('div', { class: 'ed-toolbar' },
      el('label', { class: 'pr-switch', title: 'With no printer, the CPC finds its printer port busy' }, this.connected, ' Printer connected'),
      el('span', { class: 'ed-sep' }),
      btn('Save…', 'Download what was printed as a text file', () => this._save()),
      btn('Copy', 'Copy the text to the clipboard', () => navigator.clipboard?.writeText(this.paper.textContent)),
      btn('Clear', 'Tear off the paper', () => { this.host.getMachine().clearPrinter(); this.refresh(true); }),
      el('span', { class: 'ed-spacer' }),
      this.info);
    this.paper = el('pre', { class: 'pr-paper' });
    this._buildChrome([toolbar, el('div', { class: 'pr-scroll' }, this.paper)]);
  }

  // Called from the frame loop; cheap when nothing new was printed.
  refresh(force = false) {
    if (!this.isOpen) return;
    const m = this.host.getMachine();
    this.connected.checked = m.printerConnected;
    const length = m.printerLength;
    if (!force && length === this._shownLength) return;
    this._shownLength = length;
    const scroller = this.paper.parentElement;
    const atEnd = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4;
    const text = printerText(m.getPrinterBytes());
    this.paper.textContent = text || (m.printerConnected ? '' : 'No printer connected: tick "Printer connected", then PRINT #8 from BASIC.');
    this.paper.classList.toggle('pr-empty', !text);
    this.info.textContent = `${length} byte${length === 1 ? '' : 's'}`;
    if (atEnd) scroller.scrollTop = scroller.scrollHeight;
  }

  _save() {
    const bytes = this.host.getMachine().getPrinterBytes();
    downloadBytes('printer.txt', printerText(bytes), 'text/plain', this.root.ownerDocument);
  }
}
