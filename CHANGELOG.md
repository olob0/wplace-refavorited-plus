# Changelog

The script reads this file to show "What's new" after an update. Keep the format:
`## [version] - YYYY-MM-DD`, then `### Section` headings with `- ` bullets (**bold** and `code` allowed).
Text right under the version line is the one-line summary. `### Heads-up` (or Important / Warning) is shown first, in a highlighted box: keep it short.
Other known sections get colored labels: Added, Changed, Fixed, Removed. Only the first 4 bullets show until "+N more" is clicked.

## [1.0] - 2026-11-26

Rebuilt from scratch for wplace's new native favorites: no more 100 cap, right inside the native panel.

### Heads-up
- **Reload every open wplace tab** after updating. A tab still on the old version can save favorites that won't be migrated.
- Your old favorites move to a `Refavorited+ (old)` folder the first time you open wplace **logged in**.
- Local favorites live **only in this browser**. Clearing wplace.live site data erases them, so export a backup from ⚙ now and then.
- Lost your old list but have an old export? Use ⚙ → **Import file**.

### Added
- **No more 100 cap**: once the server is full, new favorites are saved in your browser. You keep using the normal ⭐ button.
- Local favorites show up in wplace's own panel and on the map, with folders, icons, colors, renaming, hiding and reordering.
- **Settings button** (⚙ next to Pins): choose where new favorites are saved, see storage stats, and import or export backups.
- A `LOCAL` badge on favorites saved in this browser, and a `1/100 +N LOCAL` counter in the panel header.
- City names (e.g. `Berlin #6`) are filled in automatically for local favorites.
- This "What's new" window, plus a popup when a new version is out.

### Changed
- Favorites are stored in **IndexedDB** instead of `localStorage`, so there is no 5 MB limit.
- City names for migrated favorites fill in slowly in the background. Until then they show as `Local #0`.
- Old favorites saved twice on the same pixel are merged into one.
- Your old list stays in the browser untouched. Going back to 0.7 shows it, but not favorites added in 1.0.

### Removed
- The custom favorites table and the embedded map viewer. The native panel and map now do this.

## [0.7] - 2026-03-28

### Fixed
- Add-favorite button in the location form after a wplace UI change.

## [0.6] - 2026-01-08

### Added
- Embedded map viewer for favorites.

### Fixed
- Coordinate conversion placing favorites in the wrong spot.

## [0.4] - 2025-11-17

### Changed
- Reworked the favorites modal.

## [0.2] - 2025-11-16

### Added
- Fuzzy search in the favorites list.
- First release of the Refavorited+ fork.
