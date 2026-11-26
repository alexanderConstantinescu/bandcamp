// Content script: runs on every *.bandcamp.com page, but only does something
// on track/album pages that have a "supported by" section. It adds a button
// there which, when clicked, ranks the collectors by overlap with your own
// collection + wishlist and renders the result in a panel below the section.
(() => {
  "use strict";

  const tralbumEl = document.querySelector("[data-tralbum]");
  const collectorsEl = document.getElementById("collectors-data");
  const section = document.querySelector(".collected-by");
  if (!tralbumEl || !collectorsEl || !section) return;

  let tralbum;
  let collectorsBlob;
  let pageData = {};
  try {
    tralbum = JSON.parse(tralbumEl.dataset.tralbum);
    collectorsBlob = JSON.parse(collectorsEl.dataset.blob);
    const pd = document.getElementById("pagedata");
    if (pd?.dataset.blob) pageData = JSON.parse(pd.dataset.blob);
  } catch (err) {
    console.warn("[bco] could not parse Bandcamp page data", err);
    return;
  }

  const tralbumType = tralbum.item_type === "track" ? "t" : "a";
  const tralbumId = tralbum.id;
  const loggedInUsername = pageData.identities?.fan?.username || "";

  const el = BCO.el;
  const call = BCO.call;

  function thumbUrl(imageId) {
    return imageId ? `https://f4.bcbits.com/img/${String(imageId).padStart(10, "0")}_42.jpg` : null;
  }

  // ---------- overlap computation ----------
  // Index a library (as returned by the background) for fast lookups.
  function buildIndex(lib, includeWishlist) {
    const items = new Map(); // "t123" -> item
    const albums = new Set(); // album ids the fan has as a whole album
    const trackAlbums = new Set(); // album ids the fan has at least one track of
    const add = (list, status) => {
      for (const [type, id, album, title, band, url] of list) {
        const key = type + id;
        if (!items.has(key)) items.set(key, { key, type, id, album, title, band, url, status });
        if (type === "a") albums.add(String(id));
        else if (album != null) trackAlbums.add(String(album));
      }
    };
    add(lib.collection, "owned");
    if (includeWishlist) add(lib.wishlist || [], "wanted");
    return { items, albums, trackAlbums };
  }

  // For every item of mine, decide whether the other fan has it too.
  //  exact : same track / same album
  //  album : I have a track, they have the whole album it belongs to
  //  track : I have an album, they have at least one track from it
  function overlap(mine, theirs) {
    const matches = [];
    for (const item of mine.items.values()) {
      const exact = theirs.items.get(item.key);
      let theirStatus = exact?.status;
      let via = "exact";
      if (!theirStatus && item.type === "t" && item.album != null && theirs.albums.has(String(item.album))) {
        theirStatus = "owned"; // whole album present (status detail not tracked per album)
        via = "album";
      }
      if (!theirStatus && item.type === "a" && theirs.trackAlbums.has(String(item.id))) {
        theirStatus = "owned";
        via = "track";
      }
      if (!theirStatus) continue;
      matches.push({ ...item, mine: item.status, theirs: theirStatus, via });
    }
    matches.sort((a, b) => a.band.localeCompare(b.band) || a.title.localeCompare(b.title));
    const bothOwned = matches.filter((m) => m.mine === "owned" && m.theirs === "owned").length;
    return { matches, total: matches.length, bothOwned };
  }

  async function runPool(items, concurrency, worker, isCancelled) {
    let next = 0;
    const runners = Array.from({ length: Math.max(1, concurrency) }, async () => {
      while (next < items.length && !isCancelled()) {
        const idx = next++;
        await worker(items[idx], idx);
      }
    });
    await Promise.all(runners);
  }

  // ---------- UI ----------
  const state = {
    running: false,
    cancelled: false,
    results: [], // { fan, total, bothOwned, matches, truncated, wishlistHidden }
    skipped: [], // { fan, error }
    me: null,
    collectors: [],
    done: 0,
  };

  const button = el("button", {
    class: "bco-button",
    type: "button",
    text: "Rank by overlap with my collection",
    onclick: () => start(),
  });
  (section.querySelector(".message") || section).append(button);

  const panel = el("div", { class: "bco-panel", hidden: "" });
  section.after(panel);

  function setStatus(text, { error = false } = {}) {
    let status = panel.querySelector(".bco-status");
    if (!status) {
      status = el("div", { class: "bco-status" });
      panel.prepend(status);
    }
    status.textContent = text;
    status.classList.toggle("bco-error", error);
  }

  function renderUsernamePrompt() {
    panel.hidden = false;
    panel.replaceChildren();
    const input = el("input", {
      class: "bco-input",
      type: "text",
      placeholder: "your Bandcamp username",
      value: loggedInUsername,
    });
    const form = el(
      "form",
      {
        class: "bco-form",
        onsubmit: async (ev) => {
          ev.preventDefault();
          const username = input.value.trim();
          if (!username) return;
          const settings = await BCO.getSettings();
          await BCO.saveSettings({ ...settings, username });
          start();
        },
      },
      el("label", { text: "Which Bandcamp fan are you? (the <username> in https://bandcamp.com/<username>) " }),
      input,
      el("button", { class: "bco-button", type: "submit", text: "Save & run" })
    );
    panel.append(form);
  }

  function renderProgress() {
    let bar = panel.querySelector(".bco-progress");
    if (!bar) {
      bar = el("progress", { class: "bco-progress", max: "1", value: "0" });
      panel.querySelector(".bco-status")?.after(bar);
    }
    bar.max = String(Math.max(1, state.collectors.length));
    bar.value = String(state.done);
  }

  function statusLabel(s) {
    return s === "owned" ? "owns" : "wants";
  }

  function renderResults() {
    let table = panel.querySelector(".bco-table");
    if (!table) {
      table = el(
        "table",
        { class: "bco-table" },
        el(
          "thead",
          {},
          el(
            "tr",
            {},
            el("th", { text: "#" }),
            el("th", { text: "Fan" }),
            el("th", { text: "In common", title: "Items you both have (owned or wishlisted)" }),
            el("th", { text: "Both own", title: "Items you both actually bought" }),
            el("th", { text: "" })
          )
        ),
        el("tbody")
      );
      panel.append(table);
    }
    const tbody = table.querySelector("tbody");
    const sorted = [...state.results].sort(
      (a, b) =>
        b.total - a.total ||
        b.bothOwned - a.bothOwned ||
        a.fan.username.localeCompare(b.fan.username)
    );
    const open = new Set(
      [...tbody.querySelectorAll("tr.bco-details:not([hidden])")].map((tr) => tr.dataset.fanId)
    );
    tbody.replaceChildren();
    sorted.forEach((r, i) => {
      const img = thumbUrl(r.fan.imageId);
      const fanCell = el(
        "td",
        { class: "bco-fan" },
        img ? el("img", { src: img, alt: "", width: "28", height: "28" }) : null,
        el("a", { href: BCO.fanUrl(r.fan.username), target: "_blank", rel: "noopener", text: r.fan.name }),
        r.fan.name !== r.fan.username ? el("span", { class: "bco-muted", text: ` ${r.fan.username}` }) : null,
        r.fan.review ? el("span", { class: "bco-badge", title: r.fan.review, text: "review" }) : null,
        r.wishlistHidden
          ? el("span", { class: "bco-muted", title: "This fan hides their wishlist; only their collection was compared", text: " (wishlist hidden)" })
          : null
      );
      const details = el("tr", { class: "bco-details", "data-fan-id": String(r.fan.fanId), hidden: open.has(String(r.fan.fanId)) ? null : "" },
        el("td", { colspan: "5" }, renderMatches(r))
      );
      const toggle = el("button", {
        class: "bco-link",
        type: "button",
        text: r.total ? "show" : "",
        onclick: () => {
          details.hidden = !details.hidden;
          toggle.textContent = details.hidden ? "show" : "hide";
        },
      });
      if (!details.hidden) toggle.textContent = "hide";
      const row = el(
        "tr",
        { class: r.total ? "" : "bco-zero" },
        el("td", { text: String(i + 1) }),
        fanCell,
        el("td", { class: "bco-num", text: String(r.total) + (r.truncated ? "+" : "") , title: r.truncated ? "This fan's library was only partially fetched (see maxItemsPerFan)" : null }),
        el("td", { class: "bco-num", text: String(r.bothOwned) }),
        el("td", {}, r.total ? toggle : null)
      );
      tbody.append(row, details);
    });
  }

  function renderMatches(r) {
    if (!r.matches.length) return el("em", { text: "nothing in common" });
    const list = el("ul", { class: "bco-matches" });
    for (const m of r.matches) {
      const via =
        m.via === "album" ? " (they own the whole album)" : m.via === "track" ? " (they own a track from it)" : "";
      list.append(
        el(
          "li",
          {},
          el("a", { href: m.url || "#", target: "_blank", rel: "noopener", text: m.title || "(untitled)" }),
          el("span", { class: "bco-muted", text: ` — ${m.band}` }),
          el("span", {
            class: "bco-muted",
            text: ` · you ${statusLabel(m.mine)}, they ${statusLabel(m.theirs)}${via}`,
          })
        )
      );
    }
    return list;
  }

  function renderFooter() {
    let footer = panel.querySelector(".bco-footer");
    if (!footer) {
      footer = el("div", { class: "bco-footer" });
      panel.append(footer);
    }
    footer.replaceChildren();
    if (state.skipped.length) {
      const list = el("ul", { class: "bco-skipped", hidden: "" });
      for (const s of state.skipped) {
        list.append(el("li", {}, el("a", { href: BCO.fanUrl(s.fan.username), target: "_blank", rel: "noopener", text: s.fan.username }), el("span", { class: "bco-muted", text: ` — ${s.error}` })));
      }
      const toggle = el("button", {
        class: "bco-link",
        type: "button",
        text: `${state.skipped.length} fan(s) skipped (private collection or error) — show`,
        onclick: () => {
          list.hidden = !list.hidden;
        },
      });
      footer.append(toggle, list);
    }
  }

  let renderScheduled = false;
  function scheduleRender() {
    if (renderScheduled) return;
    renderScheduled = true;
    requestAnimationFrame(() => {
      renderScheduled = false;
      renderProgress();
      renderResults();
      renderFooter();
    });
  }

  async function start() {
    if (state.running) {
      state.cancelled = true;
      return;
    }
    const settings = await BCO.getSettings();
    const username = settings.username || loggedInUsername;
    if (!username) {
      renderUsernamePrompt();
      return;
    }

    state.running = true;
    state.cancelled = false;
    state.results = [];
    state.skipped = [];
    state.done = 0;
    button.textContent = "Cancel";
    panel.hidden = false;
    panel.replaceChildren();

    try {
      setStatus(`Looking up ${username}…`);
      const me = await call("resolveFan", { username });
      state.me = me;

      setStatus(
        `Loading your collection (${me.collectionCount ?? "?"} items)` +
          (me.wishlistHidden ? " (your wishlist is hidden)…" : ` and wishlist (${me.wishlistCount ?? "?"} items)…`)
      );
      const myLib = await call("getFanLibrary", { fanId: me.fanId, ...settings });
      const mine = buildIndex(myLib, settings.includeWishlist);

      setStatus("Loading the full list of collectors…");
      const collectors = await call("getCollectors", {
        tralbumType,
        tralbumId,
        thumbs: collectorsBlob.thumbs || [],
        moreThumbs: Boolean(collectorsBlob.more_thumbs_available),
        reviews: collectorsBlob.reviews || [],
        moreReviews: Boolean(collectorsBlob.more_reviews_available),
      });
      state.collectors = collectors.filter((c) => c.fanId !== me.fanId);

      const throttledBefore = BCO.throttled;
      const throttleNote = () => {
        const n = BCO.throttled - throttledBefore;
        return n ? ` · Bandcamp throttled us ${n}×, slowing down` : "";
      };
      const label = () =>
        `Compared ${state.done}/${state.collectors.length} collectors against your ${mine.items.size} items` +
        throttleNote() +
        (state.cancelled ? " (cancelling…)" : "");
      setStatus(label());
      scheduleRender();

      await runPool(
        state.collectors,
        settings.concurrency,
        async (fan) => {
          try {
            const lib = await call("getFanLibrary", { fanId: fan.fanId, ...settings });
            const theirs = buildIndex(lib, settings.includeWishlist);
            const o = overlap(mine, theirs);
            state.results.push({ fan, ...o, truncated: lib.truncated, wishlistHidden: lib.wishlistHidden });
          } catch (err) {
            state.skipped.push({ fan, error: err.message || String(err) });
          }
          state.done++;
          setStatus(label());
          scheduleRender();
        },
        () => state.cancelled
      );

      setStatus(
        (state.cancelled ? "Cancelled. " : "Done. ") +
          `${state.results.length} collectors compared against ${mine.items.size} items of yours` +
          (settings.includeWishlist ? " (collection + wishlist)." : " (collection only).") +
          throttleNote()
      );
      scheduleRender();
    } catch (err) {
      console.error("[bco]", err);
      setStatus(`Error: ${err.message || err}`, { error: true });
    } finally {
      state.running = false;
      button.textContent = "Rank by overlap with my collection";
    }
  }
})();
