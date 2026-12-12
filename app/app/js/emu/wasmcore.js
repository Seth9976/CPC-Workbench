// The emulator facade (see emu.js) backed by the C core compiled to
// WebAssembly (js/wasm/cpccore.wasm, built by `make -C core wasm`).
//
// Buffers cross the boundary through the module's memory: scratch space
// is allocated once and grown on demand, and every typed-array view is
// made fresh (the memory can grow, which detaches old views).
import { getModel } from '../shared/models.js';

export const name = 'wasm';

let x = null; // the module's exports
const machines = new Map(); // user number -> WeakRef(Emu), for the host imports
let nextUser = 1;
let fieldIndex = null;

const imports = {
  env: {
    host_keyboard_read: (user, line) => {
      const emu = machines.get(user)?.deref();
      return emu ? emu.keyboard.readColumnForLine(line) & 0xff : 0xff;
    },
    host_frame_done: (user) => {
      const emu = machines.get(user)?.deref();
      if (emu && emu.keyboard.onFrame) emu.keyboard.onFrame();
    },
    emscripten_notify_memory_growth: () => {},
  },
};

async function wasmBytes() {
  const url = new URL('../wasm/cpccore.wasm', import.meta.url);
  if (typeof process !== 'undefined' && process.versions && process.versions.node) {
    const fs = await import('fs');
    return fs.readFileSync(url);
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`cpccore.wasm: HTTP ${res.status}`);
  return res.arrayBuffer();
}

// In a browser, compile from the response so the module keeps its URL:
// compiled from bytes, Firefox's devtools name it "wasmcore.js line N >
// WebAssembly.instantiate" and log a source map error trying to parse that.
async function instantiate() {
  const url = new URL('../wasm/cpccore.wasm', import.meta.url);
  if (WebAssembly.instantiateStreaming && url.protocol.startsWith('http')) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`cpccore.wasm: HTTP ${res.status}`);
      return (await WebAssembly.instantiateStreaming(res, imports)).instance;
    } catch (e) {
      if (/HTTP \d/.test(e.message)) throw e;
      // e.g. served without the application/wasm type: compile from bytes
    }
  }
  return (await WebAssembly.instantiate(await wasmBytes(), imports)).instance;
}

// Loads the module once; call before creating machines.
export async function ready() {
  if (x) return;
  x = (await instantiate()).exports;
  if (x._initialize) x._initialize();
  fieldIndex = new Map();
  for (let i = 0, n = x.cpc_field_count(); i < n; i++) fieldIndex.set(cString(x.cpc_field_name(i)), i);
}

// --- memory helpers ------------------------------------------------------------

const u8 = () => new Uint8Array(x.memory.buffer);

function cString(ptr) {
  if (!ptr) return null;
  const m = u8();
  let end = ptr;
  while (m[end]) end++;
  let s = '';
  for (let i = ptr; i < end; i++) s += String.fromCharCode(m[i]);
  return s;
}

// A scratch block of at least n bytes (kept and reused per purpose).
const scratch = new Map();
// Memory search ops, in core/include/cpc.h's CPC_SEARCH_* order.
// The write log's kinds, by core/include/cpc.h's CPC_IOLOG_* number: a pen
// select, a colour, a mode/ROM byte, a RAM configuration, a CRTC register
// select or data, a Plus palette byte, a Plus &6800-&6805 register.
export const IOLOG_KINDS = [null, 'pen', 'ink', 'mode', 'ram', 'crtcSelect', 'crtc', 'palette', 'asic'];
export const MEM_VIEWS = ['cpu', 'ram', 'rom']; // CPC_VIEW_* order
export const SEARCH_OPS = ['eq', 'ne', 'lt', 'gt', 'changed', 'unchanged', 'increased', 'decreased', 'incBy', 'decBy'];

function scratchPtr(key, n) {
  let s = scratch.get(key);
  if (!s || s.size < n) {
    if (s) x.cpc_free(s.ptr);
    const size = Math.max(n, 64);
    s = { ptr: x.cpc_alloc(size), size };
    scratch.set(key, s);
  }
  return s.ptr;
}

function putBytes(key, bytes) {
  const p = scratchPtr(key, bytes.length + 1);
  const m = u8();
  m.set(bytes, p);
  m[p + bytes.length] = 0;
  return p;
}

function putString(key, s) {
  const bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i) & 0xff;
  return putBytes(key, bytes);
}

// The filesystem's names and errors (UTF-8). A name with non-ASCII
// characters is upper-cased here, where JS's rules are (amsdosfs.c only
// upper-cases ASCII); NUL crosses as C0 80 (a directory entry can hold
// one). The C messages quote the names as passed: fsFail puts the
// caller's back.
const FS_FORMATS = ['DATA', 'SYSTEM'];
const FS_FILE_SIZE = 68;
const FS_LISTING_SIZE = 24 + 64 * FS_FILE_SIZE + 1024;
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();
function fsArg(name, parse = false) {
  const orig = String(name);
  const given = /[^\x00-\x7f]/.test(orig) ? orig.toUpperCase() : orig;
  // As the message shows it: C0 80 decodes as two replacement characters,
  // and a lone surrogate was encoded as one.
  const shown = given.replace(/\0/g, '\ufffd\ufffd').replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '\ufffd');
  return { orig, given, shown, parse };
}
function fsName(key, arg) {
  const b = utf8Encoder.encode(arg.given);
  const out = [];
  for (const c of b) { if (c) out.push(c); else out.push(0xc0, 0x80); }
  return putBytes(key, out.length === b.length ? b : Uint8Array.from(out));
}
// The error for a failed call whose names were args, in the order the C
// checks them. Only a new name (parse) can have bad characters; when two
// names read the same, the first one's length check fails first.
function fsFail(args) {
  const msg = fsError();
  const candidates = /': no spaces or /.test(msg) ? args.filter((a) => a.parse) : args;
  for (const a of candidates) {
    for (const [from, to] of [[`'${a.shown}'`, `'${a.orig}'`], [`File not found: ${a.shown}`, `File not found: ${a.orig}`]]) {
      if (msg.includes(from)) return new AmsdosError(msg.replace(from, () => to));
    }
  }
  return new AmsdosError(msg);
}
export class AmsdosError extends Error {}

// A new "name.ext" checked as the core's writes will: { name, ext }
// (upper-cased, unpadded), or an AmsdosError with a readable message.
export function parseFilename(filename, defaultExt = 'BIN') {
  const arg = fsArg(filename, true);
  const p = scratchPtr('fsParse', 32);
  if (!x.cpc_fs_parse_name(fsName('name', arg), putString('ext', String(defaultExt)), p, p + 16)) throw fsFail([arg]);
  return { name: cString(p), ext: cString(p + 16) };
}

// A file's 128-byte AMSDOS header: { type, load, exec, length }, or null
// when it has none (an ASCII file).
export function parseHeader(bytes) {
  if (!bytes || bytes.length < 128) return null;
  const p = scratchPtr('fsHeader', 16);
  if (!x.cpc_fs_header(putBytes('in', bytes.subarray(0, 128)), 128, p)) return null;
  const [type, load, exec, length] = new Int32Array(x.memory.buffer, p, 4);
  return { type, load, exec, length };
}

// A file's content without its header: the header's length for a binary or
// BASIC file, up to the first &1A (end of file) for an ASCII one.
export function fileContent(bytes) {
  const h = parseHeader(bytes);
  if (h) return bytes.subarray(128, Math.min(bytes.length, 128 + h.length));
  const eof = bytes.indexOf(0x1a);
  return eof >= 0 ? bytes.subarray(0, eof) : bytes;
}

// A NUL-terminated UTF-8 string.
function utf8String(ptr) {
  const m = u8();
  let end = ptr;
  while (m[end]) end++;
  return utf8Decoder.decode(m.subarray(ptr, end));
}

export class TapeError extends Error {}

// --- BASIC listings (core/src/basic.c) --------------------------------------------

