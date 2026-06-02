"use strict";

// Match the calendar/admin dark-mode persistence so the pages agree.
const LS_DARK = "fbcal.dark";
let darkMode = localStorage.getItem(LS_DARK) === "1";
document.documentElement.classList.toggle("dark", darkMode);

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

const statusEl = () => document.getElementById("status");
function setStatus(msg, isError) {
  const el = statusEl();
  el.textContent = msg;
  el.style.color = isError ? "#c0392b" : "";
}

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* no body */
  }
  if (!res.ok) {
    throw new Error((data && data.error) || `HTTP ${res.status}`);
  }
  return data;
}

// ── Chip editor (same behaviour as the admin page) ────────────────────────────
function chipEditor(tags, onChange) {
  const wrap = document.createElement("div");
  wrap.className = "chips";

  function render() {
    wrap.querySelectorAll(".chip").forEach((c) => c.remove());
    for (const tag of tags) {
      const chip = document.createElement("span");
      chip.className = "chip";
      chip.innerHTML = `${escapeHtml(tag)} <button type="button" aria-label="Usuń">×</button>`;
      chip.querySelector("button").addEventListener("click", () => {
        const i = tags.indexOf(tag);
        if (i >= 0) tags.splice(i, 1);
        render();
        onChange();
      });
      wrap.insertBefore(chip, input);
    }
  }

  const input = document.createElement("input");
  input.type = "text";
  input.className = "chip-input";
  input.placeholder = "dodaj tag…";

  function commit() {
    const parts = input.value
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    let added = false;
    for (const p of parts) {
      if (!tags.some((t) => t.toLowerCase() === p.toLowerCase())) {
        tags.push(p);
        added = true;
      }
    }
    input.value = "";
    if (added) {
      render();
      onChange();
    }
  }

  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === ",") {
      e.preventDefault();
      commit();
    } else if (e.key === "Backspace" && input.value === "" && tags.length) {
      tags.pop();
      render();
      onChange();
    }
  });
  input.addEventListener("blur", commit);

  wrap.appendChild(input);
  render();
  return wrap;
}

