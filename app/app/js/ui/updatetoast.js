// Desktop app only: a toast above the status bar when the website has a
// newer version (desktop/main.js reads downloads/latest.json, which
// `make publish` writes). The website itself is always the latest, so
// without window.cpcDesktop this does nothing. Closing it lasts until the
// next launch.

const DELAY_MS = 5000; // let the machine boot first

export function initUpdateToast() {
  const check = window.cpcDesktop?.checkUpdate;
  if (!check) return;
  const toast = document.getElementById('update-toast');
  const link = document.getElementById('update-toast-link');
  const hide = () => { toast.hidden = true; };
  document.getElementById('update-toast-close').addEventListener('click', hide);
  // The link goes to the browser (main.js turns a web link into openExternal).
  link.addEventListener('click', hide);
  setTimeout(async () => {
    const update = await check().catch(() => null);
    if (!update) return;
    document.getElementById('update-toast-text').textContent =
      `CPC Workbench v${update.latest} is available (you are currently running v${update.current})`;
    link.href = update.url;
    toast.hidden = false;
  }, DELAY_MS);
}
