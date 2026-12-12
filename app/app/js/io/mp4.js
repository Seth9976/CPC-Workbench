// A minimal MP4 (ISO BMFF) writer for Tools > Record Video: one H.264
// video track and one AAC or Opus audio track, built in one go once the
// recording stops, from the encoded chunks WebCodecs produced
// (videorecorder.js). The other container is webm.js.
//
// Layout: ftyp, moov, then mdat ("fast start": players can start before
// the whole file has arrived). Each sample is its own chunk (stsc has one
// entry), so stco/co64 lists every sample's offset in mdat. moov's size
// doesn't depend on the offsets, so it's built once to measure it and
// again with the real ones. co64 replaces stco when the file passes 4 GB.
// Samples are written in time order, video and audio interleaved.
//
// Boxes are built as flat arrays of Uint8Array parts, so the encoded data
// is never copied: the caller makes a Blob from the parts.

import { VIDEO_TRACK, AUDIO_TRACK, opusPreSkip, makeOpusHead } from './webm.js';

const MOVIE_SCALE = 1000; // mvhd/tkhd/elst durations in ms
const VIDEO_SCALE = 90000;
const FRAME_US = 20000; // a last video frame's duration when it has none
const APP = 'CPC Workbench';

const len = (parts) => parts.reduce((n, p) => n + p.length, 0);

function bytes(n, fill) {
  const b = new Uint8Array(n);
  fill(new DataView(b.buffer));
  return b;
}
const u8 = (v) => Uint8Array.of(v & 0xff);
const u16 = (v) => bytes(2, (d) => d.setUint16(0, v));
const i16 = (v) => bytes(2, (d) => d.setInt16(0, v));
const u32 = (v) => bytes(4, (d) => d.setUint32(0, v));
const u64 = (v) => bytes(8, (d) => d.setBigUint64(0, BigInt(v)));
const zeros = (n) => new Uint8Array(n);
const fourcc = (s) => new TextEncoder().encode(s);

// A box holding `content` (Uint8Arrays and nested boxes' parts).
function box(type, ...content) {
  const parts = content.flat(Infinity);
  return [u32(8 + len(parts)), fourcc(type), ...parts];
}
const fullBox = (type, version, flags, ...content) =>
  box(type, u8(version), Uint8Array.of((flags >> 16) & 0xff, (flags >> 8) & 0xff, flags & 0xff), ...content);

// The unity matrix of mvhd/tkhd.
const MATRIX = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000].map(u32);

// Sample times (in the track's timescale) to stts run-length entries; the
// last sample lasts `lastDelta`.
function stts(times, lastDelta) {
  const runs = [];
  for (let i = 0; i < times.length; i++) {
    const delta = i + 1 < times.length ? times[i + 1] - times[i] : lastDelta;
    const run = runs[runs.length - 1];
    if (run && run[1] === delta) run[0]++;
    else runs.push([1, delta]);
  }
  return fullBox('stts', 0, 0, u32(runs.length), runs.map(([n, d]) => [u32(n), u32(d)]));
}

// An MPEG-4 descriptor with a 4-byte length (esds).
const descriptor = (tag, ...content) => {
  const parts = content.flat(Infinity);
  const n = len(parts);
  return [Uint8Array.of(tag, 0x80 | ((n >> 21) & 0x7f), 0x80 | ((n >> 14) & 0x7f), 0x80 | ((n >> 7) & 0x7f), n & 0x7f), ...parts];
};

const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

// An AudioSpecificConfig for AAC-LC, for an encoder that gave none.
export function makeAacConfig(sampleRate, channels) {
  const index = AAC_RATES.indexOf(sampleRate);
  if (index < 0) throw new Error(`AAC has no ${sampleRate} Hz`);
  const v = (2 << 11) | (index << 7) | (channels << 3);
  return Uint8Array.of(v >> 8, v & 0xff);
}

// dOps (the Opus specific box) from an OpusHead: the same fields, big-endian.
export function opusHeadToDops(head) {
  const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
  return box('dOps',
    u8(0), u8(head[9]), u16(dv.getUint16(10, true)), u32(dv.getUint32(12, true)),
    i16(head.length >= 18 ? dv.getInt16(16, true) : 0), u8(head.length >= 19 ? head[18] : 0));
}

function audioSampleEntry(type, channels, rate, ...content) {
  return box(type,
    zeros(6), u16(1), // reserved, data_reference_index
    zeros(8), u16(channels), u16(16), zeros(4), u32(rate * 65536),
    ...content);
}

function videoSampleEntry(video) {
  return box('avc1',
    zeros(6), u16(1),
    zeros(16), u16(video.width), u16(video.height),
    u32(0x480000), u32(0x480000), zeros(4), u16(1),
    zeros(32), // compressorname
    u16(0x18), i16(-1),
    box('avcC', video.avcC));
}

function audioSample(audio) {
  if (audio.codec === 'opus') {
    const head = audio.description || makeOpusHead(audio.channels, audio.rate || 48000);
    return audioSampleEntry('Opus', audio.channels, 48000, opusHeadToDops(head));
  }
  const asc = audio.description || makeAacConfig(audio.rate, audio.channels);
  return audioSampleEntry('mp4a', audio.channels, audio.rate,
    fullBox('esds', 0, 0, descriptor(3, u16(0), u8(0),
      descriptor(4, u8(0x40), u8(0x15), zeros(3), u32(audio.bitrate || 0), u32(audio.bitrate || 0),
        descriptor(5, asc)),
      descriptor(6, u8(2)))));
}

