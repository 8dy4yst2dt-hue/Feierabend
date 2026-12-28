const {
  app, BaseWindow, WebContentsView, shell, Menu, session, Tray, Notification, nativeImage, ipcMain, net
} = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const monitor = require('./monitor');
const { parseStreamInput, RESERVED, CHANNEL_RE } = require('./streaminput');
const adblock = require('./adblock');
const runtime = require('./runtime');

// Die App heißt jetzt "Feierabend"; Daten (Logins, Einstellungen) bleiben im bisherigen Ordner
app.setPath('userData', path.join(app.getPath('appData'), 'Claude'));

// GPU-Beschleunigung aus: vermeidet Hänger/Freezes mit manchen Grafiktreibern
// (v. a. NVIDIA). Mit CLAUDE_GPU=1 starten, um sie wieder einzuschalten.
if (!process.env.CLAUDE_GPU) app.disableHardwareAcceleration();

// Jede Seite (auch Popups) läuft in der Chromium-Sandbox, ohne Ausnahme
app.enableSandbox();

const START_URL = process.env.CLAUDE_TEST_URL || 'https://claude.ai/';
const WA_URL = process.env.CLAUDE_TEST_WA_URL || 'https://web.whatsapp.com/';
const TWITCH_URL = process.env.CLAUDE_TEST_TWITCH_URL || 'https://www.twitch.tv/directory';
const YT_URL = process.env.CLAUDE_TEST_YT_URL || 'https://www.youtube.com/';
const DC_URL = process.env.CLAUDE_TEST_DC_URL || 'https://discord.com/app';
const ICON_PATH = path.join(__dirname, 'build', 'icon.png');
const APP_ID = 'claude-fenster';
const TAB_H = 42;   // eigene Titelleiste: Neu laden, Tabs, Auslastung, Fensterknöpfe

// ---------- Erlaubte Hosts ----------
// Claude: gehört zur App selbst und wird im Tab geladen
const APP_HOSTS = [
  'claude.ai', 'anthropic.com', 'claude.com',
  'stripe.com', 'js.stripe.com', 'hcaptcha.com', 'challenges.cloudflare.com'
];
// Login-Anbieter: dürfen als EIN kleines Popup aufgehen
const AUTH_HOSTS = [
  'accounts.google.com', 'login.microsoftonline.com',
  'apple.com', 'cdn-apple.com', 'icloud.com' // Apple-Login (appleid.apple.com, idmsa.apple.com, ...)
];
// WhatsApp: nur die Web-App selbst bleibt im Tab, alle anderen Links gehen in den Browser
const WA_HOSTS = ['web.whatsapp.com'];
// Twitch: Kanalsuche und Chat (eine gemeinsame Anmeldung)
const TWITCH_HOSTS = ['twitch.tv'];
// Anmeldedienste, die Twitch beim Login nutzt
const TWITCH_LOGIN_HOSTS = [...TWITCH_HOSTS, ...AUTH_HOSTS, 'google.com', 'gstatic.com', 'amazon.com', 'amazon.de', 'amazon.co.uk'];
// YouTube mit Google-Anmeldung
const YT_HOSTS = ['youtube.com', 'youtu.be', 'accounts.google.com', 'consent.google.com'];
// Discord (Einladungslinks discord.gg leiten auf discord.com weiter)
const DC_HOSTS = ['discord.com', 'discordapp.com', 'discord.gg'];
if (process.env.CLAUDE_TEST_AUTH_HOST) AUTH_HOSTS.push(process.env.CLAUDE_TEST_AUTH_HOST);
if (process.env.CLAUDE_TEST_APP_HOST) APP_HOSTS.push(process.env.CLAUDE_TEST_APP_HOST);
if (process.env.CLAUDE_TEST_WA_HOST) WA_HOSTS.push(process.env.CLAUDE_TEST_WA_HOST);
for (const [k, list] of [['TWITCH', TWITCH_LOGIN_HOSTS], ['YT', YT_HOSTS], ['DC', DC_HOSTS]])
  if (process.env['CLAUDE_TEST_' + k + '_HOST']) list.push(process.env['CLAUDE_TEST_' + k + '_HOST']);

const hostMatch = (h, list) => list.some(d => h === d || h.endsWith('.' + d));
function hostOf(url) { try { return new URL(url).hostname; } catch { return ''; } }
const isApp = url => hostMatch(hostOf(url), APP_HOSTS);
const isAuth = url => hostMatch(hostOf(url), AUTH_HOSTS);
const isWa = url => hostMatch(hostOf(url), WA_HOSTS);

// ---------- Logdatei (ohne Query-Parameter, damit keine Login-Codes drinstehen) ----------
const logFile = path.join(app.getPath('userData'), 'app.log');
try { if (fs.statSync(logFile).size > 1e6) fs.renameSync(logFile, logFile + '.old'); } catch {}
function safeUrl(u) {
  try {
    const x = new URL(u);
    if (x.protocol === 'data:' || x.protocol === 'blob:' || x.protocol === 'about:') return x.protocol;
    return x.origin + x.pathname;
  } catch { return String(u).slice(0, 40); }
}
function log(msg) {
  try { fs.appendFileSync(logFile, new Date().toISOString() + ' ' + msg + '\n'); } catch {}
}

runtime.setLogger(log);

// ---------- Einstellungen ----------
const settingsFile = path.join(app.getPath('userData'), 'settings.json');
const settings = Object.assign(
  { stats: true, keepRunning: false, autostart: false, waAutoload: false,
    quality: 'best', lowLatency: false, autoChat: true, chatMode: 'light', playerMode: 'auto', recent: [], favs: [],
    updateAuto: true, updateSnoozeUntil: 0, updateLastNotified: 0, twitchClickToMpv: true, adblockYoutube: true, adblockTwitch: true, ytFirefox: true, autoPip: false },
  (() => { try { return JSON.parse(fs.readFileSync(settingsFile, 'utf8')); } catch { return {}; } })()
);
function saveSettings() { try { fs.writeFileSync(settingsFile, JSON.stringify(settings)); } catch {} }

// ---------- Externe Links: nur http(s)/mailto, mit Bremse gegen Schleifen ----------
const openLog = [];
function openExternalSafe(url) {
  let u;
  try { u = new URL(url); } catch { log('blockiert (ungültige URL)'); return; }
  if (!['https:', 'http:', 'mailto:'].includes(u.protocol)) { log('blockiert Schema ' + u.protocol); return; }
  const now = Date.now();
  while (openLog.length && now - openLog[0].t > 10000) openLog.shift();
  if (openLog.some(o => o.url === url)) { log('doppelt, ignoriert: ' + safeUrl(url)); return; }
  if (openLog.length >= 4) { log('Limit erreicht, ignoriert: ' + safeUrl(url)); return; }
  openLog.push({ t: now, url });
  log('extern öffnen: ' + safeUrl(url));
  if (!process.env.CLAUDE_TEST_NO_OPEN) shell.openExternal(url);
}

// Fenstergröße/Position merken
const stateFile = path.join(app.getPath('userData'), 'window-state.json');
function loadState() {
  try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); }
  catch { return { width: 1200, height: 850 }; }
}
function saveState(w) {
  try {
    const b = w.getNormalBounds();
    fs.writeFileSync(stateFile, JSON.stringify({ ...b, maximized: w.isMaximized() }));
  } catch {}
}

// Genau der User-Agent eines normalen Chrome unter Linux (Chrome sendet nur die Hauptversion).
// Ohne App-Namen und "Electron" darin, sonst lehnen Apple, Google, WhatsApp & Co. den Login ab.
const CHROME_UA = `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome.split('.')[0]}.0.0.0 Safari/537.36`;
app.userAgentFallback = CHROME_UA;   // gilt für alle Sitzungen, Popups und Hintergrund-Abrufe
function cleanUA() { return CHROME_UA; }

// Google blockt die Anmeldung in eingebetteten Browsern ("Browser nicht sicher"), erkennt das aber
// an Chrome-typischen Merkmalen. Darum meldet sich die App NUR auf der Google-Anmeldeseite als Firefox
// (so machen es auch Ferdium/Rambox). Die Firefox-Version wird aus dem 4-Wochen-Takt geschätzt,
// damit sie mit der Zeit nicht veraltet.
const FF_VER = 134 + Math.floor((Date.now() - Date.UTC(2025, 0, 7)) / (28 * 864e5)) - 1;
const FIREFOX_UA = `Mozilla/5.0 (X11; Linux x86_64; rv:${FF_VER}.0) Gecko/20100101 Firefox/${FF_VER}.0`;
const GOOGLE_LOGIN_HOSTS = ['accounts.google.com', 'accounts.youtube.com'];
if (process.env.CLAUDE_TEST_GOOGLE_HOST) { GOOGLE_LOGIN_HOSTS.push(process.env.CLAUDE_TEST_GOOGLE_HOST); YT_HOSTS.push(process.env.CLAUDE_TEST_GOOGLE_HOST); }
const isGoogleLogin = url => GOOGLE_LOGIN_HOSTS.includes(hostOf(url));
const googleSessions = new Map();   // Sitzung -> everywhere
// everywhere=true: die ganze Sitzung ist "Firefox" (YouTube-Tab). Sonst nur die Anmeldeseiten (Claude).
function setupGoogleLogin(sess, everywhere = false) {
  if (googleSessions.get(sess) === everywhere) return;
  const first = !googleSessions.has(sess);
  googleSessions.set(sess, everywhere);
  // HTTP-Seite: Firefox-Kennung, keine Chrome-Client-Hints (die sendet Firefox nicht)
  const urls = everywhere ? ['<all_urls>'] : GOOGLE_LOGIN_HOSTS.map(h => `*://${h}/*`);
  sess.webRequest.onBeforeSendHeaders({ urls }, (d, cb) => {
    const headers = { ...d.requestHeaders, 'User-Agent': FIREFOX_UA };
    for (const k of Object.keys(headers)) if (/^sec-ch-ua/i.test(k)) delete headers[k];
    cb({ requestHeaders: headers });
  });
  // JavaScript-Seite: Chrome-Merkmale entfernen, die es in Firefox nicht gibt (siehe google-login-preload.js)
  if (first) sess.registerPreloadScript({ type: 'frame', filePath: path.join(__dirname, 'google-login-preload.js') });
}
// Claude-Popups: beim Betreten der Google-Anmeldung einmal als Firefox neu laden, danach zurück zu Chrome
function watchGoogleLogin(wc) {
  wc.on('did-navigate', (_e, url) => {
    const ff = wc.getUserAgent() === FIREFOX_UA;
    if (isGoogleLogin(url) && !ff) { wc.setUserAgent(FIREFOX_UA); log('Google-Anmeldung: als Firefox ' + FF_VER); wc.reload(); }
    else if (!isGoogleLogin(url) && ff) wc.setUserAgent(CHROME_UA);
  });
}
// Einmalig: Reste der blockierten Google-Anmeldeversuche im YouTube-Tab löschen (Google merkt sich die Sperre)
async function resetYoutubeOnce() {
  if (settings.ytGoogleReset >= 1) return;
  try {
    await session.fromPartition('persist:youtube').clearStorageData();
    settings.ytGoogleReset = 1; saveSettings();
    log('YouTube-Sitzung einmalig zurückgesetzt (blockierte Google-Anmeldung)');
  } catch (e) { log('YouTube-Zurücksetzen fehlgeschlagen: ' + e.message); }
}

