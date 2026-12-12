// ROMs and a cartridge the site's owner has put in the server's roms/
// directory, found through roms/roms.json (the directory isn't listable):
//   { "<model id>": { "<role>": "<file>", ... }, "cartridge": "<file>", "multiface": "<file>" }
// See roms/roms.example.json. A deployment without that manifest behaves as
// if this didn't exist: every failure here just means "no server ROM".

let manifestPromise = null;

function loadManifest() {
  if (!manifestPromise) {
    manifestPromise = fetch('roms/roms.json', { cache: 'no-cache' })
      .then((res) => (res.ok ? res.json() : {}))
      .then((json) => (json && typeof json === 'object' ? json : {}))
      .catch((err) => { console.info('No server ROM manifest', err); return {}; });
  }
  return manifestPromise;
}

// Bytes of the server's ROM for this model and role, or null. modelId null
// only looks at the top-level entries (cartridge, multiface), which a model
// entry of the same role overrides.
export async function fetchServerRom(modelId, role) {
  const manifest = await loadManifest();
  const perModel = modelId && manifest[modelId];
  const file = (perModel && typeof perModel === 'object' && perModel[role]) || manifest[role];
  if (typeof file !== 'string' || !file) return null;
  try {
    const res = await fetch(`roms/${encodeURIComponent(file)}`);
    if (!res.ok) { console.info(`Server ROM roms/${file}: HTTP ${res.status}`); return null; }
    return new Uint8Array(await res.arrayBuffer());
  } catch (err) {
    console.info(`Server ROM roms/${file} failed`, err);
    return null;
  }
}
