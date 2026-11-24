// Background (event page). Does every network request, because content
// scripts are bound by the page's CORS rules and bandcamp.com/api sends no
// CORS headers, while an extension with host permissions is not.
//
// All endpoints below are the ones the Bandcamp web app itself calls. None of
// them require authentication; we deliberately send requests without cookies
// so results are the same public view everyone gets.

const API = "https://bandcamp.com/api";
const PAGE_SIZE = 500;
// `older_than_token` is "<unix ts>:<item id>:<type>::". A timestamp far in the
// future makes the API start at the fan's newest item.
const FUTURE_TOKEN = "9999999999:0:a::";

async function postJSON(url, body) {
  const res = await fetch(url, {
    method: "POST",
    credentials: "omit",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  const data = await res.json();
  if (data && data.error) {
    throw new Error(data.error_message || data.error || `error from ${url}`);
  }
  return data;
}

function unescapeAttr(s) {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

// Pull the JSON out of <div id="pagedata" data-blob="..."> on a fan page.
function extractPageData(html) {
  const tag = html.match(/<div[^>]*\bid="pagedata"[^>]*>/);
  if (!tag) throw new Error("no #pagedata element on page");
  const blob = tag[0].match(/\bdata-blob="([^"]*)"/);
  if (!blob) throw new Error("#pagedata has no data-blob");
  return JSON.parse(unescapeAttr(blob[1]));
}

// username -> { fanId, username, name, collectionCount, wishlistCount }
async function resolveFan(username) {
  const url = BCO.fanUrl(username.trim().replace(/^@/, ""));
  const res = await fetch(url, { credentials: "omit" });
  if (res.status === 404) throw new Error(`no Bandcamp fan named "${username}"`);
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  const page = extractPageData(await res.text());
  const fan = page.fan_data;
  if (!fan || !fan.fan_id) throw new Error(`${url} is not a fan page`);
  return {
    fanId: fan.fan_id,
    username: fan.username,
    name: fan.name,
    collectionCount: page.collection_data?.item_count ?? null,
    wishlistCount: page.wishlist_data?.item_count ?? null,
  };
}

// Continue paging the "supported by" list (thumbs) and the written reviews
// from where the page left off. Both endpoints take the token of the last
// entry already shown.
async function pageCollectors(endpoint, tralbumType, tralbumId, initial, moreAvailable) {
  const out = [...initial];
  let more = moreAvailable;
  while (more && out.length) {
    const token = out[out.length - 1].token;
    const data = await postJSON(`${API}/tralbumcollectors/2/${endpoint}`, {
      tralbum_type: tralbumType,
      tralbum_id: tralbumId,
      token,
      count: PAGE_SIZE,
    });
    if (!data.results?.length) break;
    out.push(...data.results);
    more = data.more_available;
  }
  return out;
}

async function getCollectors({ tralbumType, tralbumId, thumbs, moreThumbs, reviews, moreReviews }) {
  const [allThumbs, allReviews] = await Promise.all([
    pageCollectors("thumbs", tralbumType, tralbumId, thumbs || [], moreThumbs),
    pageCollectors("reviews", tralbumType, tralbumId, reviews || [], moreReviews),
  ]);
  const byId = new Map();
  for (const f of [...allThumbs, ...allReviews]) {
    if (!byId.has(f.fan_id)) {
      byId.set(f.fan_id, {
        fanId: f.fan_id,
        username: f.username,
        name: f.name || f.username,
        imageId: f.image_id ?? null,
        review: f.why || null,
      });
    }
  }
  return [...byId.values()];
}

// One section ("collection_items" or "wishlist_items") of a fan's library.
async function fetchSection(endpoint, fanId, maxItems) {
  const items = [];
  let token = FUTURE_TOKEN;
  let more = true;
  let truncated = false;
  while (more) {
    const data = await postJSON(`${API}/fancollection/1/${endpoint}`, {
      fan_id: fanId,
      older_than_token: token,
      count: PAGE_SIZE,
    });
    for (const it of data.items || []) items.push(BCO.compactItem(it));
    more = Boolean(data.more_available) && Boolean(data.last_token);
    token = data.last_token;
    if (more && items.length >= maxItems) {
      truncated = true;
      break;
    }
  }
  return { items, truncated };
}

async function cachedSection(endpoint, fanId, maxItems, ttlMs) {
  const key = `${endpoint}:${fanId}`;
  const stored = (await browser.storage.local.get(key))[key];
  const fresh = stored && Date.now() - stored.ts < ttlMs;
  // A truncated cache entry is only good enough if it was cut at >= the limit we want now.
  if (fresh && (!stored.truncated || stored.maxItems >= maxItems)) return stored;
  const section = await fetchSection(endpoint, fanId, maxItems);
  const entry = { ...section, ts: Date.now(), maxItems };
  await browser.storage.local.set({ [key]: entry });
  return entry;
}

// fanId -> { collection: [...], wishlist: [...], truncated, fetchedAt }
async function getFanLibrary({ fanId, includeWishlist, maxItemsPerFan, cacheTtlHours }) {
  const ttlMs = (cacheTtlHours ?? 24) * 3600 * 1000;
  const max = maxItemsPerFan ?? 3000;
  const collection = await cachedSection("collection_items", fanId, max, ttlMs);
  const wishlist = includeWishlist
    ? await cachedSection("wishlist_items", fanId, max, ttlMs)
    : { items: [], truncated: false, ts: Date.now() };
  return {
    collection: collection.items,
    wishlist: wishlist.items,
    truncated: collection.truncated || wishlist.truncated,
    fetchedAt: Math.min(collection.ts, wishlist.ts),
  };
}

// Tags of one track/album via the (public) mobile API. Cached for a week:
// tags practically never change.
const TAGS_TTL_MS = 7 * 24 * 3600 * 1000;
async function getTralbumTags({ tralbumType, tralbumId, bandId }) {
  const key = `tags:${tralbumType}${tralbumId}`;
  const stored = (await browser.storage.local.get(key))[key];
  if (stored && Date.now() - stored.ts < TAGS_TTL_MS) return stored.tags;

  const params = new URLSearchParams({ tralbum_type: tralbumType, tralbum_id: String(tralbumId) });
  if (bandId) params.set("band_id", String(bandId));
  const url = `${API}/mobile/24/tralbum_details?${params}`;
  const res = await fetch(url, { credentials: "omit" });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  const data = await res.json();
  if (data?.error) throw new Error(data.error_message || String(data.error));
  const tags = (data.tags || []).map((t) => ({
    name: t.name,
    norm: t.norm_name,
    loc: Boolean(t.isloc),
  }));
  await browser.storage.local.set({ [key]: { ts: Date.now(), tags } });
  return tags;
}

const CACHE_PREFIXES = ["collection_items:", "wishlist_items:", "tags:"];
const isCacheKey = (k) => CACHE_PREFIXES.some((p) => k.startsWith(p));

async function clearCache() {
  const all = await browser.storage.local.get(null);
  const keys = Object.keys(all).filter(isCacheKey);
  await browser.storage.local.remove(keys);
  return { removed: keys.length };
}

async function cacheStats() {
  const all = await browser.storage.local.get(null);
  let fans = 0;
  let tags = 0;
  let bytes = 0;
  for (const [k, v] of Object.entries(all)) {
    if (k.startsWith("collection_items:")) fans++;
    if (k.startsWith("tags:")) tags++;
    if (isCacheKey(k)) bytes += JSON.stringify(v).length;
  }
  return { fans, tags, bytes };
}

const handlers = {
  resolveFan: (msg) => resolveFan(msg.username),
  getCollectors: (msg) => getCollectors(msg),
  getFanLibrary: (msg) => getFanLibrary(msg),
  getTralbumTags: (msg) => getTralbumTags(msg),
  clearCache: () => clearCache(),
  cacheStats: () => cacheStats(),
};

browser.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const handler = handlers[msg?.type];
  if (!handler) {
    sendResponse({ ok: false, error: `unknown message type ${msg?.type}` });
    return false;
  }
  handler(msg).then(
    (result) => sendResponse({ ok: true, result }),
    (err) => sendResponse({ ok: false, error: err?.message || String(err) })
  );
  return true; // keep the channel open for the async response
});