// ---------- Starter im Anwendungsmenü + Autostart ----------
const xdgData = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
const launcherFile = path.join(xdgData, 'applications', APP_ID + '.desktop');
const iconTarget = path.join(xdgData, 'icons', APP_ID + '.png');
const autostartFile = path.join(xdgConfig, 'autostart', APP_ID + '.desktop');

function writeIfChanged(file, content) {
  try {
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === content) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  } catch (e) { log('Schreiben fehlgeschlagen: ' + file + ' (' + e.message + ')'); }
}
function appImagePath() {
  const p = process.env.APPIMAGE;
  if (!p) return null;
  if (/["`$\\\n]/.test(p)) { log('AppImage-Pfad enthält Sonderzeichen, Starter übersprungen'); return null; }
  return p;
}
function ensureLauncher() {
  const exe = appImagePath();
  if (!exe) return;
  try {
    const icon = fs.readFileSync(ICON_PATH);
    fs.mkdirSync(path.dirname(iconTarget), { recursive: true });
    if (!fs.existsSync(iconTarget) || !fs.readFileSync(iconTarget).equals(icon)) fs.writeFileSync(iconTarget, icon);
  } catch (e) { log('Icon kopieren fehlgeschlagen: ' + e.message); }
  writeIfChanged(launcherFile,
`[Desktop Entry]
Type=Application
Name=Feierabend
Comment=Claude, WhatsApp und Streams in einem Fenster
Exec="${exe}"
Icon=${iconTarget}
Terminal=false
Categories=Utility;Network;
StartupWMClass=Feierabend
`);
}
function writeAutostart() {
  const exe = appImagePath();
  try {
    if (settings.autostart && exe) {
      writeIfChanged(autostartFile,
`[Desktop Entry]
Type=Application
Name=Feierabend
Exec="${exe}"${settings.keepRunning ? ' --hidden' : ''}
Icon=${iconTarget}
Terminal=false
X-GNOME-Autostart-enabled=true
`);
    } else if (fs.existsSync(autostartFile)) {
      fs.unlinkSync(autostartFile);
    }
  } catch (e) { log('Autostart fehlgeschlagen: ' + e.message); }
}

// ---------- Tabs ----------
// Ein Tab in der Leiste (GROUPS) besteht aus einer oder mehreren Ansichten (Panes).
// Twitch = Kanalsuche (links) + Stream-Steuerung (rechts oben) + Chat (rechts unten).
const GROUPS = [
  { id: 'claude',   label: 'Claude',   panes: ['claude'],                       closable: true },
  { id: 'whatsapp', label: 'WhatsApp', panes: ['whatsapp'],                     closable: true },
  { id: 'twitch',   label: 'Twitch',   panes: ['twitchweb', 'stream'],          closable: true },
  { id: 'chat',     label: 'Twitch-Chat', panes: ['chat'],                     closable: true },
  { id: 'youtube',  label: 'YouTube',  panes: ['youtube'],                      closable: true },
  { id: 'discord',  label: 'Discord',  panes: ['discord'],                      closable: true },
  { id: 'update',   label: 'Update',   panes: ['update'],                       closable: true }
];
const TAB_ORDER = GROUPS.map(g => g.id);
const groupOf = id => GROUPS.find(g => g.id === id);
const mkPane = (id, o) => ({ id, view: null, title: o.label, note: '', badge: 0, mem: 0, loadLog: [], ...o });
const tabs = {
  claude:    mkPane('claude',    { group: 'claude',   label: 'Claude',   kind: 'web', url: START_URL, partition: null, popupHosts: AUTH_HOSTS }),
  whatsapp:  mkPane('whatsapp',  { group: 'whatsapp', label: 'WhatsApp', kind: 'web', url: WA_URL, partition: 'persist:whatsapp', hosts: WA_HOSTS }),
  twitchweb: mkPane('twitchweb', { group: 'twitch',   label: 'Twitch',   kind: 'web', url: TWITCH_URL, partition: 'persist:twitch', hosts: TWITCH_LOGIN_HOSTS }),
  stream:    mkPane('stream',    { group: 'twitch',   label: 'Stream',   kind: 'stream' }),
  chat:      mkPane('chat',      { group: 'chat',     label: 'Twitch-Chat',     kind: 'chat', channel: '' }),
  youtube:   mkPane('youtube',   { group: 'youtube',  label: 'YouTube',  kind: 'web', url: YT_URL, partition: 'persist:youtube', hosts: YT_HOSTS }),
  discord:   mkPane('discord',   { group: 'discord',  label: 'Discord',  kind: 'web', url: DC_URL, partition: 'persist:discord', hosts: DC_HOSTS }),
  update:    mkPane('update',    { group: 'update',   label: 'Update',   kind: 'update' })
};
const PANES = Object.keys(tabs);
const groupPanes = g => g.panes.map(id => tabs[id]);
let activeId = 'claude';
const focusedPane = {};   // Gruppe -> zuletzt angeklickte Ansicht (für Strg+R, Zoom, ...)
let win = null, tabbarView = null, tray = null, quitting = false, popup = null;
let statsText = '', lastSample = null;

const paneVisible = p => p.group === activeId;
const activeTab = () => { const g = groupOf(activeId); const f = tabs[focusedPane[g.id]]; return f && f.view ? f : tabs[g.panes[0]]; };
const activeWc = () => { const t = activeTab(); return t && t.view && !t.view.webContents.isDestroyed() ? t.view.webContents : null; };
function trackFocus(tab, wc) { wc.on('focus', () => { focusedPane[tab.group] = tab.id; updateTitle(); }); }

function loadIn(tab, url) {
  const now = Date.now();
  while (tab.loadLog.length && now - tab.loadLog[0] > 5000) tab.loadLog.shift();
  if (tab.loadLog.length >= 3) { log(`[${tab.id}] Navigation-Limit, ignoriert: ` + safeUrl(url)); return; }
  tab.loadLog.push(now);
  log(`[${tab.id}] im Tab laden: ` + safeUrl(url));
  tab.view && tab.view.webContents.loadURL(url);
}

const allowedInTab = (tab, url) => tab.id === 'claude' ? (isApp(url) || isAuth(url)) : hostMatch(hostOf(url), tab.hosts || []);

function guardNav(tab) {
  return (e, url) => {
    if (tab.id === 'twitchweb' && twitchIntercept(url)) { e.preventDefault(); return; }
    if (allowedInTab(tab, url)) return;
    e.preventDefault();
    log(`[${tab.id}] Navigation nach außen abgefangen: ` + safeUrl(url));
    openExternalSafe(url);
  };
}

function updateTitle() {
  if (!win || win.isDestroyed()) return;
  const t = activeTab().title || 'Claude';   // nur noch für Taskleiste/Alt+Tab, die Auslastung steht in der eigenen Leiste
  if (win.getTitle() !== t) win.setTitle(t);
  sendStats();
}
let appMb = 0;
function sendStats() {
  if (!tabbarView || tabbarView.webContents.isDestroyed() || !win || win.isDestroyed()) return;
  let text = '', full = '';
  if (settings.stats && lastSample) {
    const m = lastSample.mem;
    const parts = [`${monitor.gb(m.avail)} von ${monitor.gb(m.total)} GB frei`];   // CPU/GPU im Tooltip
    if (m.swapUsed > 256 * 1048576) parts.push(`Swap ${monitor.gb(m.swapUsed)} GB`);
    if (appMb) parts.unshift(`App ${appMb} MB`);
    text = (m.avail < 0.8 * monitor.GB ? '⚠ ' : '') + parts.join(' · ');
    full = (appMb ? `Feierabend belegt ${appMb} MB · ` : '') + statsText;
  }
  tabbarView.webContents.send('stats', { text, full, maximized: win.isMaximized() || win.isFullScreen() });
}

function sendTabState() {
  if (!tabbarView || tabbarView.webContents.isDestroyed()) return;
  tabbarView.webContents.send('state', {
    active: activeId,
    tabs: GROUPS.map(g => {
      const ps = groupPanes(g);
      return {
        id: g.id, label: g.label, closable: g.closable,
        badge: ps.reduce((a, p) => a + (p.badge || 0), 0),
        mem: ps.reduce((a, p) => a + (p.view ? p.mem : 0), 0),
        loaded: ps.some(p => p.view),
        pip: PIP_TABS.includes(g.id) && ps.some(p => p.view),
        note: ps.map(p => p.note).find(Boolean) || ''
      };
    })
  });
}

function layout() {
  if (!win || win.isDestroyed()) return;
  const { width, height } = win.getContentBounds();
  if (tabbarView) tabbarView.setBounds({ x: 0, y: 0, width, height: TAB_H });
  const H = Math.max(0, height - TAB_H), y = TAB_H;
  for (const id of PANES) {
    const v = tabs[id].view;
    if (v && tabs[id].group !== 'twitch') v.setBounds({ x: 0, y, width, height: H });
  }
  // Twitch: links Kanalsuche, rechts die Stream-Steuerung (der Chat hat einen eigenen Tab)
  const RW = Math.min(440, Math.max(320, Math.round(width * 0.28)));
  const LW = Math.max(0, width - RW);
  const b = { twitchweb: { x: 0, y, width: LW, height: H }, stream: { x: LW, y, width: RW, height: H } };
  for (const id of ['twitchweb', 'stream']) if (tabs[id].view) tabs[id].view.setBounds(b[id]);
}

function showWindow() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
}
function toggleWindow() {
  if (!win || win.isDestroyed()) return;
  if (win.isVisible() && win.isFocused()) win.hide(); else showWindow();
}
function quitApp() { quitting = true; app.quit(); }
function goHome() { const t = activeTab(), wc = activeWc(); if (wc && t.url) wc.loadURL(t.url); }

// Tastenkürzel: gezielt per before-input-event, damit sie in jeder Ansicht gehen
let zoomDelta = (d) => { const wc = activeWc(); if (wc) wc.setZoomLevel(d === 0 ? 0 : wc.getZoomLevel() + d); };
function handleShortcut(e, input) {
  if (input.type !== 'keyDown') return;
  const ctrl = input.control || input.meta, k = String(input.key).toLowerCase();
  let used = true;
  if (ctrl && !input.shift && k === 'r') { const wc = activeWc(); wc && wc.reload(); }
  else if (ctrl && /^[1-9]$/.test(k) && TAB_ORDER[Number(k) - 1]) selectTab(TAB_ORDER[Number(k) - 1]);
  else if (ctrl && k === 'tab') {
    const i = TAB_ORDER.indexOf(activeId), n = TAB_ORDER.length;
    selectTab(TAB_ORDER[(i + (input.shift ? n - 1 : 1)) % n]);
  }
  else if (ctrl && input.shift && k === 'm') setSetting('stats', !settings.stats);
  else if (ctrl && input.shift && k === 'p') pip(activeWc());
  else if (ctrl && input.shift && k === 'w') toggleChatMode();
  else if (ctrl && k === '0') zoomDelta(0);
  else if (ctrl && (k === '+' || k === '=')) zoomDelta(0.5);
  else if (ctrl && k === '-') zoomDelta(-0.5);
  else if (ctrl && k === 'q') quitApp();
  else if (ctrl && k === 'home') goHome();
  else if (k === 'f11') win && win.setFullScreen(!win.isFullScreen());
  else if (input.alt && k === 'arrowleft') { const wc = activeWc(); wc && wc.navigationHistory.canGoBack() && wc.navigationHistory.goBack(); }
  else if (input.alt && k === 'arrowright') { const wc = activeWc(); wc && wc.navigationHistory.canGoForward() && wc.navigationHistory.goForward(); }
  else used = false;
  if (used) e.preventDefault();
}

// ---------- Berechtigungen ----------
// Ohne eigene Regel erlaubt Electron jeder Seite alles (Kamera, Mikrofon, Standort, ...).
// Darum pro Sitzung: nur die nötigen Rechte und nur für die eigenen Seiten per https.
const httpsIn = list => url => { try { const u = new URL(url); return u.protocol === 'https:' && hostMatch(u.hostname, list); } catch { return false; } };
function restrictPermissions(sess, allowed, originOk) {
  sess.setPermissionRequestHandler((wc, perm, cb, details) => {
    const url = (details && details.requestingUrl) || (wc && !wc.isDestroyed() ? wc.getURL() : '');
    const ok = allowed.includes(perm) && originOk(url);
    if (!ok) log(`Berechtigung abgelehnt: ${perm} für ${safeUrl(url)}`);
    cb(ok);
  });
  sess.setPermissionCheckHandler((_wc, perm, origin) => allowed.includes(perm) && originOk(origin));
  sess.setDevicePermissionHandler(() => false);   // kein USB/HID/Seriell
}
function setupPermissions() {
  // Claude (Standard-Sitzung, auch die lokalen Seiten Stream/Chat): Mikrofon für Sprachmodus, Zwischenablage, Hinweise
  restrictPermissions(session.defaultSession,
    ['notifications', 'media', 'clipboard-sanitized-write', 'clipboard-read', 'fullscreen'], httpsIn(APP_HOSTS));
  restrictPermissions(session.fromPartition('persist:whatsapp'),
    ['notifications', 'media', 'clipboard-sanitized-write', 'clipboard-read', 'fullscreen', 'mediaKeySystem'], httpsIn(WA_HOSTS));
  restrictPermissions(session.fromPartition('persist:twitch'),
    ['clipboard-sanitized-write', 'fullscreen'], httpsIn(TWITCH_HOSTS));
  restrictPermissions(session.fromPartition('persist:youtube'),
    ['clipboard-sanitized-write', 'fullscreen', 'mediaKeySystem'], httpsIn(YT_HOSTS));
  // Discord: Mikrofon/Kamera für Sprach- und Videoanrufe
  restrictPermissions(session.fromPartition('persist:discord'),
    ['notifications', 'media', 'clipboard-sanitized-write', 'clipboard-read', 'fullscreen'], httpsIn(DC_HOSTS));
}

// ---------- Werbeblocker (YouTube, Twitch) ----------
// Je Seite einzeln schaltbar: Partition, Einstellung, Tab zum Neuladen
const ADBLOCK_SITES = [
  { part: 'persist:youtube', key: 'adblockYoutube', tab: 'youtube', label: 'YouTube' },
  { part: 'persist:twitch',  key: 'adblockTwitch',  tab: 'twitchweb', label: 'Twitch' }
];
// Eigener YouTube-Blocker (yt-adblock-preload.js): läuft vor den Seitenskripten, anders als die Engine-Skriptlets
let ytPreloadId = null;
function applyYoutubePreload(sess, on) {
  try {
    if (on && !ytPreloadId) ytPreloadId = sess.registerPreloadScript({ type: 'frame', filePath: path.join(__dirname, 'yt-adblock-preload.js') });
    else if (!on && ytPreloadId) { sess.unregisterPreloadScript(ytPreloadId); ytPreloadId = null; }
  } catch (e) { log('YouTube-Werbeblocker (Preload): ' + e.message); }
}
function applyAdblock(reloadKey = null) {
  for (const site of ADBLOCK_SITES) {
    const sess = session.fromPartition(site.part);
    const on = settings[site.key] !== false;
    if (on) adblock.enable(sess); else adblock.disable(sess);
    if (site.key === 'adblockYoutube') applyYoutubePreload(sess, on);
    if (site.key === reloadKey) { const v = tabs[site.tab].view; if (v && !v.webContents.isDestroyed()) v.webContents.reload(); }
  }
  log('Werbeblocker: ' + ADBLOCK_SITES.map(x => `${x.label} ${settings[x.key] !== false ? 'an' : 'aus'}`).join(', '));
}

// ---------- Twitch-Kanalsuche ----------
// Ein Klick auf einen Kanal (oder ein Video/Clip) startet ihn werbefrei in mpv und lädt den Chat,
// statt ihn auf der Twitch-Seite abzuspielen. Abschaltbar im Stream-Bereich.
function twitchTarget(url) {
  let u; try { u = new URL(url); } catch { return null; }
  const testSite = process.env.CLAUDE_TEST_TWITCH_SITE;   // nur für Tests: lokale Nachbildung von twitch.tv
  if (u.protocol !== 'https:' && !(testSite && u.origin === testSite)) return null;
  const host = testSite && u.origin === testSite ? 'twitch.tv' : u.hostname.toLowerCase().replace(/^(www\.|m\.)/, '');
  const seg = u.pathname.split('/').filter(Boolean);
  if (host === 'clips.twitch.tv' && seg.length === 1) return u.origin + u.pathname;
  if (host !== 'twitch.tv') return null;
  if (seg.length === 1 && CHANNEL_RE.test(seg[0]) && !RESERVED.has(seg[0].toLowerCase())) return seg[0].toLowerCase();
  if (seg[0] === 'videos' && /^\d+$/.test(seg[1] || '')) return 'https://www.twitch.tv/videos/' + seg[1];
  if (seg.length === 3 && seg[1] === 'clip' && CHANNEL_RE.test(seg[0])) return 'https://www.twitch.tv' + u.pathname;
  return null;
}
let lastIntercept = { target: '', t: 0 };
function twitchIntercept(url) {
  if (settings.twitchClickToMpv === false) return false;
  const target = twitchTarget(url);
  if (!target) return false;
  const now = Date.now();
  if (lastIntercept.target === target && now - lastIntercept.t < 3000) return true;   // schon gestartet
  lastIntercept = { target, t: now };
  log('[twitch] Klick auf ' + (target.startsWith('http') ? safeUrl(target) : target) + ' -> mpv');
  startStream(target);
  return true;
}
function applyTwitchMute() {
  const v = tabs.twitchweb.view;
  // Beim Klick-zu-mpv laufen Vorschauen stumm, damit nichts doppelt tönt
  if (v && !v.webContents.isDestroyed()) v.webContents.setAudioMuted(settings.twitchClickToMpv !== false);
}
function setupTwitchBrowse(wc) {
  wc.setAudioMuted(settings.twitchClickToMpv !== false);
  // Twitch wechselt Seiten ohne Neuladen (Single-Page-App): Kanalwechsel abfangen und zurückspringen
  const back = () => setTimeout(() => {
    try { if (!wc.isDestroyed() && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack(); } catch {}
  }, 50);
  wc.on('did-navigate-in-page', (_e, url, isMain) => { if (isMain && twitchIntercept(url)) back(); });
  wc.on('did-navigate', (_e, url) => { if (twitchIntercept(url)) back(); });
}

function errorPage(wc, desc) {
  wc.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
    `<body style="background:#262624;color:#eee;font-family:sans-serif;display:grid;place-items:center;height:100vh;margin:0">
     <div style="text-align:center"><h2>Seite gerade nicht erreichbar</h2><p>${desc}</p>
     <p>Drück <b>Strg+R</b>, sobald das Internet wieder da ist.</p></div></body>`));
}

