# Refavorited+ for wplace.live

Unlimited favorites for [wplace.live](https://wplace.live), built on top of wplace's own favorites system.

wplace now has native favorites (folders, custom icons, map pins), but the server caps them at **100**.
Refavorited+ keeps everything past that cap in your browser and shows it in the native UI as if it were
saved on the server: same list, same folders, same icons, same pins on the map.

This project is a fork of [wplace-favorite-plus](https://github.com/allanf181/wplace-favorite-plus) by @allanf181.

## ✨ Features

- ♾️ **No 100 cap**: once the server is full, new favorites are saved locally. You keep using the normal ⭐ button.
- 🧩 **Native UI**: local favorites show up in wplace's own favorites panel and as pins on the map. You can rename them, change their icon or color, hide them, move them between folders and drag them to reorder.
- 🏷️ **Shows where each one lives**: local entries get a `LOCAL` badge, and the panel header shows `☁ server/100 · 💾 local`.
- 📍 **City labels**: local favorites get their region (e.g. `Berlin #6`) filled in automatically, at a slow and polite rate.
- 💾 **IndexedDB storage**: no 5 MB `localStorage` limit, and tabs stay in sync.
- 🔁 **Automatic migration**: favorites from Refavorited+ ≤ 0.7 are imported on first run into a `Refavorited+ (old)` folder.
- ⚙️ **Settings button** in the favorites panel: save mode, storage stats and backup.
- 📰 **What's new and update alerts**: after an update, a popup shows what changed. When a new version is published, a popup lists what it brings, with an **Update** button that opens your userscript manager's update screen.
- 📤 **Import / export**: accepts the old base64 exports and the new JSON format.

## 🚀 Installation

Install a userscript manager ([Tampermonkey](https://www.tampermonkey.net/) or [Violentmonkey](https://violentmonkey.github.io/)), then
**[click here to install](https://raw.githubusercontent.com/olob0/wplace-refavorited-plus/main/refavorited-plus.user.js)**.

## 🎮 Usage

Use wplace's favorites as usual. Click a pixel, then ⭐ to save it, and open the ⭐ panel at the bottom right to manage your favorites.

### Settings

Click the **⚙ gear** next to **Pins** in the favorites panel. It is also available as **Settings** in your userscript manager's menu.

- **Save new favorites**
  - *Server first* (default): saves on the server while there is room, then locally.
  - *Always local*: never uses server slots.

  The change applies immediately.
- **Storage**: favorites on the server, favorites in this browser, local folders, city names still being resolved, and the size of the local data.
- **Backup**
  - *Export* downloads a `.json` file.
  - *Import file* and *Paste text* accept old (base64) and new (JSON) exports. Favorites already saved at the same spot are skipped.

## 🔧 How it works

The script wraps `fetch` on the page:

- `GET /me`: your server favorites are merged with your local ones before the page sees them.
- Edits to a local favorite or folder are handled in IndexedDB and never reach the server.
- Edits to a server favorite are forwarded unchanged. The only exception is a server favorite placed in a local folder: the server keeps it at the root, and the folder is remembered locally.
- The limit shown in the panel is `server limit + local count + 1`. This keeps the ⭐ button enabled once the server is full.

Local data is stored in the `refavorited-plus` IndexedDB database on `wplace.live`. **Clearing site data for wplace.live erases it**, so export a backup from time to time.

### Changelog and updates

Each time wplace.live opens, the script downloads [`CHANGELOG.md`](CHANGELOG.md) from this repository. GitHub sees that request; nothing about you or your favorites is sent.

- **After you update**, it shows the entries you haven't seen yet.
- **If a newer version is published**, it announces it once per version. After that, a yellow dot stays on the ⚙ button and a banner stays in Settings until you update.

To publish a release, bump `@version` and add a `## [x.y] - YYYY-MM-DD` section at the top of `CHANGELOG.md`.

Local favorites only exist in the browser where they were saved. They don't follow your account to other devices.

## 📄 License

MIT. See [LICENSE](LICENSE).

## 📞 Support

Open an [issue](https://github.com/olob0/wplace-refavorited-plus/issues/new/choose). Include your browser, your userscript manager and any `[Refavorited+]` lines from the console.
