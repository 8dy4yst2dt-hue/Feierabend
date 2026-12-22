// Prüft, was in das Stream-Feld eingefügt wurde, bevor es an streamlink geht.
// Nur http(s)-Links oder ein reiner Twitch-Kanalname kommen durch, nie etwas, das wie eine Option aussieht.
const RESERVED = new Set([
  'videos', 'directory', 'downloads', 'settings', 'p', 'login', 'search', 'jobs', 'turbo', 'subscriptions',
  'wallet', 'inventory', 'drops', 'moderator', 'popout', 'embed', 'team', 'store', 'prime', 'clips', 'friends', 'u',
  'signup', 'logout', 'messages', 'bits', 'redeem', 'activate', 'broadcast', 'privacy', 'legal', 'following',
  'creatorcamp', 'event', 'partner', 'products', 'subs', 'notifications'
]);
const CHANNEL_RE = /^[A-Za-z0-9_]{3,25}$/;

function parseStreamInput(input) {
  const s = String(input || '').trim();
  if (!s || s.length > 300 || /\s/.test(s) || s.startsWith('-')) return null;

  // Nur der Kanalname: genzossb
  if (CHANNEL_RE.test(s)) {
    const ch = s.toLowerCase();
    return { url: 'https://twitch.tv/' + ch, channel: ch };
  }

  let u;
  try { u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : 'https://' + s); } catch { return null; }
  if (!['http:', 'https:'].includes(u.protocol)) return null;
  if (!u.hostname.includes('.')) return null;

  const host = u.hostname.toLowerCase().replace(/^(www\.|m\.|go\.)/, '');
  if (host === 'twitch.tv') {
    const seg = u.pathname.split('/').filter(Boolean);
    // twitch.tv/NAME oder twitch.tv/popout/NAME/chat -> Kanal NAME (aber nicht twitch.tv/NAME/clip/...)
    const name = (seg[0] === 'popout' && seg[1]) ? seg[1] : seg.length === 1 ? seg[0] : null;
    if (name && CHANNEL_RE.test(name) && !RESERVED.has(name.toLowerCase())) {
      const ch = name.toLowerCase();
      return { url: 'https://twitch.tv/' + ch, channel: ch };
    }
    // Videos, Clips usw.: streamlink kann sie, aber es gibt keinen Live-Chat
    return { url: u.href, channel: null };
  }
  return { url: u.href, channel: null };
}

module.exports = { parseStreamInput, RESERVED, CHANNEL_RE };
