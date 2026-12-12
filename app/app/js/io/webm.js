// A minimal WebM (Matroska) writer for Tools > Record Video: one video
// track (VP8 or VP9) and one Opus audio track, built in one go once the
// recording stops, from the encoded chunks WebCodecs produced (recorder.js).
//
// Layout: EBML header, then a Segment of known size holding a SeekHead
// (pointing at Info, Tracks and Cues), Info (with the duration, so players
// show the length), Tracks, the Clusters, and Cues at the end (one per
// cluster, so players can seek). A cluster starts at each video key frame
// (or when its block timestamps would leave the signed 16-bit range).
// Timestamps are in milliseconds (TimestampScale 1,000,000 ns).
//
// Elements are built as flat arrays of Uint8Array parts, so the encoded
// data is never copied: the caller makes a Blob from the parts.

const ID = {
  EBML: 0x1a45dfa3, EBMLVersion: 0x4286, EBMLReadVersion: 0x42f7, EBMLMaxIDLength: 0x42f2,
  EBMLMaxSizeLength: 0x42f3, DocType: 0x4282, DocTypeVersion: 0x4287, DocTypeReadVersion: 0x4285,
  Segment: 0x18538067, SeekHead: 0x114d9b74, Seek: 0x4dbb, SeekID: 0x53ab, SeekPosition: 0x53ac,
  Info: 0x1549a966, TimestampScale: 0x2ad7b1, Duration: 0x4489, MuxingApp: 0x4d80, WritingApp: 0x5741,
  Tracks: 0x1654ae6b, TrackEntry: 0xae, TrackNumber: 0xd7, TrackUID: 0x73c5, TrackType: 0x83,
  FlagLacing: 0x9c, CodecID: 0x86, CodecPrivate: 0x63a2, CodecDelay: 0x56aa, SeekPreRoll: 0x56bb,
  Video: 0xe0, PixelWidth: 0xb0, PixelHeight: 0xba, Audio: 0xe1, SamplingFrequency: 0xb5, Channels: 0x9f,
  Cluster: 0x1f43b675, Timestamp: 0xe7, SimpleBlock: 0xa3,
  Cues: 0x1c53bb6b, CuePoint: 0xbb, CueTime: 0xb3, CueTrackPositions: 0xb7, CueTrack: 0xf7, CueClusterPosition: 0xf1,
};
export { ID as WEBM_IDS };

export const VIDEO_TRACK = 1;
export const AUDIO_TRACK = 2;
const APP = 'CPC Workbench';

const len = (parts) => parts.reduce((n, p) => n + p.length, 0);

function idBytes(id) {
  const out = [];
  for (let v = id; v > 0; v = Math.floor(v / 256)) out.unshift(v & 0xff);
  return out;
}

// An EBML size: the shortest that holds it, or `width` bytes.
function sizeBytes(n, width = 0) {
  let w = 1;
  while (w < 8 && n >= 2 ** (7 * w) - 1) w++;
  if (width > w) w = width;
  const out = new Array(w);
  let v = n;
  for (let i = w - 1; i >= 0; i--) { out[i] = v % 256; v = Math.floor(v / 256); }
  out[0] |= 0x80 >> (w - 1);
  return out;
}

function uintBytes(v, width = 0) {
  const out = [];
  for (let x = v; x > 0; x = Math.floor(x / 256)) out.unshift(x % 256);
  if (!out.length) out.push(0);
  while (out.length < width) out.unshift(0);
  return out;
}

// An element holding `content` (Uint8Arrays and nested elements' parts).
function el(id, ...content) {
  const parts = content.flat(Infinity);
  return [Uint8Array.from([...idBytes(id), ...sizeBytes(len(parts))]), ...parts];
}
const uint = (id, v, width = 0) => el(id, Uint8Array.from(uintBytes(v, width)));
const str = (id, s) => el(id, new TextEncoder().encode(s));
function float(id, v) {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setFloat64(0, v);
  return el(id, b);
}

function simpleBlock(track, relMs, key, data) {
  const head = new Uint8Array(4);
  head[0] = 0x80 | track; // a 1-byte track number
  new DataView(head.buffer).setInt16(1, relMs);
  head[3] = key ? 0x80 : 0;
  return el(ID.SimpleBlock, head, data);
}

// The Opus pre-skip (samples at 48 kHz) from an OpusHead, or 312 (libopus's
// usual 6.5 ms look-ahead) without one.
export function opusPreSkip(head) {
  if (head && head.length >= 12 && String.fromCharCode(...head.subarray(0, 8)) === 'OpusHead') {
    return head[10] | (head[11] << 8);
  }
  return 312;
}

