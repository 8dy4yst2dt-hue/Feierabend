// Selbst-Update des Browser-Teils (Electron/Chromium) ohne Terminal und ohne npm.
//
// Die AppImage ist schreibgeschützt. Darum lädt die App eine neuere offizielle Electron-Version
// nach ~/.local/share/claude-fenster/runtime/<version>/, prüft sie gegen die SHA256-Summen der
// Electron-Veröffentlichung, übernimmt die Sicherheits-Fuses der AppImage und legt den App-Code
// (app.asar) aus der AppImage dazu. Beim Start reicht die AppImage dann an diese Laufzeit weiter,
// sofern sie neuer ist als die eingebaute. Startet eine neue Laufzeit zweimal nicht, wird sie
// gesperrt und die vorherige (oder die eingebaute) benutzt.
// original-fs: .asar-Dateien als normale Dateien behandeln (das normale fs in Electron öffnet sie wie Ordner)
const fs = (() => { try { return require('original-fs'); } catch { return require('fs'); } })();
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const zlib = require('zlib');
const { spawn, spawnSync } = require('child_process');

const xdgData = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
const ROOT = path.join(xdgData, 'claude-fenster', 'runtime');
const STATE = path.join(ROOT, 'state.json');
const EXE_NAME = 'feierabend';
const VER_RE = /^\d+\.\d+\.\d+$/;
const SENTINEL = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX');
// Falls die eigenen Fuses nicht lesbar sind: dieselben Werte wie im Build (package.json)
const FALLBACK_FUSES = '010011';

const isRuntime = !!process.env.FEIERABEND_RUNTIME;
const builtinVersion = process.env.FEIERABEND_BUILTIN || process.versions.electron;

const verParts = v => v.split('.').map(Number);
const verGt = (a, b) => { const x = verParts(a), y = verParts(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return false; };

let logFn = () => {};
function setLogger(fn) { logFn = fn; }

function readState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE, 'utf8'));
    return {
      current: VER_RE.test(s.current) ? s.current : null,
      previous: VER_RE.test(s.previous) ? s.previous : null,
      tries: Number(s.tries) || 0,
      bad: Array.isArray(s.bad) ? s.bad.filter(v => VER_RE.test(v)) : []
    };
  } catch { return { current: null, previous: null, tries: 0, bad: [] }; }
}
function writeState(s) {
  fs.mkdirSync(ROOT, { recursive: true });
  const tmp = STATE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(s));
  fs.renameSync(tmp, STATE);
}
const exeOf = ver => path.join(ROOT, ver, EXE_NAME);
const usable = (ver, s) => ver && !s.bad.includes(ver) && verGt(ver, builtinVersion) && fs.existsSync(exeOf(ver));

// Funktioniert die Chromium-Sandbox ohne SUID-Helfer? (braucht User-Namespaces, wie das AppRun-Skript prüft)
function userNamespacesWork() {
  try { return spawnSync('unshare', ['-Ur', 'true'], { timeout: 3000, stdio: 'ignore' }).status === 0; } catch { return false; }
}

function copyAppCode(ver) {
  const src = path.join(process.resourcesPath, 'app.asar');
  const dst = path.join(ROOT, ver, 'resources', 'app.asar');
  const a = fs.readFileSync(src);
  let same = false;
  try { same = fs.readFileSync(dst).equals(a); } catch {}
  if (!same) { fs.writeFileSync(dst + '.tmp', a); fs.renameSync(dst + '.tmp', dst); }
}

