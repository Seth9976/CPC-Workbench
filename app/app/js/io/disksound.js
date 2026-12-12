// Disk drive noise: the motor and the head steps, from the FDC's drive
// events, mixed into each frame's PSG output by main.js's renderAudio().
//
// Two voices, whichever is available:
//  - recordings (loadSamples): MAME's 3.5" drive set, sounds/floppy/ (see
//    the README there). Played the way MAME's drivesound.cpp does: motor =
//    start sample, looped spin sample, end sample; a step is a single step
//    sample, unless the next step comes while it is still playing, which
//    makes it a seek: the seek sample recorded nearest the step rate (2, 6,
//    12 or 20 ms), pitched to the actual rate and looped until the steps
//    stop for twice their interval, then the step sample's tail;
//  - synthesized (the fallback until, or if, the recordings load): a hum
//    with a spin-up/down ramp and a click per step.
// Either way, the head loading (SPECIFY's HLT, before a read or write) and
// unloading (HUT after it) is a synthesized solenoid clack: the MAME set
// has no head recordings (a 3.5" drive has no head-load solenoid).
//
// The FDC reports events with its own T-state clock (Fdc765.onDriveEvent:
// 'motor' on/off, 'step' per pulse, 'head' loaded/unloaded). mix() places each one at its point
// within the samples rendered for the time since the previous call, so a
// recalibrate at 12 ms a step rattles at that rate. It is called for every
// rendered frame, played or not (warp drains it the same way), and keeps
// following the motor while switched off, so switching it back on doesn't
// start mid-ramp.

const T_PER_MS = 4000;

// Synthesized voice.
const MOTOR_LEVEL = 0.05;
const CLICK_LEVEL = 0.2;
const SPIN_UP_S = 0.3;
const SPIN_DOWN_S = 0.6;
const HUM_HZ = 50; // at full speed
const TURN_HZ = 5; // 300 rpm
// Head solenoid: the load is the louder (the pad hitting the disk), the
// unload a lighter tick as it lifts off.
const HEAD_LOAD_LEVEL = 0.12;
const HEAD_UNLOAD_LEVEL = 0.06;

// Recorded voice. The recordings are quiet (MAME plays them as they are):
// brought up to sit with the PSG -- the spin loop (~1% of full scale) more
// than the rest, whose loudest parts (the motor's start, steps) peak at
// ~12%.
const SAMPLE_FILES = [
  'spin_start_empty', 'spin_start_loaded', 'spin_empty', 'spin_loaded', 'spin_end',
  'step_1_1', 'seek_2ms', 'seek_6ms', 'seek_12ms', 'seek_20ms',
];
const SPIN_GAIN = 4;
const GAIN = 2;
// Seek samples: [name, the step rate recorded (ms), the slowest rate it
// plays for]. Slower than 50 ms, steps are single steps.
const SEEKS = [['seek_2ms', 2, 3], ['seek_6ms', 6, 9], ['seek_12ms', 12, 15], ['seek_20ms', 20, 50]];

// A 16-bit (or 8-bit) PCM WAV as { data: Float32Array (mono), rate }.
export function parseWav(buffer) {
  const v = new DataView(buffer);
  const tag = (o) => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('not a WAV file');
  let fmt = null;
  for (let o = 12; o + 8 <= v.byteLength;) {
    const id = tag(o);
    const size = v.getUint32(o + 4, true);
    const body = o + 8;
    if (id === 'fmt ') {
      fmt = { format: v.getUint16(body, true), channels: v.getUint16(body + 2, true), rate: v.getUint32(body + 4, true), bits: v.getUint16(body + 14, true) };
    } else if (id === 'data' && fmt) {
      if (fmt.format !== 1 || (fmt.bits !== 16 && fmt.bits !== 8)) throw new Error('unsupported WAV encoding');
      const bytes = fmt.bits / 8;
      const frames = Math.floor(Math.min(size, v.byteLength - body) / (bytes * fmt.channels));
      const data = new Float32Array(frames);
      for (let i = 0; i < frames; i++) {
        const p = body + i * bytes * fmt.channels; // first channel
        data[i] = fmt.bits === 16 ? v.getInt16(p, true) / 32768 : (v.getUint8(p) - 128) / 128;
      }
      return { data, rate: fmt.rate };
    }
    o = body + size + (size & 1);
  }
  throw new Error('WAV has no data');
}

