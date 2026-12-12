// Tools > Record Video: every emulated frame and its sound, encoded with
// WebCodecs and written when the recording stops, as Tools > Video Format
// says: WebM (VP9, or VP8, and Opus; webm.js) or MP4 (H.264 and AAC, or
// Opus where the browser has no AAC encoder; mp4.js). A browser that
// can't encode H.264 records WebM instead (fellBack).
//
// Frame-exact, not a screen capture: main.js hands over each frame's
// picture and samples straight after runFrame(), so the video has all 50
// frames a second however the page was drawn, at the picture's own
// 768x544 (lines doubled, like Save Screenshot), without the display
// filter. Time comes from the sound: a frame's timestamp is where its
// samples start, so picture and sound can't drift apart. Paused time and
// fast-forwarded frames (Warp, fast tape and disk loading) aren't
// recorded: the video jumps over them.

import { muxWebM, VIDEO_TRACK, AUDIO_TRACK } from './webm.js';
import { muxMP4 } from './mp4.js';

const WIDTH = 768;
const HEIGHT = 544;
const KEY_EVERY = 100; // frames: a key frame (and a seek point) every 2 s
const VIDEO_BITRATE = 4000000;
const AUDIO_BITRATE = 128000;
// Frames waiting for the encoder; beyond this a slow machine drops frames
// rather than falling ever further behind; a second's worth rides out a
// short stall (frames waiting to be encoded take ~1.6 MB each).
const MAX_QUEUE = 50;
const VIDEO_CODECS = [['vp09.00.31.08', 'V_VP9'], ['vp8', 'V_VP8']];
// H.264 High, Main, then Baseline, level 3.1 (768x544 at 50 fps fits).
const MP4_VIDEO_CODECS = ['avc1.64001f', 'avc1.4d401f', 'avc1.42001f'];
// AAC's sample rates that the sound may run at; others are resampled to 48 kHz.
const AAC_RATES = [44100, 48000];

async function pickVideo(codecs, extra) {
  for (const [codec, codecId] of codecs) {
    const config = { codec, width: WIDTH, height: HEIGHT, bitrate: VIDEO_BITRATE, framerate: 50, latencyMode: 'realtime', ...extra };
    try {
      if ((await VideoEncoder.isConfigSupported(config)).supported) return { config, codecId };
    } catch { /* try the next codec */ }
  }
  return null;
}

// The first rate this audio codec takes, or null.
async function pickAudioRate(codec, rates, extra) {
  for (const rate of rates) {
    const config = { codec, sampleRate: rate, numberOfChannels: 2, bitrate: AUDIO_BITRATE, ...extra };
    try {
      if ((await AudioEncoder.isConfigSupported(config)).supported) return rate;
    } catch { /* try the next rate */ }
  }
  return null;
}

const toBytes = (d) => (d instanceof ArrayBuffer ? new Uint8Array(d.slice(0))
  : new Uint8Array(d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength)));

export class VideoRecorder {
  static get supported() {
    return typeof VideoEncoder === 'function' && typeof AudioEncoder === 'function'
      && typeof VideoFrame === 'function' && typeof AudioData === 'function';
  }

