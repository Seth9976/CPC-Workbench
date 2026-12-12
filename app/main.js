// Desktop app: the web emulator in an Electron window, unchanged. The staged
// copy of the site (app/, see Makefile) is served on app://cpc/, one fixed
// secure origin, so ES modules, fetch, AudioWorklet and IndexedDB behave as
// on the web and the saved disks, ROMs and settings survive restarts.
//
// preload.js gives the page window.cpcDesktop, used by js/io/filesave.js
// for real Save / Save As and by js/ui/updatetoast.js for the "new version"
// toast; the IPC handlers for it are below.

const { app, BrowserWindow, Menu, dialog, ipcMain, nativeImage, net, protocol, shell } = require('electron');
const fs = require('node:fs/promises');
const { mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, 'app');
const HOME = 'app://cpc/index.html';
const POPOUT = 'app://cpc/popout.html';
// The website this build belongs to: app/site.json, written by `make stage`
// from SITE=dev|prod (desktop/Makefile). A dev build checks the dev site's
// manifest and opens its pages; without the file, production.
const SITE = (() => {
  try {
    const { site, website } = JSON.parse(readFileSync(path.join(ROOT, 'site.json'), 'utf8'));
    if (/^https:\/\/[^/]+\/$/.test(website)) return { dev: site === 'dev', website };
  } catch {}
  return { dev: false, website: 'https://cpcworkbench.gradew.net/' };
})();
const WEBSITE = SITE.website;
// Written by `make publish` with the packages, on that website
// (desktop/Makefile). CPC_UPDATE_URL points elsewhere for testing.
const UPDATE_URL = process.env.CPC_UPDATE_URL || WEBSITE + 'downloads/latest.json';

protocol.registerSchemesAsPrivileged([{
  scheme: 'app',
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, codeCache: true },
}]);

const webPreferences = {
  preload: path.join(__dirname, 'preload.js'),
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
};

function serve(request) {
  const url = new URL(request.url);
  const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'index.html';
  const file = path.resolve(ROOT, rel);
  if (url.host !== 'cpc' || !file.startsWith(ROOT + path.sep)) return new Response('Not found', { status: 404 });
  return net.fetch(pathToFileURL(file).toString()).catch(() => new Response('Not found', { status: 404 }));
}

// Leaving the app's pages: web links open in the browser, the brand link
// ("/", the website's home on the web) opens the website.
function openOutside(url) {
  if (url === 'app://cpc/') shell.openExternal(WEBSITE);
  else if (/^https?:\/\//i.test(url)) shell.openExternal(url);
}

function lockDown(contents) {
  contents.on('will-navigate', (e, url) => {
    // The page (a reload may add URL parameters), and a pop-out window
    // loading its shell: blocking that leaves the window on about:blank,
    // which the opener gives up on after 5 s.
    if (url.startsWith(HOME) || url === POPOUT) return;
    e.preventDefault();
    openOutside(url);
  });
  // Pop-out tool windows (js/ui/floatingwindow.js) open popout.html.
  contents.setWindowOpenHandler(({ url }) => {
    if (url === POPOUT) {
      return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true, webPreferences } };
    }
    openOutside(url);
    return { action: 'deny' };
  });
}

// Only the app's own pages may write files.
function checkSender(e) {
  if (!e.senderFrame?.url.startsWith('app://cpc/')) throw new Error('not allowed');
}

let lastDir = null;

ipcMain.handle('cpc:save', async (e, filePath, bytes) => {
  checkSender(e);
  // Save writes back to a file that was opened or saved before; it never
  // creates one (that is Save As, through the dialog).
  if (!path.isAbsolute(filePath) || !(await fs.stat(filePath)).isFile()) throw new Error(`"${filePath}" is not a file`);
  await fs.writeFile(filePath, bytes);
});