// A tokenized program loaded at start as the text LIST shows, plus any
// lines hidden inside a line's length (RUN runs them, LIST skips them);
// throws an Error when its line chain is corrupt. When notes is an array,
// what was found hidden is pushed onto it, one { index, text } per finding
// (index: the listing line it is about, from 0); a hidden line's note also
// has hidden (its number) and host (the line it is inside).
export function detokenize(bytes, start = 0x0170, notes = null) {
  const p = scratchPtr('basicOut', 8 + 256 + 1024);
  const text = x.cpc_basic_detokenize(putBytes('in', bytes), bytes.length, start, p, p + 8, 256, p + 264, 1024);
  if (!text) throw new Error(cString(p + 8));
  const note = new TextDecoder('latin1').decode(u8().subarray(p + 264, u8().indexOf(0, p + 264)));
  if (notes && note) {
    for (const ln of note.split('\n')) {
      const tab = ln.indexOf('\t');
      const text = ln.slice(tab + 1);
      const h = /^line (\d+) is hidden inside line (\d+):/.exec(text);
      notes.push(h ? { index: Number(ln.slice(0, tab)), text, hidden: Number(h[1]), host: Number(h[2]) }
        : { index: Number(ln.slice(0, tab)), text });
    }
  }
  const n = new Uint32Array(x.memory.buffer, p, 1)[0];
  const out = new TextDecoder('latin1').decode(u8().subarray(text, text + n));
  x.cpc_free(text);
  return out;
}

// The token names: { keywords: { 0x80: 'AFTER', ... }, functions: { 0x00:
// 'ABS', ... } } (functions follow an &FF).
export function basicTokens() {
  const table = (get, from, to) => {
    const out = {};
    for (let t = from; t <= to; t++) { const p = get(t); if (p) out[t] = cString(p); }
    return out;
  };
  return { keywords: table(x.cpc_basic_keyword, 0x80, 0xfe), functions: table(x.cpc_basic_function, 0x00, 0x7f) };
}

// A 5-byte BASIC float as LIST prints it.
export function formatBasicFloat(bytes) {
  const p = scratchPtr('basicFloat', 48);
  u8().set(Uint8Array.from(bytes).subarray(0, 5), p);
  x.cpc_basic_format_float(p, p + 8, 40);
  return cString(p + 8);
}

// --- the assembler (core/src/asm.c) ------------------------------------------------

// Assembles Z80 source (Code > Assembler's syntax): { ok, errors: [{ line,
// message }], warnings, segments: [{ addr, bytes }], entry (null without
// code or ENT), symbols: { NAME: value }, passes, timings: [{ line, nops,
// alt }] (each line's instructions in NOPs, alt the shorter time of
// untaken branches / a block instruction's last round), missing: [NAME]
// (the INCBIN names not among files, upper-cased), saves: [{ line, name,
// start, length }] (WRITE "name": length null, everything; SAVE
// "name",start,length), the files the source asks to be saved }. files: what INCBIN
// can include, a Map or object of name -> Uint8Array (headers stripped).
export function assemble(source, files = null) {
  const text = utf8Encoder.encode(String(source));
  let set = 0;
  const entries = files instanceof Map ? [...files] : files ? Object.entries(files) : [];
  if (entries.length) {
    set = x.cpc_asm_files_new();
    if (!set) throw new Error('assembler: out of memory');
    for (const [name, bytes] of entries) {
      const n = putBytes('asmFileName', utf8Encoder.encode(String(name)));
      const data = putBytes('asmFile', bytes);
      if (!x.cpc_asm_files_add(set, n, data, bytes.length)) {
        x.cpc_asm_files_free(set);
        throw new Error('assembler: out of memory');
      }
    }
  }
  const r = x.cpc_assemble_with(putBytes('asm', text), text.length, set);
  if (set) x.cpc_asm_files_free(set);
  if (!r) throw new Error('assembler: out of memory');
  try {
    const issues = (count, line, message) => {
      const out = [];
      for (let i = 0, n = count(r); i < n; i++) out.push({ line: line(r, i), message: utf8String(message(r, i)) });
      return out;
    };
    const errors = issues(x.cpc_asm_error_count, x.cpc_asm_error_line, x.cpc_asm_error_message);
    const warnings = issues(x.cpc_asm_warning_count, x.cpc_asm_warning_line, x.cpc_asm_warning_message);
    const segments = [];
    for (let i = 0, n = x.cpc_asm_segment_count(r); i < n; i++) {
      const p = x.cpc_asm_segment_bytes(r, i);
      segments.push({ addr: x.cpc_asm_segment_addr(r, i), bytes: u8().slice(p, p + x.cpc_asm_segment_size(r, i)) });
    }
    const symbols = {};
    for (let i = 0, n = x.cpc_asm_symbol_count(r); i < n; i++) symbols[cString(x.cpc_asm_symbol_name(r, i))] = x.cpc_asm_symbol_value(r, i);
    const timings = [];
    for (let i = 0, n = x.cpc_asm_timing_count(r); i < n; i++) {
      timings.push({ line: x.cpc_asm_timing_line(r, i), nops: x.cpc_asm_timing_nops(r, i), alt: x.cpc_asm_timing_alt(r, i) });
    }
    const entry = x.cpc_asm_entry(r);
    const missing = [];
    for (let i = 0, n = x.cpc_asm_missing_count(r); i < n; i++) missing.push(utf8String(x.cpc_asm_missing_name(r, i)));
    const saves = [];
    for (let i = 0, n = x.cpc_asm_save_count(r); i < n; i++) {
      const length = x.cpc_asm_save_length(r, i);
      saves.push({ line: x.cpc_asm_save_line(r, i), name: utf8String(x.cpc_asm_save_name(r, i)), start: x.cpc_asm_save_start(r, i), length: length < 0 ? null : length });
    }
    return { ok: !!x.cpc_asm_ok(r), errors, warnings, segments, entry: entry < 0 ? null : entry, symbols, passes: x.cpc_asm_passes(r), timings, missing, saves };
  } finally {
    x.cpc_asm_free(r);
  }
}

// The words the assembler knows, for highlighting: { mnemonics,
// directives, registers, conditions }.
export function asmWords() {
  const list = (kind) => {
    const out = [];
    for (let i = 0, p; (p = x.cpc_asm_word(kind, i)); i++) out.push(cString(p));
    return out;
  };
  return { mnemonics: list(0), directives: list(1), registers: list(2), conditions: list(3) };
}

// Segments flattened into one block (gaps filled with 0), for saving as a
// single binary file.
export function flattenSegments(segments) {
  if (!segments.length) return { start: 0, bytes: new Uint8Array(0) };
  const start = Math.min(...segments.map((s) => s.addr));
  const end = Math.max(...segments.map((s) => s.addr + s.bytes.length));
  const bytes = new Uint8Array(end - start);
  for (const s of segments) bytes.set(s.bytes, s.addr - start);
  return { start, bytes };
}

// length bytes from start out of the segments (what isn't assembled is 0),
// for SAVE "name",start,length.
export function rangeOf(segments, start, length) {
  const bytes = new Uint8Array(length);
  for (const s of segments) {
    const from = Math.max(start, s.addr), to = Math.min(start + length, s.addr + s.bytes.length);
    if (from < to) bytes.set(s.bytes.subarray(from - s.addr, to - s.addr), from - start);
  }
  return bytes;
}

function fsError() {
  const p = x.cpc_fs_error();
  const m = u8();
  let end = p;
  while (m[end]) end++;
  return utf8Decoder.decode(m.subarray(p, end));
}

// Interned C strings (register and format names).
const interned = new Map();
function cstr(s) {
  let p = interned.get(s);
  if (!p) {
    p = x.cpc_alloc(s.length + 1);
    const m = u8();
    for (let i = 0; i < s.length; i++) m[p + i] = s.charCodeAt(i) & 0xff;
    m[p + s.length] = 0;
    interned.set(s, p);
  }
  return p;
}

// --- facade pieces -----------------------------------------------------------------

// The debugger: the breakpoint list is kept here and re-added to the core
// (debug.c) whenever it changes; the core checks it before every
// instruction and on every memory and I/O access, with each breakpoint's
// condition (an expression, core/src/dbgexpr.c) and hit count.
const REASONS = [null, 'breakpoint', 'step', 'read', 'write', 'in', 'out', 'interrupt'];
const BP_KINDS = { exec: 0, read: 1, write: 2, in: 3, out: 4 };
let nextBreakpointId = 1;


export class Debugger {
  constructor() {
    this.emu = null;
    // { id, kind, addr, end, mask, enabled, condition, after, hits, error }
    this.breakpoints = [];
    this.breakOnInterrupt = false;
    this.symbols = new Map(); // name -> value, for expressions
    this.lastBreak = null;
    this.onChange = null;
    this._temp = false;
  }

  attach(emu) {
    this.emu = emu;
    this._sendSymbols();
    this._sync();
  }

  _sendSymbols() {
    const e = this.emu;
    if (!e || !e.ptr) return;
    x.cpc_debug_clear_symbols(e.ptr);
    for (const [name, value] of this.symbols) x.cpc_debug_add_symbol(e.ptr, putString('dbgsym', name), value);
  }

