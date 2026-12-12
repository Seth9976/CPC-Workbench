// Web Audio glue: owns the AudioContext and the AudioWorkletNode that plays
// PCM samples produced by the core's PSG each frame.
//
// Latency is held near TARGET_S: the worklet reports how much audio it has
// buffered (averaged over ~50ms), and speed() renders the PSG a hair faster
// or slower to steer towards the target, so the emulation's clock and the
// audio hardware's clock never drift apart into underruns or growing lag.
// The two clocks differ by tens of ppm at most (the frame loop runs off
// performance.now(), and a frame is exactly 20ms of emulated time), so the
// steering is gentle and slow: proportional to the error smoothed over
// ~1s (a 200ppm clock difference then holds the buffer ~6ms off target; an
// integral term made the loop oscillate), and the speed moves by at most
// SLEW a frame. Until 2026-10-06 it corrected in full at 25% off
// target from single fill readings, which swing by a third of the target
// as frames land 20ms at a time: the speed jumped between +-0.5% every
// ~50ms, a wobbling pitch on a steady tone such as the beep (reported on a
// MacBook). tools/emu/audio_pacing_sim.mjs measures it.
const TARGET_S = 0.06;
const MAX_S = 0.25;
const MAX_ADJUST = 0.005; // clamp, for what the steering can never need
const KP = 0.002; // speed change per unit of (smoothed) fill error: ~30s time constant
const SMOOTH = 1 / 50; // per frame: the error's time constant is ~1s
const SLEW = 0.00001; // the most the speed moves in a frame (0.001%)
// In the worklet's URL, so a browser can't keep an old cached copy that
// doesn't understand this file's messages (it would play nothing). Bump it
// whenever the messages between this file and the worklet change (4: it
// also trims to the target when priming again after an underrun).
const WORKLET_VERSION = 4;

export class Audio {
  constructor() {
    this.ctx = null;
    this.node = null;
    this.ready = false;
    this.gain = null; // between the worklet and the speakers: 0 when muted
    this.muted = false;
    this.fill = null; // samples buffered in the worklet, as last reported
    this._resetSteering();
    this._initPromise = null;
  }

  // Must be called from a user gesture (browsers keep audio locked until
  // then). Safe to call repeatedly; retries after a failure.
  init() {
    if (!this._initPromise) {
      this._initPromise = this._init().catch((err) => {
        this._initPromise = null;
        throw err;
      });
    }
    return this._initPromise;
  }

  async _init() {
    this.ctx = new AudioContext();
    await this.ctx.audioWorklet.addModule(`js/io/audio_worklet_processor.js?v=${WORKLET_VERSION}`);
    const sr = this.ctx.sampleRate;
    this.target = Math.round(sr * TARGET_S);
    this.node = new AudioWorkletNode(this.ctx, 'cpc-psg-processor', {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      processorOptions: { targetSamples: this.target, maxSamples: Math.round(sr * MAX_S) },
    });
    this.node.port.onmessage = (e) => { this.fill = e.data; };
    this.gain = this.ctx.createGain();
    this.gain.gain.value = this.muted ? 0 : 1;
    this.node.connect(this.gain).connect(this.ctx.destination);
    this.ready = true;
  }

  get sampleRate() {
    return this.ctx ? this.ctx.sampleRate : 48000;
  }

  async resume() {
    if (this.ctx && this.ctx.state !== 'running') await this.ctx.resume();
  }

  // Background tab: stop the audio clock; on return, drop whatever is
  // stale and re-prime.
  async suspend() {
    if (this.ctx && this.ctx.state === 'running') await this.ctx.suspend();
  }

  // The page is going: stop the audio clock for good.
  close() {
    this.ready = false;
    if (this.ctx && this.ctx.state !== 'closed') this.ctx.close().catch(() => {});
  }

  // Silences the output only: the worklet keeps playing (so the latency
  // steering holds), and recordings take their samples before pushSamples.
  setMuted(on) {
    this.muted = on;
    if (this.gain) this.gain.gain.value = on ? 0 : 1;
  }

  reset() {
    if (this.ready) this.node.port.postMessage({ reset: true });
    this.fill = null;
    this._resetSteering();
  }

  _resetSteering() {
    this._err = null; // smoothed fill error, in targets
    this._adjust = 0; // speed - 1
  }

  // The speed to render the next emulated 20ms frame at: 1 is true pitch,
  // above 1 makes fewer samples (drains the buffer).
  speed() {
    let want = 0;
    if (this.ready && this.fill !== null) {
      const error = (this.fill - this.target) / this.target; // > 0: too much buffered
      this._err = this._err === null ? error : this._err + (error - this._err) * SMOOTH;
      want = Math.max(-MAX_ADJUST, Math.min(MAX_ADJUST, KP * this._err));
    }
    this._adjust += Math.max(-SLEW, Math.min(SLEW, want - this._adjust));
    return 1 + this._adjust;
  }

  // The most samples a frame can make at speed(): a bound for buffers.
  get maxFrameSamples() {
    return Math.ceil((this.sampleRate / 50) / (1 - MAX_ADJUST)) + 2;
  }

  // A Float32Array (mono) or { l, r } (stereo).
  pushSamples(samples) {
    if (!this.ready) return;
    const transfer = samples.l ? [samples.l.buffer, samples.r.buffer] : [samples.buffer];
    this.node.port.postMessage(samples, transfer);
  }
}
