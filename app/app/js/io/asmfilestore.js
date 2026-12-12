// IndexedDB home of the Assembler's attached files (Code > Assembler >
// Binary files…), the files INCBIN finds when they aren't on the disks in
// drives A and B. One record per file: { name (upper-cased, the key),
// bytes (Uint8Array, as the host file was, any AMSDOS header kept),
// addedAt }.

const DB_NAME = 'cpc-emu-asm-files';
const DB_VERSION = 1;
const STORE = 'files';

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'name' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function run(mode, fn) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req && req.result);
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

// The name a file is attached (and included) under.
export const asmFileName = (name) => String(name).trim().toUpperCase();

export function storeAsmFile(name, bytes) {
  return run('readwrite', (s) => s.put({ name: asmFileName(name), bytes: new Uint8Array(bytes), addedAt: Date.now() }));
}

export function forgetAsmFile(name) {
  return run('readwrite', (s) => s.delete(asmFileName(name)));
}

// All attached files, sorted by name; [] when IndexedDB isn't there.
export async function listAsmFiles() {
  try {
    const all = await run('readonly', (s) => s.getAll());
    return (all || []).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}
