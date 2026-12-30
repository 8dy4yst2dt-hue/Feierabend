// YouTube-Werbung entfernen, bevor der Player sie sieht.
//
// Die Ghostery-Engine spielt Skriptlets erst nach dem Laden ein und jedes in einem eigenen Gültigkeitsbereich.
// Für YouTube reicht das nicht: Die Werbung steckt in den Player-Daten (adPlacements, playerAds, adSlots), die
// schon beim Seitenaufbau gelesen werden. Dieses Skript läuft als Preload VOR den Seitenskripten, synchron in der
// Seite (executeInMainWorld) und als ein einziger Block. Es entfernt die Werbefelder aus
//   - ytInitialPlayerResponse (erster Seitenaufruf),
//   - Antworten von fetch/XHR auf /youtubei/v1/player, /next, /get_watch, Shorts und Playlists (Navigation in der Seite),
//   - JSON.parse (übrige Stellen).
// Außerdem die Sperrmeldung "Werbeblocker sind auf YouTube nicht erlaubt": YouTube schickt sie in den Player-Daten
// mit (auxiliaryUi.messageRenderers.enforcementMessageViewModel). Das Feld wird mit entfernt; erscheint der Dialog
// trotzdem, wird er aus der Seite genommen und das Video läuft weiter.
// Gehookt wird nur mit Proxys um die Originalfunktionen; die sehen für die Seite wie eingebaute Funktionen aus.
// Function.prototype.toString bleibt unberührt (das hatte mit den uBO-Skriptlets den Player abstürzen lassen).
const { contextBridge } = require('electron');

const host = location.hostname;
const extra = (process.env && process.env.CLAUDE_TEST_YT_HOST) || '';
if (/(^|\.)youtube\.com$/.test(host) || /(^|\.)youtube-nocookie\.com$/.test(host) || (extra && host === extra)) {
  try {
    contextBridge.executeInMainWorld({ func: ytAdblock });
  } catch (e) {
    console.warn('Feierabend-Werbeblocker (YouTube) nicht aktiv:', e && e.message);
  }
}