export class DiskSound {
  constructor() {
    this.enabled = true;
    this.volume = 1; // multiplies the whole drive (Machine > Sound slider)
    this.samples = null; // name -> { data, rate }, once loaded
    this._drives = null; // the drive source (attach)
    this._mark = 0; // FDC time mix() last rendered up to
    this._motorOn = false;
    // Synthesized voice.
    this._speed = 0; // 0..1, the motor's spin
    this._humPhase = 0;
    this._turnPhase = 0;
    this._noise = 0x12345678;
    this._lp = 0;
    this._shots = []; // one-shot synthesized sounds playing: { buf, pos }
    this._bufRate = 0; // sample rate the buffers below were built for
    this._click = null; // a head step (synthesized voice)
    this._headLoad = null;
    this._headUnload = null;
    // Recorded voice.
    this._spin = null; // { kind: 'start' | 'spin' | 'end', name, pos }
    this._step = null; // { pos } into step_1_1
    this._seek = null; // { name, pos, pitch, left (output samples until it stops) }
    this._lastStepT = null;
    this._stepRate = 0; // ms
  }

  // Follows a (new) machine's drives: source is { now(), motorOn(),
  // hasDisk(), drainEvents() } (the emulator facade's driveSource), events
  // { type: 'motor'|'step'|'head', drive, value, t } timed on now()'s clock.
  attach(source) {
    this._drives = source;
    source.drainEvents();
    this._mark = source.now();
    this._motorOn = source.motorOn();
    this._lastStepT = null;
  }

  // Fetches the recordings from `baseUrl` (e.g. 'sounds/floppy/35_'); the
  // synthesized voice plays until they're in, and stays if any fails.
  async loadSamples(baseUrl) {
    const entries = await Promise.all(SAMPLE_FILES.map(async (name) => {
      const res = await fetch(`${baseUrl}${name}.wav`);
      if (!res.ok) throw new Error(`${name}.wav: HTTP ${res.status}`);
      return [name, parseWav(await res.arrayBuffer())];
    }));
    this.setSamples(Object.fromEntries(entries));
  }

  setSamples(samples) {
    this.samples = samples;
    this._spin = this._motorOn ? { kind: 'spin', name: this._spinName(), pos: 0 } : null;
  }

  // Adds the drive noise to `samples` (a Float32Array, or { l, r }).
  mix(samples, sampleRate) {
    const drives = this._drives;
    const l = samples.l || samples;
    const r = samples.r || null;
    const n = l.length;
    if (!drives) return;
    const start = this._mark;
    const end = drives.now();
    this._mark = end;
    // A machine reset restarts the FDC's clock: everything lands at the start.
    const span = end > start ? end - start : 0;
    const events = drives.drainEvents();
    if (!this.enabled) {
      for (const e of events) if (e.type === 'motor') this._motorOn = e.value;
      this._speed = this._motorOn ? 1 : 0;
      this._spin = this._motorOn && this.samples ? { kind: 'spin', name: this._spinName(), pos: 0 } : null;
      this._shots.length = 0;
      this._step = this._seek = null;
      if (events.length) this._lastStepT = null;
      return;
    }
    const recorded = this.samples !== null;
    if (this._bufRate !== sampleRate) this._buildShots(sampleRate);
    const vol = this.volume;
    let e = 0;
    for (let i = 0; i < n; i++) {
      while (e < events.length && (span === 0 || ((events[e].t - start) / span) * n <= i)) {
        const ev = events[e++];
        if (ev.type === 'motor') this._onMotor(ev.value);
        else if (ev.type === 'step') {
          if (recorded) this._onStep(ev.t, sampleRate);
          else this._shots.push({ buf: this._click, pos: 0 });
        } else if (ev.type === 'head') this._shots.push({ buf: ev.value ? this._headLoad : this._headUnload, pos: 0 });
      }
      let v = recorded ? this._nextRecorded(sampleRate) : this._nextSynth(sampleRate);
      for (let c = this._shots.length - 1; c >= 0; c--) {
        const sh = this._shots[c];
        v += sh.buf[sh.pos++];
        if (sh.pos >= sh.buf.length) this._shots.splice(c, 1);
      }
      v *= vol;
      l[i] = Math.max(-1, Math.min(1, l[i] + v));
      if (r) r[i] = Math.max(-1, Math.min(1, r[i] + v));
    }
  }