  // keepHits: the counts as they are here (just reset), not the core's.
  _sync(keepHits = false) {
    const e = this.emu;
    if (!e || !e.ptr) return;
    if (!keepHits) this.refreshHits();
    x.cpc_debug_clear_breakpoints(e.ptr);
    for (const bp of this.breakpoints) {
      bp.error = bp.condition ? cString(x.cpc_debug_check_expr(e.ptr, putString('dbgexpr', bp.condition), BP_KINDS[bp.kind])) : null;
      if (!bp.enabled) continue;
      x.cpc_debug_add_breakpoint(e.ptr, bp.id, BP_KINDS[bp.kind], bp.addr, bp.end, bp.mask, bp.after, bp.hits,
        putString('dbgexpr', bp.condition || ''));
    }
    x.cpc_debug_set_break_on_interrupt(e.ptr, this.breakOnInterrupt ? 1 : 0);
  }

  // The hit counts as the core has them now (enabled breakpoints).
  refreshHits() {
    const e = this.emu;
    if (!e || !e.ptr) return;
    for (const bp of this.breakpoints) {
      const h = x.cpc_debug_breakpoint_hits(e.ptr, bp.id);
      if (h >= 0) bp.hits = h;
    }
  }

  // --- breakpoints ----------------------------------------------------------

  // condition: an expression that must hold for a hit to count ('' none);
  // after: stop from that many counted hits on (0: every hit).
  addBreakpoint({ kind = 'exec', addr, end = addr, mask = 0xffff, condition = '', after = 0 }) {
    addr &= 0xffff;
    end = Math.max(addr, end & 0xffff);
    condition = String(condition || '').trim();
    after = Math.max(0, Math.floor(Number(after) || 0));
    const dup = this.breakpoints.find((b) => b.kind === kind && b.addr === addr && b.end === end && b.mask === mask
      && b.condition === condition && b.after === after);
    if (dup) return dup;
    const bp = { id: nextBreakpointId++, kind, addr, end, mask, enabled: true, condition, after, hits: 0, error: null };
    this.breakpoints.push(bp);
    this._changed();
    return bp;
  }
  removeBreakpoint(id) {
    this.breakpoints = this.breakpoints.filter((b) => b.id !== id);
    this._changed();
  }
  setBreakpointEnabled(id, enabled) {
    const bp = this.breakpoints.find((b) => b.id === id);
    if (bp) { bp.enabled = !!enabled; this._changed(); }
  }
  setBreakpointCondition(id, condition) {
    const bp = this.breakpoints.find((b) => b.id === id);
    if (bp) { bp.condition = String(condition || '').trim(); this._changed(); }
  }
  setBreakpointAfter(id, after) {
    const bp = this.breakpoints.find((b) => b.id === id);
    if (bp) { bp.after = Math.max(0, Math.floor(Number(after) || 0)); this._changed(); }
  }
  // Hit counts back to 0 (one breakpoint, or all).
  resetHits(id) {
    this.refreshHits();
    for (const bp of this.breakpoints) if (id === undefined || bp.id === id) bp.hits = 0;
    this._changed(true);
  }
  toggleExecBreakpoint(addr) {
    const bp = this.breakpoints.find((b) => b.kind === 'exec' && b.addr === addr && b.end === addr);
    if (bp) this.removeBreakpoint(bp.id);
    else this.addBreakpoint({ kind: 'exec', addr });
  }
  hasExecBreakpoint(addr) {
    return this.breakpoints.some((b) => b.kind === 'exec' && b.enabled && addr >= b.addr && addr <= b.end);
  }
  clearBreakpoints() {
    this.breakpoints = [];
    this._changed();
  }
  setBreakOnInterrupt(on) {
    this.breakOnInterrupt = !!on;
    this._changed();
  }
  _changed(keepHits = false) {
    this._sync(keepHits);
    if (this.onChange) this.onChange();
  }

  // --- expressions ------------------------------------------------------------

  // Names expressions may use: { name: value } or a Map (labels, firmware).
  // Conditions are recompiled with them.
  setSymbols(symbols) {
    this.symbols = new Map(symbols instanceof Map ? symbols : Object.entries(symbols || {}));
    this._sendSymbols();
    this._changed();
  }
  // null if text is a valid expression for a breakpoint of this kind (no
  // kind: a watch), else the error ("unknown name 'FOO' at 5").
  checkExpression(text, kind) {
    if (!this.emu || !this.emu.ptr) return null;
    return cString(x.cpc_debug_check_expr(this.emu.ptr, putString('dbgexpr', String(text)), kind ? BP_KINDS[kind] : -1));
  }
  // A watch now: { value } or { error }.
  evaluate(text) {
    if (!this.emu || !this.emu.ptr) return { error: 'no machine' };
    const p = scratchPtr('dbgeval', 4);
    const t = putString('dbgexpr', String(text));
    if (!x.cpc_debug_eval(this.emu.ptr, t, p)) return { error: this.checkExpression(text) };
    return { value: new Int32Array(x.memory.buffer, p, 1)[0] };
  }

  // The last stop as the core recorded it (runFrame returned false).
  _readLastBreak() {
    const p = scratchPtr('break', 32);
    x.cpc_debug_last_break(this.emu.ptr, p);
    const [type, pc, from, addr, port, value, id, hits] = new Int32Array(x.memory.buffer, p, 8);
    if (!type) return null;
    const r = { type: REASONS[type], pc };
    if (id) { r.id = id; r.hits = hits; }
    if (from >= 0) r.from = from;
    if (type === 3 || type === 4) { r.addr = addr; r.value = value; }
    if (type === 5) r.port = port; // IN: no value
    if (type === 6) { r.port = port; r.value = value; }
    return r;
  }
  get lastBreak() { return this.emu && this.emu.ptr ? this._readLastBreak() : null; }
  set lastBreak(v) { void v; }

  // --- control ----------------------------------------------------------------

  resume() { if (this.emu) x.cpc_debug_resume(this.emu.ptr); }
  stepInto() {
    const frames = x.cpc_debug_step_into(this.emu.ptr);
    return { reason: this._readLastBreak(), frames };
  }
  stepOver() {
    const frames = x.cpc_debug_step_over(this.emu.ptr);
    return frames < 0 ? null : { reason: this._readLastBreak(), frames };
  }
  stepOut() {
    x.cpc_debug_step_out(this.emu.ptr, this.emu.getCpu().sp);
    this.resume();
  }
  runTo(addr) {
    x.cpc_debug_run_to(this.emu.ptr, addr & 0xffff, -1);
    this.resume();
  }
  cancelStepping() {
    x.cpc_debug_run_to(this.emu.ptr, -1, -1);
    x.cpc_debug_step_out(this.emu.ptr, -1);
  }
}

// --- disassembler (core/src/z80dis.c) ------------------------------------------

// The cpc_dis the core filled at ptr, for code at addr: { addr, length,
// bytes, text, target (null: none), stepOver }; opts.label(addr) -> a name
// or null replaces the 16-bit operand (jump/call targets, addresses).
function readDis(ptr, addr, bytes, opts) {
  const [length, target, stepOver, word, at, len] = new Int32Array(x.memory.buffer, ptr, 6);
  let text = cString(ptr + 24);
  const name = word >= 0 && opts.label ? opts.label(word) : null;
  if (name) text = text.slice(0, at) + name + text.slice(at + len);
  return { addr, length, bytes: Array.from(bytes.subarray(0, length)), text, target: target < 0 ? null : target, stepOver: !!stepOver };
}

// The instruction in bytes (up to 4 are read, missing ones count as 0)
// as if it were at addr.
export function disassemble(bytes, addr = 0, opts = {}) {
  const code = new Uint8Array(4);
  code.set(bytes.subarray ? bytes.subarray(0, 4) : bytes.slice(0, 4));
  const p = scratchPtr('dis', 64);
  u8().set(code, p + 56);
  x.cpc_disassemble(p + 56, addr & 0xffff, p);
  return readDis(p, addr & 0xffff, code, opts);
}