// One track's boxes. t: { id, kind ('video'/'audio'), scale, samples
// ([{ time (in scale), size, key, offset }]), lastDelta, entry (stsd's
// sample entry), skip (media time an edit list skips, or 0), wide (co64),
// movieMs }.
function trak(t) {
  const { samples } = t;
  const mediaDuration = samples.length ? samples[samples.length - 1].time - samples[0].time + t.lastDelta : 0;
  const shownMs = Math.max(0, Math.round(((mediaDuration - t.skip) / t.scale) * MOVIE_SCALE));
  const isVideo = t.kind === 'video';
  const keys = isVideo ? samples.flatMap((s, i) => (s.key ? [i + 1] : [])) : [];
  const offsets = samples.map((s) => s.offset);
  return box('trak',
    fullBox('tkhd', 0, 3, // enabled, in the movie
      zeros(8), u32(t.id), zeros(4), u32(shownMs),
      zeros(8), u16(0), u16(0), u16(isVideo ? 0 : 0x100), zeros(2),
      MATRIX, u32(isVideo ? t.width * 65536 : 0), u32(isVideo ? t.height * 65536 : 0)),
    t.skip ? box('edts', fullBox('elst', 0, 0, u32(1), u32(shownMs), u32(t.skip), u16(1), u16(0))) : [],
    box('mdia',
      fullBox('mdhd', 0, 0, zeros(8), u32(t.scale), u32(mediaDuration), u16(0x55c4), u16(0)), // 'und'
      fullBox('hdlr', 0, 0, zeros(4), fourcc(isVideo ? 'vide' : 'soun'), zeros(12), fourcc(`${APP}\0`)),
      box('minf',
        isVideo ? fullBox('vmhd', 0, 1, zeros(8)) : fullBox('smhd', 0, 0, zeros(4)),
        box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1))),
        box('stbl',
          fullBox('stsd', 0, 0, u32(1), t.entry),
          stts(samples.map((s) => s.time - samples[0].time), t.lastDelta),
          isVideo ? fullBox('stss', 0, 0, u32(keys.length), keys.map(u32)) : [],
          fullBox('stsc', 0, 0, u32(1), u32(1), u32(1), u32(1)),
          fullBox('stsz', 0, 0, u32(0), u32(samples.length), samples.map((s) => u32(s.size))),
          t.wide ? fullBox('co64', 0, 0, u32(offsets.length), offsets.map(u64))
            : fullBox('stco', 0, 0, u32(offsets.length), offsets.map(u32))))));
}

// video: { width, height, avcC (the encoder's description) }
// audio: { codec ('aac' or 'opus'), channels, rate, description (an
//   AudioSpecificConfig or an OpusHead), bitrate } or null
// chunks: [{ track, timeUs, key, data, durUs }], in any order
// offsetLimit: above it, co64 (tests lower it).
// Returns the file as an array of Uint8Array parts.
export function muxMP4({ video, audio = null, chunks, durationUs, offsetLimit = 0xffffffff }) {
  const sorted = chunks.slice().sort((a, b) => a.timeUs - b.timeUs || a.track - b.track);
  const audioScale = audio ? (audio.codec === 'opus' ? 48000 : audio.rate) : 1;
  const tracks = {
    [VIDEO_TRACK]: { id: VIDEO_TRACK, kind: 'video', scale: VIDEO_SCALE, samples: [], width: video.width, height: video.height, entry: videoSampleEntry(video), skip: 0 },
  };
  if (audio) {
    tracks[AUDIO_TRACK] = {
      id: AUDIO_TRACK, kind: 'audio', scale: audioScale, samples: [], entry: audioSample(audio),
      // Opus's pre-skip is cut with an edit list (it's in 48 kHz samples).
      skip: audio.codec === 'opus' ? opusPreSkip(audio.description) : 0,
    };
  }
  const order = [];
  let mdatSize = 0;
  for (const c of sorted) {
    const t = tracks[c.track];
    if (!t) continue;
    t.samples.push({ time: Math.round((c.timeUs / 1e6) * t.scale), size: c.data.length, key: c.key, offset: mdatSize, durUs: c.durUs });
    order.push(c.data);
    mdatSize += c.data.length;
  }
  for (const t of Object.values(tracks)) {
    const last = t.samples[t.samples.length - 1];
    const prev = t.samples[t.samples.length - 2];
    const durUs = last?.durUs || (t.kind === 'video' ? FRAME_US : 0);
    t.lastDelta = durUs ? Math.round((durUs / 1e6) * t.scale) : (last && prev ? last.time - prev.time : 0);
  }

  const ftyp = box('ftyp', fourcc('isom'), u32(0x200), fourcc('isom'), fourcc('iso2'), fourcc('avc1'), fourcc('mp41'));
  const mdatHeadLen = mdatSize + 8 > 0xffffffff ? 16 : 8;
  const moov = (base, wide) => {
    const list = Object.values(tracks).map((t) => trak({
      ...t, wide, samples: t.samples.map((s) => ({ ...s, offset: base + s.offset })),
    }));
    return box('moov',
      fullBox('mvhd', 0, 0, zeros(8), u32(MOVIE_SCALE), u32(Math.round((durationUs / 1e6) * MOVIE_SCALE)),
        u32(0x10000), u16(0x100), zeros(10), MATRIX, zeros(24), u32(3)),
      list);
  };
  let wide = false;
  let base = len(ftyp) + len(moov(0, false)) + mdatHeadLen;
  if (base + mdatSize > offsetLimit) {
    wide = true;
    base = len(ftyp) + len(moov(0, true)) + mdatHeadLen;
  }
  const mdatHead = mdatHeadLen === 16
    ? [u32(1), fourcc('mdat'), u64(mdatSize + 16)]
    : [u32(mdatSize + 8), fourcc('mdat')];
  return [...ftyp, ...moov(base, wide), ...mdatHead, ...order];
}