// Eigene, lokale Seiten (Stream-Steuerung und Chat): kein Netzwerk-Browsing, keine Navigation
function chatHash(channel) {
  const q = new URLSearchParams();
  if (channel) q.set('channel', channel);
  if (process.env.CLAUDE_TEST_CHAT_WS) { // nur für Tests: lokaler Fake-Server statt Twitch
    q.set('ws', process.env.CLAUDE_TEST_CHAT_WS);
    for (const k of ['t7', 'bttv', 'cdn7', 'cdnb', 'cdnt']) {
      const v = process.env['CLAUDE_TEST_CHAT_' + k.toUpperCase()];
      if (v) q.set(k, v);
    }
  }
  return q.toString();
}

// ---------- Chat zum Schreiben: Twitch-Popout-Chat mit eigenem Login (eigene Session, nur twitch.tv) ----------
const isHttpsHost = (url, list) => { try { const u = new URL(url); return u.protocol === 'https:' && hostMatch(u.hostname, list); } catch { return false; } };
const isTwitchUrl = url => isHttpsHost(url, TWITCH_HOSTS);
const isTwitchLoginUrl = url => isHttpsHost(url, TWITCH_LOGIN_HOSTS);
function twitchChatUrl(ch) {
  return ch ? `https://www.twitch.tv/popout/${encodeURIComponent(ch)}/chat?popout=` : 'https://www.twitch.tv/login';
}
let twitchPopup = null;
function createTwitchChatView(tab) {
  const view = new WebContentsView({ webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, partition: 'persist:twitch' } });
  try { view.setBackgroundColor('#18181b'); } catch {}
  tab.view = view;
  const wc = view.webContents;
  wc.setUserAgent(cleanUA(wc.session));
  win.contentView.addChildView(view);
  view.setVisible(paneVisible(tab));
  layout();
  wc.on('before-input-event', handleShortcut);
  trackFocus(tab, wc);

  let cameFromAuth = false;
  wc.setWindowOpenHandler(({ url }) => {
    if (isTwitchUrl(url) && !(twitchPopup && !twitchPopup.isDestroyed())) {
      // Twitch-eigene Fenster (z. B. Login) als Popup, damit der Chat darunter bestehen bleibt
      log('[chat] Twitch-Popup: ' + safeUrl(url));
    } else if (isTwitchLoginUrl(url)) {
      log('[chat] Login-Popup: ' + safeUrl(url));
    } else { openExternalSafe(url); return { action: 'deny' }; }
    if (twitchPopup && !twitchPopup.isDestroyed()) { log('[chat] weiteres Popup blockiert'); return { action: 'deny' }; }
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        autoHideMenuBar: true, width: 520, height: 740,
        webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, partition: 'persist:twitch' }
      }
    };
  });
  wc.on('did-create-window', child => {
    twitchPopup = child;
    child.webContents.setUserAgent(cleanUA(child.webContents.session));
    child.webContents.setWindowOpenHandler(() => ({ action: 'deny' })); // keine Popups aus Popups
    const g = (e, url) => { if (!isTwitchLoginUrl(url)) { e.preventDefault(); log('[chat] Popup-Navigation blockiert: ' + safeUrl(url)); } };
    child.webContents.on('will-navigate', g);
    child.webContents.on('will-redirect', g);
    child.on('closed', () => {
      twitchPopup = null; log('[chat] Login-Popup geschlossen');
      // Login ist fertig: Chat neu laden, damit das Eingabefeld den Account erkennt
      if (tab.view && !tab.view.webContents.isDestroyed()) setTimeout(() => { try { tab.view.webContents.reload(); } catch {} }, 800);
    });
  });
  const guard = (e, url) => {
    if (isTwitchUrl(url)) return;
    if (isTwitchLoginUrl(url)) { cameFromAuth = true; return; } // Login per Weiterleitung statt Popup
    e.preventDefault(); openExternalSafe(url);
  };
  wc.on('will-navigate', guard);
  wc.on('will-redirect', guard);
  wc.on('did-navigate', (_e, url) => {
    log('[chat] geladen: ' + safeUrl(url));
    // Nach einem Login per Weiterleitung landet Twitch auf der Startseite: zurück zum Chat
    if (cameFromAuth && isTwitchUrl(url) && !/\/(popout|login|signup)/.test(new URL(url).pathname) && tab.channel) {
      cameFromAuth = false;
      setTimeout(() => { try { wc.loadURL(twitchChatUrl(tab.channel)); } catch {} }, 2500);
    }
  });
  wc.on('render-process-gone', (_e, d) => log(`[chat] Renderer beendet: ${d.reason} (exit ${d.exitCode})`));
  tab.note = (tab.channel ? '#' + tab.channel + ' ' : '') + '✎';
  log('[chat] Tab geladen (Schreib-Modus, Twitch-Login)');
  wc.loadURL(twitchChatUrl(tab.channel));
  sendTabState();
  return view;
}
function createLocalView(tab) {
  if (tab.kind === 'chat' && settings.chatMode === 'twitch') return createTwitchChatView(tab);
  const prefs = { contextIsolation: true, sandbox: true, nodeIntegration: false };
  if (tab.kind === 'stream') prefs.preload = path.join(__dirname, 'stream-preload.js');
  if (tab.kind === 'update') prefs.preload = path.join(__dirname, 'update-preload.js');
  const view = new WebContentsView({ webPreferences: prefs });
  try { view.setBackgroundColor(tab.kind === 'chat' ? '#18181b' : '#262624'); } catch {}
  tab.view = view;
  const wc = view.webContents;
  win.contentView.addChildView(view);
  view.setVisible(paneVisible(tab));
  layout();

  wc.on('before-input-event', handleShortcut);
  trackFocus(tab, wc);
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', e => e.preventDefault());
  wc.on('will-redirect', e => e.preventDefault());
  wc.on('render-process-gone', (_e, d) => log(`[${tab.id}] Renderer beendet: ${d.reason} (exit ${d.exitCode})`));
  if (tab.kind === 'chat') {
    // Seitentitel ist "#kanal": als Kurzinfo am Tab anzeigen
    wc.on('page-title-updated', (e, t) => {
      e.preventDefault();
      tab.note = t && t !== 'Chat' ? t : '';
      sendTabState();
    });
    wc.loadFile(path.join(__dirname, 'chat.html'), { hash: chatHash(tab.channel) });
  } else if (tab.kind === 'update') {
    wc.on('did-finish-load', sendUpdateState);
    wc.loadFile(path.join(__dirname, 'update.html'));
  } else {
    wc.on('did-finish-load', sendStreamState);
    wc.loadFile(path.join(__dirname, 'stream.html'));
  }
  log(`[${tab.id}] Tab geladen`);
  sendTabState();
  return view;
}

