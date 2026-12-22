// Wo sich die App als Firefox ausgibt (YouTube-Tab, Google-Anmeldung), Chrome-Merkmale entfernen,
// die es in Firefox nicht gibt. Läuft vor den Skripten der Seite.
const { webFrame } = require('electron');

if (/Firefox\//.test(navigator.userAgent)) {
  const hosts = ['accounts.google.com', 'accounts.youtube.com'];
  const extra = (process.env && process.env.CLAUDE_TEST_GOOGLE_HOST) || '';   // nur für Tests
  const login = hosts.includes(location.hostname) || (extra && location.hostname === extra);
  webFrame.executeJavaScript(
    'try { delete Navigator.prototype.userAgentData; } catch (e) {}' +
    // window.chrome nur auf der Anmeldeseite entfernen (YouTube selbst kommt ohne aus, braucht es aber evtl. fürs Streamen)
    (login ? 'try { delete window.chrome; } catch (e) {}' : ''));
}