// The core's own model and colour tables (js/shared/models.js and
// palette.js keep copies for the UI; facade_test.mjs checks they agree):
// { models: { id: { ramBanks, hasAsic, crtcType, fdc, tape, keyboard,
// basicSlot, amsdosSlot } }, palette: [[r, g, b] x 32], rgb4: likewise,
// monitorRgb(monitorIndex, [r, g, b]) }.
export function hardwareTables() {
  const models = {};
  const p = scratchPtr('modelInfo', 32);
  for (let i = 0, n = x.cpc_model_count(); i < n; i++) {
    const id = cString(x.cpc_model_id(i));
    x.cpc_model_info(x.cpc_model_id(i), p);
    const [ramBanks, hasAsic, crtcType, fdc, tape, keyboard, basicSlot, amsdosSlot] = new Int32Array(x.memory.buffer, p, 8);
    models[id] = { ramBanks, hasAsic: !!hasAsic, crtcType, fdc: !!fdc, tape: !!tape, keyboard: !!keyboard, basicSlot, amsdosSlot };
  }
  const table = (ptr) => Array.from({ length: 32 }, (_, i) => Array.from(u8().subarray(ptr + i * 3, ptr + i * 3 + 3)));
  return {
    models,
    palette: table(x.cpc_palette_rgb()),
    rgb4: table(x.cpc_palette_rgb4()),
    monitorRgb: (monitor, [r, g, b]) => { const v = x.cpc_monitor_rgb(monitor, r, g, b); return [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff]; },
  };
}

export class SnapshotError extends Error {}

// { modelId (null: a v1 snapshot or an unknown model), ramKB } of a .sna,
// without loading it; throws SnapshotError if it can't be loaded.
export function snapshotInfo(bytes) {
  const p = scratchPtr('snapInfo', 8 + 256);
  const ok = x.cpc_snapshot_info(putBytes('in', bytes), bytes.length, p, p + 4, p + 8, 256);
  if (!ok) throw new SnapshotError(cString(p + 8));
  const [model, ramKB] = new Int32Array(x.memory.buffer, p, 2);
  return { modelId: cString(model), ramKB };
}

// A machine dropped by JS (a model switch) frees its C side; its disks,
// tape and printer belong to whoever took them with detachMedia.
const finalizer = new FinalizationRegistry(({ ptr, user }) => {
  x.cpc_destroy(ptr);
  machines.delete(user);
});

const MONITORS = ['colour', 'green', 'grey'];
const PHASES = ['idle', 'command', 'execution', 'result'];
const EXEC_MODES = ['read', 'write', 'scan'];
const EVENT_TYPES = [null, 'motor', 'step', 'head'];
const PAIRS = { af: ['a', 'f'], bc: ['b', 'c'], de: ['d', 'e'], hl: ['h', 'l'] };

export class Emu {
  constructor({ modelId, keyboard, ramKB, crtcType, jumpers, media = null }) {
    if (!x) throw new Error('wasmcore: call ready() first');
    this.model = getModel(modelId);
    this.keyboard = keyboard;
    this.user = nextUser++;
    machines.set(this.user, new WeakRef(this));
    this.tape = media ? media.tape : x.cpc_tape_create();
    this.printer = media ? media.printer : x.cpc_printer_create();
    const j = jumpers || {};
    this.ptr = x.cpcw_create(cstr(modelId), ramKB || 0, crtcType === undefined || crtcType === null ? -1 : crtcType,
      j.refresh50 === false ? 0 : 1, j.maker >= 0 && j.maker <= 7 ? j.maker : 7, this.tape, this.printer, this.user);
    if (!this.ptr) throw new Error(`Couldn't create a ${modelId}`);
    finalizer.register(this, { ptr: this.ptr, user: this.user });
    this.disks = [0, 0];
    this._owned = true; // frees the disks it ejects (see detachMedia)
    if (media) {
      media.disks.forEach(({ disk, dirty }, d) => {
        if (!disk) return;
        this.disks[d] = disk;
        x.cpc_insert_disk(this.ptr, d, disk);
        if (dirty) x.cpc_disk_set_dirty(this.ptr, d, 1);
      });
    }
    this._drives = {
      now: () => x.cpc_fdc_now(this.ptr),
      motorOn: () => !!x.cpc_fdc_motor(this.ptr),
      hasDisk: () => !!(this.disks[0] || this.disks[1]),
      drainEvents: () => this._drainEvents(),
    };
  }

  // Hands the disks, tape and printer to the next machine (main.js
  // switches model this way). This one keeps working but no longer owns
  // them; its own memory goes when it is garbage collected.
  detachMedia() {
    const media = {
      disks: [0, 1].map((d) => ({ disk: this.disks[d], dirty: !!x.cpc_disk_dirty(this.ptr, d) })),
      tape: this.tape,
      printer: this.printer,
    };
    // Still in its drives, but never freed from here.
    this._owned = false;
    return media;
  }

  _field(name) {
    const i = fieldIndex.get(name);
    if (i === undefined) throw new Error(`no field ${name}`);
    return x.cpc_field_get(this.ptr, i);
  }

  // All RAM (a view: valid until the next call into the core).
  ramView() {
    const lenP = scratchPtr('len', 8);
    const p = x.cpc_ram(this.ptr, lenP);
    return new Uint8Array(x.memory.buffer, p, new Uint32Array(x.memory.buffer, lenP, 1)[0]);
  }

  // A function returning the named fields' values as an array (fast, for
  // per-instruction comparisons).
  fieldReader(names) {
    const idx = names.map((n) => {
      const i = fieldIndex.get(n);
      if (i === undefined) throw new Error(`no field ${n}`);
      return i;
    });
    return () => idx.map((i) => x.cpc_field_get(this.ptr, i));
  }

  // Every named field, for the lockstep tests: { name: value }.
  fields() {
    const out = {};
    for (const [n, i] of fieldIndex) out[n] = x.cpc_field_get(this.ptr, i);
    return out;
  }

  // --- configuration -------------------------------------------------------------

  get crtcType() { return x.cpc_crtc_type(this.ptr); }
  get ramKB() { return x.cpc_ram_kb(this.ptr); }
  get hasAsic() { return !!x.cpc_has_asic(this.ptr); }

  loadRom(role, bytes) { x.cpc_load_rom(this.ptr, cstr(role), putBytes('in', bytes), bytes.length); }
  // Machine > Upper ROMs: a ROM board's slot 1-15, null to empty it.
  setUpperRom(slot, bytes) {
    return !!(bytes ? x.cpc_load_upper_rom(this.ptr, slot, putBytes('in', bytes), bytes.length) : x.cpc_load_upper_rom(this.ptr, slot, 0, 0));
  }
  loadCartridge(bytes) {
    if (!x.cpc_load_cartridge(this.ptr, putBytes('in', bytes), bytes.length)) throw new Error('Not a valid .cpr file (missing RIFF/AMS! header)');
  }
  ejectCartridge() { x.cpc_eject_cartridge(this.ptr); }
  keyTableSource() {
    const lenP = scratchPtr('len', 8);
    const p = x.cpc_key_table_source(this.ptr, lenP);
    const len = new Uint32Array(x.memory.buffer, lenP, 1)[0];
    return p ? u8().slice(p, p + len) : null;
  }

  // The 16K lower ROM as the firmware sees it (the cartridge's page 0 on a
  // Plus), a copy; null if there's none.
  lowerRom() {
    const lenP = scratchPtr('len', 8);
    const p = x.cpc_lower_rom(this.ptr, lenP);
    const len = new Uint32Array(x.memory.buffer, lenP, 1)[0];
    return p && len ? u8().slice(p, p + len) : null;
  }

  get monitor() { return MONITORS[x.cpc_monitor(this.ptr)]; }
  setMonitor(mode) { x.cpc_set_monitor(this.ptr, Math.max(0, MONITORS.indexOf(mode))); }
  setStereo(on) { x.cpc_set_stereo(this.ptr, on ? 1 : 0); }
  get printerConnected() { return !!x.cpc_printer_connected(this.printer); }
  set printerConnected(on) { x.cpc_printer_set_connected(this.printer, on ? 1 : 0); }

  // --- running -----------------------------------------------------------------

  reset() { x.cpc_reset(this.ptr); }
  runFrame() { return !!x.cpc_run_frame(this.ptr); }
  stepInstruction() { return !!x.cpc_step_instruction(this.ptr); }
  attachDebugger(dbg) { dbg.attach(this); }