function ytAdblock() {
  const MARK = Symbol.for('feierabend.ytAdblock');
  if (window[MARK]) return;
  Object.defineProperty(window, MARK, { value: true });

  const AD_KEYS = ['adPlacements', 'playerAds', 'adSlots', 'adBreakHeartbeatParams'];
  const URL_RE = /\/youtubei\/v1\/(player|next|get_watch|reel\/reel_watch_sequence|reel\/reel_item_watch)\b|\/playlist\?list=/;
  const nativeParse = JSON.parse, nativeStringify = JSON.stringify;
  let removed = 0, blocked = 0, dialogs = 0;

  // Entfernt Werbefelder; gibt zurück, ob etwas entfernt wurde
  function prune(o, depth = 0) {
    if (!o || typeof o !== 'object' || depth > 5) return false;
    let hit = false;
    if (Array.isArray(o)) { for (const x of o) hit = prune(x, depth + 1) || hit; return hit; }
    for (const k of AD_KEYS) if (k in o) { delete o[k]; hit = true; }
    // Sperrmeldung wegen Werbeblocker
    const mr = o.auxiliaryUi && o.auxiliaryUi.messageRenderers;
    if (mr && typeof mr === 'object' && 'enforcementMessageViewModel' in mr) { delete mr.enforcementMessageViewModel; hit = true; blocked++; }
    if (o.messageRenderers && typeof o.messageRenderers === 'object' && 'enforcementMessageViewModel' in o.messageRenderers) {
      delete o.messageRenderers.enforcementMessageViewModel; hit = true; blocked++;
    }
    // Shorts: Werbe-Einträge in der Abfolge
    if (Array.isArray(o.entries)) {
      const n = o.entries.length;
      o.entries = o.entries.filter(e => !(e && e.command && e.command.reelWatchEndpoint &&
        e.command.reelWatchEndpoint.adClientParams && e.command.reelWatchEndpoint.adClientParams.isAd));
      if (o.entries.length !== n) hit = true;
    }
    for (const k of ['playerResponse', 'response', 'playerConfig']) if (o[k]) hit = prune(o[k], depth + 1) || hit;
    if (hit) removed++;
    return hit;
  }

  // 1. Erster Seitenaufruf: "var ytInitialPlayerResponse = {...}" läuft über diesen Setter
  let initial;
  try {
    Object.defineProperty(window, 'ytInitialPlayerResponse', {
      configurable: true, enumerable: true,
      get() { return initial; },
      set(v) { prune(v); initial = v; }
    });
  } catch (e) {}

  // 2. JSON.parse
  JSON.parse = new Proxy(nativeParse, {
    apply(t, self, args) { const r = Reflect.apply(t, self, args); prune(r); return r; }
  });

  // 3. fetch (Navigation innerhalb von YouTube)
  const nativeFetch = window.fetch;
  if (nativeFetch) {
    window.fetch = new Proxy(nativeFetch, {
      apply(t, self, args) {
        const p = Reflect.apply(t, self, args);
        let url = '';
        try { const a = args[0]; url = typeof a === 'string' ? a : (a && a.url) || String(a); } catch (e) {}
        if (!URL_RE.test(url)) return p;
        return p.then(res => res.clone().text().then(text => {
          let o;
          try { o = nativeParse(text); } catch (e) { return res; }
          if (!prune(o)) return res;
          const out = new Response(nativeStringify(o), { status: res.status, statusText: res.statusText, headers: res.headers });
          try {
            Object.defineProperties(out, {
              url: { value: res.url }, type: { value: res.type }, redirected: { value: res.redirected }
            });
          } catch (e) {}
          return out;
        }).catch(() => res));
      }
    });
  }

  // 4. XMLHttpRequest (ältere Wege zum Player)
  const XHR = window.XMLHttpRequest && XMLHttpRequest.prototype;
  if (XHR) {
    const urls = new WeakMap(), cache = new WeakMap();
    XHR.open = new Proxy(XHR.open, {
      apply(t, xhr, args) { try { urls.set(xhr, String(args[1] || '')); } catch (e) {} return Reflect.apply(t, xhr, args); }
    });
    const patched = xhr => {
      if (cache.has(xhr)) return cache.get(xhr);
      const text = textDesc.get.call(xhr);
      let o, out = text;
      try { o = nativeParse(text); if (prune(o)) out = nativeStringify(o); } catch (e) {}
      cache.set(xhr, out);
      return out;
    };
    const wants = xhr => xhr.readyState === 4 && URL_RE.test(urls.get(xhr) || '');
    const textDesc = Object.getOwnPropertyDescriptor(XHR, 'responseText');
    const respDesc = Object.getOwnPropertyDescriptor(XHR, 'response');
    if (textDesc && textDesc.get) {
      Object.defineProperty(XHR, 'responseText', { ...textDesc, get: new Proxy(textDesc.get, {
        apply(t, xhr, args) { return wants(xhr) ? patched(xhr) : Reflect.apply(t, xhr, args); }
      }) });
    }
    if (respDesc && respDesc.get) {
      Object.defineProperty(XHR, 'response', { ...respDesc, get: new Proxy(respDesc.get, {
        apply(t, xhr, args) {
          if (!wants(xhr) || (xhr.responseType !== '' && xhr.responseType !== 'text')) return Reflect.apply(t, xhr, args);
          return patched(xhr);
        }
      }) });
    }
  }

  // 5. Falls die Sperrmeldung doch als Dialog erscheint: Dialog samt Abdunklung entfernen, Video weiterlaufen lassen
  let queued = false;
  const sweep = () => {
    queued = false;
    const msg = document.querySelector('ytd-enforcement-message-view-model');
    if (!msg) return;
    const dlg = msg.closest('tp-yt-paper-dialog, ytd-popup-container > *') || msg;
    dlg.remove();
    for (const b of document.querySelectorAll('tp-yt-iron-overlay-backdrop')) b.remove();
    document.documentElement.style.removeProperty('overflow');
    document.body && document.body.style.removeProperty('overflow');
    dialogs++;
    const player = document.getElementById('movie_player');
    const video = document.querySelector('#movie_player video, video');
    try {
      if (player && typeof player.playVideo === 'function') player.playVideo();
      else if (video && video.paused) video.play();
    } catch (e) {}
  };
  new MutationObserver(() => { if (!queued) { queued = true; requestAnimationFrame(sweep); } })
    .observe(document, { childList: true, subtree: true });

  Object.defineProperty(window, Symbol.for('feierabend.ytAdblock.removed'), { get: () => removed });
  Object.defineProperty(window, Symbol.for('feierabend.ytAdblock.enforcement'), { get: () => ({ blocked, dialogs }) });
}