  _onMotor(on) {
    this._motorOn = on;
    // Starting from quiet; otherwise the spin/end sample carries on and
    // picks the motor's state up when it ends (_nextRecorded).
    if (on && this.samples && !this._spin) this._spin = { kind: 'start', name: this._startName(), pos: 0 };
  }

  _hasDisk() {
    return !!(this._drives && this._drives.hasDisk());
  }

  _startName() { return this._hasDisk() ? 'spin_start_loaded' : 'spin_start_empty'; }
  _spinName() { return this._hasDisk() ? 'spin_loaded' : 'spin_empty'; }

  // -- Recorded voice ---------------------------------------------------------

  _onStep(t, sampleRate) {
    const rate = this._lastStepT === null || t < this._lastStepT ? Infinity : (t - this._lastStepT) / T_PER_MS;
    this._lastStepT = t;
    // A step while the last step's sample still plays: a seek.
    if (this._step && rate < 100) {
      const seek = SEEKS.find(([, , max]) => rate <= max);
      if (seek) {
        const [name, nominal] = seek;
        const pitch = nominal / rate;
        // Keep the running seek going unless the rate moved more than 5%.
        if (!this._seek || this._seek.name !== name || Math.abs(this._stepRate - rate) > 0.05 * this._stepRate) {
          this._seek = { name, pos: this._seek && this._seek.name === name ? this._seek.pos : 0, pitch };
        }
        this._stepRate = rate;
        // Over when no step comes for twice the interval (20 ms at least).
        this._seek.left = Math.round((Math.max(20, rate * 2) / 1000) * sampleRate);
        return;
      }
    }
    this._stepRate = rate;
    this._seek = null;
    this._step = { pos: 0 };
  }

  // Linear interpolation at a fractional position.
  static _at(s, pos) {
    const i = Math.floor(pos);
    const a = s.data[i] || 0;
    const b = i + 1 < s.data.length ? s.data[i + 1] : a;
    return a + (b - a) * (pos - i);
  }

  _nextRecorded(sampleRate) {
    const S = this.samples;
    let v = 0;
    const sp = this._spin;
    if (sp) {
      const s = S[sp.name];
      v += (sp.kind === 'spin' ? SPIN_GAIN : GAIN) * DiskSound._at(s, sp.pos);
      sp.pos += s.rate / sampleRate;
      if (sp.pos >= s.data.length) {
        sp.pos -= s.data.length;
        if (sp.kind === 'start') { sp.kind = 'spin'; sp.name = this._spinName(); }
        else if (sp.kind === 'spin') { if (!this._motorOn) { sp.kind = 'end'; sp.name = 'spin_end'; } else sp.name = this._spinName(); }
        else if (this._motorOn) { sp.kind = 'start'; sp.name = this._startName(); }
        else this._spin = null;
      }
    }
    const sk = this._seek;
    if (sk) {
      const s = S[sk.name];
      v += GAIN * DiskSound._at(s, sk.pos);
      sk.pos += (s.rate / sampleRate) * sk.pitch;
      if (sk.pos >= s.data.length) sk.pos -= s.data.length;
      if (--sk.left <= 0) {
        this._seek = null;
        // Back to the step sample's tail, past its loudest 10 ms (MAME).
        if (this._step) this._step.pos += S.step_1_1.rate / 100;
      }
    } else if (this._step) {
      const s = S.step_1_1;
      v += GAIN * DiskSound._at(s, this._step.pos);
      this._step.pos += s.rate / sampleRate;
      if (this._step.pos >= s.data.length) this._step = null;
    }
    return v;
  }

