// Loads the emulation core behind the facade the UI uses: the C core
// compiled to WebAssembly (js/wasm/cpccore.wasm), through wasmcore.js.
//
// It exports Emu (one machine: new Emu({ modelId, keyboard, ramKB,
// crtcType, jumpers, media })), Debugger, name, snapshotInfo and
// SnapshotError, TapeError, disassemble (bytes -> an instruction; a
// machine's own is Emu.disassemble), hardwareTables (the core's model and
// colour tables, for tests), and the helpers re-exported below.

// The AMSDOS name and header checks, for the editors and Disk Files, the
// BASIC listing helpers, the assembler and the disassembler (the Debugger's
// RAM and ROM views) (call these once loadCore() has resolved).
export {
  AmsdosError, parseFilename, parseHeader, fileContent, detokenize, basicTokens, formatBasicFloat,
  assemble, asmWords, flattenSegments, rangeOf, disassemble,
} from './wasmcore.js';

export async function loadCore() {
  const core = await import('./wasmcore.js');
  await core.ready();
  return core;
}