// Startet die neuere Laufzeit, falls vorhanden. Gibt den Kindprozess zurück (oder null).
function maybeHandoff(argv) {
  if (isRuntime || process.platform !== 'linux' || !process.env.APPIMAGE || process.env.FEIERABEND_NO_HANDOFF) return null;
  let s = readState();
  if (!s.current) return false;
  // Zweimal gestartet, nie fertig geworden: diese Laufzeit sperren, auf die vorherige zurückfallen
  if (s.tries >= 2) {
    logFn(`Laufzeit ${s.current} startet nicht, wird gesperrt`);
    s.bad = [...new Set([...s.bad, s.current])];
    s.current = usable(s.previous, s) ? s.previous : null;
    s.previous = null; s.tries = 0;
    writeState(s);
  }
  const ver = s.current;
  if (!usable(ver, s)) return null;
  if (!userNamespacesWork()) { logFn('Keine User-Namespaces: bleibe bei der eingebauten Laufzeit'); return null; }
  try { copyAppCode(ver); } catch (e) { logFn('App-Code kopieren fehlgeschlagen: ' + e.message); return null; }

  s.tries += 1; writeState(s);
  // Umgebung des AppImage-Starters entfernen (dessen Pfade verschwinden mit diesem Prozess)
  const env = { ...process.env, FEIERABEND_RUNTIME: '1', FEIERABEND_BUILTIN: process.versions.electron };
  const appdir = env.APPDIR;
  if (appdir) {
    for (const k of ['PATH', 'LD_LIBRARY_PATH', 'XDG_DATA_DIRS', 'GSETTINGS_SCHEMA_DIR']) {
      if (env[k]) env[k] = env[k].split(':').filter(p => p && !p.startsWith(appdir)).join(':');
      if (env[k] === '') delete env[k];
    }
    delete env.APPDIR;
  }
  const args = argv.slice(1).filter(a => a !== '--no-sandbox');
  logFn(`Übergabe an Laufzeit ${ver} (eingebaut ${process.versions.electron})`);
  const child = spawn(exeOf(ver), args, { detached: true, stdio: 'ignore', env });
  child.feierabendVersion = ver;
  return child;
}

function blockVersion(ver, why) {
  logFn(`Laufzeit ${ver} ${why}, wird gesperrt`);
  const s = readState();
  s.bad = [...new Set([...s.bad, ver])];
  if (s.current === ver) { s.current = usable(s.previous, s) ? s.previous : null; s.previous = null; }
  s.tries = 0;
  writeState(s);
}

// true = die neuere Laufzeit läuft (dieser Prozess soll enden), false = selbst weitermachen.
// Wartet bis zu 5 s: beendet sich die neue Laufzeit in der Zeit mit Fehler, geht es sofort hier weiter.
function handoff(argv) {
  let child;
  try { child = maybeHandoff(argv); } catch (e) { logFn('Übergabe fehlgeschlagen: ' + e.message); child = null; }
  if (!child) return Promise.resolve(false);
  const ver = child.feierabendVersion;
  return new Promise(res => {
    let done = false;
    const finish = v => { if (!done) { done = true; clearTimeout(t); res(v); } };
    const t = setTimeout(() => { child.unref(); finish(true); }, Number(process.env.FEIERABEND_HANDOFF_WAIT) || 5000);
    child.once('error', e => { blockVersion(ver, 'lässt sich nicht starten (' + e.message + ')'); finish(false); });
    child.once('exit', (code, sig) => {
      if (code === 0) return finish(true);   // z. B. lief schon eine Instanz und wurde nur nach vorne geholt
      blockVersion(ver, `ist gleich abgestürzt (${code ?? sig})`); finish(false);
    });
  });
}

// Die neue Laufzeit ist sauber hochgekommen
function markStarted() {
  if (!isRuntime) return;
  const s = readState();
  if (s.tries !== 0) { s.tries = 0; writeState(s); }
}

// Für einen Neustart: wieder über die AppImage starten (die entscheidet dann neu)
function cleanEnvForRelaunch() {
  delete process.env.FEIERABEND_RUNTIME;
  delete process.env.FEIERABEND_BUILTIN;
}

