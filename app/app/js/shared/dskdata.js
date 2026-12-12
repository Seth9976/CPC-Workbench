// .dsk images read in JS, for Tools > Cartridge Builder's disc cartridges
// (js/shared/cartdisc.js): the tracks and sectors of side 0, and the
// AMSDOS files on them. Pure; the core has its own reader for the drives
// (core/src/disk.c, amsdosfs.c), and cartdisc_test.mjs checks the two agree.

const text = (b, o, n) => String.fromCharCode(...b.subarray(o, o + n));

// { tracks: [{ track, sectors: [{ C, H, R, N, size, data }] } | null], sides,
// warnings } -- side 0 only. Standard ("MV - CPC") and extended images.
export function parseDsk(bytes) {
  const head = text(bytes, 0, 8);
  const extended = text(bytes, 0, 8) === 'EXTENDED';
  if (!extended && head !== 'MV - CPC') throw new Error('not a .dsk image (no "MV - CPC" or "EXTENDED" header)');
  const nTracks = bytes[0x30];
  const sides = bytes[0x31] || 1;
  const stdSize = bytes[0x32] | (bytes[0x33] << 8);
  const tracks = [];
  let off = 0x100;
  for (let t = 0; t < nTracks; t++) {
    for (let s = 0; s < sides; s++) {
      const size = extended ? bytes[0x34 + t * sides + s] * 256 : stdSize;
      if (!size) { if (s === 0) tracks[t] = null; continue; }
      const tb = off;
      off += size;
      if (s !== 0) continue;
      if (text(bytes, tb, 10) !== 'Track-Info') { tracks[t] = null; continue; }
      const count = bytes[tb + 0x15];
      const trackN = bytes[tb + 0x14];
      const sectors = [];
      let data = tb + 0x100;
      for (let i = 0; i < count; i++) {
        const si = tb + 0x18 + i * 8;
        const N = bytes[si + 3];
        const len = extended ? bytes[si + 6] | (bytes[si + 7] << 8) : 128 << Math.min(trackN, 6);
        sectors.push({ C: bytes[si], H: bytes[si + 1], R: bytes[si + 2], N, size: Math.min(len, 128 << Math.min(N, 6)) || len, data: bytes.slice(data, data + len) });
        data += len;
      }
      tracks[t] = { track: t, sectors };
    }
  }
  const warnings = sides > 1 ? ['the image has two sides: only side 0 (what drive A reads) goes in'] : [];
  return { tracks, sides, warnings };
}

// The AMSDOS formats, by the first sector ID: DATA (no reserved tracks),
// SYSTEM (two, for CP/M), IBM (one; 8 sectors a track).
const FORMATS = [
  { name: 'DATA', first: 0xc1, reserved: 0, perTrack: 9 },
  { name: 'SYSTEM', first: 0x41, reserved: 2, perTrack: 9 },
  { name: 'IBM', first: 0x01, reserved: 1, perTrack: 8 },
];

export function diskFormat(disk) {
  for (const t of disk.tracks) {
    if (!t || !t.sectors.length) continue;
    const r = Math.min(...t.sectors.map((s) => s.R));
    return FORMATS.find((f) => f.first === r) || null;
  }
  return null;
}

// Logical sector s (from the first data track) -> { track, R }.
const logical = (fmt, s) => ({ track: fmt.reserved + Math.floor(s / fmt.perTrack), R: fmt.first + (s % fmt.perTrack) });

export function sectorData(disk, track, R) {
  const t = disk.tracks[track];
  const s = t && t.sectors.find((x) => x.R === R);
  return s ? s.data : null;
}

// The AMSDOS header of a file's first 128 bytes, if its checksum holds.
function header(first) {
  if (!first || first.length < 128) return null;
  let sum = 0;
  for (let i = 0; i < 67; i++) sum += first[i];
  if (!sum || (sum & 0xffff) !== (first[67] | (first[68] << 8))) return null;
  return { type: first[18], load: first[21] | (first[22] << 8), exec: first[26] | (first[27] << 8), length: first[64] | (first[65] << 8) | (first[66] << 16) };
}

// { format, files: [{ user, name, ext, records, size, header, sectors:
// [{ track, R }] (the file's records, 4 to a 512-byte sector), bytes() }] }
// as AMSDOS sees the disk; null if it isn't an AMSDOS format.
export function amsdosFiles(disk) {
  const fmt = diskFormat(disk);
  if (!fmt) return null;
  const blockSectors = (b) => [logical(fmt, b * 2), logical(fmt, b * 2 + 1)];
  // The directory: blocks 0 and 1, 64 entries of 32 bytes.
  const dir = [];
  for (const { track, R } of [...blockSectors(0), ...blockSectors(1)]) {
    const d = sectorData(disk, track, R);
    if (!d) return { format: fmt.name, files: [] };
    dir.push(...d.subarray(0, 512));
  }
  const byName = new Map();
  for (let e = 0; e < 64; e++) {
    const x = dir.slice(e * 32, e * 32 + 32);
    if (x[0] > 15) continue; // &E5: free
    const name = String.fromCharCode(...x.slice(1, 9).map((c) => c & 0x7f)).trimEnd();
    const ext = String.fromCharCode(...x.slice(9, 12).map((c) => c & 0x7f)).trimEnd();
    const key = `${x[0]}:${name}.${ext}`;
    if (!byName.has(key)) byName.set(key, { user: x[0], name, ext, readOnly: !!(x[9] & 0x80), system: !!(x[10] & 0x80), extents: [] });
    byName.get(key).extents.push({ ex: x[12] + 32 * x[14], rc: x[15], blocks: x.slice(16, 32).filter((b) => b) });
  }
  const files = [];
  for (const f of byName.values()) {
    f.extents.sort((a, b) => a.ex - b.ex);
    const sectors = [];
    let records = 0;
    for (const x of f.extents) {
      records = x.ex * 128 + x.rc;
      const need = Math.ceil(x.rc / 4); // sectors this extent's records fill
      const secs = x.blocks.flatMap(blockSectors).slice(0, need);
      sectors.push(...secs);
    }
    const out = { user: f.user, name: f.name, ext: f.ext, readOnly: f.readOnly, system: f.system, records, size: records * 128, sectors };
    out.bytes = () => {
      const b = new Uint8Array(out.size);
      let o = 0;
      for (const { track, R } of sectors) {
        const d = sectorData(disk, track, R);
        if (d) b.set(d.subarray(0, Math.min(512, out.size - o)), o);
        o += 512;
        if (o >= out.size) break;
      }
      return b;
    };
    out.header = header(out.bytes().subarray(0, 128));
    files.push(out);
  }
  files.sort((a, b) => (a.user - b.user) || `${a.name}.${a.ext}`.localeCompare(`${b.name}.${b.ext}`));
  return { format: fmt.name, files };
}
