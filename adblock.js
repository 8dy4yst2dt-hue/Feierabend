// Werbeblocker für YouTube und Twitch.
//
// Das echte uBlock Origin läuft in Electron nicht (es fehlen Browser-Schnittstellen wie webNavigation).
// Darum: die Ghostery-Engine, die für Electron gebaut ist, mit den Filterlisten von uBlock Origin
// (uBO-Filter, Skriptlets), EasyList, EasyPrivacy und Peter Lowe. Die fertige Engine wird zwischengespeichert
// und einmal am Tag frisch gebaut; ohne Internet gilt der letzte Stand weiter.
const fs = require('fs');
const path = require('path');
const { ipcMain } = require('electron');
const { ElectronBlocker, adsAndTrackingLists } = require('@ghostery/adblocker-electron');

// Die Bibliothek registriert diese IPC-Kanäle pro Sitzung neu (zweite Sitzung würde abstürzen)
// und entfernt sie beim Abschalten einer Sitzung für alle. Darum hier selbst verwalten.
const IPC = ['@ghostery/adblocker/inject-cosmetic-filters', '@ghostery/adblocker/is-mutation-observer-enabled'];
function clearIpc() { for (const c of IPC) ipcMain.removeHandler(c); }
function restoreIpc() {
  clearIpc();
  if (!blocker || !active.size) return;
  ipcMain.handle(IPC[0], (e, url, msg) => blocker.onInjectCosmeticFilters(e, url, msg));
  ipcMain.handle(IPC[1], e => blocker.onIsMutationObserverEnabled(e));
}
function on(sess) { clearIpc(); blocker.enableBlockingInSession(sess); active.add(sess); restoreIpc(); }
function off(b, sess) { try { b.disableBlockingInSession(sess); } catch {} active.delete(sess); restoreIpc(); }

const RESOURCES_URL = process.env.CLAUDE_TEST_ADBLOCK_RESOURCES ||
  'https://raw.githubusercontent.com/ghostery/adblocker/master/packages/adblocker/assets/ublock-origin/resources.json';
const LISTS = process.env.CLAUDE_TEST_ADBLOCK_LISTS ? process.env.CLAUDE_TEST_ADBLOCK_LISTS.split(',') : adsAndTrackingLists;
const MAX_AGE = 24 * 3600e3;

let blocker = null, building = null, log = () => {}, fetchFn = null, cacheFile = '';
const sessions = new Set();      // Sitzungen, in denen geblockt werden soll
const active = new Set();        // Sitzungen, in denen der aktuelle Blocker aktiv ist
let blockedCount = 0, listsAt = 0;

async function fetchText(url) {
  const r = await fetchFn(url, { cache: 'no-store' });
  if (!r.ok) throw new Error(`${r.status} bei ${url.replace(/^.*\//, '')}`);
  return r.text();
}

async function buildFresh() {
  const lists = await Promise.all(LISTS.map(fetchText));
  const engine = ElectronBlocker.parse(lists.join('\n'), { enableCompression: true, loadNetworkFilters: true, loadCosmeticFilters: true });
  try {
    const res = await fetchText(RESOURCES_URL);
    engine.updateResources(res, '' + res.length);   // uBO-Skriptlets (z. B. gegen YouTube-Werbung)
  } catch (e) { log('Werbeblocker: Skriptlets nicht geladen (' + e.message + ')'); }
  try { fs.writeFileSync(cacheFile + '.tmp', engine.serialize()); fs.renameSync(cacheFile + '.tmp', cacheFile); } catch (e) { log('Werbeblocker: Zwischenspeicher nicht geschrieben: ' + e.message); }
  listsAt = Date.now();
  log(`Werbeblocker: ${LISTS.length} Filterlisten frisch geladen`);
  return engine;
}

function loadCached() {
  try {
    const st = fs.statSync(cacheFile);
    const engine = ElectronBlocker.deserialize(new Uint8Array(fs.readFileSync(cacheFile)));
    listsAt = st.mtimeMs;
    return { engine, age: Date.now() - st.mtimeMs };
  } catch { return null; }
}

function attach(engine) {
  const old = blocker;
  for (const s of [...active]) off(old, s);
  blocker = engine;
  blocker.on('request-blocked', () => { blockedCount++; });
  for (const s of sessions) on(s);
}

// Startet den Blocker (aus dem Zwischenspeicher sofort, frische Listen im Hintergrund)
async function init(opts) {
  ({ log, fetch: fetchFn } = opts);
  cacheFile = path.join(opts.dir, 'adblock-engine.bin');
  const cached = loadCached();
  if (cached) { attach(cached.engine); log('Werbeblocker: aus Zwischenspeicher geladen'); }
  if (!cached || cached.age > MAX_AGE) await refresh();
  setInterval(() => { if (Date.now() - listsAt > MAX_AGE) refresh(); }, 3600e3).unref?.();
}

function refresh() {
  if (building) return building;
  building = buildFresh()
    .then(attach)
    .catch(e => log('Werbeblocker: Listen nicht geladen (' + e.message + ')' + (blocker ? ', nutze den letzten Stand' : '')))
    .finally(() => { building = null; });
  return building;
}

function enable(sess) {
  sessions.add(sess);
  if (blocker && !active.has(sess)) on(sess);
}
function disable(sess) {
  sessions.delete(sess);
  if (blocker && active.has(sess)) off(blocker, sess);
}

const stats = () => ({ ready: !!blocker, blocked: blockedCount, listsAt });

module.exports = { init, enable, disable, refresh, stats };
