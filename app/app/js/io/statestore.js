// IndexedDB home of Snapshot > State Slots: 10 saved machine states, one
// record per slot: { slot (1-10), sna (.sna bytes), thumb (PNG data URL),
// savedAt, modelId, modelLabel, ramKB, disk (drive A's name or null) }.
// Slot 1 is also Quick Save / Quick Load's.

const DB_NAME = 'cpc-emu-states';
const DB_VERSION = 1;
const STORE = 'slots';

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'slot' });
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

export function storeSlot(record) {
  return run('readwrite', (s) => s.put(record));
}

export function forgetSlot(slot) {
  return run('readwrite', (s) => s.delete(slot));
}

// All stored slot records, sorted by slot.
export async function loadSlots() {
  const all = await run('readonly', (s) => s.getAll());
  return (all || []).sort((a, b) => a.slot - b.slot);
}