// ---------- Installation ----------
function parseZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('ZIP beschädigt');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('ZIP beschädigt');
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const nl = buf.readUInt16LE(p + 28), xl = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32);
    const attr = buf.readUInt32LE(p + 38), loc = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nl);
    out.push({ name, method, csize, usize, mode: attr >>> 16, loc });
    p += 46 + nl + xl + cl;
  }
  return out;
}
function entryData(buf, e) {
  if (buf.readUInt32LE(e.loc) !== 0x04034b50) throw new Error('ZIP beschädigt');
  const start = e.loc + 30 + buf.readUInt16LE(e.loc + 26) + buf.readUInt16LE(e.loc + 28);
  const raw = buf.subarray(start, start + e.csize);
  const data = e.method === 0 ? raw : e.method === 8 ? zlib.inflateRawSync(raw) : null;
  if (!data || data.length !== e.usize) throw new Error('ZIP-Eintrag nicht lesbar: ' + e.name);
  return data;
}
function safeJoin(base, name) {
  const norm = path.posix.normalize(name);
  if (!name || name.startsWith('/') || norm.startsWith('../') || norm === '..' || name.includes('\0')) throw new Error('Unsicherer Pfad im ZIP: ' + name);
  return path.join(base, norm);
}
function extractZip(buf, dir) {
  for (const e of parseZip(buf)) {
    const target = safeJoin(dir, e.name);
    if (e.name.endsWith('/')) { fs.mkdirSync(target, { recursive: true }); continue; }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const data = entryData(buf, e);
    if ((e.mode & 0o170000) === 0o120000) { // symbolischer Link: nur innerhalb des Ordners
      const link = data.toString('utf8');
      const resolved = path.resolve(path.dirname(target), link);
      if (path.isAbsolute(link) || !resolved.startsWith(dir + path.sep)) throw new Error('Unsicherer Link im ZIP: ' + e.name);
      fs.symlinkSync(link, target);
    } else {
      fs.writeFileSync(target, data, { mode: (e.mode & 0o111) ? 0o755 : 0o644 });
    }
  }
}

function fuseWire(buf) {
  const i = buf.indexOf(SENTINEL);
  if (i < 0 || buf.lastIndexOf(SENTINEL) !== i) return null;
  const p = i + SENTINEL.length;
  if (buf[p] !== 1) return null;                // Fuse-Format v1
  return { start: p + 2, len: buf[p + 1] };
}
// Die Sicherheits-Fuses der laufenden App (aus dem Build) auf die neue Laufzeit übertragen
function applyFuses(exe) {
  let wanted = FALLBACK_FUSES;
  try {
    const own = fs.readFileSync(process.execPath), w = fuseWire(own);
    if (w) wanted = own.toString('latin1', w.start, w.start + w.len);
  } catch {}
  const buf = fs.readFileSync(exe), w = fuseWire(buf);
  if (!w) throw new Error('Sicherheits-Einstellungen (Fuses) in der neuen Version nicht gefunden');
  for (let k = 0; k < Math.min(w.len, wanted.length); k++) {
    const c = wanted[k];
    if ((c === '0' || c === '1') && buf[w.start + k] !== 0x72 /* 'r' = entfernt */) buf[w.start + k] = c.charCodeAt(0);
  }
  fs.writeFileSync(exe, buf);
  // Gegenprobe
  const chk = fs.readFileSync(exe), cw = fuseWire(chk);
  for (let k = 0; k < Math.min(cw.len, wanted.length); k++) {
    const c = wanted[k], got = String.fromCharCode(chk[cw.start + k]);
    if ((c === '0' || c === '1') && got !== 'r' && got !== c) throw new Error('Fuses ließen sich nicht setzen');
  }
}

