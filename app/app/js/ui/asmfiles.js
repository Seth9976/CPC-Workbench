// INCBIN's files for the Assembler (and the Cartridge Builder's From
// Assembler): the core's assembler (core/src/asm.c) takes the files with the
// source and lists the INCBIN names it didn't get; this finds those on the
// disks in drives A then B ("A:NAME.BIN" looks on that drive only), then in
// the files attached to the Assembler (js/io/asmfilestore.js), and
// assembles again with them, until no new name turns up. An AMSDOS header
// is stripped (the content is the header's length); a headerless file is
// included whole (on a disk, up to the end of its last 128-byte record).
import { assemble, parseHeader } from '../emu/emu.js';
import { listAsmFiles, asmFileName } from '../io/asmfilestore.js';

const ROUNDS = 8; // an IF on a file's size can bring in another name

export function contentOf(bytes) {
  const h = bytes.length >= 128 ? parseHeader(bytes) : null;
  return h ? bytes.subarray(128, Math.min(bytes.length, 128 + h.length)) : bytes;
}

function fromDisk(machine, name) {
  const m = /^([AB]):(.+)$/.exec(name);
  const drives = m ? ['AB'.indexOf(m[1])] : [0, 1];
  const file = m ? m[2] : name;
  for (const drive of drives) {
    if (!machine || !machine.hasDisk(drive)) continue;
    let bytes = null;
    try {
      bytes = machine.readDiskFile(drive, file);
    } catch {
      bytes = null; // not a name the disk can hold
    }
    if (bytes) return { bytes: contentOf(bytes), from: `drive ${'AB'[drive]}` };
  }
  return null;
}

// Resolves with { result (assemble()'s), files (Map name -> bytes, for
// assembling again without looking: the NOPs column), included: [{ name,
// size, from }] }.
export async function assembleWithFiles(source, machine) {
  const files = new Map();
  const included = [];
  const tried = new Set();
  let attached = null;
  let result = assemble(source, files);
  for (let round = 0; round < ROUNDS; round++) {
    const fresh = result.missing.filter((n) => !tried.has(n));
    if (!fresh.length) break;
    let found = false;
    for (const name of fresh) {
      tried.add(name);
      let hit = fromDisk(machine, name);
      if (!hit) {
        if (!attached) attached = new Map((await listAsmFiles()).map((f) => [f.name, f.bytes]));
        const bytes = attached.get(asmFileName(name));
        if (bytes) hit = { bytes: contentOf(bytes), from: 'attached files' };
      }
      if (!hit) continue;
      files.set(name, hit.bytes);
      included.push({ name, size: hit.bytes.length, from: hit.from });
      found = true;
    }
    if (!found) break;
    result = assemble(source, files);
  }
  return { result, files, included };
}

// The output lines that go with an assembly: what was included, and where
// INCBIN looks when a file wasn't found.
export function includeLines({ result, included }) {
  const lines = included.map((f) => ({ text: `Included ${f.name} (${f.size} byte${f.size === 1 ? '' : 's'}, from ${f.from}).`, kind: 'info' }));
  if (result.missing.some((n) => !included.some((f) => f.name === n))) {
    lines.push({ text: 'INCBIN looks for a file on the disks in drives A and B, then in the files attached with "Binary files…".', kind: 'info' });
  }
  return lines;
}
