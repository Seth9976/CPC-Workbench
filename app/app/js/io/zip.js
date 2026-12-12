// Minimal .zip reader for disk/snapshot/cartridge archives: lists entries
// from the central directory and inflates one with the browser's own
// DecompressionStream('deflate-raw'). Stored (method 0) and deflate
// (method 8) entries only; no ZIP64, encryption or spanning.

export function isZip(bytes) {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

// [{ name, method, compressedSize, size, localOffset }]
export function listZip(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 0xffff); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a zip archive (no central directory)');
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const entries = [];
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('corrupt zip central directory');
    const method = dv.getUint16(p + 10, true);
    const compressedSize = dv.getUint32(p + 20, true);
    const size = dv.getUint32(p + 24, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const localOffset = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nameLen));
    if (!name.endsWith('/')) entries.push({ name, method, compressedSize, size, localOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

export async function readZipEntry(bytes, entry) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const lo = entry.localOffset;
  if (dv.getUint32(lo, true) !== 0x04034b50) throw new Error('corrupt zip entry');
  const start = lo + 30 + dv.getUint16(lo + 26, true) + dv.getUint16(lo + 28, true);
  const data = bytes.subarray(start, start + entry.compressedSize);
  if (entry.method === 0) return data.slice();
  if (entry.method !== 8) throw new Error(`${entry.name}: unsupported zip compression method ${entry.method}`);
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// Returns { name, bytes } for the first entry whose name ends with one of
// the extensions (case-insensitive), or null.
export async function extractFirst(bytes, extensions) {
  const entry = listZip(bytes).find((e) => extensions.some((ext) => e.name.toLowerCase().endsWith(ext)));
  if (!entry) return null;
  return { name: entry.name.split('/').pop(), bytes: await readZipEntry(bytes, entry) };
}

// Like extractFirst, but when several entries match, awaits choose(names)
// for the index of the one to read (null: cancelled). Returns null when
// nothing matches, { cancelled: true } on a cancel, else { name, bytes }.
export async function extractChoice(bytes, extensions, choose) {
  const entries = listZip(bytes).filter((e) => extensions.some((ext) => e.name.toLowerCase().endsWith(ext)));
  if (!entries.length) return null;
  let i = 0;
  if (entries.length > 1) {
    i = await choose(entries.map((e) => e.name));
    if (i == null) return { cancelled: true };
  }
  return { name: entries[i].name.split('/').pop(), bytes: await readZipEntry(bytes, entries[i]) };
}

// How many entries end with one of the extensions.
export function countMatching(bytes, extensions) {
  return listZip(bytes).filter((e) => extensions.some((ext) => e.name.toLowerCase().endsWith(ext))).length;
}
