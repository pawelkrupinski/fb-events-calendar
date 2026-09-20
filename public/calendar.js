/* global tui */
"use strict";

const COLORS = {
  group: "#3b5998", // FB blue
  organizer: "#e1306c", // accent pink
};

const LS_KEY = "fbcal.disabledSources"; // store the DISABLED set (empty = all on)
const LS_TAGS = "fbcal.selectedTags"; // store the SELECTED tags (empty = all on)
const LS_CITIES = "fbcal.selectedCities"; // SELECTED city keys (empty = all on)
const LS_HIDE_LONG = "fbcal.hideLong"; // hide events spanning more than 3 days
const LS_DARK = "fbcal.dark"; // dark mode toggle
const MAX_EVENT_MS = 3 * 24 * 60 * 60 * 1000; // 3 days

// Toast UI styles its grid with inline theme values rather than CSS variables,
// so dark mode is driven both by the page's `.dark` class (CSS vars below) and
// by these calendar themes applied via calendar.setTheme().
const DARK_THEME = {
  common: {
    backgroundColor: "#242526",
    border: "1px solid #3a3b3c",
    dayName: { color: "#b0b3b8" },
    holiday: { color: "#f0828c" },
    saturday: { color: "#9aa0ff" },
    today: { color: "#ffffff" },
    weekend: { backgroundColor: "#1c1e1f" },
    gridSelection: {
      backgroundColor: "rgba(129,140,248,0.12)",
      border: "1px solid #818cf8",
    },
  },
  month: {
    dayName: { borderLeft: "none", backgroundColor: "#242526" },
    dayExceptThisMonth: { color: "#65676b" },
    holidayExceptThisMonth: { color: "#7a4a4e" },
    weekend: { backgroundColor: "#1c1e1f" },
    moreView: {
      backgroundColor: "#242526",
      border: "1px solid #3a3b3c",
      boxShadow: "0 2px 6px rgba(0,0,0,0.6)",
    },
    moreViewTitle: { backgroundColor: "#242526" },
  },
  week: {
    dayName: {
      borderTop: "1px solid #3a3b3c",
      borderBottom: "1px solid #3a3b3c",
      borderLeft: "none",
      backgroundColor: "#242526",
    },
    weekend: { backgroundColor: "#1c1e1f" },
    today: { color: "#ffffff", backgroundColor: "rgba(129,140,248,0.12)" },
    pastTime: { color: "#65676b" },
    futureTime: { color: "#e4e6eb" },
    timeGridLeft: { backgroundColor: "#242526", borderRight: "1px solid #3a3b3c" },
    gridSelection: { color: "#818cf8" },
    nowIndicatorLabel: { color: "#818cf8" },
    nowIndicatorToday: { border: "1px solid #818cf8" },
  },
};

const LIGHT_THEME = {
  common: {
    backgroundColor: "white",
    border: "1px solid #e5e5e5",
    dayName: { color: "#333" },
    holiday: { color: "#ff4040" },
    saturday: { color: "#333" },
    today: { color: "#ffffff" },
    weekend: { backgroundColor: "inherit" },
    gridSelection: {
      backgroundColor: "rgba(81,92,230,0.05)",
      border: "1px solid #515ce6",
    },
  },
  month: {
    dayName: { borderLeft: "none", backgroundColor: "inherit" },
    dayExceptThisMonth: { color: "rgba(51,51,51,0.4)" },
    holidayExceptThisMonth: { color: "rgba(255,64,64,0.4)" },
    weekend: { backgroundColor: "inherit" },
    moreView: {
      backgroundColor: "white",
      border: "1px solid #d5d5d5",
      boxShadow: "0 2px 6px rgba(0,0,0,0.1)",
    },
    moreViewTitle: { backgroundColor: "inherit" },
  },
  week: {
    dayName: {
      borderTop: "1px solid #e5e5e5",
      borderBottom: "1px solid #e5e5e5",
      borderLeft: "none",
      backgroundColor: "inherit",
    },
    weekend: { backgroundColor: "inherit" },
    today: { color: "#333", backgroundColor: "rgba(81,92,230,0.05)" },
    pastTime: { color: "#bbb" },
    futureTime: { color: "#333" },
    timeGridLeft: { backgroundColor: "inherit", borderRight: "1px solid #e5e5e5" },
    gridSelection: { color: "#515ce6" },
    nowIndicatorLabel: { color: "#515ce6" },
    nowIndicatorToday: { border: "1px solid #515ce6" },
  },
};

