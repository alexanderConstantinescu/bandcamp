# Bandcamp Collection Overlap

A small Firefox (Manifest V3) extension for [Bandcamp](https://bandcamp.com).

**Feature 1:** on any track or album page, rank the fans listed under
"supported by" by how many items they have in common with *your* collection
and wishlist. The fan with the most shared items comes first.

**Feature 2:** on fan pages (`https://bandcamp.com/<username>`), every
collection and wishlist item shows its tags just above "wishlist · buy now",
so you can skim what somebody collects without opening each track.

No build step, no dependencies, no authentication: everything the extension
reads is public data that the Bandcamp web app itself fetches.

## Try it in Firefox

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…** and pick `manifest.json` from this folder.
3. Click the extension's toolbar icon (puzzle piece → pin it if you like),
   enter your Bandcamp username (`a_constant` for `https://bandcamp.com/a_constant`)
   and press **Save**. The popup confirms the fan it resolved.
4. Open a track page such as <https://babyford.bandcamp.com/track/chaser>,
   scroll to "supported by" and click **Rank by overlap with my collection**.

Notes:

- Temporary add-ons are removed when Firefox quits. Load it again next time.
- After editing a file, press **Reload** next to the add-on in `about:debugging`,
  then reload the Bandcamp tab. Background/content script logs are in the
  **Inspect** console of the add-on (background) and the page's web console
  (content script, prefixed `[bco]`).
- Firefox 127+ grants the `host_permissions` in the manifest at install time.
  If the popup says access to bandcamp.com is missing (older Firefox, or you
  revoked it), click **Allow access** in the popup, or enable it under
  `about:addons` → the extension → **Permissions**.
- If you have Node.js, `npx web-ext run` from this folder starts a throwaway
  Firefox profile with the extension loaded and hot-reloads on file changes.

## How it works

```
track/album page (content script)                 background event page
──────────────────────────────────                ─────────────────────────────
read data-tralbum + #collectors-data  ──msg──▶   resolveFan(username)      GET  bandcamp.com/<username>  (#pagedata blob → fan_id)
                                      ──msg──▶   getCollectors(...)        POST /api/tralbumcollectors/2/thumbs|reviews
                                      ──msg──▶   getFanLibrary(fan_id)     POST /api/fancollection/1/collection_items|wishlist_items
rank + render panel under "supported by"                                   (paged 500 at a time, cached in storage.local)
```

- **Who collected this item?** The page embeds the first 80 fans in
  `#collectors-data`; the background pages through the rest (and through
  written reviews, which are also purchasers) with the same token-based API
  the page uses. Bandcamp only exposes *purchasers* publicly; there is no
  public list of fans who merely wishlisted an item.
- **What does each fan have?** `collection_items` and `wishlist_items` return
  every public item of a fan with `tralbum_type`/`tralbum_id`/`album_id`.
- **"In common"** is counted per item of yours:
  - *exact*: same track or same album is in their collection or wishlist;
  - *album*: you have a track, they own the whole album it belongs to;
  - *track*: you have an album, they own at least one track from it.

  The table shows the total, how many you *both bought*, and an expandable
  list of the shared items.
- **Tags on fan pages** come from `GET /api/mobile/24/tralbum_details?tralbum_type=&tralbum_id=&band_id=`
  (the endpoint the Bandcamp mobile app uses; small JSON, no auth). Items are
  fetched lazily as they scroll into view, four at a time, and cached for a
  week. Collection items hold their text in `.collection-item-details-container`,
  the client-rendered wishlist items in `.item-details-container`; the tag box
  goes into whichever exists. New items that Bandcamp appends while scrolling are picked up by a
  `MutationObserver`.
- **Hidden wishlists.** Many fans hide their wishlist (`wishlist_data.hidden`
  on their fan page); the API then answers a bare `{"error": true}`. Such fans
  are compared on their collection alone and marked "(wishlist hidden)" in the
  table. Only a private *collection* makes a fan land in the skipped list.
- **Rate limiting.** Bandcamp throttles bursts with HTTP 429. Every request
  goes through one gate in the background script: at most one request starts
  per "minimum gap", whatever the parallelism, and a 429/5xx pauses the gate
  for everyone (for `Retry-After`, else 2 s/4 s/8 s) before the request is
  retried, four attempts in all. The status line says how often Bandcamp
  throttled the run. Fan libraries and "not public" answers are cached, so
  re-running on the same page costs almost no requests.
- Cross-origin requests have to come from the background script: content
  scripts obey the page's CORS rules and `bandcamp.com/api` sends no CORS
  headers, whereas an extension with host permissions is exempt.

## Settings (toolbar popup)

| Setting | Default | Meaning |
| --- | --- | --- |
| Username | – | Your fan page slug. Auto-filled from the page when you are logged in. |
| Count wishlisted items | on | Treat wishlist entries (yours or theirs) as items in common. |
| Max items per fan | 3000 | Stop paging a fan's library after this many items; such fans show a `+` after their count. |
| Parallel requests | 2 | How many fans are compared at once. |
| Minimum gap between requests | 400 ms | Enforced across *all* requests the extension makes (tag lookups on fan pages use a 100 ms gap, or this value if smaller). Raise it if fans get skipped with "rate limiting" errors. |
| Show item tags on fan pages | on | Feature 2. |
| Cache TTL | 24 h | Fan libraries are cached in `browser.storage.local`. "Clear cache" wipes them. |

## Layout

```
manifest.json        MV3 manifest (Firefox event-page background)
src/common.js        shared helpers (DOM builder, messaging, settings)
src/background.js    all HTTP calls, paging, caching, message handlers
src/content.js       track/album pages: button + results panel, ranking
src/fan_tags.js      fan pages: lazy tag chips per collection item
src/content.css      panel styles
src/popup.*          settings UI
icons/icon.svg
```

## Ideas for later

- Show the result in a sidebar (`sidebar_action`) or a dedicated tab instead
  of inline, so it can stay open while browsing.
- Link straight to a fan's shared items filtered on their page.
- Inverse view: from a fan's page, rank *their* items you do not have yet by
  how many of your top-overlap fans own them (recommendations).
- Chromium support: add a `background.service_worker` entry that
  `importScripts` the two background files.