  // Resolves to a recorder, or throws when this browser can't encode.
  // format: 'webm' or 'mp4'.
  static async start({ sampleRate, format = 'webm' }) {
    if (!VideoRecorder.supported) throw new Error('this browser has no WebCodecs video encoder');
    let container = format === 'mp4' ? 'mp4' : 'webm';
    let fellBack = false;
    let video = null;
    if (container === 'mp4') {
      video = await pickVideo(MP4_VIDEO_CODECS.map((c) => [c, c]), { avc: { format: 'avc' } });
      if (!video) { container = 'webm'; fellBack = true; }
    }
    if (!video) video = await pickVideo(VIDEO_CODECS);
    if (!video) throw new Error('this browser can encode neither VP9 nor VP8');
    // Opus runs at 48 kHz; the encoder is fed at the sound's own rate when
    // it takes it, otherwise resampled here. AAC likewise, at 44.1 or 48 kHz.
    let audio = null;
    if (container === 'mp4') {
      const rates = AAC_RATES.includes(sampleRate) ? [sampleRate, 48000] : [48000];
      const rate = await pickAudioRate('mp4a.40.2', rates, { aac: { format: 'aac' } });
      if (rate) audio = { codec: 'aac', config: { codec: 'mp4a.40.2', aac: { format: 'aac' } }, rate };
    }
    if (!audio) {
      const rate = await pickAudioRate('opus', [sampleRate, 48000]);
      if (rate) audio = { codec: 'opus', config: { codec: 'opus' }, rate };
    }
    if (!audio) throw new Error(container === 'mp4' ? 'this browser has neither an AAC nor an Opus encoder' : 'this browser has no Opus encoder');
    const rec = new VideoRecorder(container, video, sampleRate, audio);
    rec.fellBack = fellBack;
    return rec;
  }

  constructor(container, video, inputRate, audio) {
    this.container = container;
    this.codecId = video.codecId;
    this.inputRate = inputRate;
    this.audioCodec = audio.codec;
    this.audioRate = audio.rate;
    this.fellBack = false;
    this.chunks = [];
    this.error = null;
    this.videoDesc = null; // avcC (MP4)
    this.audioDesc = null; // OpusHead or AudioSpecificConfig
    this.samples = 0; // input samples so far: the clock
    this.frames = 0;
    this.dropped = 0;
    this._resample = audio.rate === inputRate ? null : new Resampler(inputRate, audio.rate);
    this._outSamples = 0; // samples given to the Opus encoder
    const fail = (err) => { if (!this.error) this.error = err; };
    const keep = (track) => (chunk) => {
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      this.chunks.push({ track, timeUs: chunk.timestamp, key: chunk.type === 'key', data, durUs: chunk.duration || 0 });
    };
    const keepVideo = keep(VIDEO_TRACK);
    this.videoEncoder = new VideoEncoder({
      output: (chunk, meta) => {
        const desc = meta?.decoderConfig?.description;
        if (desc && !this.videoDesc) this.videoDesc = toBytes(desc);
        keepVideo(chunk);
      },
      error: fail,
    });
    this.videoEncoder.configure(video.config);
    const keepAudio = keep(AUDIO_TRACK);
    this.audioEncoder = new AudioEncoder({
      output: (chunk, meta) => {
        const desc = meta?.decoderConfig?.description;
        if (desc && !this.audioDesc) this.audioDesc = toBytes(desc);
        keepAudio(chunk);
      },
      error: fail,
    });
    this.audioEncoder.configure({ ...audio.config, sampleRate: audio.rate, numberOfChannels: 2, bitrate: AUDIO_BITRATE });
    const canvas = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(WIDTH, HEIGHT) : document.createElement('canvas');
    canvas.width = WIDTH;
    canvas.height = HEIGHT;
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.src = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(1, 1) : document.createElement('canvas');
    this.srcCtx = this.src.getContext('2d');
  }

  get seconds() {
    return this.samples / this.inputRate;
  }

  // One emulated frame: its picture (machine.getFrameBuffer()) and its
  // samples (a Float32Array, or { l, r } in stereo). Both are used before
  // this returns, so the caller may then hand the samples on.
  frame(fb, samples) {
    if (this.error) return;
    const timestamp = Math.round((this.samples / this.inputRate) * 1e6);
    if (this.videoEncoder.encodeQueueSize > MAX_QUEUE) {
      this.dropped++;
    } else {
      this._draw(fb);
      const frame = new VideoFrame(this.canvas, { timestamp, duration: 20000 });
      this.videoEncoder.encode(frame, { keyFrame: this.frames % KEY_EVERY === 0 });
      frame.close();
      this.frames++;
    }
    this._audio(samples);
  }

