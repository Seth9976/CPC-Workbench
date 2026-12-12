// IndexedDB copy of the disks in drives A and B, so they are still there
// (with whatever the CPC wrote to them) on the next visit. One record per
// drive: { drive, name, bytes (.dsk), dirty, writeProtected, source,
// savedAt }; source is where Save writes the disk back to (filesave.js).

const DB_NAME = 'cpc-emu-disks';
const DB_VERSION = 1;
const STORE = 'drives';

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'drive' });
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

export function storeDrive(record) {
  return run('readwrite', (s) => s.put({ ...record, savedAt: Date.now() }));
}

export function forgetDrive(drive) {
  return run('readwrite', (s) => s.delete(drive));
}

export function forgetAllDrives() {
  return run('readwrite', (s) => s.clear());
}

// All stored drive records, sorted by drive.
export async function loadDrives() {
  const all = await run('readonly', (s) => s.getAll());
  return (all || []).sort((a, b) => a.drive - b.drive);
}
