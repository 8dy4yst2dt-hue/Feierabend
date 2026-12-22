# Feierabend

Electron-Desktop-App für Linux (AppImage) mit Tabs für Claude, WhatsApp, Twitch (Kanalsuche, Stream über mpv/streamlink, Chat), YouTube und Discord.

- Sandbox, Kontext-Isolation, eingeschränkte Berechtigungen und gehärtete Electron-Fuses
- Update-Tab: lädt neuere Electron-Laufzeiten selbst nach (SHA256-geprüft, mit Rücksprung)
- Werbeblocker für YouTube und Twitch (Ghostery-Engine mit uBlock-Origin-Filterlisten)
- Einstellungen über den ⚙-Knopf in der Tab-Leiste

## Bauen

```bash
npm install
npm run dist
```

Das AppImage landet in `dist/`.