function createTabView(tab) {
  if (tab.kind !== 'web') return createLocalView(tab);
  const prefs = { contextIsolation: true, sandbox: true, nodeIntegration: false };
  if (tab.partition) prefs.partition = tab.partition;
  const view = new WebContentsView({ webPreferences: prefs });
  try { view.setBackgroundColor('#262624'); } catch {}
  tab.view = view;
  const wc = view.webContents;
  const firefox = tab.id === 'youtube' && settings.ytFirefox !== false;
  wc.setUserAgent(firefox ? FIREFOX_UA : cleanUA(wc.session));
  win.contentView.addChildView(view);
  view.setVisible(paneVisible(tab));
  layout();

  wc.on('before-input-event', handleShortcut);
  trackFocus(tab, wc);
  if (tab.id === 'twitchweb') setupTwitchBrowse(wc);
  if (firefox) setupGoogleLogin(wc.session, true);                         // YouTube: durchgehend Firefox
  else if (tab.id === 'claude' || tab.id === 'youtube') { setupGoogleLogin(wc.session); watchGoogleLogin(wc); }

  // Titel der Seite übernehmen (bei WhatsApp zeigt "(3) WhatsApp" ungelesene Chats)
  wc.on('page-title-updated', (e, t) => {
    e.preventDefault();
    tab.title = t || tab.label;
    const m = /^\((\d+)\)/.exec(tab.title);
    const badge = m ? Number(m[1]) : 0;
    if (badge !== tab.badge) { tab.badge = badge; sendTabState(); }
    if (paneVisible(tab)) updateTitle();
  });

  wc.setWindowOpenHandler(({ url }) => {
    if (tab.popupHosts && hostMatch(hostOf(url), tab.popupHosts)) {
      if (popup && !popup.isDestroyed()) { log('weiteres Popup blockiert: ' + safeUrl(url)); return { action: 'deny' }; }
      log('Login-Popup: ' + safeUrl(url));
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          autoHideMenuBar: true, width: 520, height: 720,
          webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false }
        }
      };
    }
    if (tab.id === 'twitchweb' && twitchIntercept(url)) return { action: 'deny' };
    if (allowedInTab(tab, url)) { loadIn(tab, url); return { action: 'deny' }; }
    openExternalSafe(url);
    return { action: 'deny' };
  });

  wc.on('did-create-window', child => {
    popup = child;
    child.webContents.setUserAgent(cleanUA(child.webContents.session));
    if (tab.id === 'claude') watchGoogleLogin(child.webContents);   // "Mit Google anmelden" bei Claude
    child.webContents.setWindowOpenHandler(() => ({ action: 'deny' })); // keine Popups aus Popups
    child.webContents.on('will-navigate', guardNav(tab));
    child.webContents.on('will-redirect', guardNav(tab));
    child.on('closed', () => { popup = null; log('Login-Popup geschlossen'); });
  });

  wc.on('will-navigate', guardNav(tab));
  wc.on('will-redirect', guardNav(tab));
  wc.on('did-navigate', (_e, url) => log(`[${tab.id}] geladen: ` + safeUrl(url)));

  wc.on('did-fail-load', (_e, code, desc, url, isMain) => {
    log(`[${tab.id}] Laden fehlgeschlagen (${code} ${desc}): ${safeUrl(url)}`);
    if (!isMain || code === -3 || String(url).startsWith('data:')) return;
    errorPage(wc, desc);
  });

  // Abstürze/Hänger protokollieren; Seite höchstens einmal pro Minute neu laden
  let lastReload = 0;
  wc.on('render-process-gone', (_e, d) => {
    log(`[${tab.id}] Renderer beendet: ${d.reason} (exit ${d.exitCode})`);
    if (d.reason !== 'clean-exit' && Date.now() - lastReload > 60000) { lastReload = Date.now(); wc.reload(); }
  });
  wc.on('unresponsive', () => log(`[${tab.id}] reagiert nicht`));
  wc.on('responsive', () => log(`[${tab.id}] reagiert wieder`));

  log(`[${tab.id}] Tab geladen`);
  wc.loadURL(tab.url);
  sendTabState();
  return view;
}