  // The profiler (core/src/profiler.c): per-address counts while recording.
  profileStart() { return !!x.cpc_prof_start(this.ptr); }
  profileStop() { x.cpc_prof_stop(this.ptr); }
  profileReset() { x.cpc_prof_reset(this.ptr); }
  isProfiling() { return !!x.cpc_prof_recording(this.ptr); }
  setProfileWriterRange(lo, hi) { x.cpc_prof_set_writer_range(this.ptr, lo & 0xffff, hi & 0xffff); }
  // Copies (wasm memory may grow under views): { exec, cycles, reads,
  // writes, writers (writes into the range, per writer PC), lastWriter,
  // where (1 ROM, 2 RAM), totals: { tstates, halted, intAck, frames,
  // instructions, writerLo, writerHi } }, or null before the first start.
  getProfile() {
    const N = 0x10000;
    const table = (i, Type) => {
      const p = x.cpc_prof_table(this.ptr, i);
      return p ? new Type(x.memory.buffer, p, N).slice() : null;
    };
    const exec = table(0, Uint32Array);
    if (!exec) return null;
    const cp = scratchPtr('profcycles', N * 8);
    x.cpc_prof_cycles(this.ptr, cp);
    const cycles = new Float64Array(x.memory.buffer, cp, N).slice();
    const tp = scratchPtr('proftotals', 7 * 8);
    x.cpc_prof_totals(this.ptr, tp);
    const [tstates, halted, intAck, frames, instructions, writerLo, writerHi] = new Float64Array(x.memory.buffer, tp, 7);
    return {
      exec, cycles,
      reads: table(1, Uint32Array), writes: table(2, Uint32Array), writers: table(3, Uint32Array),
      lastWriter: table(4, Uint16Array), where: table(5, Uint8Array),
      totals: { tstates, halted, intAck, frames, instructions, writerLo, writerHi },
    };
  }

  // The write log (core/src/iolog.c, the Debugger's Writes view): Gate
  // Array, RAM configuration, CRTC and Plus palette / video register
  // writes, each with the beam where it took effect.
  ioLogStart() { return !!x.cpc_iolog_start(this.ptr); }
  ioLogStop() { x.cpc_iolog_stop(this.ptr); }
  isIoLogging() { return !!x.cpc_iolog_running(this.ptr); }
  // which 0: the frame the screen shows, 1: the frame being drawn.
  // { entries: [{ y, x, pc, kind, reg, val, vcc, ra, hcc }], overflow }:
  // y the frame-buffer line (negative in the retrace), x its pixel (16 a
  // character); kind one of IOLOG_KINDS.
  getIoLog(which = 0) {
    const cp = scratchPtr('iologcount', 8);
    const p = x.cpc_iolog_entries(this.ptr, which, cp, cp + 4);
    const [count, overflow] = new Int32Array(x.memory.buffer, cp, 2);
    const entries = [];
    if (p && count) {
      const b = new DataView(x.memory.buffer, p, count * 12);
      for (let i = 0, o = 0; i < count; i++, o += 12) {
        entries.push({
          y: b.getInt16(o, true), x: b.getInt16(o + 2, true), pc: b.getUint16(o + 4, true),
          kind: IOLOG_KINDS[b.getUint8(o + 6)], reg: b.getUint8(o + 7), val: b.getUint8(o + 8),
          vcc: b.getUint8(o + 9), ra: b.getUint8(o + 10), hcc: b.getUint8(o + 11),
        });
      }
    }
    return { entries, overflow };
  }

  // Memory search (core/src/search.c): offsets into all RAM (bank b at
  // b * 16K; the base 64K reads as &0000-&FFFF). Each returns the
  // candidate count, or -1 (no search yet, out of memory, nothing to undo).
  searchStart(size = 1, allRam = false) { return x.cpc_search_start(this.ptr, size === 2 ? 2 : 1, allRam ? 1 : 0); }
  searchFilter(op, value = 0) {
    const i = SEARCH_OPS.indexOf(op);
    if (i < 0) throw new Error(`unknown search op ${op}`);
    return x.cpc_search_filter(this.ptr, i, value | 0);
  }
  searchText(text, ignoreCase = false) {
    const bytes = Uint8Array.from(text, (c) => c.charCodeAt(0) & 0xff);
    return bytes.length ? x.cpc_search_text(this.ptr, putBytes('in', bytes), bytes.length, ignoreCase ? 1 : 0) : -1;
  }
  searchUndo() { return x.cpc_search_undo(this.ptr); }
  get searchCanUndo() { return !!x.cpc_search_can_undo(this.ptr); }
  searchCount() { return x.cpc_search_count(this.ptr); }
  get searchSize() { return x.cpc_search_size(this.ptr); }
  // The first max candidates: [{ offset, value (now), prev (at the last step) }].
  searchResults(max = 200) {
    const p = scratchPtr('searchOut', max * 4);
    const n = x.cpc_search_results(this.ptr, p, max);
    const offsets = new Uint32Array(x.memory.buffer, p, n).slice();
    const size = this.searchSize || 1;
    return Array.from(offsets, (offset) => ({ offset, value: this.peekRam(offset, size), prev: x.cpc_search_prev(this.ptr, offset, size) }));
  }
  // RAM by offset (as above): a byte or a little-endian word.
  peekRam(offset, size = 1) {
    const ram = this.ramView();
    if (offset < 0 || offset + size > ram.length) return -1;
    return size === 2 ? ram[offset] | (ram[offset + 1] << 8) : ram[offset];
  }
  pokeRam(offset, value, size = 1) {
    const ram = this.ramView();
    if (offset < 0 || offset + size > ram.length) return;
    ram[offset] = value & 0xff;
    if (size === 2) ram[offset + 1] = (value >> 8) & 0xff;
  }

  getFrameBuffer() {
    const p = x.cpc_display(this.ptr);
    return {
      width: 1024, height: 312, data: new Uint8ClampedArray(x.memory.buffer, p, 1024 * 312 * 4),
      visibleWidth: 768, visibleHeight: 272, offsetX: 16, offsetY: 16,
    };
  }
  // The debugger's paused view: the frame being drawn up to the beam, the
  // last completed one after it.
  getLiveFrameBuffer() {
    const p = x.cpc_display_live(this.ptr);
    return {
      width: 1024, height: 312, data: new Uint8ClampedArray(x.memory.buffer, p, 1024 * 312 * 4),
      visibleWidth: 768, visibleHeight: 272, offsetX: 16, offsetY: 16,
    };
  }
  // Where the next character goes, in frame buffer pixels; y < 0 in the
  // monitor's retrace.
  getBeam() {
    const p = scratchPtr('beam', 8);
    x.cpc_beam(this.ptr, p, p + 4);
    const [bx, by] = new Int32Array(x.memory.buffer, p, 2);
    return { x: bx, y: by };
  }
  setLightPen(pos) { x.cpc_set_light_pen(this.ptr, pos ? 1 : 0, pos ? pos.x : 0, pos ? pos.y : 0); }
  // The AMX mouse on the joystick port (core/src/amxmouse.c): plugged in
  // or not, a move in mickeys (+ right, + down), the buttons as line 9
  // bits (0x10 left, 0x20 right, 0x40 middle).
  setMouse(on) { x.cpc_mouse_plug(this.ptr, on ? 1 : 0); }
  mouseMove(dx, dy) { x.cpc_mouse_move(this.ptr, dx | 0, dy | 0); }
  mouseButtons(bits) { x.cpc_mouse_buttons(this.ptr, bits); }

  // Tools > Record Music: the PSG registers as one YM6 frame (16 bytes;
  // byte 13 is 0xFF unless R13 was written since the last call).
  psgFrame() {
    const p = scratchPtr('psgFrame', 16);
    x.cpc_psg_frame(this.ptr, p);
    return new Uint8Array(x.memory.buffer, p, 16).slice();
  }
  renderAudioSamples(n, rate) {
    n = Math.max(0, n | 0);
    const p = scratchPtr('audio', n * 4);
    x.cpc_render_audio(this.ptr, p, n, rate);
    return new Float32Array(x.memory.buffer, p, n).slice();
  }
  // At a steady speed (1 = true pitch) rather than a fixed count: as many
  // samples as fit, at most maxN (see cpc_render_audio_paced).
  renderAudioPaced(speed, rate, maxN) {
    const p = scratchPtr('audio', maxN * 4);
    const n = x.cpc_render_audio_paced(this.ptr, p, maxN, rate, speed);
    return new Float32Array(x.memory.buffer, p, n).slice();
  }
  renderAudioStereoPaced(speed, rate, maxN) {
    const l = scratchPtr('audioL', maxN * 4);
    const r = scratchPtr('audioR', maxN * 4);
    const n = x.cpc_render_audio_stereo_paced(this.ptr, l, r, maxN, rate, speed);
    return { l: new Float32Array(x.memory.buffer, l, n).slice(), r: new Float32Array(x.memory.buffer, r, n).slice() };
  }
  renderAudioStereo(n, rate) {
    n = Math.max(0, n | 0);
    const l = scratchPtr('audioL', n * 4);
    const r = scratchPtr('audioR', n * 4);
    x.cpc_render_audio_stereo(this.ptr, l, r, n, rate);
    return { l: new Float32Array(x.memory.buffer, l, n).slice(), r: new Float32Array(x.memory.buffer, r, n).slice() };
  }

