// Shared by the background script, the content script and the popup.
// Firefox exposes the promise-based `browser` namespace; Chromium only has
// `chrome` (which is promise-based in MV3 too), so alias it.
globalThis.browser ??= globalThis.chrome;

const BCO = {
  DEFAULT_SETTINGS: {
    // Your Bandcamp fan username, i.e. the last part of https://bandcamp.com/<username>.
    username: "",
    // Count items that are only on a wishlist (yours or theirs) as "in common".
    includeWishlist: true,
    // Stop paging through a fan's collection/wishlist after this many items.
    // Keeps a handful of fans with 10k+ item collections from dominating the run.
    maxItemsPerFan: 3000,
    // How many fans are fetched in parallel. Bandcamp throttles bursts
    // (HTTP 429), so this stays low; the request gap below is what really
    // bounds the request rate.
    concurrency: 2,
    // Minimum time between two requests to bandcamp.com, across everything
    // the extension does (enforced in the background script).
    requestIntervalMs: 400,
    // Fan libraries are cached in browser.storage.local for this long.
    cacheTtlHours: 24,
    // Show each item's tags on fan pages (collection / wishlist grids).
    showTags: true,
  },

  async getSettings() {
    const stored = await browser.storage.local.get("settings");
    return { ...BCO.DEFAULT_SETTINGS, ...(stored.settings || {}) };
  },

  async saveSettings(settings) {
    await browser.storage.local.set({ settings });
  },

  // Tiny DOM builder: BCO.el("a", { class: "x", href: "...", text: "label", onclick: fn }, ...children)
  el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null) continue;
      if (k === "class") node.className = v;
      else if (k === "text") node.textContent = v;
      else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v);
    }
    for (const c of children) if (c != null) node.append(c);
    return node;
  },

  // How many throttled (HTTP 429/5xx) responses the background has seen so
  // far; updated from every response envelope so UIs can mention it.
  throttled: 0,

  // Ask the background script to do something; throws on error.
  async call(type, payload = {}) {
    const r = await browser.runtime.sendMessage({ type, ...payload });
    if (!r) throw new Error("no response from the background script");
    if (Number.isFinite(r.throttled)) BCO.throttled = r.throttled;
    if (!r.ok) throw new Error(r.error);
    return r.result;
  },

  fanUrl(username) {
    return `https://bandcamp.com/${encodeURIComponent(username)}`;
  },

  // Library items are stored compactly as arrays:
  // [tralbumType ("t"|"a"), tralbumId, albumId|null, title, bandName, url]
  compactItem(item) {
    return [
      item.tralbum_type,
      item.tralbum_id,
      item.album_id ?? null,
      item.item_title ?? "",
      item.band_name ?? "",
      item.item_url ?? "",
    ];
  },
};
