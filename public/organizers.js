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
  card.className = "source-card";

  const tags = [...org.tags];

  const rowStatus = document.createElement("span");
  rowStatus.className = "row-status";
  function note(msg, isError) {
    rowStatus.textContent = msg;
    rowStatus.style.color = isError ? "#c0392b" : "";
  }

  // Head: "organizer" badge, name (linked to FB profile when known), count.
  const head = document.createElement("div");
  head.className = "source-head";
  const nameHtml = org.url
    ? `<a href="${escapeHtml(org.url)}" target="_blank" rel="noopener">${escapeHtml(org.name)}</a>`
    : escapeHtml(org.name);
  head.innerHTML =
    `<span class="source-type organizer">Org.</span>` +
    `<span class="source-title">${nameHtml}</span>` +
    `<span class="source-count">${org.count} wydarzeń</span>` +
    (org.isSource
      ? `<span class="source-count">obserwowany ✓</span>`
      : "");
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

  const eventsBtn = document.createElement("button");
  eventsBtn.className = "btn";
  eventsBtn.textContent = `▸ Wydarzenia (${org.count})`;
  eventsBtn.disabled = org.count === 0;

  const fetchBtn = document.createElement("button");
  fetchBtn.className = "btn";
  fetchBtn.textContent = "Pobierz wydarzenia";
  fetchBtn.disabled = !org.url;
  if (!org.url) fetchBtn.title = "Brak linku do profilu";

  const addBtn = document.createElement("button");
  addBtn.className = "btn";
  addBtn.textContent = org.isSource ? "Już obserwowany" : "Dodaj do obserwowanych";
  addBtn.disabled = org.isSource || !org.url;
  if (!org.url && !org.isSource) addBtn.title = "Brak linku do profilu";

  buttons.append(eventsBtn, fetchBtn, addBtn, rowStatus);

  // Collapsible per-event list, lazy-loaded on first expand.
  const eventsBox = document.createElement("div");
  eventsBox.className = "events-box hidden";
  let loaded = false;
  eventsBtn.addEventListener("click", async () => {
    const willOpen = eventsBox.classList.contains("hidden");
    eventsBox.classList.toggle("hidden");
    eventsBtn.textContent = `${willOpen ? "▾" : "▸"} Wydarzenia (${org.count})`;
    if (willOpen && !loaded) {
      loaded = true;
      eventsBox.innerHTML = '<p class="row-status">Wczytuję…</p>';
      try {
        const events = await api(
          "GET",
          `/api/admin/organizers/events?id=${encodeURIComponent(org.id)}`,
        );
        eventsBox.innerHTML = "";
        for (const ev of events) eventsBox.appendChild(eventRow(ev));
      } catch (err) {
        eventsBox.innerHTML = `<p class="row-status" style="color:#c0392b">${escapeHtml(err.message)}</p>`;
        loaded = false;
      }
    }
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

  // Add the organizer to the watchlist as an "organizer" source.
  addBtn.addEventListener("click", async () => {
    addBtn.disabled = true;
    try {
      const r = await api("POST", "/api/admin/organizers/add-source", {
        id: org.id,
      });
      org.isSource = true;
      addBtn.textContent = "Już obserwowany";
      note(
        r.alreadySource
          ? "już był na liście obserwowanych ✓"
          : "dodano do obserwowanych ✓ (pobierze się przy następnej synchronizacji)",
      );
    } catch (err) {
      note(err.message, true);
      addBtn.disabled = false;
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
async function loadOrganizers() {
  const container = document.getElementById("organizers");
  container.innerHTML = "";
  let organizers = [];
  try {
    organizers = await api("GET", "/api/organizers");
  } catch (err) {
    setStatus(`Nie udało się wczytać organizatorów: ${err.message}`, true);
    return;
  }
  if (organizers.length === 0) {
    container.innerHTML =
      '<p class="admin-status">Brak organizatorów. Po pobraniu wydarzeń (lub po uruchomieniu backfillu) pojawią się tutaj.</p>';
    return;
  }
  for (const o of organizers) container.appendChild(organizerCard(o));
  setStatus(`${organizers.length} organizatorów`);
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

  loadOrganizers();
  refreshFetchStatus();
  // Poll the queue + recently-fetched panels so they update live as jobs run.
  setInterval(refreshFetchStatus, 5000);
});