  // --- memory -------------------------------------------------------------------

  read8(addr) { return x.cpc_read8(this.ptr, addr & 0xffff); }
  // The instruction at addr as the CPU sees memory now (see disassemble).
  disassemble(addr, opts = {}) {
    return disassemble(this.peek(addr & 0xffff, 4), addr, opts);
  }
  peek(addr, length) {
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i++) out[i] = x.cpc_read8(this.ptr, (addr + i) & 0xffff);
    return out;
  }
  write8(addr, val) { x.cpc_write8(this.ptr, addr & 0xffff, val & 0xff); }
  // The debugger's memory views ('cpu' as read8, 'ram' under any ROM or
  // ASIC page, 'rom' as it would show if enabled); -1 where 'rom' has none.
  readView(addr, view) { return x.cpc_read_view(this.ptr, addr & 0xffff, MEM_VIEWS.indexOf(view)); }
  writeRam(addr, val) { x.cpc_write_ram(this.ptr, addr & 0xffff, val & 0xff); }
  readBase(addr) { return x.cpc_read_base(this.ptr, addr & 0xffff); }
  writeBase(addr, val) { x.cpc_write_base(this.ptr, addr & 0xffff, val & 0xff); }
  readMemoryBytes(start, length) {
    const p = scratchPtr('mem', length);
    x.cpc_read_memory(this.ptr, start, p, length);
    return Array.from(u8().subarray(p, p + length));
  }
  writeMemoryBytes(start, bytes) {
    x.cpc_write_memory(this.ptr, start, putBytes('mem', Uint8Array.from(bytes)), bytes.length);
  }
  // The base 64K as BASIC sees it (what readBase/writeBase reach), whatever
  // ROMs or banks the CPU has paged in: a copy, and a write.
  readBaseBytes(start, length) {
    return this.ramView().slice(start, Math.min(start + length, 0x10000));
  }
  writeBaseBytes(start, bytes) {
    this.ramView().set(Uint8Array.from(bytes).subarray(0, 0x10000 - start), start);
  }
  callAt(addr) { x.cpc_call_at(this.ptr, addr & 0xffff); }
  readBasicProgram() {
    const n = x.cpc_read_basic_program(this.ptr, 0, 0);
    const p = scratchPtr('basic', n);
    x.cpc_read_basic_program(this.ptr, p, n);
    return { start: 0x0170, bytes: u8().slice(p, p + n) };
  }

  startKeyFeed(text, { quiet = false } = {}) {
    const bytes = Uint8Array.from(text, (c) => c.charCodeAt(0) & 0xff);
    x.cpc_start_key_feed(this.ptr, putBytes('feed', bytes), bytes.length, quiet ? 1 : 0);
  }
  getKeyFeedState() {
    const p = scratchPtr('feedState', 8);
    const done = x.cpc_key_feed_state(this.ptr, p, p + 4);
    if (done < 0) return null;
    const v = new Int32Array(x.memory.buffer, p, 2);
    return { pos: v[0], length: v[1], done: done === 1 };
  }
  cancelKeyFeed() { x.cpc_cancel_key_feed(this.ptr); }
  typeWhenReady(text) {
    const bytes = Uint8Array.from(text, (c) => c.charCodeAt(0) & 0xff);
    x.cpc_type_when_ready(this.ptr, putBytes('feed', bytes), bytes.length);
  }

  // --- state -----------------------------------------------------------------------

  getCpu() {
    const f = (n) => this._field(`cpu.${n}`);
    const c = {};
    for (const n of ['a', 'f', 'b', 'c', 'd', 'e', 'h', 'l', 'a_', 'f_', 'b_', 'c_', 'd_', 'e_', 'h_', 'l_', 'ix', 'iy', 'sp', 'pc', 'i', 'r', 'im']) c[n] = f(n);
    for (const [p, [hi, lo]] of Object.entries(PAIRS)) c[p] = (c[hi] << 8) | c[lo];
    for (const n of ['iff1', 'iff2', 'halted', 'interruptLine']) c[n] = !!f(n);
    return c;
  }
  setCpu(regs) {
    for (const [k, v] of Object.entries(regs)) {
      if (k in PAIRS) {
        x.cpc_set_register(this.ptr, cstr(PAIRS[k][0]), (v >> 8) & 0xff);
        x.cpc_set_register(this.ptr, cstr(PAIRS[k][1]), v & 0xff);
      } else if (k === 'halted') x.cpc_set_register(this.ptr, cstr(k), v ? 1 : 0);
      else if (k !== 'interruptLine') x.cpc_set_register(this.ptr, cstr(k), v);
    }
  }
  getMemoryMap() {
    const f = (n) => this._field(`memory.${n}`);
    return {
      bankMap: [0, 1, 2, 3].map((i) => f(`bankMap.${i}`)), lowerRomEnabled: !!f('lowerRomEnabled'),
      upperRomEnabled: !!f('upperRomEnabled'), upperRomSelect: f('upperRomSelect'), ramConfig: f('ramConfig'),
    };
  }
  getHardwareState() {
    const f = (n) => this._field(n);
    const range = (prefix, n) => Array.from({ length: n }, (_, i) => f(`${prefix}.${i}`));
    const asic = this.hasAsic;
    return {
      crtc: {
        regs: Uint8Array.from(range('crtc.regs', 18)), hcc: f('crtc.hcc'), vcc: f('crtc.vcc'), ra: f('crtc.ra'), vac: f('crtc.c5'),
        ma: f('crtc.ma'), hsync: !!f('crtc.hsync'), vsync: !!f('crtc.vsync'), selectedReg: f('crtc.selectedReg'),
      },
      gateArray: {
        inkValues: range('gateArray.inkValues', 17), screenMode: f('gateArray.screenMode'), selectedPen: f('gateArray.selectedPen'),
        scanline: f('gateArray._scanline'), hsyncCounter: f('gateArray._hsyncCounter'),
        interruptRequested: !!f('gateArray.interruptRequested'), ramConfig: f('memory.ramConfig'),
      },
      psg: { regs: Uint8Array.from(range('psg.regs', 16)), selectedRegister: f('psg.selectedRegister') },
      ppi: { portA: f('ppi.portAOut'), portB: x.cpc_ppi_port_b(this.ptr), portC: f('ppi.portCOut'), keyboardRow: f('ppi.keyboardRowSelect') },
      fdc: {
        phase: PHASES[f('fdc.phase')], motorOn: !!f('fdc.motorOn'),
        cylinders: [f('fdc.drives.0.currentCylinder'), f('fdc.drives.1.currentCylinder')],
        lastCommand: cString(x.cpc_fdc_last_command(this.ptr)),
      },
      asic: asic ? {
        palette: this.getPlusPalette(), unlocked: !!f('asic.unlocked'), pageConnected: !!f('asic.ioPageConnected'),
        rasterInterruptLine: f('asic.rasterInterruptLine'), splitLine: f('asic.splitLine'),
        splitStartAddress: f('asic.splitStartAddress'), hScroll: f('asic.hScroll'), vScroll: f('asic.vScroll'),
        borderExtend: !!f('asic.borderExtend'), ivr: f('asic.ivr'), rmr2: f('asic.rmr2'),
        dma: [0, 1, 2].map((i) => ({
          enabled: !!f(`asic.dma.${i}.enabled`), sar: f(`asic.dma.${i}.sar`), ppr: f(`asic.dma.${i}.ppr`),
          intPending: !!f(`asic.dma.${i}.intPending`),
        })),
      } : null,
    };
  }
  getInkValues() { return Array.from({ length: 17 }, (_, i) => this._field(`gateArray.inkValues.${i}`)); }
  setInk(pen, hw) { x.cpc_set_ink(this.ptr, pen, hw); }
  getPlusPalette() {
    if (!this.hasAsic) return null;
    const p = scratchPtr('palette', 96);
    x.cpc_asic_palette(this.ptr, p);
    const m = u8();
    return Array.from({ length: 32 }, (_, i) => ({ r: m[p + i * 3], g: m[p + i * 3 + 1], b: m[p + i * 3 + 2] }));
  }
  getSprites() {
    if (!this.hasAsic) return null;
    const p = scratchPtr('sprite', 16 + 256);
    return Array.from({ length: 16 }, (_, n) => {
      x.cpc_asic_sprite(this.ptr, n, p, p + 16);
      const v = new Int32Array(x.memory.buffer, p, 4);
      return { x: v[0], y: v[1], zoomX: v[2], zoomY: v[3], pixels: u8().slice(p + 16, p + 16 + 256) };
    });
  }
  pokeAsic(addr, val) { x.cpc_asic_poke(this.ptr, addr, val); }

  // --- disks ------------------------------------------------------------------------

  _setDisk(drive, disk) {
    const old = this.disks[drive];
    x.cpc_insert_disk(this.ptr, drive, disk);
    this.disks[drive] = disk;
    if (old && old !== disk && old !== this.disks[drive ^ 1] && this._owned) x.cpc_disk_free(old);
  }
  insertDiskFromBytes(buffer, drive = 0) {
    const bytes = new Uint8Array(buffer);
    const errP = scratchPtr('err', 256);
    const disk = x.cpc_disk_parse(putBytes('in', bytes), bytes.length, errP, 256);
    if (!disk) throw new Error(cString(errP));
    this._setDisk(drive, disk);
  }
  insertBlankDisk(drive, format = 'data') { this._setDisk(drive, x.cpc_disk_blank(cstr(format))); }
  ejectDisk(drive) { this._setDisk(drive, 0); }
  saveDiskBytes(drive) {
    const disk = this.disks[drive];
    if (!disk) return null;
    const lenP = scratchPtr('len', 8);
    const p = x.cpc_disk_serialize(disk, lenP);
    const len = new Uint32Array(x.memory.buffer, lenP, 1)[0];
    const out = u8().slice(p, p + len);
    x.cpc_free(p);
    return out;
  }
  setDiskWriteProtected(drive, on) { if (this.disks[drive]) x.cpc_disk_set_write_protected(this.disks[drive], on ? 1 : 0); }
  isDiskWriteProtected(drive) { return !!(this.disks[drive] && x.cpc_disk_write_protected(this.disks[drive])); }
  isDiskDirty(drive) { return !!x.cpc_disk_dirty(this.ptr, drive); }
  clearDiskDirty(drive) { x.cpc_disk_set_dirty(this.ptr, drive, 0); }
  markDiskDirty(drive) { x.cpc_disk_set_dirty(this.ptr, drive, 1); }
  hasDisk(drive) { return !!this.disks[drive]; }
  diskInfo(drive) {
    const d = this.disks[drive];
    if (!d) return null;
    return { id: x.cpc_disk_id(d), generation: x.cpc_disk_generation(d), writeProtected: !!x.cpc_disk_write_protected(d) };
  }
  // --- disk sectors (Tools > Sector Editor) -----------------------------------
  // Physical sectors by side, track and index in the track's ID list. A
  // change marks the disk dirty.

  // null (no disk), or { sides, tracks, extended }.
  diskGeometry(drive) {
    const d = this.disks[drive];
    if (!d) return null;
    const p = scratchPtr('geom', 12);
    x.cpc_disk_geometry(d, p);
    const v = new Int32Array(x.memory.buffer, p, 3);
    return { sides: v[0], tracks: v[1], extended: !!v[2] };
  }
  // null (no disk or track), or { sectorSize, gap3, filler, sectors: [{ C,
  // H, R, N, st1, st2, size, versions }] } (no sectors = unformatted).
  diskTrack(drive, side, track) {
    const d = this.disks[drive];
    if (!d) return null;
    const max = 3 + 8 * 256;
    const p = scratchPtr('track', max * 4);
    const n = x.cpc_disk_track_info(d, side, track, p, max);
    if (n < 0) return null;
    const v = new Int32Array(x.memory.buffer, p, max);
    const sectors = [];
    for (let i = 0; i < Math.min(n, 256); i++) {
      const o = 3 + i * 8;
      sectors.push({ C: v[o], H: v[o + 1], R: v[o + 2], N: v[o + 3], st1: v[o + 4], st2: v[o + 5], size: v[o + 6], versions: v[o + 7] });
    }
    return { sectorSize: v[0], gap3: v[1], filler: v[2], sectors };
  }
  // The stored bytes (every weak copy), or null.
  readSector(drive, side, track, index) {
    const d = this.disks[drive];
    if (!d) return null;
    const max = 0x10000;
    const p = scratchPtr('sector', max);
    const n = x.cpc_disk_sector_read(d, side, track, index, p, max);
    return n < 0 ? null : u8().slice(p, p + n);
  }
  // Writes bytes at offset (clipped to the stored size); false if there's
  // no such sector.
  writeSector(drive, side, track, index, offset, bytes) {
    const d = this.disks[drive];
    if (!d) return false;
    const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (!x.cpc_disk_sector_write(d, side, track, index, offset, putBytes('sector', b), b.length)) return false;
    x.cpc_disk_set_dirty(this.ptr, drive, 1);
    return true;
  }
  setSectorId(drive, side, track, index, { C, H, R, st1 = 0, st2 = 0 }) {
    const d = this.disks[drive];
    if (!d || !x.cpc_disk_sector_set_id(d, side, track, index, C, H, R, st1, st2)) return false;
    x.cpc_disk_set_dirty(this.ptr, drive, 1);
    return true;
  }
  // --- the AMSDOS filesystem (core/src/amsdosfs.c) -----------------------------
  // Errors are AmsdosError. A change marks the disk dirty.

  // null (no disk), or { format, files, freeK, totalK, freeEntries }; files
  // as listFiles() gives them.
  diskFiles(drive) {
    const d = this.disks[drive];
    if (!d) return null;
    const p = scratchPtr('fslist', FS_LISTING_SIZE);
    if (!x.cpc_fs_list(d, p)) throw fsFail([]);
    const v = new DataView(x.memory.buffer);
    const m = u8();
    const i32 = (o) => v.getInt32(o, true);
    const str = (o, n) => String.fromCharCode(...m.subarray(o, o + n));
    const blocks = p + 24 + 64 * FS_FILE_SIZE;
    const files = [];
    for (let i = 0, n = i32(p + 16); i < n; i++) {
      const f = p + 24 + i * FS_FILE_SIZE;
      files.push({
        user: i32(f),
        name: str(f + 56, i32(f + 48)),
        ext: str(f + 64, i32(f + 52)),
        records: i32(f + 4),
        blocks: Array.from(m.subarray(blocks + i32(f + 20), blocks + i32(f + 20) + i32(f + 24))),
        readOnly: !!i32(f + 12),
        system: !!i32(f + 16),
        size: i32(f + 8),
        header: i32(f + 28) ? { type: i32(f + 32), load: i32(f + 36), exec: i32(f + 40), length: i32(f + 44) } : null,
      });
    }
    return { format: FS_FORMATS[i32(p)], files, freeK: i32(p + 4), totalK: i32(p + 8), freeEntries: i32(p + 12) };
  }
  // The file's bytes (header included), or null.
  readDiskFile(drive, name, { user = 0 } = {}) {
    const d = this.disks[drive];
    if (!d) return null;
    const lenP = scratchPtr('len', 8);
    const arg = fsArg(name);
    const p = x.cpc_fs_read(d, fsName('fsname', arg), user, lenP);
    if (!p) {
      if (fsError()) throw fsFail([arg]);
      return null;
    }
    const out = u8().slice(p, p + new Uint32Array(x.memory.buffer, lenP, 1)[0]);
    x.cpc_free(p);
    return out;
  }
  writeDiskFile(drive, name, data, { load = 0, exec = load, type = 2, defaultExt = type === 0 ? 'BAS' : 'BIN', user = 0, replace = false } = {}) {
    const d = this._fsDisk(drive);
    const res = scratchPtr('fsres', 32);
    const arg = fsArg(name, true);
    const ok = x.cpc_fs_write(d, fsName('fsname', arg), putBytes('in', data), data.length, load, exec, type,
      fsName('fsext', fsArg(defaultExt)), user, replace ? 1 : 0, res);
    return this._fsDone(drive, ok, res, [arg]);
  }
  writeRawDiskFile(drive, name, bytes, { user = 0, replace = false, defaultExt = '' } = {}) {
    const d = this._fsDisk(drive);
    const res = scratchPtr('fsres', 32);
    const arg = fsArg(name, true);
    const ok = x.cpc_fs_write_raw(d, fsName('fsname', arg), putBytes('in', bytes), bytes.length,
      fsName('fsext', fsArg(defaultExt)), user, replace ? 1 : 0, res);
    return this._fsDone(drive, ok, res, [arg]);
  }
  // false when there is no such file.
  deleteDiskFile(drive, name, { user = 0 } = {}) {
    const arg = fsArg(name);
    const r = x.cpc_fs_delete(this._fsDisk(drive), fsName('fsname', arg), user);
    if (r < 0) throw fsFail([arg]);
    x.cpc_disk_set_dirty(this.ptr, drive, 1);
    return r === 1;
  }
  renameDiskFile(drive, from, to, { user = 0 } = {}) {
    const args = [fsArg(from), fsArg(to, true)];
    if (!x.cpc_fs_rename(this._fsDisk(drive), fsName('fsname', args[0]), fsName('fsname2', args[1]), user)) throw fsFail(args);
    x.cpc_disk_set_dirty(this.ptr, drive, 1);
  }
  // Sets type, load and exec in the file's AMSDOS header, in place (data,
  // length and directory entry kept); throws for a file without a header.
  setDiskFileHeader(drive, name, { user = 0, type, load, exec }) {
    const arg = fsArg(name);
    if (!x.cpc_fs_set_header(this._fsDisk(drive), fsName('fsname', arg), user, type, load, exec)) throw fsFail([arg]);
    x.cpc_disk_set_dirty(this.ptr, drive, 1);
  }
  // Sets or clears the file's read-only and system attributes (bit 7 of
  // directory bytes 9 and 10) in every extent; nothing else changes.
  setDiskFileAttributes(drive, name, { user = 0, readOnly, system }) {
    const arg = fsArg(name);
    if (!x.cpc_fs_set_attributes(this._fsDisk(drive), fsName('fsname', arg), user, readOnly ? 1 : 0, system ? 1 : 0)) throw fsFail([arg]);
    x.cpc_disk_set_dirty(this.ptr, drive, 1);
  }
  _fsDisk(drive) {
    const d = this.disks[drive];
    if (!d) throw new Error(`No disk in drive ${'AB'[drive]}.`);
    return d;
  }
  _fsDone(drive, ok, res, args) {
    if (!ok) throw fsFail(args);
    x.cpc_disk_set_dirty(this.ptr, drive, 1);
    const v = new DataView(x.memory.buffer);
    return { name: cString(res), blocks: v.getInt32(res + 16, true), backedUp: !!v.getInt32(res + 20, true), format: FS_FORMATS[v.getInt32(res + 24, true)] };
  }
  saveFileToDisk(name, bytes, opts) {
    if (!this.disks[0]) throw new Error('No disk inserted -- insert or create one from the Disk menu first.');
    if (this.isDiskWriteProtected(0)) throw new Error('The disk in drive A is write-protected (Disk > Drive A > Write Protect).');
    return this.writeDiskFile(0, name, bytes, opts);
  }
  isDiskBusy() { return !!x.cpc_disk_busy(this.ptr); }
  isDiskActive() { return !!x.cpc_disk_active(this.ptr); }
  // The drive LED tooltip's diagnostics (core/include/cpc.h
  // cpc_fdc_activity), as the tooltip reads it.
  getDiskActivity() {
    const p = scratchPtr('fdcact', 736);
    x.cpc_fdc_activity_get(this.ptr, p);
    const v = new Int32Array(x.memory.buffer, p, 736 / 4);
    const name = (c) => cString(x.cpc_fdc_command_name(c));
    const list = (at, n) => Array.from(v.subarray(at, at + n));
    const history = [];
    for (let i = 0; i < v[34]; i++) {
      const h = 35 + i * 18;
      history.push({ name: name(v[h]), params: list(h + 3, v[h + 1]), result: list(h + 11, v[h + 2]) });
    }
    return {
      motorOn: !!v[0],
      phase: PHASES[v[1]],
      seeking: !!v[2],
      lastCommandName: name(v[3]),
      lastResultBytes: v[3] === -1 ? null : list(5, v[4]),
      seekHistory: list(13, v[12]).map((c) => (c === -1 ? 'R' : c)),
      lastReadIdTrackInfo: v[29]
        ? { cylinder: v[30], requestedCylinder: v[31], trackExists: !!v[32], sectorCount: v[33] }
        : null,
      commandHistory: history,
      diskNumTracks: v[179] === -1 ? null : v[179],
      execProgress: v[180] ? { mode: EXEC_MODES[v[181]], index: v[182], length: v[183] } : null,
    };
  }
  get driveSource() { return this._drives; }
  _drainEvents() {
    const max = 256;
    const p = scratchPtr('events', max * 20);
    const n = x.cpc_drive_events(this.ptr, p, p + max * 4, p + max * 8, p + max * 16, max);
    // types, drives, values (int32 each), then the times (float64, 8-aligned).
    const i32 = new Int32Array(x.memory.buffer, p, max * 3);
    const times = new Float64Array(x.memory.buffer, p + max * 16, n);
    const out = [];
    for (let i = 0; i < n; i++) {
      const type = EVENT_TYPES[i32[i]];
      const v = i32[max * 2 + i];
      out.push({ type, drive: i32[max + i], value: type === 'step' ? v : !!v, t: times[i] });
    }
    return out;
  }

  // --- tape -------------------------------------------------------------------------

  // A .CDT/.TZX, .CSW or .WAV file (the core parses it): { skippedBlocks }
  // (unsupported TZX blocks passed over), or a TapeError.
  insertTape(bytes, name = 'tape') {
    const p = scratchPtr('tapeErr', 8 + 512);
    const nameP = putBytes('name', utf8Encoder.encode(String(name)));
    if (!x.cpc_tape_insert_file(this.tape, putBytes('in', bytes), bytes.length, nameP, p, p + 8, 512)) {
      throw new TapeError(utf8String(p + 8));
    }
    return { skippedBlocks: new Int32Array(x.memory.buffer, p, 1)[0] };
  }
  tapeState() {
    const t = this.tape;
    const loaded = !!x.cpc_tape_loaded(t);
    const lenP = scratchPtr('len', 8);
    x.cpc_tape_recording(t, lenP);
    return {
      loaded, name: loaded ? utf8String(x.cpc_tape_name(t)) : null, playing: !!x.cpc_tape_playing(t),
      atEnd: !!x.cpc_tape_at_end(t), progress: x.cpc_tape_progress(t), motorOn: !!x.cpc_tape_motor(this.ptr),
      recorded: new Uint32Array(x.memory.buffer, lenP, 1)[0] > 0,
    };
  }
  setTapePlaying(on) { x.cpc_tape_set_playing(this.tape, on ? 1 : 0); }
  rewindTape() { x.cpc_tape_rewind(this.tape); }
  ejectTape() { x.cpc_tape_eject(this.tape); }
  getTapeRecording() {
    const lenP = scratchPtr('len', 8);
    const p = x.cpc_tape_recording(this.tape, lenP);
    const n = new Uint32Array(x.memory.buffer, lenP, 1)[0];
    return p ? Array.from(new Float64Array(x.memory.buffer.slice(p, p + n * 8))) : [];
  }
  // The recording as a .CDT file.
  getTapeRecordingCdt() {
    const lenP = scratchPtr('len', 8);
    const p = x.cpc_tape_recording_cdt(this.tape, lenP);
    const n = new Uint32Array(x.memory.buffer, lenP, 1)[0];
    const out = u8().slice(p, p + n);
    x.cpc_free(p);
    return out;
  }
  clearTapeRecording() { x.cpc_tape_clear_recording(this.tape); }
  isTapeRunning() { return !!x.cpc_tape_running(this.ptr); }

  // --- printer -------------------------------------------------------------------------

  get printerLength() {
    const lenP = scratchPtr('len', 8);
    x.cpc_printer_output(this.printer, lenP);
    return new Uint32Array(x.memory.buffer, lenP, 1)[0];
  }
  getPrinterBytes() {
    const lenP = scratchPtr('len', 8);
    const p = x.cpc_printer_output(this.printer, lenP);
    const n = new Uint32Array(x.memory.buffer, lenP, 1)[0];
    return p ? u8().slice(p, p + n) : new Uint8Array(0);
  }
  clearPrinter() { x.cpc_printer_clear(this.printer); }

  // --- Multiface II -----------------------------------------------------------------------

  get hasMultiface() { return !!x.cpc_has_multiface(this.ptr); }
  setMultiface(rom) { x.cpc_set_multiface(this.ptr, rom ? putBytes('in', rom) : 0); }
  pressMultifaceStop() { x.cpc_multiface_stop(this.ptr); }

  // --- snapshots ---------------------------------------------------------------------

  loadSnapshot(bytes) {
    const errP = scratchPtr('err', 256);
    if (!x.cpc_snapshot_load(this.ptr, putBytes('in', bytes), bytes.length, errP, 256)) throw new SnapshotError(cString(errP));
  }
  saveSnapshot() {
    const lenP = scratchPtr('len', 8);
    const p = x.cpc_snapshot_save(this.ptr, lenP);
    const out = u8().slice(p, p + new Uint32Array(x.memory.buffer, lenP, 1)[0]);
    x.cpc_free(p);
    return out;
  }
}