function unloadPane(tab) {
  if (!tab.view) return;
  try {
    win.contentView.removeChildView(tab.view);
    tab.view.webContents.close();
  } catch (e) { log('Entladen fehlgeschlagen: ' + e.message); }
  tab.view = null; tab.badge = 0; tab.mem = 0; tab.title = tab.label;
  if (tab.kind === 'chat') tab.note = '';
  if (tab.kind === 'update') updateTabNote();
}
function unloadTab(id) {
  const g = groupOf(id);
  if (!g || !g.closable) return;
  for (const p of groupPanes(g)) unloadPane(p);   // ein laufender Stream in mpv läuft weiter
  delete focusedPane[id];
  log(`[${id}] Tab entladen`);
  if (activeId === id) {
    // Zum nächsten noch geladenen Tab wechseln; ist keiner mehr offen, zum Update-Tab (lokal, braucht kaum Speicher)
    const i = TAB_ORDER.indexOf(id), n = TAB_ORDER.length;
    let next = 'update';
    for (let k = 1; k < n; k++) { const gid = TAB_ORDER[(i + k) % n]; if (groupPanes(groupOf(gid)).some(p => p.view)) { next = gid; break; } }
    selectTab(next === id ? 'update' : next);
  } else sendTabState();
}

// ---------- Bild-im-Bild (Video als eigenes kleines Fenster, immer im Vordergrund) ----------
// mode: 'toggle' | 'on' | 'off'. Nimmt das größte Video der Seite, das schon Daten hat.
const PIP_JS = mode => `(async () => {
  try {
    if (document.pictureInPictureElement) {
      if (${JSON.stringify(mode)} !== 'on') await document.exitPictureInPicture();
      return 'aus';
    }
    if (${JSON.stringify(mode)} === 'off') return 'aus';
    const vids = [...document.querySelectorAll('video')].filter(v => v.readyState > 0);
    const playing = vids.filter(v => !v.paused);
    if (${JSON.stringify(mode)} === 'on' && !playing.length) return 'kein laufendes Video';
    const v = (playing.length ? playing : vids).sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0];
    if (!v) return 'kein Video';
    v.disablePictureInPicture = false;
    await v.requestPictureInPicture();
    return 'an';
  } catch (e) { return 'Fehler: ' + e.message; }
})()`;
const PIP_TABS = ['youtube', 'discord'];
function pip(wc, mode = 'toggle') {
  if (!wc || wc.isDestroyed()) return Promise.resolve('');
  return wc.executeJavaScript(PIP_JS(mode), true)   // true = wie ein Klick, sonst verweigert Chromium
    .then(r => { if (r && r !== 'aus') log('Bild-im-Bild: ' + r); return r; })
    .catch(e => { log('Bild-im-Bild fehlgeschlagen: ' + e.message); return ''; });
}
function selectTab(id) {
  const g = groupOf(id);
  if (!g || !win || win.isDestroyed()) return;
  // Optional: beim Verlassen von YouTube läuft das Video als Bild-im-Bild weiter, beim Zurückkommen wieder im Tab
  if (settings.autoPip && id !== activeId) {
    if (PIP_TABS.includes(activeId)) pip(activeWc(), 'on');
    if (PIP_TABS.includes(id) && tabs[id].view) pip(tabs[id].view.webContents, 'off');
  }
  activeId = id;
  for (const p of groupPanes(g)) if (!p.view) createTabView(p);
  for (const pid of PANES) { const v = tabs[pid].view; if (v) v.setVisible(paneVisible(tabs[pid])); }
  layout();
  const wc = activeWc(); if (wc) wc.focus();
  updateTitle();
  sendTabState();
  log('Tab: ' + id);
}

function createWindow() {
  const st = loadState();
  const startHidden = process.argv.includes('--hidden') && settings.keepRunning;
  win = new BaseWindow({
    width: st.width, height: st.height, x: st.x, y: st.y,
    minWidth: 420, minHeight: 500,
    title: 'Feierabend',
    icon: ICON_PATH,
    backgroundColor: '#262624',
    autoHideMenuBar: true,
    frame: false,          // Titelleiste zeichnet tabbar.html selbst
    show: false
  });
  if (st.maximized) win.maximize();
  win.setMenuBarVisibility(false);

  tabbarView = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, 'tabbar-preload.js'),
      contextIsolation: true, sandbox: true, nodeIntegration: false
    }
  });
  try { tabbarView.setBackgroundColor('#1f1e1d'); } catch {}
  win.contentView.addChildView(tabbarView);
  const twc = tabbarView.webContents;
  twc.setWindowOpenHandler(() => ({ action: 'deny' }));
  twc.on('will-navigate', e => e.preventDefault());
  twc.on('before-input-event', handleShortcut);
  twc.on('did-finish-load', () => { sendTabState(); sendStats(); });
  twc.loadFile(path.join(__dirname, 'tabbar.html'));

  createTabView(tabs.claude);
  if (settings.waAutoload) createTabView(tabs.whatsapp);
  layout();

  win.on('resize', layout);
  win.on('maximize', () => { layout(); sendStats(); });
  win.on('unmaximize', () => { layout(); sendStats(); });
  win.on('enter-full-screen', layout);
  win.on('leave-full-screen', layout);

  if (!startHidden) {
    tabs.claude.view.webContents.once('dom-ready', () => { if (win && !win.isDestroyed()) { win.show(); layout(); } });
    setTimeout(() => { if (win && !win.isDestroyed() && !win.isVisible()) { win.show(); layout(); } }, 8000); // Sicherheitsnetz
  } else {
    log('Start im Hintergrund (--hidden)');
  }

  win.on('close', e => {
    saveState(win);
    // Optional: im Hintergrund weiterlaufen (nur sinnvoll, wenn das Tray-Icon sichtbar ist)
    if (settings.keepRunning && !quitting && tray) { e.preventDefault(); win.hide(); }
  });
  win.on('closed', () => {
    for (const id of PANES) {
      const v = tabs[id].view;
      try { v && v.webContents.close(); } catch {}
      tabs[id].view = null;
    }
    try { tabbarView && tabbarView.webContents.close(); } catch {}
    win = null;
  });
}

// ---------- Stream (streamlink + mpv) ----------
const QUALITIES = ['best', '1080p60', '720p60', '720p', '480p', '360p', '160p', 'audio_only'];
const PLAYER_MODES = ['auto', 'flatpak', 'mpv'];
const BREW_DIRS = ['/home/linuxbrew/.linuxbrew/bin', '/home/linuxbrew/.linuxbrew/sbin'];