  _draw(fb) {
    const { width, height, data } = fb;
    if (this.src.width !== width || this.src.height !== height) {
      this.src.width = width;
      this.src.height = height;
    }
    this.srcCtx.putImageData(new ImageData(data, width, height), 0, 0);
    const w = fb.visibleWidth > 0 ? fb.visibleWidth : width;
    const h = fb.visibleHeight > 0 ? fb.visibleHeight : height;
    this.ctx.imageSmoothingEnabled = false;
    this.ctx.drawImage(this.src, fb.offsetX || 0, fb.offsetY || 0, w, h, 0, 0, WIDTH, HEIGHT);
  }

  _audio(samples) {
    let l = samples.l || samples;
    let r = samples.r || samples;
    this.samples += l.length;
    if (this._resample) [l, r] = this._resample.process(l, r);
    const n = l.length;
    if (!n) return;
    const planar = new Float32Array(2 * n);
    planar.set(l, 0);
    planar.set(r, n);
    const data = new AudioData({
      format: 'f32-planar', sampleRate: this.audioRate, numberOfFrames: n, numberOfChannels: 2,
      timestamp: Math.round((this._outSamples / this.audioRate) * 1e6), data: planar,
    });
    this._outSamples += n;
    this.audioEncoder.encode(data);
    data.close();
  }

  get extension() { return this.container; }
  get mimeType() { return `video/${this.container}`; }

  // Finishes encoding; resolves to the video file as a Blob.
  async stop() {
    try {
      await this.videoEncoder.flush();
      await this.audioEncoder.flush();
    } finally {
      for (const e of [this.videoEncoder, this.audioEncoder]) if (e.state !== 'closed') e.close();
    }
    if (this.error) throw this.error;
    const durationUs = (this.samples / this.inputRate) * 1e6;
    let parts;
    if (this.container === 'mp4') {
      if (!this.videoDesc) throw new Error('the H.264 encoder gave no decoder configuration');
      parts = muxMP4({
        video: { width: WIDTH, height: HEIGHT, avcC: this.videoDesc },
        audio: { codec: this.audioCodec, channels: 2, rate: this.audioRate, description: this.audioDesc, bitrate: AUDIO_BITRATE },
        chunks: this.chunks,
        durationUs,
      });
    } else {
      parts = muxWebM({
        video: { codecId: this.codecId, width: WIDTH, height: HEIGHT },
        audio: { channels: 2, codecPrivate: this.audioDesc, inputRate: this.audioRate },
        chunks: this.chunks,
        durationUs,
      });
    }
    this.chunks = [];
    return new Blob(parts, { type: this.mimeType });
  }

  // Drops the recording.
  cancel() {
    for (const e of [this.videoEncoder, this.audioEncoder]) if (e.state !== 'closed') e.close();
    this.chunks = [];
  }
}

// Linear-interpolation resampler, stereo, keeping its place across calls.
export class Resampler {
  constructor(inRate, outRate) {
    this.step = inRate / outRate;
    this.pos = 0; // in input samples, relative to the current block (may be < 0: the previous sample)
    this.lastL = 0;
    this.lastR = 0;
  }

  process(l, r) {
    const n = l.length;
    const outL = [];
    const outR = [];
    // Sample i of this block is at i; -1 is the previous block's last one.
    const at = (arr, last, i) => (i < 0 ? last : arr[i]);
    let p = this.pos;
    while (p <= n - 1) {
      const i = Math.floor(p);
      const f = p - i;
      const l0 = at(l, this.lastL, i);
      const r0 = at(r, this.lastR, i);
      const l1 = i + 1 < n ? l[i + 1] : l0;
      const r1 = i + 1 < n ? r[i + 1] : r0;
      outL.push(l0 + (l1 - l0) * f);
      outR.push(r0 + (r1 - r0) * f);
      p += this.step;
    }
    if (n) {
      this.lastL = l[n - 1];
      this.lastR = r[n - 1];
    }
    this.pos = p - n;
    return [Float32Array.from(outL), Float32Array.from(outR)];
  }
}
