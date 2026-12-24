/* Releases plugin panel — release timeline, code growth, PR mix, README facts, fixes/issues, full tables.
 * Data: GET /api/plugins/releases/stats. Markdown report link: /api/releases/markdown (core compatibility route). */
import * as ui from "/ui.js";

const C = window.StudioCore;
const POLL_MS = 60000;

export function createPanel(ctx) {
  let root = null;
  let el = {};
  let active = false;
  let timer = null;
  let stats = null;
  let fetchError = null;
  let lastFetchAt = 0;
  let selectedRelease = null;
  let threadsMode = "first";
  let nerdOpen = false;
  let nerdDirty = true;

  function build() {
    root = ui.h("div", { class: "view releases-panel" });
    el.summary = ui.h("p", { class: "road-summary" });
    el.head = ui.panelHead({
      kicker: "Releases",
      title: "Releases",
      lead: null,
      actions: ui.link("/api/releases/markdown", "Markdown report", "header-link"),
      id: "road-title",
    });
    el.summary = ui.h("p", { class: "road-summary", id: "road-summary" });
    el.head.appendChild(el.summary);
    el.asof = ui.h("p", { class: "asof" });
    el.head.appendChild(el.asof);
    root.appendChild(el.head);

    el.errorBanner = ui.h("div", { class: "banner banner-error", role: "alert", hidden: true });
    el.staleBanner = ui.h("div", { class: "banner banner-warn", hidden: true });
    el.sourcesBanner = ui.h("div", { class: "banner banner-warn", hidden: true });
    root.appendChild(el.errorBanner);
    root.appendChild(el.staleBanner);
    root.appendChild(el.sourcesBanner);

    el.loading = ui.skeleton(4, true);
    root.appendChild(el.loading);

    el.content = ui.h("div", { class: "releases-content", hidden: true });

    // Releases timeline
    const journey = ui.h("section", { class: "journey", attrs: { "aria-labelledby": "journey-title" } });
    const jHead = ui.h("div", { class: "section-head" });
    jHead.appendChild(ui.h("h2", { id: "journey-title", text: "Releases" }));
    const controls = ui.h("div", { class: "trail-controls" });
    el.trailPrev = ui.h("button", { type: "button", class: "icon-btn", attrs: { "aria-label": "Earlier releases" } });
    el.trailPrev.appendChild(ui.icon("left", 18));
    el.trailNext = ui.h("button", { type: "button", class: "icon-btn", attrs: { "aria-label": "Later releases" } });
    el.trailNext.appendChild(ui.icon("right", 18));
    controls.appendChild(el.trailPrev);
    controls.appendChild(el.trailNext);
    jHead.appendChild(controls);
    journey.appendChild(jHead);
    el.trail = ui.h("div", { class: "trail", attrs: { role: "region", "aria-label": "Release timeline" } });
    el.detail = ui.h("div", { class: "road-detail", attrs: { "aria-live": "polite" } });
    journey.appendChild(el.trail);
    journey.appendChild(el.detail);
    el.content.appendChild(journey);

    // Road grid cards
    const grid = ui.h("div", { class: "road-grid" });
    const card = (kicker, title, id) => {
      const sec = ui.h("section", { class: "road-card", attrs: { "aria-labelledby": id } });
      sec.appendChild(ui.h("p", { class: "kicker", text: kicker }));
      sec.appendChild(ui.h("h2", { id, text: title }));
      const body = ui.h("div", { class: "road-card-body" });
      sec.appendChild(body);
      grid.appendChild(sec);
      return body;
    };
    el.terrainBody = card("Since v1.0.0", "Code growth", "terrain-title");
    el.threadsBody = card("What shipped", "PR mix", "threads-title");
    el.starsBody = card("Since v1.0.0", "Translations", "stars-title");
    el.bugsBody = card("Bugs", "Fixes & issues", "bugs-title");
    el.content.appendChild(grid);

    // Full tables toggle
    const nerd = ui.h("section", { class: "nerd", attrs: { "aria-labelledby": "nerd-title" } });
    const nerdHead = ui.h("div", { class: "nerd-head" });
    const copy = ui.h("div");
    copy.appendChild(ui.h("h2", { id: "nerd-title", text: "Full tables" }));
    copy.appendChild(ui.h("p", { class: "nerd-hint", text: "Cadence, every merged PR, issue list, v1.0.0 facts." }));
    nerdHead.appendChild(copy);
    el.nerdToggle = ui.h("button", { type: "button", class: "toggle", attrs: { "aria-expanded": "false", "aria-controls": "nerd-panel" } });
    const track = ui.h("span", { class: "toggle-track", attrs: { "aria-hidden": "true" } });
    track.appendChild(ui.h("span", { class: "toggle-thumb" }));
    el.nerdToggle.appendChild(track);
    el.nerdToggle.appendChild(ui.h("span", { class: "toggle-label", text: "Show tables" }));
    nerdHead.appendChild(el.nerdToggle);
    nerd.appendChild(nerdHead);
    el.nerdPanel = ui.h("div", { class: "nerd-panel", id: "nerd-panel", hidden: true });
    nerd.appendChild(el.nerdPanel);
    el.content.appendChild(nerd);
    root.appendChild(el.content);

    el.trailPrev.addEventListener("click", () => scrollTrail(-1));
    el.trailNext.addEventListener("click", () => scrollTrail(1));
    el.trail.addEventListener("scroll", updateTrailControls, { passive: true });
    el.nerdToggle.addEventListener("click", () => {
      nerdOpen = !nerdOpen;
      nerdDirty = true;
      renderNerdToggle();
      if (nerdOpen) renderNerd(stats);
    });
    window.addEventListener("resize", updateTrailControls);
  }

  function renderNerdToggle() {
    el.nerdToggle.setAttribute("aria-expanded", nerdOpen ? "true" : "false");
    el.nerdToggle.querySelector(".toggle-label").textContent = nerdOpen ? "Hide tables" : "Show tables";
    el.nerdPanel.hidden = !nerdOpen;
  }

  function reducedMotion() {
    return Boolean(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  }

  function renderAll(nextStats) {
    el.loading.hidden = true;
    el.errorBanner.hidden = true;
    el.staleBanner.hidden = true;
    el.sourcesBanner.hidden = true;
    if (fetchError) {
      el.errorBanner.hidden = false;
      el.errorBanner.textContent = "Could not load release stats: " + fetchError + (nextStats ? " — showing the last loaded snapshot." : "");
    }
    if (!nextStats) {
      el.content.hidden = true;
      el.summary.textContent = "Releases unavailable.";
      el.asof.textContent = "";
      if (fetchError) {
        el.errorBanner.hidden = false;
        el.errorBanner.textContent = "Could not load release stats: " + fetchError;
      }
      return;
    }
    el.asof.textContent = "As of " + C.fmtTime(nextStats.generated_at);
    ctx.setAsOf(nextStats.generated_at);
    if (nextStats.cache && nextStats.cache.stale) {
      el.staleBanner.hidden = false;
      el.staleBanner.textContent = "Showing cached snapshot from " + C.fmtTime(nextStats.generated_at) + (nextStats.cache.refresh_error ? " — refresh failed: " + nextStats.cache.refresh_error : "");
    }
    if (nextStats.status === "unavailable") {
      el.content.hidden = true;
      el.errorBanner.hidden = false;
      el.errorBanner.textContent = "Release stats unavailable: " + (nextStats.error || "unknown error");
      el.summary.textContent = "Releases can't be read right now.";
      return;
    }
    el.content.hidden = false;
    const summary = C.summarizeSources(nextStats.sources || {});
    if (summary.bad.length) {
      el.sourcesBanner.hidden = false;
      el.sourcesBanner.textContent = "Some sources were unavailable: " + summary.bad.map((b) => b.name + " (" + b.error + ")").join("; ") + ". Numbers that depend on them are shown as unavailable.";
    }
    const cadence = (nextStats.releases && nextStats.releases.cadence) || {};
    const sinceFirst = nextStats.since_first_release || {};
    const sinceLatest = nextStats.since_latest || {};
    const bits = [];
    if (cadence.count !== undefined) bits.push(cadence.count + " releases");
    if (cadence.first_tag && cadence.latest_tag) bits.push(cadence.first_tag + " → " + cadence.latest_tag);
    if (cadence.span_days !== undefined) bits.push("in " + C.fmtNum(cadence.span_days) + " days");
    if (sinceFirst.merged_pr_count !== undefined) bits.push(C.fmtNum(sinceFirst.merged_pr_count) + " PRs merged since " + (nextStats.initial_tag || "v1.0.0"));
    if (sinceLatest.count !== undefined) bits.push(C.fmtNum(sinceLatest.count) + " since " + (sinceLatest.latest_tag || "latest"));
    el.summary.textContent = bits.join(" · ");

    renderTrail(nextStats);
    renderTerrain(nextStats);
    renderThreads(nextStats);
    renderStars(nextStats);
    renderBugs(nextStats);
    nerdDirty = true;
    if (nerdOpen) renderNerd(nextStats);
  }

  // --- timeline ------------------------------------------------------------
  function renderTrail(nextStats) {
    const prevScroll = el.trail.scrollLeft;
    ui.clear(el.trail);
    const model = C.buildWaypoints(nextStats);
    if (!model.waypoints.length) {
      el.trail.appendChild(ui.emptyState({ title: "No app releases found", text: "This snapshot has no app release tags yet." }));
      ui.clear(el.detail);
      return;
    }
    let selected = selectedRelease;
    if (!selected || (selected !== "__next" && !model.waypoints.some((w) => w.tag === selected))) {
      selected = model.waypoints[model.waypoints.length - 1].tag;
    }
    const track = ui.h("div", { class: "trail-track" });
    model.waypoints.forEach((wp) => {
      const btn = ui.h("button", {
        type: "button",
        class: "waypoint" + (wp.tag === selected ? " is-active" : ""),
        dataset: { tag: wp.tag, first: wp.isFirst ? "true" : "false" },
        attrs: { "aria-pressed": wp.tag === selected ? "true" : "false", "aria-label": wp.tag + ", " + wp.fullDate + (wp.headline ? ", " + wp.headline : "") },
      });
      const top = ui.h("span", { class: "wp-top" });
      top.appendChild(ui.h("span", { class: "wp-dot" }));
      if (wp.gapLabel) top.appendChild(ui.h("span", { class: "wp-gap", text: wp.gapLabel }));
      btn.appendChild(top);
      btn.appendChild(ui.h("span", { class: "wp-date", text: wp.dateLabel }));
      btn.appendChild(ui.h("span", { class: "wp-tag", text: wp.tag }));
      btn.appendChild(ui.h("span", { class: "wp-headline", text: wp.headline || "No headline recorded for this release." }));
      btn.appendChild(ui.h("span", { class: "wp-prs", text: wp.prsMerged === null || wp.prsMerged === undefined ? "first release" : wp.prsMerged + " " + C.plural(wp.prsMerged, "PR") }));
      btn.addEventListener("click", () => { selectedRelease = wp.tag; renderTrail(stats); });
      track.appendChild(btn);
    });
    if (model.next) {
      const next = model.next;
      const nextBtn = ui.h("button", {
        type: "button",
        class: "waypoint is-next" + (selected === "__next" ? " is-active" : ""),
        dataset: { tag: "__next" },
        attrs: { "aria-pressed": selected === "__next" ? "true" : "false", "aria-label": "Next release, " + next.count + " merged PRs since " + next.afterTag },
      });
      const nTop = ui.h("span", { class: "wp-top" });
      nTop.appendChild(ui.h("span", { class: "wp-dot" }));
      nTop.appendChild(ui.h("span", { class: "wp-gap", text: next.count + " PRs" }));
      nextBtn.appendChild(nTop);
      nextBtn.appendChild(ui.h("span", { class: "wp-date", text: "no tag yet" }));
      nextBtn.appendChild(ui.h("span", { class: "wp-tag", text: "Next" }));
      nextBtn.appendChild(ui.h("span", { class: "wp-headline", text: next.count + " merged PRs since " + next.afterTag + " — waiting for the next tag." }));
      nextBtn.appendChild(ui.h("span", { class: "wp-prs", text: "ongoing bucket" }));
      nextBtn.addEventListener("click", () => { selectedRelease = "__next"; renderTrail(stats); });
      track.appendChild(nextBtn);
    }
    el.trail.appendChild(track);
    el.trail.scrollLeft = prevScroll;
    selectedRelease = selected;
    const activeBtn = track.querySelector(".waypoint.is-active");
    if (activeBtn) {
      const trailRect = el.trail.getBoundingClientRect();
      const btnRect = activeBtn.getBoundingClientRect();
      if (btnRect.left < trailRect.left + 8 || btnRect.right > trailRect.right - 8) {
        el.trail.scrollLeft = Math.max(0, el.trail.scrollLeft + (btnRect.left - trailRect.left) - 24);
      }
    }
    renderReleaseDetail(nextStats, selected);
    updateTrailControls();
  }

  function renderReleaseDetail(nextStats, selected) {
    ui.clear(el.detail);
    const model = C.buildWaypoints(nextStats);
    if (selected === "__next" && model.next) {
      const next = model.next;
      const head = ui.h("div", { class: "rd-head" });
      head.appendChild(ui.h("span", { class: "rd-tag", text: "Next release" }));
      head.appendChild(ui.h("span", { class: "rd-date", text: next.label + " · as of " + C.fmtTime(next.asOf) }));
      el.detail.appendChild(head);
      el.detail.appendChild(ui.h("p", { class: "rd-headline", text: next.count + " " + C.plural(next.count, "PR") + " merged since " + next.afterTag + " are waiting for the next tag." }));
      const cats = C.buildCategoryRows(next.byCategory);
      if (cats.rows.length) {
        const meta = ui.h("div", { class: "rd-meta" });
        cats.rows.slice(0, 6).forEach((row) => meta.appendChild(ui.chip(row.name + " " + row.count)));
        el.detail.appendChild(meta);
      }
      if (next.prs.length) el.detail.appendChild(renderPrList(next.prs, true));
      else el.detail.appendChild(ui.h("p", { class: "rd-note", text: "No PRs merged since " + next.afterTag + " yet." }));
      return;
    }
    const wp = model.waypoints.find((w) => w.tag === selected);
    if (!wp) {
      el.detail.appendChild(ui.h("p", { class: "rd-note", text: "Select a release to see its headline, PRs and notes." }));
      return;
    }
    const head = ui.h("div", { class: "rd-head" });
    head.appendChild(ui.h("span", { class: "rd-tag", text: wp.tag }));
    const dateBits = [wp.fullDate];
    if (wp.gap) dateBits.push(C.fmtGap(wp.gap.hours) + " after " + wp.gap.from);
    else if (wp.isFirst) dateBits.push("first release");
    head.appendChild(ui.h("span", { class: "rd-date", text: dateBits.join(" · ") }));
    if (wp.prerelease) head.appendChild(ui.chip("pre-release", "amber"));
    el.detail.appendChild(head);
    el.detail.appendChild(ui.h("p", { class: "rd-headline", text: wp.headline || "No headline recorded for this release." }));
    const meta = ui.h("div", { class: "rd-meta" });
    if (wp.prsMerged !== null && wp.prsMerged !== undefined) meta.appendChild(ui.chip(wp.prsMerged + " " + C.plural(wp.prsMerged, "PR") + " merged in this window"));
    if (wp.headlineSource) meta.appendChild(ui.chip("headline: " + wp.headlineSource.replace("_", " ")));
    el.detail.appendChild(meta);

    if (wp.isFirst) {
      const initial = nextStats.initial_release || {};
      const readme = initial.readme || {};
      const facts = [];
      if (readme.platforms && readme.platforms.length) facts.push(["Platforms", readme.platforms.join(", ")]);
      if (readme.translations !== null && readme.translations !== undefined) facts.push(["Translations", C.fmtNum(readme.translations) + " total · " + C.fmtNum(readme.bundled_translations) + " bundled + " + C.fmtNum(readme.one_click_packs) + " one-click packs"]);
      const verses = C.versesText(readme);
      if (verses) facts.push(["Verses", verses + (readme.cross_references ? " · " + C.fmtNum(readme.cross_references) + " cross-references" : "")]);
      if (facts.length) el.detail.appendChild(ui.kvList(facts));
      if (Array.isArray(readme.features) && readme.features.length) {
        const fl = ui.h("ul", { class: "nerd-list" });
        readme.features.slice(0, 8).forEach((feat) => {
          const li = ui.h("li");
          li.appendChild(ui.h("strong", { text: feat.name }));
          if (feat.detail) li.appendChild(document.createTextNode(" — " + feat.detail));
          fl.appendChild(li);
        });
        el.detail.appendChild(fl);
      }
    }
    if (wp.prs.length) {
      el.detail.appendChild(ui.h("p", { class: "rd-note", text: wp.prs.length + " PR" + (wp.prs.length === 1 ? "" : "s") + " bucketed into this release:" }));
      el.detail.appendChild(renderPrList(wp.prs, false));
    } else if (wp.isFirst) {
      el.detail.appendChild(ui.h("p", { class: "rd-note", text: "PRs aren't bucketed for the first release; the v1.0.0 facts above come from the README at the tag." }));
    } else if (wp.prNumbers && wp.prNumbers.length) {
      el.detail.appendChild(ui.h("p", { class: "rd-note", text: "PR titles for this window aren't in the snapshot (" + wp.prNumbers.length + " PRs listed)." }));
    } else {
      el.detail.appendChild(ui.h("p", { class: "rd-note", text: "No PRs were bucketed into this window." }));
    }
    if (wp.url) {
      const actions = ui.h("div", { class: "rd-actions" });
      actions.appendChild(ui.link(wp.url, "Release on GitHub →"));
      el.detail.appendChild(actions);
    }
  }

  function renderPrList(prs, scroll) {
    const list = ui.h("div", { class: "rd-list" + (scroll ? " rd-list-scroll" : ""), attrs: scroll ? { tabindex: "0", "aria-label": "Merged PRs in this bucket" } : null });
    prs.forEach((pr) => {
      const row = ui.h("div", { class: "rd-pr" });
      row.appendChild(ui.h("span", { class: "rd-pr-num", text: "#" + pr.number }));
      row.appendChild(pr.url && ui.safeHref(pr.url) ? ui.link(pr.url, pr.title || "", "rd-pr-title") : ui.h("span", { class: "rd-pr-title", text: pr.title || "" }));
      if (pr.category) row.appendChild(ui.h("span", { class: "rd-cat", text: pr.category }));
      list.appendChild(row);
    });
    return list;
  }

  function updateTrailControls() {
    if (!el.trail || !el.trailPrev) return;
    const max = Math.max(0, el.trail.scrollWidth - el.trail.clientWidth);
    el.trailPrev.disabled = el.trail.scrollLeft <= 2;
    el.trailNext.disabled = el.trail.scrollLeft >= max - 2;
  }

  function scrollTrail(direction) {
    const amount = 3 * 152 * direction;
    const left = el.trail.scrollLeft + amount;
    if (el.trail.scrollTo) {
      try { el.trail.scrollTo({ left, behavior: reducedMotion() ? "auto" : "smooth" }); }
      catch (_) { el.trail.scrollLeft = left; }
    } else {
      el.trail.scrollLeft = left;
    }
  }

  // --- cards ---------------------------------------------------------------
  function renderTerrain(nextStats) {
    const body = ui.clear(el.terrainBody);
    const growth = nextStats.growth || {};
    const initCode = growth.initial_code || {};
    const curCode = growth.current_code || {};
    if (!initCode.lines || !curCode.lines) {
      body.appendChild(ui.notice("Code growth unavailable in this snapshot."));
      return;
    }
    const shape = C.terrainShape(initCode.lines, curCode.lines, 320, 96);
    const chart = ui.svgEl("svg", { class: "terrain-svg", viewBox: "0 0 320 96", role: "img", "aria-label": "Code grew from " + C.fmtNum(initCode.lines) + " lines at v1.0.0 to " + C.fmtNum(curCode.lines) + " lines on main" });
    chart.appendChild(ui.svgEl("line", { class: "terrain-base", x1: 14, y1: 90, x2: 306, y2: 90 }));
    chart.appendChild(ui.svgEl("path", { class: "terrain-area", d: shape.area }));
    chart.appendChild(ui.svgEl("path", { class: "terrain-line", d: shape.line }));
    shape.anchors.forEach((a, i) => {
      chart.appendChild(ui.svgEl("circle", { class: "terrain-dot", cx: a.x, cy: a.y, r: 3.4 }));
      const label = ui.svgEl("text", { x: a.x, y: a.y - 7, "text-anchor": i === 0 ? "start" : "end" });
      label.textContent = a.label + " · " + C.fmtNum(a.value);
      chart.appendChild(label);
    });
    body.appendChild(chart);
    const figures = ui.h("div", { class: "terrain-figures" });
    figures.appendChild(ui.h("span", { class: "terrain-big", text: C.fmtNum(initCode.lines) + " → " + C.fmtNum(curCode.lines) + " lines" }));
    if (growth.lines_multiple) figures.appendChild(ui.chip(growth.lines_multiple + "× since v1.0.0", "amber"));
    body.appendChild(figures);
    const diff = growth.diff_since_initial;
    const subBits = [];
    if (diff) subBits.push("+" + C.fmtNum(diff.insertions) + " / −" + C.fmtNum(diff.deletions) + " across " + C.fmtNum(diff.files_changed) + " files");
    subBits.push(C.fmtNum(curCode.files) + " files now (" + curCode.swift_files + " Swift, " + curCode.kotlin_files + " Kotlin)");
    body.appendChild(ui.h("p", { class: "terrain-sub", text: subBits.join(" · ") }));
    body.appendChild(ui.h("p", { class: "terrain-sub", text: "Two anchors in this snapshot: v1.0.0 (tag) and main." }));
  }

  function renderThreads(nextStats) {
    const body = ui.clear(el.threadsBody);
    const first = nextStats.since_first_release || {};
    const latest = nextStats.since_latest || {};
    const mode = threadsMode === "latest" ? "latest" : "first";
    const source = mode === "latest" ? latest : first;
    const seg = ui.h("div", { class: "seg", attrs: { role: "group", "aria-label": "PR window" } });
    [["first", "Since v1.0.0 (" + C.fmtNum(first.merged_pr_count) + ")"], ["latest", "Since " + (latest.latest_tag || "latest") + " (" + C.fmtNum(latest.count) + ")"]].forEach(([key, label]) => {
      const btn = ui.h("button", { type: "button", text: label, attrs: { "aria-pressed": mode === key ? "true" : "false" } });
      btn.addEventListener("click", () => { threadsMode = key; renderThreads(stats); });
      seg.appendChild(btn);
    });
    body.appendChild(seg);
    const model = C.buildCategoryRows(source.by_category || {});
    if (!model.rows.length) {
      body.appendChild(ui.notice("No merged PRs in this window yet."));
    } else {
      const max = model.rows[0].count || 1;
      const list = ui.h("div", { class: "thread-list" });
      model.rows.forEach((row) => {
        const line = ui.h("div", { class: "thread-row" });
        line.appendChild(ui.h("span", { class: "thread-name", text: row.name }));
        const bar = ui.svgEl("svg", { class: "thread-bar", viewBox: "0 0 100 8", preserveAspectRatio: "none", "aria-hidden": "true" });
        bar.appendChild(ui.svgEl("rect", { class: "bar-bg", x: 0, y: 0, width: 100, height: 8, rx: 4 }));
        bar.appendChild(ui.svgEl("rect", { class: "bar-fill cat-" + row.cls, x: 0, y: 0, width: Math.max(2, Math.round((row.count / max) * 100)), height: 8, rx: 4 }));
        line.appendChild(bar);
        line.appendChild(ui.h("span", { class: "thread-count", text: row.count + " · " + row.pct + "%" }));
        list.appendChild(line);
      });
      body.appendChild(list);
    }
    const authors = source.by_author || {};
    const authorNames = Object.keys(authors);
    if (authorNames.length) body.appendChild(ui.h("p", { class: "thread-authors", text: authorNames.map((a) => a + " " + authors[a]).join(" · ") }));
    const external = mode === "first" ? (first.external_contributors || []) : [];
    if (external.length) {
      const ext = ui.h("p", { class: "thread-authors" });
      ext.appendChild(document.createTextNode("External: "));
      external.slice(0, 3).forEach((c, i) => {
        if (i) ext.appendChild(document.createTextNode(" · "));
        ext.appendChild(ui.h("span", { text: "#" + c.number + " " + c.author + " — " + C.truncate(c.title, 60) }));
      });
      body.appendChild(ext);
    }
  }

  function renderStars(nextStats) {
    const body = ui.clear(el.starsBody);
    const tr = (nextStats.growth && nextStats.growth.translations) || null;
    if (!tr || tr.initial === null || tr.initial === undefined || tr.current === null || tr.current === undefined) {
      body.appendChild(ui.notice("Translation growth unavailable in this snapshot."));
      return;
    }
    const delta = tr.delta !== null && tr.delta !== undefined ? Number(tr.delta) : Math.max(0, Number(tr.current) - Number(tr.initial));
    const points = C.constellationPoints(tr.current, delta);
    const chart = ui.svgEl("svg", {
      class: "stars-svg", viewBox: "0 0 320 140", role: "img",
      "aria-label": "Translations: " + tr.initial + " → " + tr.current + "; " + delta + " new highlighted in gold",
    });
    points.forEach((p) => chart.appendChild(ui.svgEl("circle", { class: "star" + (p.gold ? " star-gold" : ""), cx: p.x, cy: p.y, r: p.r })));
    const goldPoint = points.filter((p) => p.gold)[0];
    if (goldPoint) {
      const anchorEnd = goldPoint.x > 160;
      const label = ui.svgEl("text", {
        class: "star-label",
        x: anchorEnd ? goldPoint.x - 8 : goldPoint.x + 8,
        y: Math.max(12, Math.min(132, goldPoint.y + 3)),
        "text-anchor": anchorEnd ? "end" : "start",
      });
      label.textContent = C.newTranslationLabel(nextStats.growth && nextStats.growth.new_translations);
      chart.appendChild(label);
    }
    body.appendChild(chart);
    const figures = ui.h("div", { class: "stars-figures" });
    figures.appendChild(ui.h("span", { class: "stars-big", text: tr.initial + " → " + tr.current }));
    figures.appendChild(ui.chip("+" + delta + " new" + (delta === 1 ? " translation" : " translations"), "amber"));
    body.appendChild(figures);
    const newText = nextStats.growth && nextStats.growth.new_translations;
    body.appendChild(ui.h("p", { class: "stars-new", text: newText || "New translation recorded in the README since v1.0.0." }));
    const readme = (nextStats.current && nextStats.current.readme) || {};
    const subBits = [];
    if (readme.bundled_translations !== null && readme.bundled_translations !== undefined) subBits.push(readme.bundled_translations + " bundled + " + readme.one_click_packs + " one-click packs");
    const versesNow = C.versesText(readme);
    if (versesNow) subBits.push(versesNow);
    if (readme.cross_references) subBits.push(C.fmtNum(readme.cross_references) + " cross-references");
    if (subBits.length) body.appendChild(ui.h("p", { class: "stars-sub", text: subBits.join(" · ") }));
  }

  function renderBugs(nextStats) {
    const body = ui.clear(el.bugsBody);
    const bugs = nextStats.bugs || {};
    if (bugs.fix_prs_total === undefined && !bugs.issues) {
      body.appendChild(ui.notice("Bug and issue data unavailable in this snapshot."));
      return;
    }
    const figures = ui.h("div", { class: "bug-figures" });
    figures.appendChild(ui.h("span", { class: "bug-big", text: C.fmtNum(bugs.fix_prs_total) + " fix PRs" }));
    body.appendChild(figures);
    const fixes = bugs.fixes_by_platform || {};
    if (Object.keys(fixes).length) {
      const chips = ui.h("div", { class: "bug-chips" });
      Object.keys(fixes).forEach((platform) => { if (fixes[platform]) chips.appendChild(ui.chip(platform + " " + fixes[platform])); });
      body.appendChild(chips);
    }
    const issues = bugs.issues;
    if (!issues) {
      body.appendChild(ui.notice("GitHub issues unavailable in this snapshot."));
      return;
    }
    const label = issues.by_label || {};
    body.appendChild(ui.h("p", {
      class: "stars-sub",
      text: issues.total + " issues · " + issues.open + " open, " + issues.closed + " closed · " + (label.bug || 0) + " bug, " + (label.enhancement || 0) + " enhancement",
    }));
    const open = (issues.items || []).filter((i) => String(i.state).toUpperCase() === "OPEN").slice(0, 4);
    if (open.length) {
      const list = ui.h("div", { class: "bug-list" });
      open.forEach((issue) => {
        const row = ui.h("div", { class: "bug-item" });
        row.appendChild(ui.h("span", { class: "bug-state", dataset: { state: "open" }, text: "open" }));
        row.appendChild(ui.link(issue.url, "#" + issue.number + " " + (issue.title || "")));
        list.appendChild(row);
      });
      body.appendChild(list);
    }
  }

  // --- full tables ---------------------------------------------------------
  function scrollWrap(table, label) {
    return ui.h("div", { class: "table-wrap", attrs: { tabindex: "0", role: "region", "aria-label": label } }, table);
  }

  function renderNerd(nextStats) {
    const panel = ui.clear(el.nerdPanel);
    nerdDirty = false;
    if (!nextStats) {
      panel.appendChild(ui.notice("No stats snapshot loaded."));
      return;
    }
    const releases = (nextStats.releases && nextStats.releases.app) || [];
    const cadence = (nextStats.releases && nextStats.releases.cadence) || {};
    const packs = (nextStats.releases && nextStats.releases.packs) || [];

    const b1 = ui.h("section", { class: "nerd-block" });
    b1.appendChild(ui.h("h3", { text: "Releases & cadence" }));
    b1.appendChild(ui.kvList([
      ["App releases", (cadence.first_tag || "?") + " → " + (cadence.latest_tag || "?") + " · " + C.fmtNum(cadence.count) + " releases in " + C.fmtNum(cadence.span_days) + " days"],
      ["Releases per week", C.fmtNum(cadence.releases_per_week)],
      ["Gaps", "median " + C.fmtNum(cadence.median_gap_hours) + " h · mean " + C.fmtNum(cadence.mean_gap_hours) + " h · min " + C.fmtNum(cadence.min_gap_hours) + " h · max " + C.fmtNum(cadence.max_gap_hours) + " h"],
      ["Other tags (separate)", packs.length ? packs.map((p) => p.tag + " (" + C.fmtDate(p.time) + ")").join(", ") : "none"],
    ]));
    if (releases.length) {
      const gaps = {};
      (cadence.gaps || []).forEach((g) => { if (g && g.to) gaps[g.to] = g; });
      const table = ui.h("table");
      const thead = ui.h("thead");
      const hr = ui.h("tr");
      ["Release", "Time", "Gap", "PRs merged", "Headline"].forEach((h) => hr.appendChild(ui.h("th", { text: h })));
      thead.appendChild(hr);
      table.appendChild(thead);
      const tbody = ui.h("tbody");
      releases.forEach((rel) => {
        const tr = ui.h("tr");
        tr.appendChild(ui.h("td", { class: "mono nowrap", text: rel.tag }));
        tr.appendChild(ui.h("td", { class: "nowrap", text: C.fmtTime(rel.time) }));
        const gap = gaps[rel.tag];
        tr.appendChild(ui.h("td", { class: "num", text: gap ? gap.hours + " h (" + gap.days + " d)" : "—" }));
        tr.appendChild(ui.h("td", { class: "num", text: rel.prs_merged === null || rel.prs_merged === undefined ? "—" : String(rel.prs_merged) }));
        tr.appendChild(ui.h("td", { text: rel.headline || "—" }));
        tbody.appendChild(tr);
      });
      table.appendChild(tbody);
      b1.appendChild(scrollWrap(table, "Releases and cadence table"));
    }
    panel.appendChild(b1);

    const initial = nextStats.initial_release || {};
    const initReadme = initial.readme || {};
    const initCode = initial.code || {};
    const b2 = ui.h("section", { class: "nerd-block" });
    b2.appendChild(ui.h("h3", { text: "Initial release (v1.0.0)" }));
    if (!Object.keys(initReadme).length) {
      b2.appendChild(ui.notice("v1.0.0 README unavailable in this snapshot."));
    } else {
      b2.appendChild(ui.kvList([
        ["Released", C.fmtTime(initial.time)],
        ["Platforms", (initReadme.platforms || []).join(", ") || "unavailable"],
        ["Translations", C.fmtNum(initReadme.translations) + " total · " + C.fmtNum(initReadme.bundled_translations) + " bundled + " + C.fmtNum(initReadme.one_click_packs) + " one-click packs"],
        ["Verses", C.versesText(initReadme) || "unavailable"],
        ["Cross-references", C.fmtNum(initReadme.cross_references)],
        ["Code at tag", initCode.lines ? C.fmtNum(initCode.lines) + " lines · " + initCode.files + " files (" + initCode.swift_files + " Swift, " + initCode.kotlin_files + " Kotlin)" : "unavailable"],
      ]));
      if (initReadme.features && initReadme.features.length) {
        const ul = ui.h("ul", { class: "nerd-list" });
        initReadme.features.forEach((feat) => {
          const li = ui.h("li");
          li.appendChild(ui.h("strong", { text: feat.name }));
          if (feat.detail) li.appendChild(document.createTextNode(" — " + feat.detail));
          ul.appendChild(li);
        });
        b2.appendChild(ul);
      }
    }
    panel.appendChild(b2);

    function prTable(prs, label) {
      if (!prs.length) return ui.notice("No PRs in this bucket.");
      const t = ui.h("table");
      const th = ui.h("thead");
      const row = ui.h("tr");
      ["PR", "Title", "Author", "Category", "Merged"].forEach((l) => row.appendChild(ui.h("th", { text: l })));
      th.appendChild(row);
      t.appendChild(th);
      const tb = ui.h("tbody");
      prs.slice().reverse().forEach((pr) => {
        const tr = ui.h("tr");
        const tdNum = ui.h("td");
        if (pr.url && ui.safeHref(pr.url)) tdNum.appendChild(ui.link(pr.url, "#" + pr.number));
        else tdNum.textContent = "#" + pr.number;
        tr.appendChild(tdNum);
        tr.appendChild(ui.h("td", { text: pr.title || "" }));
        tr.appendChild(ui.h("td", { class: "mono", text: pr.author || "" }));
        tr.appendChild(ui.h("td", { text: pr.category || "" }));
        tr.appendChild(ui.h("td", { text: C.fmtDate(pr.merged_at) }));
        tb.appendChild(tr);
      });
      t.appendChild(tb);
      return scrollWrap(t, label);
    }

    const sinceFirst = nextStats.since_first_release || {};
    const b3 = ui.h("section", { class: "nerd-block" });
    b3.appendChild(ui.h("h3", { text: "All merged PRs since " + (nextStats.initial_tag || "v1.0.0") + " (" + (sinceFirst.prs || []).length + ")" }));
    b3.appendChild(prTable(sinceFirst.prs || [], "All merged PRs since first release"));
    panel.appendChild(b3);

    const sinceLatest = nextStats.since_latest || {};
    const b4 = ui.h("section", { class: "nerd-block" });
    b4.appendChild(ui.h("h3", { text: "Since " + (sinceLatest.latest_tag || "latest") + " → next release (" + (sinceLatest.prs || []).length + ")" }));
    const catRow = ui.h("div", { class: "bug-chips" });
    Object.keys(sinceLatest.by_category || {}).forEach((cat) => catRow.appendChild(ui.chip(cat + ": " + sinceLatest.by_category[cat])));
    b4.appendChild(catRow);
    b4.appendChild(prTable(sinceLatest.prs || [], "PRs merged since the latest release"));
    panel.appendChild(b4);

    const bugs = nextStats.bugs || {};
    const b5 = ui.h("section", { class: "nerd-block" });
    b5.appendChild(ui.h("h3", { text: "Bugs & issues" }));
    const fixRow = ui.h("div", { class: "bug-chips" });
    const fixes = bugs.fixes_by_platform || {};
    Object.keys(fixes).forEach((p) => fixRow.appendChild(ui.chip(p + ": " + fixes[p])));
    b5.appendChild(fixRow);
    const issues = bugs.issues;
    if (!issues) {
      b5.appendChild(ui.notice("GitHub issues unavailable in this snapshot."));
    } else {
      const issueLabels = issues.by_label || {};
      b5.appendChild(ui.h("p", {
        class: "terrain-sub",
        text: "GitHub issues: " + issues.total + " opened (" + (issueLabels.bug || 0) + " bug, " + (issueLabels.enhancement || 0) + " enhancement) · " + issues.closed + " closed, " + issues.open + " open",
      }));
      const t = ui.h("table");
      const th = ui.h("thead");
      const row = ui.h("tr");
      ["Issue", "State", "Labels", "Title"].forEach((l) => row.appendChild(ui.h("th", { text: l })));
      th.appendChild(row);
      t.appendChild(th);
      const tb = ui.h("tbody");
      (issues.items || []).forEach((issue) => {
        const tr = ui.h("tr");
        const tdNum = ui.h("td");
        if (issue.url && ui.safeHref(issue.url)) tdNum.appendChild(ui.link(issue.url, "#" + issue.number));
        else tdNum.textContent = "#" + issue.number;
        tr.appendChild(tdNum);
        const stateLower = String(issue.state || "").toLowerCase();
        tr.appendChild(ui.h("td", null, ui.chip(stateLower, stateLower === "open" ? "amber" : "good")));
        tr.appendChild(ui.h("td", { text: (issue.labels || []).join(", ") || "—" }));
        tr.appendChild(ui.h("td", { text: issue.title || "" }));
        tb.appendChild(tr);
      });
      t.appendChild(tb);
      b5.appendChild(scrollWrap(t, "Issues table"));
    }
    panel.appendChild(b5);
  }

  async function load(opts = {}) {
    try {
      const next = await ui.api.get("/api/plugins/releases/stats");
      stats = next;
      fetchError = null;
      lastFetchAt = Date.now();
      renderAll(stats);
    } catch (err) {
      const msg = (err && err.message) || "Request failed";
      const firstFail = !fetchError;
      fetchError = msg;
      if (stats && opts.silent) {
        el.errorBanner.hidden = false;
        el.errorBanner.textContent = "Could not refresh release stats: " + msg + " — showing the last loaded snapshot.";
        if (firstFail) {
          ctx.toast("Could not refresh releases — showing the last loaded snapshot.", "amber", 4200);
          ctx.announce("Releases refresh failed — showing the last loaded snapshot.");
        }
      } else if (!opts.silent) {
        renderAll(stats);
      }
    }
  }

  function schedule() {
    if (timer) window.clearTimeout(timer);
    if (!active) return;
    timer = window.setTimeout(async () => {
      if (!document.hidden) await load({ silent: true });
      schedule();
    }, POLL_MS);
  }

  return {
    async mount(container) {
      build();
      container.appendChild(root);
      await load();
      active = true;
      schedule();
    },
    onShow() {
      active = true;
      schedule();
      if (Date.now() - lastFetchAt > POLL_MS) load({ silent: true });
    },
    onHide() {
      active = false;
      if (timer) { window.clearTimeout(timer); timer = null; }
    },
    async onRefresh(payload) {
      if (payload && payload.release_stats) {
        stats = payload.release_stats;
        fetchError = null;
        lastFetchAt = Date.now();
        renderAll(stats);
      } else {
        await load();
      }
    },
    async refresh() {
      await load();
    },
    unmount() {
      active = false;
      if (timer) window.clearTimeout(timer);
      window.removeEventListener("resize", updateTrailControls);
    },
  };
}