// Apply the page class as early as the script runs to avoid a light flash.
let darkMode = localStorage.getItem(LS_DARK) === "1";
document.documentElement.classList.toggle("dark", darkMode);

/** True when the event spans strictly more than 3 days. */
function isLongEvent(ev) {
  if (!ev.end) return false;
  return new Date(ev.end).getTime() - new Date(ev.start).getTime() > MAX_EVENT_MS;
}

function escapeHtml(s) {
  return String(s).replace(
    /[&<>"']/g,
    (c) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[c],
  );
}

const LOCALE = "pl-PL";
// Toast UI weekday headers, indexed 0=Sunday … 6=Saturday.
const DAY_NAMES = ["Niedz.", "Pon.", "Wt.", "Śr.", "Czw.", "Pt.", "Sob."];

// ── Group filter ──────────────────────────────────────────────────────────────
/** Sources the user has switched OFF. Persisted so the choice survives reloads. */
const disabled = new Set(loadDisabled());
/** Tags the user has switched ON. Empty = no tag filtering (show all). */
const selectedTags = new Set(loadSelectedTags());
/** City keys switched ON. Empty = no city filtering (show all). */
const selectedCities = new Set(loadSelectedCities());
/** Whether to hide events spanning more than 3 days. */
let hideLong = localStorage.getItem(LS_HIDE_LONG) === "1";
/** Case-insensitive substring the title must contain. "" = no name filter. */
let searchQuery = "";
/** source URL → friendly label, for the event body. */
const labelBySource = new Map();

/**
 * When served at /c/:id this calendar is a single publisher's subpage: the
 * server returns only that channel's events, so the group filter is irrelevant
 * and hidden, and the page title becomes the channel's name.
 */
const PUBLISHER_ID = (location.pathname.match(/^\/c\/([^/?#]+)/) || [])[1] || null;

async function applyPublisherMode() {
  // Hide the per-group filter — the feed is already scoped to this publisher.
  const filters = document.getElementById("filters");
  if (filters) filters.classList.add("hidden");
  try {
    const res = await fetch("/api/publishers");
    if (!res.ok) return;
    const pub = (await res.json()).find((p) => p.id === PUBLISHER_ID);
    if (!pub) return;
    document.title = `${pub.label} — kanał`;
    const h1 = document.querySelector("header.topbar h1");
    if (h1) h1.textContent = `📣 ${pub.label}`;
  } catch {
    /* leave defaults */
  }
}

function loadDisabled() {
  try {
    return JSON.parse(localStorage.getItem(LS_KEY) || "[]");
  } catch {
    return [];
  }
}
function saveDisabled() {
  localStorage.setItem(LS_KEY, JSON.stringify([...disabled]));
}

function loadSelectedTags() {
  try {
    return JSON.parse(localStorage.getItem(LS_TAGS) || "[]");
  } catch {
    return [];
  }
}
function saveSelectedTags() {
  localStorage.setItem(LS_TAGS, JSON.stringify([...selectedTags]));
}

/** True if the event passes the current tag filter (none selected = all pass). */
function matchesTags(ev) {
  if (selectedTags.size === 0) return true;
  const tags = ev.extendedProps.tags || [];
  return tags.some((t) => selectedTags.has(t));
}

function loadSelectedCities() {
  try {
    return JSON.parse(localStorage.getItem(LS_CITIES) || "[]");
  } catch {
    return [];
  }
}
function saveSelectedCities() {
  localStorage.setItem(LS_CITIES, JSON.stringify([...selectedCities]));
}

/**
 * Stable city key — must match the backend's cityKey() so "Poznań"/"Poznan"
 * filter together. Folds diacritics + case (ł has no NFD form; mapped by hand).
 */
function cityKey(city) {
  return String(city)
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/ł/g, "l")
    .replace(/Ł/g, "l")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Filter token for events with no detectable city — the key of the
 * "(brak miasta)" chip. Must match NO_CITY_KEY in src/city.ts.
 */
const NO_CITY_KEY = "__NO_CITY__";

/** True if the event passes the city filter (none selected = all pass). */
function matchesCity(ev) {
  if (selectedCities.size === 0) return true;
  const city = ev.extendedProps.city;
  if (city == null || city === "") return selectedCities.has(NO_CITY_KEY);
  return selectedCities.has(cityKey(city));
}

/**
 * Build the tag-filter chips from /api/tags and wire the toggles. Hides the
 * whole section when no tags exist yet. Chips use "include" semantics: with
 * none selected nothing is filtered; selecting some shows only events carrying
 * at least one selected tag.
 */
async function buildTagFilters(onChange) {
  const section = document.getElementById("tag-filters");
  const listEl = document.getElementById("tag-list");
  const summaryEl = document.getElementById("tag-filters-summary");

  let tags = [];
  try {
    const res = await fetch("/api/tags");
    if (res.ok) tags = await res.json();
  } catch {
    /* leave empty */
  }

  if (tags.length === 0) {
    section.classList.add("hidden");
    return;
  }
  section.classList.remove("hidden");

  // Drop selected tags that no longer exist.
  const present = new Set(tags.map((t) => t.tag));
  for (const t of [...selectedTags]) if (!present.has(t)) selectedTags.delete(t);
  saveSelectedTags();

  function syncSummary() {
    summaryEl.textContent = selectedTags.size
      ? `(${selectedTags.size} wybrane)`
      : "(wszystkie)";
  }

  listEl.innerHTML = "";
  for (const { tag, count } of tags) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "tag-chip";
    chip.dataset.tag = tag;
    chip.setAttribute("aria-pressed", String(selectedTags.has(tag)));
    chip.classList.toggle("is-on", selectedTags.has(tag));
    chip.innerHTML = `${escapeHtml(tag)} <span class="tag-chip-count">${count}</span>`;
    chip.addEventListener("click", () => {
      if (selectedTags.has(tag)) selectedTags.delete(tag);
      else selectedTags.add(tag);
      chip.classList.toggle("is-on", selectedTags.has(tag));
      chip.setAttribute("aria-pressed", String(selectedTags.has(tag)));
      saveSelectedTags();
      syncSummary();
      onChange();
    });
    listEl.appendChild(chip);
  }
  syncSummary();
}

/**
 * Build the city-filter chips from /api/cities and wire the toggles. A leading
 * "Wszystkie" chip clears the selection (show all); each city chip toggles its
 * folded key. "Include" semantics: none selected = nothing filtered. Hides the
 * section when no cities exist yet.
 */
async function buildCityFilters(onChange) {
  const section = document.getElementById("city-filters");
  const listEl = document.getElementById("city-list");
  const summaryEl = document.getElementById("city-filters-summary");

  let cities = [];
  try {
    const res = await fetch("/api/cities");
    if (res.ok) cities = await res.json();
  } catch {
    /* leave empty */
  }

  if (cities.length === 0) {
    section.classList.add("hidden");
    return;
  }
  section.classList.remove("hidden");

  // Drop selected city keys that no longer exist.
  const present = new Set(cities.map((c) => c.key));
  for (const k of [...selectedCities]) if (!present.has(k)) selectedCities.delete(k);
  saveSelectedCities();

  function syncSummary() {
    summaryEl.textContent = selectedCities.size
      ? `(${selectedCities.size} wybrane)`
      : "(wszystkie)";
  }

  listEl.innerHTML = "";

  // "Wszystkie" chip — on when no city is selected; clicking it shows all.
  const allChip = document.createElement("button");
  allChip.type = "button";
  allChip.className = "tag-chip city-all";
  allChip.textContent = "Wszystkie";
  const syncAllChip = () =>
    allChip.classList.toggle("is-on", selectedCities.size === 0);
  allChip.addEventListener("click", () => {
    if (selectedCities.size === 0) return;
    selectedCities.clear();
    saveSelectedCities();
    for (const c of listEl.querySelectorAll(".city-chip")) {
      c.classList.remove("is-on");
      c.setAttribute("aria-pressed", "false");
    }
    syncAllChip();
    syncSummary();
    onChange();
  });
  listEl.appendChild(allChip);

  for (const { city, key, count } of cities) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "tag-chip city-chip";
    chip.dataset.cityKey = key;
    chip.setAttribute("aria-pressed", String(selectedCities.has(key)));
    chip.classList.toggle("is-on", selectedCities.has(key));
    chip.innerHTML = `${escapeHtml(city)} <span class="tag-chip-count">${count}</span>`;
    chip.addEventListener("click", () => {
      if (selectedCities.has(key)) selectedCities.delete(key);
      else selectedCities.add(key);
      chip.classList.toggle("is-on", selectedCities.has(key));
      chip.setAttribute("aria-pressed", String(selectedCities.has(key)));
      saveSelectedCities();
      syncAllChip();
      syncSummary();
      onChange();
    });
    listEl.appendChild(chip);
  }

  syncAllChip();
  syncSummary();
}

/** Build the checkbox list from /api/sources and wire up the toggles. */
async function buildFilters(onChange) {
  const listEl = document.getElementById("filter-list");
  const allEl = document.getElementById("filter-all");
  const summaryEl = document.getElementById("filters-summary");

  let sources = [];
  try {
    const res = await fetch("/api/sources");
    if (res.ok) sources = await res.json();
  } catch {
    /* leave empty */
  }

  for (const s of sources) labelBySource.set(s.source, s.label);

  // Drop any stale disabled entries no longer present.
  const present = new Set(sources.map((s) => s.source));
  for (const d of [...disabled]) if (!present.has(d)) disabled.delete(d);
  saveDisabled();

  listEl.innerHTML = "";
  for (const s of sources) {
    const row = document.createElement("label");
    row.className = "filter-row";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = !disabled.has(s.source);
    cb.dataset.source = s.source;
    // The name links to the group/organizer on Facebook. It sits inside the
    // <label>, but clicking an interactive descendant (a link) doesn't toggle
    // the checkbox (HTML label spec), so filtering still works.
    const text = document.createElement("a");
    text.className = "filter-label";
    text.textContent = s.label;
    text.href = s.source;
    text.target = "_blank";
    text.rel = "noopener";
    text.title = `Otwórz na Facebooku: ${s.label}`;
    const count = document.createElement("span");
    count.className = "filter-count";
    count.textContent = s.count;
    row.append(cb, text, count);
    listEl.appendChild(row);

    cb.addEventListener("change", () => {
      if (cb.checked) disabled.delete(s.source);
      else disabled.add(s.source);
      saveDisabled();
      syncAll();
      onChange();
    });
  }

  function syncAll() {
    const total = sources.length;
    const on = total - disabled.size;
    allEl.checked = on === total;
    allEl.indeterminate = on > 0 && on < total;
    summaryEl.textContent =
      on === total ? `(wszystkie ${total})` : `(${on}/${total})`;
  }

  allEl.addEventListener("change", () => {
    if (allEl.checked) disabled.clear();
    else for (const s of sources) disabled.add(s.source);
    saveDisabled();
    for (const cb of listEl.querySelectorAll("input[type=checkbox]")) {
      cb.checked = !disabled.has(cb.dataset.source);
    }
    syncAll();
    onChange();
  });

  syncAll();
}

// ── Event adapter ─────────────────────────────────────────────────────────────
/** Build the HTML shown in Toast UI's detail popup body. */
function detailBody(ev) {
  const p = ev.extendedProps;
  const parts = [];
  if (p.coverUrl)
    parts.push(
      `<img class="event-cover" src="${escapeHtml(p.coverUrl)}" alt="" />`,
    );
  if (p.attendees != null)
    parts.push(`<p class="event-meta">👥 ${p.attendees} odpowiedziało</p>`);
  const sourceLabel = labelBySource.get(p.source) || p.source;
  parts.push(
    `<p class="event-meta event-source">${
      p.sourceType === "group" ? "Grupa" : "Organizator"
    }: ${escapeHtml(sourceLabel)}</p>`,
  );
  if (p.tags && p.tags.length)
    parts.push(
      `<p class="event-tags">${p.tags
        .map((t) => `<span class="event-tag">${escapeHtml(t)}</span>`)
        .join("")}</p>`,
    );
  if (p.description)
    parts.push(
      `<p class="event-desc">${escapeHtml(p.description)}</p>`,
    );
  if (ev.url)
    parts.push(
      `<a class="event-link" target="_blank" rel="noopener" href="${escapeHtml(
        ev.url,
      )}">Otwórz na Facebooku ↗</a>`,
    );
  return parts.join("");
}

/** Turn an /api/events object into a Toast UI calendar event. */
function adaptEvent(ev) {
  const color = COLORS[ev.extendedProps.sourceType] || "#666";
  return {
    id: ev.id,
    calendarId: ev.extendedProps.sourceType,
    title: ev.title,
    start: ev.start,
    end: ev.end || ev.start,
    isReadOnly: true,
    location: ev.extendedProps.location || "",
    backgroundColor: color,
    borderColor: color,
    color: "#fff",
    body: detailBody(ev),
  };
}

// ── Calendar ────────────────────────────────────────────────────────────────
document.addEventListener("DOMContentLoaded", () => {
  const Calendar = tui.Calendar;
  const container = document.getElementById("calendar");
  const calendar = new Calendar(container, {
    defaultView: "month",
    useDetailPopup: true,
    isReadOnly: true,
    usageStatistics: false,
    gridSelection: false,
    week: {
      startDayOfWeek: 1,
      dayNames: DAY_NAMES,
      eventView: ["time"],
      taskView: false,
    },
    month: { startDayOfWeek: 1, dayNames: DAY_NAMES, visibleEventCount: 10 },
    calendars: [
      { id: "group", name: "Group", backgroundColor: COLORS.group },
      { id: "organizer", name: "Organizer", backgroundColor: COLORS.organizer },
    ],
    template: {
      // Polish replacement for the default "N more" overflow link.
      monthGridHeaderExceed(hidden) {
        return `+${hidden} więcej`;
      },
      // Polish weekday in the "more events" popup header (default is English,
      // e.g. "Mon"). `day` is 0=Sunday … 6=Saturday, matching DAY_NAMES.
      monthMoreTitleDate(moreTitle) {
        const { date, day } = moreTitle;
        return `<span class="toastui-calendar-more-title-date">${date}</span> <span class="toastui-calendar-more-title-day">${DAY_NAMES[day]}</span>`;
      },
    },
  });

  // Toast UI's detail popup closes on outside click via an overlay div, but
  // that overlay is only sized to the viewport at the moment the popup
  // opens (styles.css pins it to the viewport regardless of scroll to fix
  // that). It also never renders a close (×) button while isReadOnly is
  // set, as it is here — so inject our own once the popup appears, wired
  // to the same overlay click Toast UI already uses to close itself.
  const closeDetailPopup = () =>
    document.querySelector(".toastui-calendar-popup-overlay")?.click();
  new MutationObserver(() => {
    const popup = document.querySelector(".toastui-calendar-popup-container");
    if (!popup || popup.querySelector(".event-popup-close")) return;
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "event-popup-close";
    closeBtn.setAttribute("aria-label", "Zamknij");
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", closeDetailPopup);
    popup.appendChild(closeBtn);
  }).observe(document.body, { childList: true, subtree: true });

  // Dark mode — toggle the page class and the calendar's own theme together.
  function applyTheme() {
    document.documentElement.classList.toggle("dark", darkMode);
    calendar.setTheme(darkMode ? DARK_THEME : LIGHT_THEME);
  }
  applyTheme();

  const darkEl = document.getElementById("dark-mode");
  darkEl.checked = darkMode;
  darkEl.addEventListener("change", () => {
    darkMode = darkEl.checked;
    localStorage.setItem(LS_DARK, darkMode ? "1" : "0");
    applyTheme();
  });

  const titleEl = document.getElementById("cal-title");

  function updateTitle() {
    const d = calendar.getDate().toDate();
    if (calendar.getViewName() === "month") {
      titleEl.textContent = d.toLocaleString(LOCALE, {
        month: "long",
        year: "numeric",
      });
    } else {
      const s = calendar.getDateRangeStart().toDate();
      const e = calendar.getDateRangeEnd().toDate();
      const opts = { month: "short", day: "numeric" };
      titleEl.textContent = `${s.toLocaleDateString(
        LOCALE,
        opts,
      )} – ${e.toLocaleDateString(LOCALE, { ...opts, year: "numeric" })}`;
    }
  }

  /** Events fetched for the visible range, before client-side filtering. */
  let loadedEvents = [];

  /** Apply every active filter to the loaded events and (re)draw — no refetch,
   *  so name-search keystrokes re-filter the already-loaded range instantly. */
  function draw() {
    const q = searchQuery.trim().toLowerCase();
    const visible = loadedEvents.filter(
      (ev) =>
        (PUBLISHER_ID || !disabled.has(ev.extendedProps.source)) &&
        matchesTags(ev) &&
        matchesCity(ev) &&
        !(hideLong && isLongEvent(ev)) &&
        (!q || ev.title.toLowerCase().includes(q)),
    );
    calendar.clear();
    calendar.createEvents(visible.map(adaptEvent));
  }

  /** When refresh() last ran (epoch ms) — used to throttle focus refetches. */
  let lastRefreshAt = 0;

  /** Fetch the visible range, then draw through the active filters. */
  async function refresh() {
    lastRefreshAt = Date.now();
    updateTitle();
    const start = calendar.getDateRangeStart().toDate();
    const end = calendar.getDateRangeEnd().toDate();
    // Pad the end by a day — the range end is the start of the last visible day.
    const endPad = new Date(end.getTime() + 24 * 60 * 60 * 1000);
    try {
      let url = `/api/events?start=${encodeURIComponent(
        start.toISOString(),
      )}&end=${encodeURIComponent(endPad.toISOString())}`;
      if (PUBLISHER_ID) url += `&publisher=${encodeURIComponent(PUBLISHER_ID)}`;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      loadedEvents = await res.json();
      draw();
    } catch (err) {
      console.error("Failed to load events", err);
    }
  }

  // Navigation — drive Toast UI's prev/next/today through the buttons.
  document.getElementById("nav-prev").addEventListener("click", () => {
    calendar.prev();
    refresh();
  });
  document.getElementById("nav-next").addEventListener("click", () => {
    calendar.next();
    refresh();
  });
  document.getElementById("nav-today").addEventListener("click", () => {
    calendar.today();
    refresh();
  });

  // Search by event name — re-filters the loaded range as you type (no refetch).
  const searchEl = document.getElementById("event-search");
  searchEl.addEventListener("input", () => {
    searchQuery = searchEl.value;
    draw();
  });

  // "Hide 3+ day events" toggle — persisted across reloads.
  const hideLongEl = document.getElementById("hide-long");
  hideLongEl.checked = hideLong;
  hideLongEl.addEventListener("change", () => {
    hideLong = hideLongEl.checked;
    localStorage.setItem(LS_HIDE_LONG, hideLong ? "1" : "0");
    refresh();
  });

  // View switch (month / week).
  for (const btn of document.querySelectorAll(".view-btn")) {
    btn.addEventListener("click", () => {
      for (const b of document.querySelectorAll(".view-btn"))
        b.classList.toggle("is-active", b === btn);
      calendar.changeView(btn.dataset.view);
      refresh();
    });
  }

  // Initial draw, then refetch whenever the group/tag/city selection changes.
  refresh();
  // The group filter is only meaningful on the all-events calendar; a
  // publisher subpage is already scoped server-side, so hide it there.
  if (PUBLISHER_ID) applyPublisherMode();
  else buildFilters(() => refresh());
  buildTagFilters(() => refresh());
  buildCityFilters(() => refresh());

  // Keep a left-open tab fresh without adding idle load. The scraper updates
  // the DB every few hours, so a tab opened earlier would show a stale range
  // until manually reloaded. Rather than poll on a timer, refetch only when
  // the tab regains focus (you come back to it later) — so an idle or
  // backgrounded tab does no work at all. Throttle to once per 30s so rapid
  // tab-switching can't spam fetches, and skip while a detail popup is open so
  // the redraw can't close it mid-interaction.
  const REFRESH_THROTTLE_MS = 30 * 1000;
  const popupOpen = () =>
    document.querySelector('[class*="toastui-calendar-popup"]') != null;
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (popupOpen()) return;
    if (Date.now() - lastRefreshAt < REFRESH_THROTTLE_MS) return;
    refresh();
  });

  // Collapse/expand a filter panel by toggle/body element ids.
  function wirePanelToggle(toggleId, bodyId) {
    const toggle = document.getElementById(toggleId);
    const body = document.getElementById(bodyId);
    toggle.addEventListener("click", () => {
      const open = body.classList.toggle("collapsed");
      toggle.setAttribute("aria-expanded", String(!open));
    });
  }
  wirePanelToggle("filters-toggle", "filters-body");
  wirePanelToggle("tag-filters-toggle", "tag-filters-body");
  wirePanelToggle("city-filters-toggle", "city-filters-body");
});
