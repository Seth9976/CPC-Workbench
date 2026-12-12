// Saving files to the host computer, the best way the environment allows:
//  1. the desktop app (desktop/preload.js puts window.cpcDesktop there): a
//     native save dialog, and Save writing back to the file that was opened;
//  2. the File System Access API (Chrome, Edge): the same, through file
//     handles;
//  3. an <a download> click (Firefox, Safari): the browser's download.
//
// A "source" is where a file lives on the host, so Save can write back to
// it: { path } in the desktop app, { handle } (a FileSystemFileHandle) in a
// browser. Both can be kept in IndexedDB.

const desktop = () => window.cpcDesktop || null;

// True when opening through openFile() yields a source a later Save can
// write back to (the desktop app gets one from plain <input>s and drops).
export const canPickSource = () => !desktop() && typeof window.showOpenFilePicker === 'function';

// The source of a File from an <input type=file> or a drop, when known.
export function sourceOfFile(file) {
  const path = desktop()?.pathOf(file);
  return path ? { path } : null;
}

// Browser only (see canPickSource): an open dialog that keeps the file's
// handle. Resolves to { file, source }, or null when cancelled.
export async function openFile(accept) {
  let handle;
  try {
    [handle] = await window.showOpenFilePicker({
      types: [{ description: accept.join(', '), accept: { 'application/octet-stream': accept } }],
    });
  } catch (err) {
    if (err.name === 'AbortError') return null;
    throw err;
  }
  return { file: await handle.getFile(), source: { handle } };
}

// The file name a source points at.
export function sourceName(source) {
  if (source?.handle) return source.handle.name;
  if (source?.path) return source.path.split(/[\\/]/).pop();
  return null;
}

// Writes `data` back to `source` when there is one, otherwise asks where to
// put it (saveFileAs). Resolves to { source, name } -- source null after a
// browser download -- or null when the user cancelled.
export async function saveFile(data, { source = null, ...opts } = {}) {
  if (source?.path && desktop()) {
    await desktop().save(source.path, await toBytes(data));
    return { source, name: sourceName(source) };
  }
  if (source?.handle) {
    await writeHandle(source.handle, data);
    return { source, name: sourceName(source) };
  }
  return saveFileAs(data, opts);
}

// Asks where to save `data` (suggesting `name`) and writes it there.
// `doc` is a popped-out window's own document when the click came from
// there. `data` is bytes (Uint8Array, ArrayBuffer), a Blob or a string.
// Resolves like saveFile.
export async function saveFileAs(data, { name, type = 'application/octet-stream', doc = document } = {}) {
  const ext = /\.[^.]+$/.exec(name)?.[0].toLowerCase() || '';
  if (desktop()) {
    const path = await desktop().saveAs(name, await toBytes(data));
    return path ? { source: { path }, name: sourceName({ path }) } : null;
  }
  const win = doc.defaultView || window;
  if (typeof win.showSaveFilePicker === 'function') {
    let handle = null;
    try {
      handle = await win.showSaveFilePicker({
        suggestedName: name,
        types: ext ? [{ description: `${ext.slice(1).toUpperCase()} file`, accept: { [type]: [ext] } }] : undefined,
      });
    } catch (err) {
      if (err.name === 'AbortError') return null;
      // SecurityError: the click that asked is too far back (a slow
      // snapshot or screenshot); fall back to a download.
      console.info('Save dialog unavailable, downloading instead', err);
    }
    if (handle) {
      await writeHandle(handle, data);
      return { source: { handle }, name: handle.name };
    }
  }
  download(name, data, type, doc);
  return { source: null, name };
}

async function writeHandle(handle, data) {
  // A handle restored from IndexedDB asks again; the Save click allows that.
  const opts = { mode: 'readwrite' };
  if (handle.queryPermission && await handle.queryPermission(opts) !== 'granted'
      && await handle.requestPermission(opts) !== 'granted') {
    throw new Error(`no permission to write "${handle.name}"`);
  }
  const w = await handle.createWritable();
  try {
    await w.write(data);
    await w.close();
  } catch (err) {
    await w.abort().catch(() => {});
    throw err;
  }
}

async function toBytes(data) {
  if (typeof data === 'string') return new TextEncoder().encode(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(await data.arrayBuffer()); // a Blob, maybe from another window
}

function download(name, data, type, doc) {
  const a = doc.createElement('a');
  a.href = URL.createObjectURL(new Blob([data], { type }));
  a.download = name;
  doc.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