function searchDirs() {
  return [...(process.env.PATH || '').split(':').filter(Boolean), ...BREW_DIRS,
    path.join(os.homedir(), '.local', 'bin'), '/usr/local/bin', '/usr/bin', '/bin'];
}
function findExe(name) {
  for (const d of searchDirs()) {
    const p = path.join(d, name);
    try { if (fs.statSync(p).isFile()) { fs.accessSync(p, fs.constants.X_OK); return p; } } catch {}
  }
  return null;
}
function flatpakMpvInstalled() {
  return !!findExe('flatpak') && [
    '/var/lib/flatpak/app/io.mpv.Mpv',
    path.join(os.homedir(), '.local', 'share', 'flatpak', 'app', 'io.mpv.Mpv')
  ].some(p => fs.existsSync(p));
}
// Welcher Player? Hat er die Flatpak-mpv schon eingerichtet (Config mit Shadern), nimmt "auto" die.
function resolvePlayer() {
  const fpOk = flatpakMpvInstalled();
  const fpConf = fs.existsSync(path.join(os.homedir(), '.var', 'app', 'io.mpv.Mpv', 'config', 'mpv', 'mpv.conf'));
  const mpv = findExe('mpv');
  let mode = settings.playerMode;
  if (mode === 'auto') mode = (fpOk && fpConf) ? 'flatpak' : mpv ? 'mpv' : fpOk ? 'flatpak' : null;
  if (mode === 'flatpak' && fpOk) {
    return { args: ['--player', findExe('flatpak'), '--player-args', 'run io.mpv.Mpv'], label: 'mpv (Flatpak)' };
  }
  if (mode === 'mpv' && mpv) return { args: ['--player', mpv], label: 'mpv (' + mpv + ')' };
  return null;
}

let streamProc = null;
const streamState = { running: false, status: 'Bereit', error: false, lines: [], url: '' };

function sendStreamState() {
  const t = tabs.stream;
  if (!t.view || t.view.webContents.isDestroyed()) return;
  const pl = resolvePlayer();
  t.view.webContents.send('stream-state', {
    running: streamState.running, status: streamState.status, error: streamState.error, lines: streamState.lines,
    settings: { quality: settings.quality, lowLatency: settings.lowLatency, autoChat: settings.autoChat, chatMode: settings.chatMode, playerMode: settings.playerMode,
                twitchClickToMpv: settings.twitchClickToMpv !== false },
    recent: settings.recent,
    favs: settings.favs || [],
    tools: { streamlink: findExe('streamlink'), player: pl ? pl.label : null }
  });
}
function setStreamStatus(status, error = false) {
  streamState.status = status; streamState.error = error;
  sendStreamState();
}
function setChatChannel(ch) {
  const chat = tabs.chat;
  chat.channel = ch;
  if (chat.view && !chat.view.webContents.isDestroyed()) {
    if (settings.chatMode === 'twitch') { chat.view.webContents.loadURL(twitchChatUrl(ch)); chat.note = ch ? '#' + ch + ' ✎' : '✎'; }
    else chat.view.webContents.loadFile(path.join(__dirname, 'chat.html'), { hash: chatHash(ch) });
  } else if (settings.autoChat) {
    createTabView(chat); // lädt im Hintergrund, bleibt unsichtbar bis zum Klick
  }
  if (!chat.view) chat.note = ch ? '#' + ch : '';
  sendTabState();
}

function stopStream() {
  const p = streamProc;
  if (!p) return;
  streamProc = null;
  try { process.kill(-p.pid, 'SIGTERM'); } catch { try { p.kill('SIGTERM'); } catch {} }
  setTimeout(() => { try { process.kill(-p.pid, 'SIGKILL'); } catch {} }, 3000).unref();
  streamState.running = false;
  tabs.stream.note = '';
  setStreamStatus('Gestoppt');
  sendTabState();
  log('Stream gestoppt');
}

