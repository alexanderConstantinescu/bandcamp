// Content script for fan pages (https://bandcamp.com/<username>): shows each
// collection / wishlist item's tags inside its details box, just above the
// "wishlist · buy now" actions.
//
// Items are annotated lazily: a placeholder is inserted immediately, the tags
// are fetched only once the item scrolls near the viewport, a few at a time.
// Bandcamp appends more items as you scroll, so a MutationObserver picks
// those up as well.
(() => {
  "use strict";
  if (location.hostname !== "bandcamp.com") return; // fan pages live on the apex domain
  if (!document.querySelector(".collection-item-container, #fan-container, .fan-bio-inner")) return;

  const el = BCO.el;
  const call = BCO.call;
  const ITEM = ".collection-item-container";
  const CONCURRENCY = 4;

  const queue = [];
  let active = 0;

  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        io.unobserve(e.target);
        queue.push(e.target);
      }
      pump();
    },
    { rootMargin: "800px 0px" }
  );

  function pump() {
    while (active < CONCURRENCY && queue.length) {
      const container = queue.shift();
      active++;
      fill(container).finally(() => {
        active--;
        pump();
      });
    }
  }

  function annotate(container) {
    if (container.dataset.bcoTags) return;
    // Collection items wrap their text in .collection-item-details-container,
    // the client-rendered wishlist items in .item-details-container.
    const details = container.querySelector(".collection-item-details-container, .item-details-container");
    if (!details) return;
    container.dataset.bcoTags = "pending";
    const box = el("div", { class: "bco-tags bco-tags-loading", text: "loading tags…" });
    const actions = details.querySelector(".collection-item-actions");
    if (actions) actions.before(box);
    else details.append(box);
    io.observe(container);
  }

  async function fill(container) {
    const box = container.querySelector(".bco-tags");
    if (!box) return;
    const { tralbumid, tralbumtype, bandid } = container.dataset;
    try {
      const tags = await call("getTralbumTags", {
        tralbumType: tralbumtype || "t",
        tralbumId: Number(tralbumid),
        bandId: bandid ? Number(bandid) : null,
      });
      box.classList.remove("bco-tags-loading");
      box.replaceChildren();
      if (!tags.length) {
        box.classList.add("bco-muted");
        box.textContent = "no tags";
      }
      for (const t of tags) {
        box.append(
          el("a", {
            class: "bco-tag" + (t.loc ? " bco-tag-loc" : ""),
            href: `https://bandcamp.com/tag/${encodeURIComponent(t.norm)}`,
            target: "_blank",
            rel: "noopener",
            text: t.name,
          })
        );
      }
      container.dataset.bcoTags = "done";
    } catch (err) {
      box.classList.remove("bco-tags-loading");
      box.classList.add("bco-muted");
      box.textContent = "tags unavailable";
      box.title = err.message || String(err);
      container.dataset.bcoTags = "error";
    }
  }

  function scan(root) {
    if (root.matches?.(ITEM)) annotate(root);
    for (const c of root.querySelectorAll?.(ITEM) ?? []) annotate(c);
  }

  BCO.getSettings().then((settings) => {
    if (!settings.showTags) return;
    scan(document);
    new MutationObserver((mutations) => {
      for (const m of mutations) {
        for (const n of m.addedNodes) if (n.nodeType === Node.ELEMENT_NODE) scan(n);
      }
    }).observe(document.body, { childList: true, subtree: true });
  });
})();
