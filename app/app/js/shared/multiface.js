// Multiface II ROM detection, used by the UI before a Multiface is plugged
// in. Pure: stays JS when the core is WebAssembly.

export const MULTIFACE_ROM_SIZE = 8192;

// True if bytes look like a Multiface II ROM (caprice32 checks the same).
export function isMultifaceRom(bytes) {
  if (!bytes || bytes.length !== MULTIFACE_ROM_SIZE) return false;
  return String.fromCharCode(...bytes.subarray(0x0d32, 0x0d32 + 11)) === 'MULTIFACE 2';
}