// An OpusHead for a stream that came without one (RFC 7845, section 5.1).
export function makeOpusHead(channels, inputRate, preSkip = 312) {
  const b = new Uint8Array(19);
  b.set(new TextEncoder().encode('OpusHead'));
  const dv = new DataView(b.buffer);
  b[8] = 1;
  b[9] = channels;
  dv.setUint16(10, preSkip, true);
  dv.setUint32(12, inputRate, true);
  return b;
}

// video: { codecId ('V_VP9' or 'V_VP8'), width, height }
// audio: { channels, codecPrivate (an OpusHead), inputRate } or null
// chunks: [{ track, timeUs, key, data }], in any order
// Returns the file as an array of Uint8Array parts.
export function muxWebM({ video, audio = null, chunks, durationUs }) {
  const sorted = chunks.slice().sort((a, b) => a.timeUs - b.timeUs || a.track - b.track);
  const clusters = [];
  let cur = null;
  for (const c of sorted) {
    const ms = Math.round(c.timeUs / 1000);
    const startNew = !cur
      || (c.track === VIDEO_TRACK && c.key && cur.blocks.length)
      || ms - cur.ms > 32000;
    if (startNew) {
      cur = { ms, blocks: [], cue: c.track === VIDEO_TRACK && c.key };
      clusters.push(cur);
    }
    cur.blocks.push(simpleBlock(c.track, ms - cur.ms, c.key, c.data));
  }

  const opusHead = audio && (audio.codecPrivate || makeOpusHead(audio.channels, audio.inputRate || 48000));
  const tracks = el(ID.Tracks,
    el(ID.TrackEntry,
      uint(ID.TrackNumber, VIDEO_TRACK), uint(ID.TrackUID, VIDEO_TRACK), uint(ID.TrackType, 1),
      uint(ID.FlagLacing, 0), str(ID.CodecID, video.codecId),
      el(ID.Video, uint(ID.PixelWidth, video.width), uint(ID.PixelHeight, video.height))),
    audio ? el(ID.TrackEntry,
      uint(ID.TrackNumber, AUDIO_TRACK), uint(ID.TrackUID, AUDIO_TRACK), uint(ID.TrackType, 2),
      uint(ID.FlagLacing, 0), str(ID.CodecID, 'A_OPUS'),
      el(ID.CodecPrivate, opusHead),
      uint(ID.CodecDelay, Math.round((opusPreSkip(opusHead) / 48000) * 1e9)),
      uint(ID.SeekPreRoll, 80000000),
      el(ID.Audio, float(ID.SamplingFrequency, 48000), uint(ID.Channels, audio.channels))) : []);
  const info = el(ID.Info,
    uint(ID.TimestampScale, 1000000),
    float(ID.Duration, durationUs / 1000),
    str(ID.MuxingApp, APP), str(ID.WritingApp, APP));

  // SeekHead positions are written 8 bytes wide, so its size doesn't depend
  // on them.
  const seekHead = (pos) => el(ID.SeekHead,
    ...[[ID.Info, pos.info], [ID.Tracks, pos.tracks], [ID.Cues, pos.cues]].map(([id, p]) =>
      el(ID.Seek, el(ID.SeekID, Uint8Array.from(idBytes(id))), uint(ID.SeekPosition, p, 8))));
  const headLen = len(seekHead({ info: 0, tracks: 0, cues: 0 }));
  const pos = { info: headLen };
  pos.tracks = pos.info + len(info);
  let at = pos.tracks + len(tracks);
  const clusterParts = [];
  const cuePoints = [];
  for (const c of clusters) {
    const parts = el(ID.Cluster, uint(ID.Timestamp, c.ms), ...c.blocks);
    if (c.cue) {
      cuePoints.push(el(ID.CuePoint, uint(ID.CueTime, c.ms),
        el(ID.CueTrackPositions, uint(ID.CueTrack, VIDEO_TRACK), uint(ID.CueClusterPosition, at))));
    }
    at += len(parts);
    clusterParts.push(parts);
  }
  pos.cues = at;
  const cues = el(ID.Cues, ...cuePoints);
  const body = [...seekHead(pos), ...info, ...tracks, ...clusterParts.flat(), ...cues];

  const header = el(ID.EBML,
    uint(ID.EBMLVersion, 1), uint(ID.EBMLReadVersion, 1), uint(ID.EBMLMaxIDLength, 4),
    uint(ID.EBMLMaxSizeLength, 8), str(ID.DocType, 'webm'),
    uint(ID.DocTypeVersion, 4), uint(ID.DocTypeReadVersion, 2));
  const segHead = Uint8Array.from([...idBytes(ID.Segment), ...sizeBytes(len(body), 8)]);
  return [...header, segHead, ...body];
}
