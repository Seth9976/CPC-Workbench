// Tools > Record Sound: collects the sound of each emulated frame (the same
// samples the speakers get, drive sounds included) and writes a 16-bit PCM
// WAV file. The channel count is fixed when recording starts (Machine >
// Sound): a stereo recording gets mono frames on both sides, a mono one
// gets stereo frames mixed down.

export class WavRecorder {
  constructor({ sampleRate, stereo }) {
    this.sampleRate = sampleRate;
    this.channels = stereo ? 2 : 1;
    this.chunks = [];
    this.frames = 0; // sample frames (one sample per channel)
  }

  get seconds() {
    return this.frames / this.sampleRate;
  }

  // samples: a Float32Array (mono) or { l, r } (stereo), as renderAudio()
  // makes them. Copied, so the caller may hand them on.
  add(samples) {
    const l = samples.l || samples;
    const r = samples.r || samples;
    const n = l.length;
    const out = new Int16Array(n * this.channels);
    const s16 = (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
    if (this.channels === 2) {
      for (let i = 0; i < n; i++) { out[2 * i] = s16(l[i]); out[2 * i + 1] = s16(r[i]); }
    } else {
      for (let i = 0; i < n; i++) out[i] = s16((l[i] + r[i]) / 2);
    }
    this.chunks.push(out);
    this.frames += n;
  }

  // The file, as an array of parts for a Blob.
  finish() {
    const bytes = this.frames * this.channels * 2;
    const h = new DataView(new ArrayBuffer(44));
    const tag = (at, s) => { for (let i = 0; i < 4; i++) h.setUint8(at + i, s.charCodeAt(i)); };
    tag(0, 'RIFF');
    h.setUint32(4, 36 + bytes, true);
    tag(8, 'WAVE');
    tag(12, 'fmt ');
    h.setUint32(16, 16, true);
    h.setUint16(20, 1, true); // PCM
    h.setUint16(22, this.channels, true);
    h.setUint32(24, this.sampleRate, true);
    h.setUint32(28, this.sampleRate * this.channels * 2, true);
    h.setUint16(32, this.channels * 2, true);
    h.setUint16(34, 16, true);
    tag(36, 'data');
    h.setUint32(40, bytes, true);
    return [new Uint8Array(h.buffer), ...this.chunks.map((c) => new Uint8Array(c.buffer))];
  }
}
