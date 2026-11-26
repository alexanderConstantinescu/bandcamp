const ORIGINS = ["https://bandcamp.com/*", "https://*.bandcamp.com/*"];
const form = document.getElementById("settings");
const msg = document.getElementById("msg");
const whoami = document.getElementById("whoami");
const cacheEl = document.getElementById("cache");

function say(text, cls = "muted") {
  msg.textContent = text;
  msg.className = cls;
}

async function checkPermission() {
  const section = document.getElementById("permission");
  try {
    const granted = await browser.permissions.contains({ origins: ORIGINS });
    section.hidden = granted;
  } catch {
    section.hidden = true;
  }
}

document.getElementById("grant").addEventListener("click", async () => {
  await browser.permissions.request({ origins: ORIGINS });
  checkPermission();
});

async function load() {
  const s = await BCO.getSettings();
  form.username.value = s.username;
  form.includeWishlist.checked = s.includeWishlist;
  form.maxItemsPerFan.value = s.maxItemsPerFan;
  form.concurrency.value = s.concurrency;
  form.requestIntervalMs.value = s.requestIntervalMs;
  form.cacheTtlHours.value = s.cacheTtlHours;
  form.showTags.checked = s.showTags;
  showCache();
  if (s.username) resolve(s.username);
}

async function resolve(username) {
  whoami.textContent = "Looking up fan…";
  whoami.className = "muted";
  try {
    const me = await BCO.call("resolveFan", { username });
    const wishlist = me.wishlistHidden ? "wishlist hidden" : `${me.wishlistCount ?? "?"} wishlisted`;
    whoami.textContent = `✓ ${me.name} (${me.username}): ${me.collectionCount ?? "?"} items, ${wishlist}`;
    whoami.className = "ok";
  } catch (err) {
    whoami.textContent = `✗ ${err.message}`;
    whoami.className = "warn";
  }
}

async function showCache() {
  try {
    const st = await BCO.call("cacheStats");
    cacheEl.textContent = `Cache: ${st.fans} fan libraries, ${st.tags} tag lists, ${(st.bytes / 1024).toFixed(0)} KB`;
  } catch {
    cacheEl.textContent = "";
  }
}

form.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const settings = {
    username: form.username.value.trim().replace(/^@/, ""),
    includeWishlist: form.includeWishlist.checked,
    maxItemsPerFan: Math.max(100, Number(form.maxItemsPerFan.value) || 3000),
    concurrency: Math.min(8, Math.max(1, Number(form.concurrency.value) || 2)),
    requestIntervalMs: Math.min(5000, Math.max(0, Number(form.requestIntervalMs.value) || 0)),
    cacheTtlHours: Math.max(0, Number(form.cacheTtlHours.value) || 0),
    showTags: form.showTags.checked,
  };
  await BCO.saveSettings(settings);
  say("Saved.", "ok");
  if (settings.username) resolve(settings.username);
});

document.getElementById("clear").addEventListener("click", async () => {
  const r = await BCO.call("clearCache");
  say(`Removed ${r.removed} cached entries.`, "ok");
  showCache();
});

checkPermission();
load();
