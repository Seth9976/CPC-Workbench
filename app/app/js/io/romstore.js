// IndexedDB cache for user-supplied ROM dumps, keyed by model/role/size/hash,
// so users aren't forced to re-upload ROM files on every visit. Nothing here
// ever ships ROM bytes -- it only stores what the user themselves uploaded,
// in their own browser.

const DB_NAME = 'cpc-emu-roms';
const DB_VERSION = 1;
const STORE = 'roms';

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function keyFor(modelId, role, sizeBytes, hash) {
  return `${modelId}:${role}:${sizeBytes}:${hash}`;
}

export async function hashRom(bytes) {
  return sha256Hex(bytes);
}

export async function storeRom(modelId, role, bytes) {
  const hash = await sha256Hex(bytes);
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put({
      key: keyFor(modelId, role, bytes.length, hash),
      modelId, role, sizeBytes: bytes.length, hash,
      data: bytes,
      savedAt: Date.now(),
    });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
  return hash;
}

// Returns the most recently saved cached ROM for a given model+role, or null.
// modelId null matches any model (for ROMs that are the same everywhere);
// sizeBytes, if given, only matches ROMs of that size.
export async function loadCachedRom(modelId, role, sizeBytes = null) {
  const db = await openDb();
  const result = await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const store = tx.objectStore(STORE);
    const matches = [];
    const cursorReq = store.openCursor();
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (cursor) {
        const rec = cursor.value;
        if ((modelId === null || rec.modelId === modelId) && rec.role === role
          && (sizeBytes === null || rec.sizeBytes === sizeBytes)) matches.push(rec);
        cursor.continue();
      } else {
        matches.sort((a, b) => b.savedAt - a.savedAt);
        resolve(matches[0] || null);
      }
    };
    cursorReq.onerror = () => reject(cursorReq.error);
  });
  db.close();
  return result;
}

// Machine > System ROMs' "Clear cached ROMs": the system ROMs and the Multiface's.
// The Upper ROMs board's are kept (its own Remove takes them out).
export async function clearAllRoms() {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    const cursorReq = tx.objectStore(STORE).openCursor();
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (!cursor) return;
      if (!String(cursor.key).startsWith(BOARD_PREFIX)) cursor.delete();
      cursor.continue();
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

// The cached records of one role (the Cartridge panel's "System cartridge"
// forgets the cartridges loaded here). Board records are left alone.
export async function clearCachedRole(role) {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    const cursorReq = tx.objectStore(STORE).openCursor();
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (!cursor) return;
      if (!String(cursor.key).startsWith(BOARD_PREFIX) && cursor.value.role === role) cursor.delete();
      cursor.continue();
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

// Machine > Upper ROMs: one record per board slot, the same on every model:
// { key: 'board:<slot>', slot, fileName, data (16K), enabled, savedAt }.
const BOARD_PREFIX = 'board:';

export async function loadBoardRoms() {
  const db = await openDb();
  const result = await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const range = IDBKeyRange.bound(BOARD_PREFIX, `${BOARD_PREFIX}\uffff`);
    const req = tx.objectStore(STORE).getAll(range);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  db.close();
  return result;
}

export async function storeBoardRom(rec) {
  await boardTx((store) => store.put({ ...rec, key: `${BOARD_PREFIX}${rec.slot}`, savedAt: Date.now() }));
}

export async function deleteBoardRom(slot) {
  await boardTx((store) => store.delete(`${BOARD_PREFIX}${slot}`));
}

async function boardTx(fn) {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}