  // -- Synthesized voice --------------------------------------------------------

  _nextSynth(sampleRate) {
    let v = 0;
    if (this._motorOn) this._speed = Math.min(1, this._speed + 1 / (SPIN_UP_S * sampleRate));
    else this._speed = Math.max(0, this._speed - 1 / (SPIN_DOWN_S * sampleRate));
    if (this._speed > 0) {
      const s = this._speed;
      this._humPhase += (HUM_HZ * s) / sampleRate;
      this._turnPhase += (TURN_HZ * s) / sampleRate;
      if (this._humPhase >= 1) this._humPhase -= 1;
      if (this._turnPhase >= 1) this._turnPhase -= 1;
      const hum = Math.sin(2 * Math.PI * this._humPhase) * 0.5 + Math.sin(4 * Math.PI * this._humPhase) * 0.25;
      // Whirr: low-passed noise, brighter as the motor speeds up.
      this._lp += (this._rand() - this._lp) * (0.02 + 0.04 * s);
      const wobble = 1 + 0.25 * Math.sin(2 * Math.PI * this._turnPhase);
      v += MOTOR_LEVEL * s * wobble * (hum + this._lp * 3);
    }
    return v;
  }

  _buildShots(sampleRate) {
    this._click = this._buildClick(sampleRate);
    this._headLoad = this._buildHead(sampleRate, HEAD_LOAD_LEVEL, 1);
    this._headUnload = this._buildHead(sampleRate, HEAD_UNLOAD_LEVEL, 0.6);
    this._bufRate = sampleRate;
  }

  // One head step: a sharp tick, the head carriage's ring and a low thump
  // from the drive's frame.
  _buildClick(sampleRate) {
    const len = Math.round(sampleRate * 0.04);
    const click = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      const t = i / sampleRate;
      const tick = this._rand() * Math.exp(-t / 0.0012) * 0.5;
      const ring = Math.sin(2 * Math.PI * 1900 * t) * Math.exp(-t / 0.004) * 0.35;
      const thump = Math.sin(2 * Math.PI * 140 * t) * Math.exp(-t / 0.012) * 0.6;
      click[i] = CLICK_LEVEL * (tick + ring + thump);
    }
    return click;
  }

  // The head-load solenoid: a dry clack (noise burst, a hollow ~700 Hz
  // knock) with a short bounce 6 ms later; `body` scales the knock.
  _buildHead(sampleRate, level, body) {
    const len = Math.round(sampleRate * 0.03);
    const buf = new Float32Array(len);
    const hit = (t) => (t < 0 ? 0 : this._rand() * Math.exp(-t / 0.0008) * 0.6
      + body * Math.sin(2 * Math.PI * 700 * t) * Math.exp(-t / 0.005) * 0.5
      + body * Math.sin(2 * Math.PI * 230 * t) * Math.exp(-t / 0.007) * 0.3);
    for (let i = 0; i < len; i++) {
      const t = i / sampleRate;
      buf[i] = level * (hit(t) + 0.35 * hit(t - 0.006));
    }
    return buf;
  }

  // White noise in -1..1 (xorshift32).
  _rand() {
    let x = this._noise;
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
    this._noise = x >>> 0;
    return (this._noise / 0x80000000) - 1;
  }
}