let installing = false;
async function install(ver, fetchFn, onProgress) {
  if (!VER_RE.test(ver)) throw new Error('Ungültige Version');
  if (installing) throw new Error('Läuft schon');
  installing = true;
  const tmp = path.join(ROOT, '.tmp-' + ver);
  try {
    const base = process.env.CLAUDE_TEST_RUNTIME_BASE || `https://github.com/electron/electron/releases/download/v${ver}/`;
    const file = `electron-v${ver}-linux-x64.zip`;
    onProgress('Prüfsummen laden …', 0);
    const sr = await fetchFn(base + 'SHASUMS256.txt');
    if (!sr.ok) throw new Error('Prüfsummen nicht erreichbar (' + sr.status + ')');
    const line = (await sr.text()).split('\n').find(l => l.trim().endsWith(' *' + file) || l.trim().endsWith('  ' + file));
    const want = line && line.trim().split(/\s+/)[0].toLowerCase();
    if (!want || !/^[0-9a-f]{64}$/.test(want)) throw new Error('Keine Prüfsumme für ' + file);

    const r = await fetchFn(base + file);
    if (!r.ok) throw new Error('Download fehlgeschlagen (' + r.status + ')');
    const total = Number(r.headers.get('content-length')) || 0;
    const reader = r.body.getReader(), chunks = [];
    let got = 0, lastPct = -1;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value)); got += value.length;
      if (got > 400e6) throw new Error('Download zu groß');
      const pct = total ? Math.floor(100 * got / total) : 0;
      if (pct !== lastPct) { lastPct = pct; onProgress(`Lade Electron ${ver} … ${(got / 1048576).toFixed(0)} MB`, pct); }
    }
    const zip = Buffer.concat(chunks);
    const hash = crypto.createHash('sha256').update(zip).digest('hex');
    if (hash !== want) throw new Error('Prüfsumme stimmt nicht. Download verworfen.');
    logFn(`Electron ${ver} geladen, Prüfsumme ok (${hash.slice(0, 16)}…)`);

    onProgress('Entpacken …', 100);
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    extractZip(zip, tmp);
    const exe = path.join(tmp, EXE_NAME);
    fs.renameSync(path.join(tmp, 'electron'), exe);
    fs.rmSync(path.join(tmp, 'resources', 'default_app.asar'), { force: true });
    for (const f of [EXE_NAME, 'chrome_crashpad_handler', 'chrome-sandbox']) { try { fs.chmodSync(path.join(tmp, f), 0o755); } catch {} }
    onProgress('Sicherheits-Einstellungen übernehmen …', 100);
    applyFuses(exe);
    fs.copyFileSync(path.join(process.resourcesPath, 'app.asar'), path.join(tmp, 'resources', 'app.asar'));

    const dir = path.join(ROOT, ver);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(tmp, dir);
    const s = readState();
    if (s.current && s.current !== ver) s.previous = s.current;
    s.current = ver; s.tries = 0; s.bad = s.bad.filter(v => v !== ver);
    writeState(s);
    // Aufräumen: nur aktuelle und vorherige Version behalten (die laufende nie löschen)
    const keep = new Set([s.current, s.previous, process.versions.electron]);
    for (const d of fs.readdirSync(ROOT)) {
      if (VER_RE.test(d) && !keep.has(d)) { fs.rmSync(path.join(ROOT, d), { recursive: true, force: true }); logFn('Alte Laufzeit entfernt: ' + d); }
    }
    logFn(`Laufzeit ${ver} installiert`);
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw e;
  } finally { installing = false; }
}

// Zurück zur vorherigen (oder eingebauten) Laufzeit
function rollback() {
  const s = readState();
  if (!s.current) return false;
  s.bad = [...new Set([...s.bad, s.current])];
  s.current = s.previous && !s.bad.includes(s.previous) ? s.previous : null;
  s.previous = null; s.tries = 0;
  writeState(s);
  logFn('Zurück zu ' + (s.current || 'eingebauter Laufzeit'));
  return true;
}

function info() {
  const s = readState();
  return {
    isRuntime, builtin: builtinVersion, running: process.versions.electron,
    installed: s.current, previous: s.previous, canRollback: !!s.current,
    pendingRestart: !!(s.current && usable(s.current, s) && s.current !== process.versions.electron),
    supported: process.platform === 'linux' && !!process.env.APPIMAGE
  };
}

module.exports = { handoff, markStarted, cleanEnvForRelaunch, install, rollback, info, setLogger, verGt, ROOT,
  _test: { parseZip, extractZip, fuseWire, applyFuses } };
