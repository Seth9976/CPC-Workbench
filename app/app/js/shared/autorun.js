// Works out what to type to start a disk, the way users do by hand: CAT,
// then RUN the obvious file -- or |CPM for a CP/M system disk.

// Loader names programs conventionally use for their entry point.
const PREFERRED = ['DISC', 'DISK', 'MENU', 'START', 'LOADER', 'LOAD', 'RUN', 'GO', 'BOOT', 'INTRO'];
const RUNNABLE = ['', 'BAS', 'BIN'];

// From the emulator's diskFiles() listing ({ format, files }), returns the
// command line (without the final Return), or null when the disk has
// nothing recognisable to run.
export function autorunCommand(listing) {
  if (!listing) return null;
  const { format, files } = listing;
  const visible = files.filter((f) => f.user === 0 && f.size > 0 && /^[\x21-\x7e]+$/.test(f.name));
  const runnable = visible.filter((f) => RUNNABLE.includes(f.ext));
  if (!runnable.length) return format === 'SYSTEM' && !visible.length ? '|CPM' : null;
  const pick = runnable.length === 1 ? runnable[0]
    : PREFERRED.map((n) => runnable.find((f) => f.name === n)).find(Boolean)
      || runnable.find((f) => f.ext === 'BAS')
      || runnable.find((f) => f.ext === 'BIN')
      || runnable[0];
  return `RUN"${pick.name}${pick.ext ? `.${pick.ext}` : ''}`;
}
