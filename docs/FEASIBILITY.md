# Refavorited+ v1 — feasibility notes (new native favorites, 2026-11-26)

Status: **viable**. Tested live by hooking `window.fetch` in the page with 150 fake local
favorites. Nothing was written to the server (everything intercepted, `/me` checked after reload).

## Native API (backend.wplace.live)

All favorites come embedded in `GET /me`:

```jsonc
{
  "maxFavoriteLocations": 100,
  "favoriteFolders": [{ "id", "name", "hidden", "collapsed", "position" }],
  "favoriteLocations": [{
    "id": 10799305, "name": "Location 1", "latitude": -55.75, "longitude": -63.19, "zoom": 15,
    "hidden": false, "folderId": null, "position": 2147483647,
    "icon": "star", "iconFilled": true, "backgroundColor": 0, "iconColor": 9,
    "region": { "id", "cityId", "name": "Ushuaia", "number": 75, "countryId" }
  }]
}
```

| Call | Body | Response |
|---|---|---|
| `POST /favorite-location` | `{latitude, longitude, zoom}` | location object (403 = too many) |
| `POST /favorite-location/delete` | `{id}` | status only |
| `POST /favorite-location/update` | full location + `id` (`folderId:null` → `0`) | location object |
| `POST /favorite-location/organize` | see below | `{folder?}` |

`organize` actions: `pins {hidden}`, `folder {id,name,hidden,collapsed,position,locationId?}`
(id 0 = create), `delete-folder {id}`, `order {ids, id?, folderId?}`, `folder-order {ids}`.
`order` sends **every** location id, so local ids must be stripped before forwarding.

Region for a local favorite: `GET /s0/pixel/{tx}/{ty}?x=&y=` → `.region` has the same shape.

After every mutation the client calls `refresh()` → re-fetches `/me`, so injecting locals into
`/me` keeps them in sync.

## Client behaviour (verified)

- Favorites dialog renders any number of entries and folders; counter shows `n/max`.
- Map pins: one maplibre DOM marker per non-hidden location, **no cap** (150 rendered fine).
- Pixel panel ⭐ matches existing favorites by lat/lng (±5e-5), so local ones show as favorited
  and the button routes to `delete` for them.
- **Client-side limit**: ⭐ is disabled when `favoriteLocations.length >= maxFavoriteLocations`
  (chunk `pqD7N7l1.js`, `ft=...`). With injected locals the button must see a bigger `max`.

## Anti-tamper (main chunk, pawtect payload sent on paint)

```js
TamperedResponse: 16      // response object has OWN `json`/`text` props (monkeypatched Response)
TamperedProfileLimits: 32 // Math.abs(me.maxFavoriteLocations) === Infinity
```

- Returning `new Response(JSON.stringify(data), {status, headers})` does not set flag 16.
- Flag 32 exists specifically to catch people raising the profile limit. Today it only checks
  `Infinity`, but any change to `maxFavoriteLocations` is in the area they watch.
- No JS check for a non-native `window.fetch` was found (`isNative` only used for Safari `print`).
  The pawtect WASM was not analysed.

## Design implied

1. `@run-at document-start`, wrap `unsafeWindow.fetch`; always answer with fresh `Response` objects.
2. `GET /me`: append local locations/folders (ids in a reserved range, e.g. ≥ 2e9).
3. Route writes by id: local ids handled in storage, server ids passed through.
   `POST /favorite-location` → server while it has room, local once full (or per user setting).
4. `organize`: split payload; mirror `pins` to locals; strip local ids from `order`.
5. Fill `region` for locals via `/s0/pixel` at save time.
6. Decided: `maxFavoriteLocations = server max + local count + 1` (finite, reflects real capacity),
   so the native ⭐ keeps working. Implemented in v1.0 with IndexedDB storage.