ipcMain.handle('cpc:save-as', async (e, name, bytes) => {
  checkSender(e);
  const base = path.basename(String(name || 'file'));
  const ext = path.extname(base).slice(1);
  const { canceled, filePath } = await dialog.showSaveDialog(BrowserWindow.fromWebContents(e.sender), {
    defaultPath: path.join(lastDir || app.getPath('documents'), base),
    filters: ext ? [{ name: `${ext.toUpperCase()} files`, extensions: [ext] }, { name: 'All files', extensions: ['*'] }] : [],
  });
  if (canceled || !filePath) return null;
  await fs.writeFile(filePath, bytes);
  lastDir = path.dirname(filePath);
  return filePath;
});

// Disk Files rows dragged out of the window: the OS drag needs real files,
// so they're written to a temp folder first (emptied on the next drag and
// at quit), synchronously, since startDrag must run while the mouse is
// still down.
const DRAG_DIR = path.join(os.tmpdir(), `cpcworkbench-drag-${process.pid}`);
let dragIcon = null;

ipcMain.on('cpc:drag-out', (e, files) => {
  try {
    checkSender(e);
    rmSync(DRAG_DIR, { recursive: true, force: true });
    mkdirSync(DRAG_DIR, { recursive: true });
    const paths = files.map(({ name, bytes }) => {
      const p = path.join(DRAG_DIR, path.basename(String(name || 'file')));
      writeFileSync(p, bytes);
      return p;
    });
    if (!paths.length) return;
    // macOS refuses an empty icon.
    dragIcon ??= nativeImage.createFromPath(path.join(ROOT, 'icon.png')).resize({ width: 48 });
    e.sender.startDrag({ file: paths[0], files: paths, icon: dragIcon });
  } catch (err) {
    console.error('drag-out failed', err);
  }
});
app.on('will-quit', () => rmSync(DRAG_DIR, { recursive: true, force: true }));

// 1.10 > 1.9: numbers, not strings; 1.1 = 1.1.0.
function newer(a, b) {
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0;
  }
  return false;
}

// The website's manifest names a newer version: { current, latest, url },
// else null. Offline, a missing or bad manifest: null, quietly.
ipcMain.handle('cpc:check-update', async (e) => {
  checkSender(e);
  try {
    const res = await net.fetch(UPDATE_URL, { cache: 'no-store', signal: AbortSignal.timeout(10000) });
    if (!res.ok) return null;
    const { version, url } = await res.json();
    // package.json says 1.1.0; people see 1.1 (make version, root Makefile).
    const current = app.getVersion().replace(/\.0$/, '');
    if (!/^\d+(\.\d+)*$/.test(version) || !newer(version, current)) return null;
    // The page opens it as a link: only ever the website.
    return { current, latest: version, url: typeof url === 'string' && url.startsWith(WEBSITE) ? url : WEBSITE + '#download' };
  } catch {
    return null;
  }
});

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 960,
    backgroundColor: '#000000',
    autoHideMenuBar: true,
    icon: path.join(ROOT, 'icon.png'),
    webPreferences,
  });
  // The version in the title, "-dev" on a dev build (package.json says
  // 1.1.0, people see 1.1). The page's <title> would replace it.
  win.setTitle(`CPC Workbench v${app.getVersion().replace(/\.0$/, '')}${SITE.dev ? '-dev' : ''}`);
  win.on('page-title-updated', (e) => e.preventDefault());
  win.loadURL(HOME);
  if (process.env.CPC_DEVTOOLS) win.webContents.openDevTools({ mode: 'detach' });
}

app.whenReady().then(() => {
  protocol.handle('app', serve);
  // No menu bar: its shortcuts (Ctrl+R, Ctrl+W...) would take keys the CPC
  // needs. The Mac keeps the app menu for Cmd+Q and the edit keys.
  Menu.setApplicationMenu(process.platform === 'darwin'
    ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }])
    : null);
  app.on('web-contents-created', (_, contents) => lockDown(contents));
  createWindow();
  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
