// Pre-flight checks for a BASIC listing before it is typed into the CPC
// (see Machine.startKeyFeed). BASIC itself would silently misbehave on these:
// a line without a number is executed as a direct command, and characters
// outside the CPC's printable ASCII can't be typed at all.

const MAX_LINE = 255; // BASIC's input buffer

// Returns { errors, warnings, lines, feedText, hidden }. errors/warnings are
// { line, message } with 1-based editor line numbers; feedText is what to
// type (NEW excluded), with CR line ends. hidden (BASIC line numbers to hide
// from LIST, see hideLines) comes back sorted, keeping only lines that exist.
export function checkListing(source, hidden = []) {
  const errors = [];
  const warnings = [];
  const lines = [];
  const seen = new Map();
  source.split(/\r?\n/).forEach((raw, idx) => {
    const line = idx + 1;
    const text = raw.replace(/\t/g, ' ').replace(/\s+$/, '').replace(/^\s+/, '');
    if (text === '') return;
    const m = /^(\d+)(.*)$/.exec(text);
    if (!m) {
      errors.push({ line, message: 'missing line number (BASIC would run this as a command)' });
      return;
    }
    const num = Number(m[1]);
    if (num < 1 || num > 65535) {
      errors.push({ line, message: `line number ${m[1]} out of range (1-65535)` });
      return;
    }
    const bad = [...text].find((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) > 126);
    if (bad) {
      errors.push({ line, message: `character '${bad}' can't be typed on a CPC (use plain ASCII)` });
      return;
    }
    if (text.length > MAX_LINE) {
      errors.push({ line, message: `line is ${text.length} characters long; BASIC accepts at most ${MAX_LINE}` });
      return;
    }
    if (m[2].trim() === '') {
      warnings.push({ line, message: `line ${num} has no statement and is skipped` });
      return;
    }
    if (seen.has(num)) {
      warnings.push({ line, message: `line number ${num} is also used on editor line ${seen.get(num)}; the later one wins` });
    }
    seen.set(num, line);
    lines.push({ num, text, line });
  });
  const hide = checkHidden(lines, hidden, errors, warnings);
  return { errors, warnings, lines, feedText: lines.map((l) => l.text).join('\r') + (lines.length ? '\r' : ''), hidden: hide };
}

// Statements whose line numbers BASIC looks up by following the lines'
// length fields, which a hidden line is outside of (ON n GOTO/GOSUB and ON
// ERROR GOTO are GOTO/GOSUB here). READ finds DATA in hidden lines.
const LINE_REFS = /\b(GOTO|GOSUB|THEN|ELSE|RESTORE|RESUME|RUN)\s*(\d+(?:\s*,\s*\d+)*)/gi;

// The line numbers a statement text refers to, as [{ word, num }]; strings,
// REM and ' comments are skipped.
export function lineReferences(text) {
  let code = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      const end = text.indexOf('"', i + 1);
      code += ' ';
      if (end < 0) break;
      i = end;
    } else if (c === "'" || /^REM(?![A-Za-z0-9.])/i.test(text.slice(i, i + 4)) && !/[A-Za-z0-9.]/.test(text[i - 1] || '')) {
      break;
    } else {
      code += c;
    }
  }
  const out = [];
  for (const m of code.matchAll(LINE_REFS)) {
    for (const n of m[2].split(',')) out.push({ word: m[1].toUpperCase(), num: Number(n) });
  }
  return out;
}

// Keeps the hidden numbers that are lines of the listing; errors when the
// first line is hidden (no line before it to hide it in), warns on GOTO and
// friends aimed at a hidden line.
function checkHidden(lines, hidden, errors, warnings) {
  const byNum = new Map();
  for (const l of lines) byNum.set(l.num, l);
  const hide = [...new Set(hidden)].filter((n) => byNum.has(n)).sort((a, b) => a - b);
  if (!hide.length) return hide;
  const first = Math.min(...byNum.keys());
  if (hide[0] === first) {
    errors.push({ line: byNum.get(first).line, message: `line ${first} can't be hidden: it's the first line, and a hidden line goes inside the line before it` });
  }
  const set = new Set(hide);
  for (const l of byNum.values()) {
    const body = l.text.replace(/^\d+/, '');
    for (const r of lineReferences(body)) {
      if (set.has(r.num)) {
        warnings.push({ line: l.line, message: `${r.word} ${r.num}: line ${r.num} is hidden, and BASIC can't find a hidden line by its number ("Line does not exist")` });
      }
    }
  }
  return hide;
}

// Hides lines from LIST in a tokenized program (bytes as readBasicProgram
// returns them): each run of hidden lines goes inside the length of the
// visible line before it. LIST and line-number searches follow lengths, so
// they skip the run; RUN reads on after each line's 00 and runs it. Returns
// { patches: [{ offset, length }] (the new length fields to write, offsets
// from the program's start), count (lines hidden), errors }.
export function hideLines(bytes, hidden) {
  const set = new Set(hidden);
  const patches = [];
  const errors = [];
  let count = 0;
  let host = null;
  for (let i = 0; i + 4 <= bytes.length;) {
    const len = bytes[i] | (bytes[i + 1] << 8);
    if (!len) break;
    if (len < 5 || i + len > bytes.length) {
      errors.push(`corrupt program at offset ${i}`);
      break;
    }
    const num = bytes[i + 2] | (bytes[i + 3] << 8);
    if (!set.has(num)) {
      host = { offset: i, length: len };
    } else if (!host) {
      errors.push(`line ${num} can't be hidden: no line comes before it`);
    } else {
      host.length += len;
      if (!patches.includes(host)) patches.push(host);
      count++;
    }
    i += len;
  }
  return { patches, count, errors };
}

// BASIC's workspace (the BASIC ROM's own, checked on the 464, 664, 6128
// and Plus ROMs): four words from the base are the end of the program
// (after its 00 00), the start of the variables, of the arrays, and the end
// of the arrays; HIMEM is 8 bytes below. SAVE writes &0170 up to the first;
// LOAD sets all four to the end of the file.
export function basicPointerBase(modelId) {
  return modelId === 'cpc464' ? 0xae83 : 0xae66;
}
export const HIMEM_OFFSET = -8;

// An address typed in hex: 8817, &8817, #8817, $8817 or 0x8817. null if it
// isn't one (or is above &FFFF).
export function parseHexAddress(text) {
  const m = /^\s*(?:&|#|\$|0x)?([0-9a-f]{1,4})\s*$/i.exec(String(text));
  return m ? parseInt(m[1], 16) : null;
}

// The length of a tokenized program's own lines, its 00 00 included (what
// LIST and SAVE consider the program); bytes past it belong to something
// else. null when the line chain runs off the end.
export function programLength(bytes) {
  let i = 0;
  while (i + 1 < bytes.length) {
    const len = bytes[i] | (bytes[i + 1] << 8);
    if (!len) return i + 2;
    if (len < 5) return null;
    i += len;
  }
  return null;
}
