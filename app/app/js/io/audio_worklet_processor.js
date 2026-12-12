// Runs on the audio rendering thread. Plays PCM posted from the main thread
// (js/io/audio.js) out of a fixed ring buffer. Using postMessage rather than
// a SharedArrayBuffer avoids requiring COOP/COEP cross-origin-isolation
// headers, keeping this deployable from a plain static host.
//
// Playback only starts once `target` samples are buffered (and again after
// an underrun), so a late animation frame doesn't click. The fill level is
// reported back regularly, averaged over the ~50ms since the last report
// (frames land 20ms of sound at a time, so a single reading swings by a
// third of the target); audio.js uses it to steer the playback speed very
// slightly, keeping the buffer near the target instead of drifting between
// the emulation's clock and the audio clock.
//
// A message is either one Float32Array (mono, played on both sides) or
// { l, r } (stereo); counts are in sample frames either way.

class CpcPsgProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.target = opts.targetSamples || Math.round(sampleRate * 0.06);
    this.max = opts.maxSamples || Math.round(sampleRate * 0.25);
    this.ringL = new Float32Array(1 << Math.ceil(Math.log2(this.max * 2)));
    this.ringR = new Float32Array(this.ringL.length);
    this.mask = this.ringL.length - 1;
    this.read = 0; // total samples consumed
    this.write = 0; // total samples received
    this.primed = false;
    this.quanta = 0;
    this.fillSum = 0; // fill after each quantum since the last report
    this.port.onmessage = (event) => {
      const data = event.data;
      if (data && data.reset) {
        this.read = this.write;
        this.primed = false;
        return;
      }
      const l = data.l || data;
      const r = data.r || data;
      // Not samples (a message this version doesn't know): drop it rather
      // than let the counts go NaN, which would silence the ring for good.
      if (typeof l.length !== 'number' || r.length !== l.length) return;
      for (let i = 0; i < l.length; i++) {
        const w = (this.write + i) & this.mask;
        this.ringL[w] = l[i];
        this.ringR[w] = r[i];
      }
      this.write += l.length;
      // Too far ahead (e.g. a burst of catch-up frames): drop the oldest
      // audio back down to the target latency.
      if (this.write - this.read > this.max) this.read = this.write - this.target;
    };
  }

  process(_inputs, outputs) {
    const output = outputs[0];
    const outL = output[0];
    const outR = output.length > 1 ? output[1] : null;
    let fill = this.write - this.read;
    // Priming again after an underrun: the frame loop's catch-up frames (up
    // to 160ms after a stall) may have landed well past the target, so drop
    // the oldest down to the target plus a frame rather than steer the
    // excess away over ~30s. Not down to the target itself: that is the top
    // of the fill's sawtooth, and a stall every few seconds then ratchets
    // the buffer towards empty faster than the steering can refill it
    // (tools/emu/audio_pacing_sim.mjs, 120ms stalls).
    if (!this.primed && fill >= this.target) {
      this.primed = true;
      const keep = this.target + Math.round(sampleRate * 0.02);
      if (fill > keep) { this.read = this.write - keep; fill = keep; }
    }
    let n = 0;
    if (this.primed) {
      n = Math.min(outL.length, fill);
      for (let i = 0; i < n; i++) {
        const p = (this.read + i) & this.mask;
        outL[i] = outR ? this.ringL[p] : (this.ringL[p] + this.ringR[p]) / 2;
        if (outR) outR[i] = this.ringR[p];
      }
      this.read += n;
      if (n < outL.length) this.primed = false; // underrun: wait for the target again
    }
    for (let i = n; i < outL.length; i++) { outL[i] = 0; if (outR) outR[i] = 0; }

    // ~every 50ms at 48kHz (128-sample quanta): the mean fill since the last.
    this.fillSum += this.write - this.read;
    if (++this.quanta >= 20) {
      this.port.postMessage(this.fillSum / this.quanta);
      this.quanta = 0;
      this.fillSum = 0;
    }
    return true;
  }
}

registerProcessor('cpc-psg-processor', CpcPsgProcessor);