function startStream(input) {
  const parsed = parseStreamInput(input);
  if (!parsed) { setStreamStatus('Das sieht nicht nach einem Link oder Kanalnamen aus.', true); return; }
  if (streamProc) stopStream();

  const sl = findExe('streamlink');
  if (!sl) { setStreamStatus('streamlink nicht gefunden. Im Terminal installieren: brew install streamlink', true); return; }
  const pl = resolvePlayer();
  if (!pl) { setStreamStatus('Kein mpv gefunden. Im Terminal: flatpak install flathub io.mpv.Mpv  (oder brew install mpv)', true); return; }

  const args = [];
  if (settings.lowLatency && parsed.channel) args.push('--twitch-low-latency');
  const q = settings.quality;
  args.push(...pl.args, parsed.url, q === 'best' ? 'best' : `${q},best`);
  log('Stream starten: ' + sl + ' ' + args.map(a => (a.startsWith('http') ? safeUrl(a) : a)).join(' '));

  const env = { ...process.env, PATH: [...new Set(searchDirs())].join(':') };
  let proc;
  try { proc = spawn(sl, args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'], env }); }
  catch (e) { setStreamStatus('Start fehlgeschlagen: ' + e.message, true); return; }
  streamProc = proc;
  streamState.running = true;
  streamState.lines = [];
  streamState.url = parsed.url;
  tabs.stream.note = '▶ ' + (parsed.channel || 'läuft');
  setStreamStatus('Starte …');
  sendTabState();

  // zuletzt benutzt
  const label = parsed.channel || parsed.url;
  settings.recent = [label, ...(settings.recent || []).filter(r => r !== label)].slice(0, 30);
  saveSettings();
  if (parsed.channel) setChatChannel(parsed.channel);

  let buf = '';
  const onData = chunk => {
    if (streamProc !== proc) return;
    buf += chunk.toString('utf8');
    const parts = buf.split(/\r?\n/);
    buf = parts.pop().slice(-500);
    for (const l of parts) {
      const line = l.trim().slice(0, 300);
      if (!line) continue;
      streamState.lines.push(line);
      if (/Opening stream/i.test(line)) streamState.status = 'Läuft in mpv';
      else if (/No playable streams|offline/i.test(line)) { streamState.status = 'Kein Stream gefunden. Ist der Kanal live?'; streamState.error = true; }
      else if (/error:/i.test(line) && !streamState.error) { streamState.status = line.replace(/^.*error:\s*/i, ''); streamState.error = true; }
    }
    if (streamState.lines.length > 12) streamState.lines = streamState.lines.slice(-12);
    sendStreamState();
  };
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);
  proc.on('error', e => {
    if (streamProc !== proc) return;
    streamProc = null; streamState.running = false; tabs.stream.note = '';
    setStreamStatus('Start fehlgeschlagen: ' + e.message, true); sendTabState();
  });
  proc.on('exit', (code, sig) => {
    if (streamProc !== proc) return;      // wurde gestoppt oder ersetzt
    streamProc = null; streamState.running = false; tabs.stream.note = '';
    if (code === 0) { streamState.error = false; streamState.status = 'Beendet'; }
    else if (!streamState.error) { streamState.error = true; streamState.status = `Beendet mit Fehler (${code ?? sig})`; }
    sendStreamState(); sendTabState();
    log(`Stream beendet (${code ?? sig})`);
  });
}

const fromStream = e => tabs.stream.view && !tabs.stream.view.webContents.isDestroyed() && e.sender === tabs.stream.view.webContents;
ipcMain.on('stream-ready', e => { if (fromStream(e)) sendStreamState(); });
ipcMain.on('stream-start', (e, input) => { if (fromStream(e) && typeof input === 'string') startStream(input); });
ipcMain.on('stream-stop', e => { if (fromStream(e)) stopStream(); });
ipcMain.on('stream-fav', (e, label, action) => {
  if (!fromStream(e) || typeof label !== 'string') return;
  const favs = settings.favs || [], recent = settings.recent || [];
  if (!favs.includes(label) && !recent.includes(label)) return;   // nur bekannte Einträge
  if (action === 'pin') settings.favs = [...favs.filter(f => f !== label), label];
  else if (action === 'unpin') settings.favs = favs.filter(f => f !== label);
  else if (action === 'remove') { settings.favs = favs.filter(f => f !== label); settings.recent = recent.filter(r => r !== label); }
  else return;
  saveSettings(); sendStreamState();
});
ipcMain.on('stream-open-chat', e => { if (fromStream(e)) selectTab('chat'); });
ipcMain.on('stream-set', (e, key, val) => {
  if (!fromStream(e)) return;
  if (key === 'quality' && QUALITIES.includes(val)) settings.quality = val;
  else if (key === 'playerMode' && PLAYER_MODES.includes(val)) settings.playerMode = val;
  else if ((key === 'lowLatency' || key === 'autoChat') && typeof val === 'boolean') settings[key] = val;
  else if (key === 'twitchClickToMpv' && typeof val === 'boolean') { settings.twitchClickToMpv = val; applyTwitchMute(); }
  else if (key === 'chatMode' && (val === 'light' || val === 'twitch')) { setChatMode(val); return; }
  else return;
  saveSettings();
  sendStreamState();
});

// IPC aus der Tab-Leiste (nur von dort akzeptiert)
ipcMain.on('tab-select', (e, id) => {
  if (!tabbarView || e.sender !== tabbarView.webContents || !groupOf(id)) return;
  selectTab(id);
});
ipcMain.on('settings-menu', (e, x, y) => {
  if (!tabbarView || e.sender !== tabbarView.webContents || !win) return;
  Menu.buildFromTemplate(toggles()).popup({ window: win, x: Math.round(+x) || 0, y: Math.round(+y) || 0 });
});
// Fensterknöpfe der eigenen Titelleiste
ipcMain.on('win-ctl', (e, what) => {
  if (!tabbarView || e.sender !== tabbarView.webContents || !win || win.isDestroyed()) return;
  if (what === 'min') win.minimize();
  else if (what === 'max') { if (win.isFullScreen()) win.setFullScreen(false); else if (win.isMaximized()) win.unmaximize(); else win.maximize(); }
  else if (what === 'close') win.close();          // beachtet "Im Hintergrund weiterlaufen"
  else if (what === 'reload') { const wc = activeWc(); wc && wc.reload(); }
  else if (what === 'pip') pip(activeWc());
});
ipcMain.on('tab-pip', (e, id) => {
  if (!tabbarView || e.sender !== tabbarView.webContents || !PIP_TABS.includes(id) || !tabs[id].view) return;
  pip(tabs[id].view.webContents);
});
ipcMain.on('tab-unload', (e, id) => {
  if (!tabbarView || e.sender !== tabbarView.webContents || !groupOf(id)) return;
  unloadTab(id);
});

// ---------- Update-Prüfung (Electron/Chromium) ----------
// Fragt bei npm nach den aktuellen Electron-Versionen. Electron pflegt nur die drei neuesten
// Hauptversionen; Sicherheits-Fixes kommen als neue Patch-Version derselben Reihe.
const UPDATE_URL = process.env.CLAUDE_TEST_UPDATE_URL || 'https://registry.npmjs.org/-/package/electron/dist-tags';
const UPDATE_EVERY = 12 * 3600e3, NOTIFY_EVERY = 24 * 3600e3, DAY = 24 * 3600e3;
const VER_RE = /^\d+\.\d+\.\d+$/;
const verParts = v => v.split('.').map(Number);
const verGt = (a, b) => { const x = verParts(a), y = verParts(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return false; };
const updateState = { checking: false, status: 'unknown', latest: null, lineLatest: null, lastCheck: 0, error: '' };
let updateNotification = null;

const needsUpdate = () => updateState.status === 'patch' || updateState.status === 'unsupported';
function updateTabNote() {
  const t = tabs.update;
  t.note = needsUpdate() ? '⚠' : '';
  sendTabState();
}
// Auf welche Version aktualisieren? Sicherheitsupdate der eigenen Reihe, sonst die neueste.
function targetVersion() {
  const s = updateState, cur = process.versions.electron;
  const t = s.status === 'patch' ? s.lineLatest : (s.status === 'unsupported' || s.status === 'major') ? s.latest : null;
  return t && runtime.verGt(t, cur) ? t : null;
}
const installState = { busy: false, text: '', pct: 0, error: '', done: '' };
function updateTexts() {
  const cur = process.versions.electron, maj = verParts(cur)[0], s = updateState;
  switch (s.status) {
    case 'ok': return ['Aktuell', `Electron ${cur} ist die neueste Version. Keine bekannten offenen Sicherheitslücken.`];
    case 'major': return ['Aktuell (Sicherheitsupdates laufen noch)',
      `Deine Reihe ${maj}.x bekommt noch Sicherheitsupdates. Neuere Hauptversion: ${s.latest}. Aktualisieren lohnt sich, ist aber nicht dringend.`];
    case 'patch': return ['Sicherheitsupdate verfügbar',
      `Für deine Reihe ${maj}.x gibt es ${s.lineLatest} (du hast ${cur}). Solche Updates schließen meist Chromium-Sicherheitslücken. Bitte aktualisieren.`];
    case 'unsupported': return ['Veraltet: keine Sicherheitsupdates mehr',
      `Electron ${maj} wird nicht mehr gepflegt (aktuell: ${s.latest}). Bekannte Lücken bleiben offen. Bitte bald aktualisieren.`];
    case 'error': return ['Prüfung fehlgeschlagen', s.error];
    default: return ['Noch nicht geprüft', ''];
  }
}
function sendUpdateState() {
  const t = tabs.update;
  if (!t.view || t.view.webContents.isDestroyed()) return;
  const [title, detail] = updateTexts();
  t.view.webContents.send('update-state', {
    checking: updateState.checking, status: updateState.status, title, detail,
    latest: updateState.latest, lineLatest: updateState.lineLatest, lastCheck: updateState.lastCheck,
    current: { electron: process.versions.electron, chrome: process.versions.chrome, major: verParts(process.versions.electron)[0] },
    appVersion: app.getVersion(), auto: settings.updateAuto, snoozeUntil: settings.updateSnoozeUntil,
    target: targetVersion(), install: installState, runtime: runtime.info()
  });
}
function maybeNotifyUpdate() {
  if (!settings.updateAuto || !needsUpdate()) return;
  const now = Date.now();
  if (now < (settings.updateSnoozeUntil || 0) || now - (settings.updateLastNotified || 0) < NOTIFY_EVERY) return;
  settings.updateLastNotified = now; saveSettings();
  const [title, detail] = updateTexts();
  try {
    updateNotification = new Notification({ title: 'Feierabend: ' + title, body: detail + ' Klicken zum Aktualisieren.', icon: ICON_PATH });
    updateNotification.on('click', () => { showWindow(); selectTab('update'); });
    updateNotification.show();
    log('Update-Erinnerung gezeigt: ' + updateState.status);
  } catch (e) { log('Update-Erinnerung fehlgeschlagen: ' + e.message); }
}
async function checkForUpdates(manual = false) {
  if (updateState.checking) return;
  updateState.checking = true; sendUpdateState();
  const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 15000);
  try {
    const r = await net.fetch(UPDATE_URL, { signal: ctl.signal, cache: 'no-store' });
    if (!r.ok) throw new Error('Server antwortet mit ' + r.status);
    const tags = await r.json();
    const cur = process.versions.electron, maj = verParts(cur)[0];
    const latest = tags && tags.latest;
    if (typeof latest !== 'string' || !VER_RE.test(latest)) throw new Error('Unerwartete Antwort');
    const latestMaj = verParts(latest)[0];
    let line = tags[`${maj}-x-y`];
    if (latestMaj === maj) line = latest;
    if (typeof line !== 'string' || !VER_RE.test(line)) line = null;
    updateState.latest = latest; updateState.lineLatest = line;
    updateState.status = latestMaj - maj >= 3 ? 'unsupported'
      : (line && verGt(line, cur)) ? 'patch'
      : latestMaj > maj ? 'major' : 'ok';
    updateState.error = ''; updateState.lastCheck = Date.now();
    log(`Update-Prüfung: ${updateState.status} (Electron ${cur}, neueste ${latest}, Reihe ${line || '-'})`);
  } catch (e) {
    updateState.status = 'error';
    updateState.error = (e.name === 'AbortError' ? 'Zeitüberschreitung' : e.message) + '. Ist das Internet da?';
    log('Update-Prüfung fehlgeschlagen: ' + e.message);
  } finally { clearTimeout(to); }
  updateState.checking = false;
  updateTabNote(); sendUpdateState(); buildTrayMenu();
  if (!manual) maybeNotifyUpdate();
}
function startUpdateChecks() {
  setTimeout(() => { if (settings.updateAuto) checkForUpdates(); }, Number(process.env.CLAUDE_TEST_UPDATE_DELAY) || 10000);
  setInterval(() => { if (settings.updateAuto) checkForUpdates(); }, UPDATE_EVERY);
}

const fromUpdate = e => tabs.update.view && !tabs.update.view.webContents.isDestroyed() && e.sender === tabs.update.view.webContents;
ipcMain.on('update-ready', e => { if (fromUpdate(e)) sendUpdateState(); });
ipcMain.on('update-check', e => { if (fromUpdate(e)) checkForUpdates(true); });
ipcMain.on('update-snooze', (e, days) => {
  if (!fromUpdate(e) || ![1, 7].includes(days)) return;
  settings.updateSnoozeUntil = Date.now() + days * DAY; saveSettings();
  log(`Update-Erinnerung pausiert für ${days} Tag(e)`);
  sendUpdateState();
});
ipcMain.on('update-auto', (e, on) => {
  if (!fromUpdate(e) || typeof on !== 'boolean') return;
  settings.updateAuto = on; saveSettings(); sendUpdateState();
  log('Automatische Update-Prüfung: ' + (on ? 'an' : 'aus'));
});
ipcMain.on('update-install', async e => {
  if (!fromUpdate(e) || installState.busy) return;
  const ver = targetVersion();
  if (!ver) return;
  Object.assign(installState, { busy: true, text: 'Starte …', pct: 0, error: '', done: '' });
  sendUpdateState();
  let last = 0;
  try {
    await runtime.install(ver, url => net.fetch(url, { cache: 'no-store' }), (text, pct) => {
      installState.text = text; installState.pct = pct;
      const now = Date.now(); if (now - last > 250) { last = now; sendUpdateState(); }
    });
    installState.done = ver;
  } catch (err) {
    installState.error = err.message;
    log('Update fehlgeschlagen: ' + err.message);
  }
  installState.busy = false;
  sendUpdateState();
});
ipcMain.on('update-rollback', e => {
  if (!fromUpdate(e)) return;
  if (runtime.rollback()) restartApp();
});
function restartApp() {
  const exe = appImagePath();
  log('Neustart über Update-Tab');
  runtime.cleanEnvForRelaunch();
  if (exe) app.relaunch({ execPath: exe, args: [] }); else app.relaunch();
  quitApp();
}
ipcMain.on('update-restart', e => { if (fromUpdate(e)) restartApp(); });

// ---------- Einstellungen ändern ----------
function setChatMode(mode) {
  if (settings.chatMode === mode) return;
  settings.chatMode = mode;
  saveSettings();
  const chat = tabs.chat;
  if (chat.view) {
    try { win.contentView.removeChildView(chat.view); chat.view.webContents.close(); } catch {}
    chat.view = null; chat.mem = 0;
    createTabView(chat); // Sichtbarkeit richtet sich nach dem aktiven Tab
    layout();
  } else {
    chat.note = chat.channel ? '#' + chat.channel + (mode === 'twitch' ? ' ✎' : '') : '';
  }
  log('Chat-Modus: ' + mode);
  buildMenu(); buildTrayMenu(); sendTabState(); sendStreamState();
}
function toggleChatMode() { setChatMode(settings.chatMode === 'twitch' ? 'light' : 'twitch'); }
function setSetting(key, value) {
  settings[key] = value;
  saveSettings();
  if (key === 'autostart' || key === 'keepRunning') writeAutostart();
  if (key === 'adblockYoutube' || key === 'adblockTwitch') applyAdblock(key);
  if (key === 'ytFirefox' && tabs.youtube.view) {   // YouTube-Tab mit neuer Kennung neu aufbauen
    for (const p of groupPanes(groupOf('youtube'))) unloadPane(p);
    if (activeId === 'youtube') selectTab('youtube'); else sendTabState();
  }
  buildMenu();
  buildTrayMenu();
  updateTitle();
  log(`Einstellung ${key} = ${value}`);
}
const toggles = () => ([
  { label: 'Auslastung in der Titelleiste (Strg+Umschalt+M)', type: 'checkbox', checked: settings.stats,
    click: i => setSetting('stats', i.checked) },
  { label: 'WhatsApp beim Start laden (für Benachrichtigungen)', type: 'checkbox', checked: settings.waAutoload,
    click: i => setSetting('waAutoload', i.checked) },
  { label: 'Werbeblocker auf YouTube (uBlock-Origin-Filter)', type: 'checkbox', checked: settings.adblockYoutube !== false,
    click: i => setSetting('adblockYoutube', i.checked) },
  { label: 'Werbeblocker auf Twitch (uBlock-Origin-Filter)', type: 'checkbox', checked: settings.adblockTwitch !== false,
    click: i => setSetting('adblockTwitch', i.checked) },
  { label: 'Video beim Tab-Wechsel als Bild-im-Bild weiterspielen', type: 'checkbox', checked: !!settings.autoPip,
    click: i => setSetting('autoPip', i.checked) },
  { label: 'YouTube als Firefox ausgeben (für die Google-Anmeldung)', type: 'checkbox', checked: settings.ytFirefox !== false,
    click: i => setSetting('ytFirefox', i.checked) },
  { label: 'Im Hintergrund weiterlaufen (Tray)', type: 'checkbox', checked: settings.keepRunning,
    enabled: !!tray, click: i => setSetting('keepRunning', i.checked) },
  { label: 'Beim Anmelden starten', type: 'checkbox', checked: settings.autostart,
    enabled: !!appImagePath(), click: i => setSetting('autostart', i.checked) }
]);

// ---------- Tray ----------
function createTray() {
  try {
    const img = nativeImage.createFromPath(ICON_PATH).resize({ width: 64, height: 64 });
    tray = new Tray(img);
    tray.setToolTip('Feierabend');
    tray.on('click', toggleWindow);
    buildTrayMenu();
    log('Tray-Icon erstellt');
  } catch (e) {
    tray = null;
    log('Tray nicht verfügbar: ' + e.message);
  }
}
function buildTrayMenu() {
  if (!tray) return;
  const info = lastSample ? monitor.lines(lastSample).map(l => ({ label: l, enabled: false })) : [];
  tray.setContextMenu(Menu.buildFromTemplate([
    ...info, { type: 'separator' },
    { label: 'Fenster zeigen/verstecken', click: toggleWindow },
    { label: 'Claude', click: () => { showWindow(); selectTab('claude'); } },
    { label: 'WhatsApp', click: () => { showWindow(); selectTab('whatsapp'); } },
    { label: 'Twitch', click: () => { showWindow(); selectTab('twitch'); } },
    { label: 'Twitch-Chat', click: () => { showWindow(); selectTab('chat'); } },
    { label: 'YouTube', click: () => { showWindow(); selectTab('youtube'); } },
    { label: 'Discord', click: () => { showWindow(); selectTab('discord'); } },
    { label: needsUpdate() ? 'Update ⚠' : 'Update', click: () => { showWindow(); selectTab('update'); } },
    ...(streamProc ? [{ label: 'Stream stoppen', click: stopStream }] : []),
    { type: 'separator' },
    ...toggles(),
    { type: 'separator' },
    { label: 'Beenden', click: quitApp }
  ]));
}

// ---------- Monitor-Takt ----------
let lastLowRam = 0, ticks = 0;
function tick() {
  const s = monitor.sample();
  lastSample = s;
  statsText = monitor.format(s);
  updateTitle();
  if (tray) {
    tray.setToolTip('Feierabend — ' + statsText);
    if (ticks % 3 === 0) buildTrayMenu(); // Menü-Werte alle ~6 s auffrischen
  }
  // Warnung bei kaum freiem RAM, höchstens alle 5 Minuten
  if (s.mem.total && s.mem.avail < 0.6 * monitor.GB && Date.now() - lastLowRam > 300000) {
    lastLowRam = Date.now();
    log(`Wenig freier RAM: ${monitor.gb(s.mem.avail)} GB`);
    try { new Notification({ title: 'Wenig freier RAM', body: `Nur noch ${monitor.gb(s.mem.avail)} GB frei. Schließ ein paar Programme.` }).show(); } catch {}
  }
  if (ticks % 2 === 0) { // alle ~4 s: Speicher je Tab (nur der Renderer-Prozess der Seite)
    try {
      const m = app.getAppMetrics();
      let changed = false;
      for (const id of PANES) {
        const v = tabs[id].view;
        if (!v || v.webContents.isDestroyed()) continue;
        const pid = v.webContents.getOSProcessId();
        const p = m.find(x => x.pid === pid);
        const mb = p ? Math.round((p.memory.workingSetSize || 0) / 1024) : 0;
        if (Math.abs(mb - tabs[id].mem) >= 5) { tabs[id].mem = mb; changed = true; }
      }
      appMb = Math.round(m.reduce((a, p) => a + (p.memory.workingSetSize || 0), 0) / 1024);
      if (changed) sendTabState();
      if (ticks % 8 === 0) { // alle ~16 s ins Log, damit ein Hänger nachvollziehbar ist
        const mb = appMb;
        const per = GROUPS.map(g => { const ps = groupPanes(g); return `${g.label} ${ps.some(p => p.view) ? ps.reduce((a, p) => a + (p.view ? p.mem : 0), 0) + ' MB' : 'aus'}`; }).join(', ');
        log(`App: ${m.length} Prozesse, ${mb} MB (${per}) | System: ${statsText}`);
      }
    } catch {}
  }
  ticks++;
}

// Menü (per Alt-Taste einblendbar). Die Kürzel selbst fängt handleShortcut ab.
function buildMenu() {
  const menu = Menu.buildFromTemplate([
    { label: 'Ansicht', submenu: [
      ...GROUPS.map((g, i) => ({ label: `${g.label}-Tab (Strg+${i + 1})`, click: () => selectTab(g.id) })),
      { label: 'Aktiven Tab entladen (gibt Speicher frei)', click: () => unloadTab(activeId) },
      { label: 'Chat: mit Twitch-Account schreiben (Strg+Umschalt+W)', type: 'checkbox', checked: settings.chatMode === 'twitch', registerAccelerator: false, click: () => toggleChatMode() },
      { type: 'separator' },
      { label: 'Neu laden (Strg+R)', click: () => { const wc = activeWc(); wc && wc.reload(); } },
      { label: 'Zur Startseite (Strg+Pos1)', click: goHome },
      { label: 'Zurück (Alt+Links)', click: () => { const wc = activeWc(); wc && wc.navigationHistory.canGoBack() && wc.navigationHistory.goBack(); } },
      { label: 'Vorwärts (Alt+Rechts)', click: () => { const wc = activeWc(); wc && wc.navigationHistory.canGoForward() && wc.navigationHistory.goForward(); } },
      { type: 'separator' },
      { label: 'Zoom zurücksetzen (Strg+0)', click: () => zoomDelta(0) },
      { label: 'Vergrößern (Strg+Plus)', click: () => zoomDelta(0.5) },
      { label: 'Verkleinern (Strg+Minus)', click: () => zoomDelta(-0.5) },
      { label: 'Vollbild (F11)', click: () => win && win.setFullScreen(!win.isFullScreen()) },
      { type: 'separator' },
      { label: 'Beenden (Strg+Q)', click: quitApp }
    ]},
    { label: 'Einstellungen', submenu: toggles() }
  ]);
  Menu.setApplicationMenu(menu);
  try { win && !win.isDestroyed() && win.setMenu(menu); } catch {}
}

app.on('child-process-gone', (_e, d) => log(`Kindprozess beendet: ${d.type} ${d.reason} (exit ${d.exitCode})`));
app.on('before-quit', () => {
  quitting = true;
  monitor.stop();
  // Laufenden Stream/Player mit beenden, damit nichts verwaist zurückbleibt
  if (streamProc) { try { process.kill(-streamProc.pid, 'SIGTERM'); } catch {} streamProc = null; }
});

// Gibt es eine neuere, selbst geladene Electron-Laufzeit? Dann an die übergeben und hier aufhören.
// Stürzt sie gleich ab, geht es hier mit der eingebauten weiter.
runtime.handoff(process.argv).then(handedOff => { if (handedOff) app.exit(0); else boot(); });

// Nur eine Instanz
function boot() {
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
  app.whenReady().then(() => {
    log(`--- Start, Electron ${process.versions.electron}${process.env.FEIERABEND_RUNTIME ? ' (geladene Laufzeit)' : ' (eingebaut)'}, GPU-Beschleunigung ${process.env.CLAUDE_GPU ? 'an' : 'aus'}`);
    setupPermissions();
    applyAdblock();
    resetYoutubeOnce();
    adblock.init({ log, fetch: (url, o) => net.fetch(url, o), dir: app.getPath('userData') });
    ensureLauncher();
    writeAutostart();
    monitor.start();
    createTray();
    createWindow();
    buildMenu();
    tick();
    setInterval(tick, 2000);
    // Nur für Tests: Stream automatisch starten
    startUpdateChecks();
    setTimeout(runtime.markStarted, 8000);   // neue Laufzeit hat den Start überstanden
    if (process.env.CLAUDE_TEST_AUTOSTREAM) setTimeout(() => startStream(process.env.CLAUDE_TEST_AUTOSTREAM), 4000);
  });
  app.on('window-all-closed', () => app.quit());
}
}