// ── Per-event row ─────────────────────────────────────────────────────────────
const DATE_FMT = new Intl.DateTimeFormat("pl-PL", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

/** One event with a per-event tag editor that auto-saves on every change. */
function eventRow(ev) {
  const row = document.createElement("div");
  row.className = "event-row";

  const meta = document.createElement("div");
  meta.className = "event-row-meta";
  const when = DATE_FMT.format(new Date(ev.start));
  const title = ev.url
    ? `<a href="${escapeHtml(ev.url)}" target="_blank" rel="noopener">${escapeHtml(ev.title)}</a>`
    : escapeHtml(ev.title);
  meta.innerHTML = `<span class="event-row-date">${escapeHtml(when)}</span> <span class="event-row-title">${title}</span>`;

  const status = document.createElement("span");
  status.className = "row-status";

  // Working copy; persist (replace) on every add/remove.
  const tags = [...ev.tags];
  let saving = false;
  async function persist() {
    if (saving) return;
    saving = true;
    status.textContent = "zapisuję…";
    status.style.color = "";
    try {
      const r = await api("POST", "/api/admin/events/tags", {
        fbid: ev.fbid,
        tags,
      });
      // Reflect the server's normalized set back into the editor.
      tags.length = 0;
      tags.push(...r.tags);
      status.textContent = "✓";
    } catch (err) {
      status.textContent = err.message;
      status.style.color = "#c0392b";
    } finally {
      saving = false;
    }
  }

  const editor = chipEditor(tags, persist);
  editor.classList.add("chips-sm");

  row.append(meta, editor, status);
  return row;
}

// ── Organizer card ────────────────────────────────────────────────────────────
function organizerCard(org) {
  const card = document.createElement("div");
  card.className = "source-card" + (org.count > 0 ? " clickable" : "");

  const tags = [...org.tags];

  const rowStatus = document.createElement("span");
  rowStatus.className = "row-status";
  function note(msg, isError) {
    rowStatus.textContent = msg;
    rowStatus.style.color = isError ? "#c0392b" : "";
  }

  // Head: "organizer" badge, name (linked to FB profile when known), count.
  const head = document.createElement("div");
  head.className = "source-head" + (org.count > 0 ? " clickable" : "");
  const nameHtml = org.url
    ? `<a href="${escapeHtml(org.url)}" target="_blank" rel="noopener">${escapeHtml(org.name)}</a>`
    : escapeHtml(org.name);
  head.innerHTML =
    (org.count > 0 ? `<span class="expand-caret">▸</span>` : "") +
    `<span class="source-type organizer">Org.</span>` +
    `<span class="source-title">${nameHtml}</span>` +
    `<span class="source-count">${org.count} wydarzeń</span>`;
  // Observed badge — toggled live by renderObserve() below.
  const observedBadge = document.createElement("span");
  observedBadge.className = "source-count";
  head.append(observedBadge);
  const urlEl = document.createElement("div");
  urlEl.className = "source-url";
  urlEl.textContent = org.url || "(brak linku do profilu)";

  // Body: tag editor + buttons.
  const body = document.createElement("div");
  body.className = "source-body";

  // Live tag box: every add/remove immediately saves the organizer's default
  // tags AND tags/detags all its events — no separate save/apply step. Edits
  // are serialized so a fast add-then-remove can't race.
  let saving = false;
  let pending = false;
  async function persistTags() {
    if (saving) {
      pending = true;
      return;
    }
    saving = true;
    note("zapisuję…");
    try {
      const r = await api("POST", "/api/admin/organizers/tags", {
        id: org.id,
        tags,
      });
      org.tags = [...r.tags];
      note(
        r.tagged || r.untagged
          ? `zapisano ✓ (+${r.tagged} / −${r.untagged} powiązań)`
          : "zapisano ✓",
      );
      // The save tagged/detagged this organizer's events server-side; refresh
      // the (lazy-loaded) event list so its per-event chips stay in sync.
      if (loaded) loadEvents();
    } catch (err) {
      note(err.message, true);
    } finally {
      saving = false;
      if (pending) {
        pending = false;
        persistTags();
      }
    }
  }

  const tagBox = document.createElement("div");
  tagBox.className = "tag-editor";
  const tagLabel = document.createElement("label");
  tagLabel.className = "tag-editor-label";
  tagLabel.textContent =
    "Tagi organizatora (dodanie/usunięcie od razu taguje/odznacza jego wydarzenia)";
  tagBox.append(tagLabel, chipEditor(tags, persistTags));

  const buttons = document.createElement("div");
  buttons.className = "source-buttons";

  const fetchBtn = document.createElement("button");
  fetchBtn.className = "btn";
  fetchBtn.textContent = "Pobierz wydarzenia";
  fetchBtn.disabled = !org.url;
  if (!org.url) fetchBtn.title = "Brak linku do profilu";

  const addBtn = document.createElement("button");
  addBtn.className = "btn";
  if (!org.url) addBtn.title = "Brak linku do profilu";

  const ignoreBtn = document.createElement("button");
  ignoreBtn.className = "btn btn-danger";

  // Reflect observe + ignore state on the head badge and the buttons. Watched
  // state is shown with a star: hollow ☆ when not watched, filled gold ★ when
  // watched (on the button and as a head badge), so it reads at a glance.
  function renderState() {
    observedBadge.innerHTML = org.ignored
      ? "🚫 ignorowany"
      : org.isSource
        ? '<span class="star on" aria-hidden="true">★</span>'
        : "";
    addBtn.innerHTML = org.isSource
      ? '<span class="star on" aria-hidden="true">★</span> Obserwujesz'
      : '<span class="star" aria-hidden="true">☆</span> Obserwuj';
    addBtn.title = !org.url
      ? "Brak linku do profilu"
      : org.isSource
        ? "Kliknij, aby przestać obserwować"
        : "Dodaj do obserwowanych";
    ignoreBtn.textContent = org.ignored ? "Przywróć" : "Ignoruj";
    // An ignored organizer has no events and shouldn't be fetched/watched.
    fetchBtn.disabled = !org.url || org.ignored;
    addBtn.disabled = !org.url || org.ignored;
    card.style.opacity = org.ignored ? "0.55" : "";
  }
  renderState();

  buttons.append(fetchBtn, addBtn, ignoreBtn, rowStatus);

  // Collapsible per-event list, lazy-loaded on first expand. The whole header
  // row is the toggle (clicking the profile link inside it still works).
  const eventsBox = document.createElement("div");
  eventsBox.className = "events-box hidden";
  const caret = head.querySelector(".expand-caret");
  let loaded = false;
  // Fetch (or re-fetch) the organizer's events and rebuild the rows. Also used
  // to refresh after an organizer-tag change so per-event chips stay current.
  async function loadEvents() {
    eventsBox.innerHTML = '<p class="row-status">Wczytuję…</p>';
    try {
      const events = await api(
        "GET",
        `/api/admin/organizers/events?id=${encodeURIComponent(org.id)}`,
      );
      eventsBox.innerHTML = "";
      for (const ev of events) eventsBox.appendChild(eventRow(ev));
      loaded = true;
    } catch (err) {
      eventsBox.innerHTML = `<p class="row-status" style="color:#c0392b">${escapeHtml(err.message)}</p>`;
      loaded = false;
    }
  }
  async function toggleEvents() {
    if (org.count === 0) return;
    const willOpen = eventsBox.classList.contains("hidden");
    eventsBox.classList.toggle("hidden");
    if (caret) caret.textContent = willOpen ? "▾" : "▸";
    if (willOpen && !loaded) await loadEvents();
  }
  // The whole card toggles the event list — except clicks on the interactive
  // controls (links, buttons, the tag editor) and inside the open events list.
  card.addEventListener("click", (e) => {
    if (e.target.closest("a, button, input, label, .tag-editor, .events-box")) {
      return;
    }
    toggleEvents();
  });

  body.append(tagBox, buttons);
  card.append(head, urlEl, body, eventsBox);

  // Queue a scrape of all this organizer's events (one-off, no watchlist).
  fetchBtn.addEventListener("click", async () => {
    fetchBtn.disabled = true;
    try {
      const r = await api("POST", "/api/admin/organizers/fetch-events", {
        id: org.id,
      });
      note(
        !r.queued
          ? "już w kolejce / w trakcie pobierania"
          : r.position === 0
            ? "pobieranie rozpoczęte ✓"
            : `dodano do kolejki ✓ (pozycja ${r.position})`,
      );
      refreshFetchStatus(); // reflect the new queue entry immediately
    } catch (err) {
      note(err.message, true);
    } finally {
      fetchBtn.disabled = false;
    }
  });

  // Toggle watchlist membership. Adding watches the organizer (active source);
  // "Przestań obserwować" un-watches it by marking that source inactive — its
  // already-scraped events stay, the scraper just won't revisit it.
  addBtn.addEventListener("click", async () => {
    addBtn.disabled = true;
    try {
      if (org.isSource) {
        await api("POST", "/api/admin/sources", {
          url: org.url,
          active: false,
        });
        org.isSource = false;
        note("przestano obserwować ✓");
      } else {
        const r = await api("POST", "/api/admin/organizers/add-source", {
          id: org.id,
        });
        org.isSource = true;
        note(
          r.alreadySource
            ? "już był na liście obserwowanych ✓"
            : "dodano do obserwowanych ✓ (pobierze się przy następnej synchronizacji)",
        );
      }
      renderState();
    } catch (err) {
      note(err.message, true);
    } finally {
      renderState();
    }
  });

  // Ignore / un-ignore. Ignoring deletes the organizer's events and stops
  // future ones being kept; un-ignoring just clears the flag.
  ignoreBtn.addEventListener("click", async () => {
    if (!org.ignored) {
      const ok = confirm(
        `Ignorować „${org.name}”?\n\n` +
          `Usunie to ${org.count} jego wydarzeń z kalendarza i nie będzie ` +
          `zapisywać przyszłych. Możesz to cofnąć przyciskiem „Przywróć”.`,
      );
      if (!ok) return;
    }
    ignoreBtn.disabled = true;
    try {
      const r = await api("POST", "/api/admin/organizers/ignore", {
        id: org.id,
        ignored: !org.ignored,
      });
      note(
        r.ignored
          ? `zignorowano ✓ (usunięto ${r.deleted} wydarzeń)`
          : "przywrócono ✓ (wróci przy następnym pobraniu)",
      );
      await loadOrganizers(); // refresh counts, sorting and the ignored section
    } catch (err) {
      note(err.message, true);
      ignoreBtn.disabled = false;
    }
  });

  return card;
}

// ── Fetch queue + recently-fetched panels ─────────────────────────────────────
const TIME_FMT = new Intl.DateTimeFormat("pl-PL", {
  hour: "2-digit",
  minute: "2-digit",
});

/** Short label for a source/profile URL — the path after the FB host. */
function shortUrl(url) {
  return String(url || "")
    .replace(/^https?:\/\/(www\.)?facebook\.com\//i, "")
    .replace(/\/+$/, "");
}

function queueRow(badge, label, url) {
  const row = document.createElement("div");
  row.className = "event-row";
  const meta = document.createElement("div");
  meta.className = "event-row-meta";
  meta.innerHTML =
    `<span class="event-row-date">${escapeHtml(badge)}</span> ` +
    `<span class="event-row-title">${escapeHtml(label || shortUrl(url))}</span>`;
  row.append(meta);
  return row;
}

function renderQueue(status) {
  const list = document.getElementById("queue-list");
  const summary = document.getElementById("queue-summary");
  const pending = status.pending || [];
  const parts = [];
  if (status.current) parts.push("pobieranie w toku");
  if (pending.length) parts.push(`${pending.length} w kolejce`);
  summary.textContent = parts.length ? `(${parts.join(", ")})` : "(bezczynna)";

  list.innerHTML = "";
  if (!status.current && pending.length === 0) {
    list.innerHTML = '<p class="row-status">Brak aktywnych pobrań.</p>';
    return;
  }
  if (status.current) {
    list.appendChild(queueRow("▶ teraz", status.current.label, status.current.url));
  }
  pending.forEach((j, i) => {
    list.appendChild(queueRow(`${i + 1}.`, j.label, j.url));
  });
}

function recentRow(ev) {
  const row = document.createElement("div");
  row.className = "event-row";
  const meta = document.createElement("div");
  meta.className = "event-row-meta";
  const when = DATE_FMT.format(new Date(ev.start));
  const title = ev.url
    ? `<a href="${escapeHtml(ev.url)}" target="_blank" rel="noopener">${escapeHtml(ev.title)}</a>`
    : escapeHtml(ev.title);
  const fetched = TIME_FMT.format(new Date(ev.scrapedAt * 1000));
  meta.innerHTML =
    `<span class="event-row-date">${escapeHtml(when)}</span> ` +
    `<span class="event-row-title">${title}</span> ` +
    `<span class="source-count">${escapeHtml(shortUrl(ev.source))} · pobrano ${escapeHtml(fetched)}</span>`;
  row.append(meta);
  return row;
}

function renderRecent(events) {
  const list = document.getElementById("recent-list");
  const summary = document.getElementById("recent-summary");
  summary.textContent = `(${events.length})`;
  list.innerHTML = "";
  if (events.length === 0) {
    list.innerHTML = '<p class="row-status">Nic nie pobrano w ostatniej godzinie.</p>';
    return;
  }
  for (const ev of events) list.appendChild(recentRow(ev));
}

// Was the queue active on the previous poll? Used to refresh the organizer list
// (its event counts) once a fetch finishes and the queue goes idle.
let queueWasActive = false;

async function refreshFetchStatus() {
  try {
    const [queue, recent] = await Promise.all([
      api("GET", "/api/admin/organizers/fetch-queue"),
      api("GET", "/api/admin/organizers/recent-events"),
    ]);
    renderQueue(queue);
    renderRecent(recent);
    const active = !!queue.current || (queue.pending || []).length > 0;
    if (queueWasActive && !active) loadOrganizers(); // counts changed — reload
    queueWasActive = active;
  } catch {
    /* transient — keep the last good render */
  }
}

// ── Page wiring ───────────────────────────────────────────────────────────────
let allOrganizers = [];

async function loadOrganizers() {
  try {
    allOrganizers = await api("GET", "/api/organizers");
  } catch (err) {
    setStatus(`Nie udało się wczytać organizatorów: ${err.message}`, true);
    return;
  }
  renderOrganizers();
}

/** Render the organizer cards filtered by the search box (name + url). */
function renderOrganizers() {
  const container = document.getElementById("organizers");
  const q = (document.getElementById("org-search")?.value || "")
    .trim()
    .toLowerCase();
  const list = q
    ? allOrganizers.filter((o) =>
        `${o.name} ${o.url || ""}`.toLowerCase().includes(q),
      )
    : allOrganizers;

  container.innerHTML = "";
  if (allOrganizers.length === 0) {
    container.innerHTML =
      '<p class="admin-status">Brak organizatorów. Po pobraniu wydarzeń (lub po uruchomieniu backfillu) pojawią się tutaj.</p>';
    setStatus("0 organizatorów");
    return;
  }
  if (list.length === 0) {
    container.innerHTML =
      '<p class="admin-status">Brak organizatorów pasujących do wyszukiwania.</p>';
  } else {
    for (const o of list) container.appendChild(organizerCard(o));
  }
  setStatus(
    q
      ? `${list.length} z ${allOrganizers.length} organizatorów`
      : `${allOrganizers.length} organizatorów`,
  );
}

// Collapse/expand a panel by toggle/body element ids (matches the calendar).
function wirePanelToggle(toggleId, bodyId) {
  const toggle = document.getElementById(toggleId);
  const body = document.getElementById(bodyId);
  toggle.addEventListener("click", () => {
    const open = body.classList.toggle("collapsed");
    toggle.setAttribute("aria-expanded", String(!open));
  });
}

document.addEventListener("DOMContentLoaded", () => {
  const darkEl = document.getElementById("dark-mode");
  darkEl.checked = darkMode;
  darkEl.addEventListener("change", () => {
    darkMode = darkEl.checked;
    localStorage.setItem(LS_DARK, darkMode ? "1" : "0");
    document.documentElement.classList.toggle("dark", darkMode);
  });

  wirePanelToggle("queue-toggle", "queue-body");
  wirePanelToggle("recent-toggle", "recent-body");

  document.getElementById("org-search").addEventListener("input", renderOrganizers);

  loadOrganizers();
  refreshFetchStatus();
  // Poll the queue + recently-fetched panels so they update live as jobs run.
  setInterval(refreshFetchStatus, 5000);
});
