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

// ---------- request pacing ----------
// Bandcamp throttles bursts of API calls (HTTP 429). Every request made by
// this file goes through one gate: at most one request *starts* every
// `intervalMs`, whatever the content scripts' concurrency is, and a 429 or 5xx
// pauses the gate for everyone before the request is retried with a growing
// delay (honouring Retry-After when Bandcamp sends one).
const MAX_ATTEMPTS = 4;
const gate = {
  intervalMs: BCO.DEFAULT_SETTINGS.requestIntervalMs,
  nextAt: 0, // earliest time the next request may start
  chain: Promise.resolve(), // serialises slot acquisition
  throttled: 0, // 429/5xx responses seen since the background started
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

BCO.getSettings().then((s) => (gate.intervalMs = s.requestIntervalMs));
browser.storage.onChanged.addListener((changes, area) => {
  const next = changes.settings?.newValue?.requestIntervalMs;
  if (area === "local" && Number.isFinite(next)) gate.intervalMs = next;
});

function acquireSlot(intervalMs = gate.intervalMs) {
  const turn = gate.chain.then(async () => {
    let wait;
    // Re-check after sleeping: a 429 elsewhere may have pushed nextAt further out.
    while ((wait = gate.nextAt - Date.now()) > 0) await sleep(wait);
    gate.nextAt = Date.now() + intervalMs;
  });
  gate.chain = turn.catch(() => {});
  return turn;
}

function pauseAll(ms) {
  gate.nextAt = Math.max(gate.nextAt, Date.now() + ms);
}

function retryDelayMs(res, attempt) {
  const retryAfter = Number(res.headers.get("Retry-After"));
  if (retryAfter > 0) return Math.min(retryAfter * 1000, 60_000);
  return Math.min(2000 * 2 ** (attempt - 1), 30_000); // 2 s, 4 s, 8 s, ...
}

class ApiError extends Error {
  // unavailable: the resource exists but is not public (private collection,
  // hidden wishlist, ...). Retrying will not help and callers may treat it
  // as "nothing to see here" instead of a failure.
  // transient: Bandcamp said come back later; callers should fail the fan.
  constructor(message, { status = null, unavailable = false, transient = false } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.unavailable = unavailable;
    this.transient = transient;
  }
}

// opts.intervalMs overrides the gap this request reserves after itself.
async function pacedFetch(url, init, { intervalMs } = {}) {
  for (let attempt = 1; ; attempt++) {
    await acquireSlot(intervalMs);
    const res = await fetch(url, { credentials: "omit", ...init });
    if (res.status !== 429 && res.status < 500) return res;
    gate.throttled++;
    const delay = retryDelayMs(res, attempt);
    pauseAll(delay);
    if (attempt >= MAX_ATTEMPTS) {
      throw new ApiError(
        `Bandcamp is rate limiting us (HTTP ${res.status}), gave up after ${attempt} attempts`,
        { status: res.status, transient: true }
      );
    }
  }
}

async function parseJSON(res, url) {
  if (res.status === 403 || res.status === 404) {
    throw new ApiError(`not available (HTTP ${res.status})`, { status: res.status, unavailable: true });
  }
  if (!res.ok) throw new ApiError(`HTTP ${res.status} from ${url}`, { status: res.status });
  const data = await res.json();
  if (data && data.error) {
    // Bandcamp answers a bare {"error": true} (HTTP 200) for hidden wishlists
    // and private collections.
    const msg = data.error_message || data.error_type;
    throw new ApiError(msg || "not public (private or hidden)", { status: res.status, unavailable: !msg });
  }
  return data;
}

async function postJSON(url, body) {
  const res = await pacedFetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return parseJSON(res, url);
}

async function getJSON(url, opts) {
  return parseJSON(await pacedFetch(url, undefined, opts), url);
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
  const res = await pacedFetch(url);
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
    wishlistHidden: Boolean(page.wishlist_data?.hidden),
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
  let section;
  try {
    section = await fetchSection(endpoint, fanId, maxItems);
  } catch (err) {
    if (!err.unavailable) throw err;
    // Private collection / hidden wishlist: cache that as well, there is no
    // point in asking again on the next run.
    section = { items: [], truncated: false, hidden: true };
  }
  const entry = { ...section, ts: Date.now(), maxItems };
  await browser.storage.local.set({ [key]: entry });
  return entry;
}

// fanId -> { collection: [...], wishlist: [...], wishlistHidden, truncated, fetchedAt }
// Throws when the collection itself is private; a hidden wishlist (quite
// common) just comes back empty with wishlistHidden set.
async function getFanLibrary({ fanId, includeWishlist, maxItemsPerFan, cacheTtlHours }) {
  const ttlMs = (cacheTtlHours ?? 24) * 3600 * 1000;
  const max = maxItemsPerFan ?? 3000;
  const collection = await cachedSection("collection_items", fanId, max, ttlMs);
  if (collection.hidden) throw new ApiError("collection is private", { unavailable: true });
  const wishlist = includeWishlist
    ? await cachedSection("wishlist_items", fanId, max, ttlMs)
    : { items: [], truncated: false, ts: Date.now() };
  return {
    collection: collection.items,
    wishlist: wishlist.items,
    wishlistHidden: Boolean(wishlist.hidden),
    truncated: collection.truncated || wishlist.truncated,
    fetchedAt: Math.min(collection.ts, wishlist.ts),
  };
}

// Tags of one track/album via the (public) mobile API. Cached for a week:
// tags practically never change. These are small GETs fired as items scroll
// into view, so they get a shorter gap than the library paging (never longer
// than the configured one).
const TAGS_TTL_MS = 7 * 24 * 3600 * 1000;
const TAGS_INTERVAL_MS = 100;
async function getTralbumTags({ tralbumType, tralbumId, bandId }) {
  const key = `tags:${tralbumType}${tralbumId}`;
  const stored = (await browser.storage.local.get(key))[key];
  if (stored && Date.now() - stored.ts < TAGS_TTL_MS) return stored.tags;

  const params = new URLSearchParams({ tralbum_type: tralbumType, tralbum_id: String(tralbumId) });
  if (bandId) params.set("band_id", String(bandId));
  const url = `${API}/mobile/24/tralbum_details?${params}`;
  const data = await getJSON(url, { intervalMs: Math.min(gate.intervalMs, TAGS_INTERVAL_MS) });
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
    (result) => sendResponse({ ok: true, result, throttled: gate.throttled }),
    (err) => sendResponse({ ok: false, error: err?.message || String(err), throttled: gate.throttled })
  );
  return true; // keep the channel open for the async response
});
