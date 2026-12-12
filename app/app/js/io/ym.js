// Tools > Record Music: the PSG's registers once per emulated frame (the
// core's cpc_psg_frame: R13 is 0xFF on frames that didn't write it), saved
// as a YM6 file for YM players and trackers. The file is interleaved and
// not LHA-compressed: players such as ST-Sound read raw YM files too.
// Frames before the first sound (all three volumes 0) are left out, so the
// file starts at the music.

const CLOCK = 1000000; // the CPC's AY runs at 1 MHz
const RATE = 50;

export class YmRecorder {
  constructor() {
    this.frames = []; // 16-byte Uint8Arrays
    this.pendingR13 = 0xff; // an R13 write seen while still silent
  }

  get seconds() {
    return this.frames.length / RATE;
  }

  // One frame's registers (16 bytes, as machine.psgFrame() returns them).
  add(regs) {
    if (!this.frames.length) {
      if (regs[13] !== 0xff) this.pendingR13 = regs[13];
      if (!(regs[8] | regs[9] | regs[10])) return;
      if (regs[13] === 0xff && this.pendingR13 !== 0xff) {
        regs = regs.slice();
        regs[13] = this.pendingR13;
      }
    }
    this.frames.push(regs);
  }

  // The file, as an array of parts for a Blob.
  finish({ name = 'CPC recording', author = '', comment = 'Recorded with CPC Workbench' } = {}) {
    const n = this.frames.length;
    const text = (s) => [...String(s).replace(/[^\x20-\x7e]/g, '?')].map((c) => c.charCodeAt(0)).concat(0);
    const strings = [...text(name), ...text(author), ...text(comment)];
    const h = new DataView(new ArrayBuffer(34));
    const tag = (at, s) => { for (let i = 0; i < s.length; i++) h.setUint8(at + i, s.charCodeAt(i)); };
    tag(0, 'YM6!');
    tag(4, 'LeOnArD!');
    h.setUint32(12, n); // frames
    h.setUint32(16, 1); // attributes: interleaved
    h.setUint16(20, 0); // digidrums
    h.setUint32(22, CLOCK);
    h.setUint16(26, RATE);
    h.setUint32(28, 0); // loop frame
    h.setUint16(32, 0); // extra data
    // Interleaved: every frame's R0, then every frame's R1, ...
    const data = new Uint8Array(16 * n);
    for (let r = 0; r < 16; r++) {
      for (let f = 0; f < n; f++) data[r * n + f] = this.frames[f][r];
    }
    return [new Uint8Array(h.buffer), new Uint8Array(strings), data, new Uint8Array([...'End!'].map((c) => c.charCodeAt(0)))];
  }
}
