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
  let dirty = false;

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

  const tagBox = document.createElement("div");
  tagBox.className = "tag-editor";
  const tagLabel = document.createElement("label");
  tagLabel.className = "tag-editor-label";
  tagLabel.textContent =
    "Tagi organizatora (zastosuj, aby otagować jego wydarzenia)";
  tagBox.append(
    tagLabel,
    chipEditor(tags, () => {
      dirty = true;
      note("niezapisane zmiany");
    }),
  );

  const buttons = document.createElement("div");
  buttons.className = "source-buttons";

  const saveBtn = document.createElement("button");
  saveBtn.className = "btn btn-primary";
  saveBtn.textContent = "Zapisz tagi";

  const applyBtn = document.createElement("button");
  applyBtn.className = "btn";
  applyBtn.textContent = `Otaguj ${org.count} wydarzeń`;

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

  buttons.append(saveBtn, applyBtn, eventsBtn, fetchBtn, addBtn, rowStatus);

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

  // Persist the organizer's default tags.
  async function save() {
    saveBtn.disabled = true;
    try {
      const r = await api("POST", "/api/admin/organizers/tags", {
        id: org.id,
        tags,
      });
      tags.length = 0;
      tags.push(...r.tags);
      org.tags = [...r.tags];
      dirty = false;
      note("zapisano ✓");
    } catch (err) {
      note(err.message, true);
    } finally {
      saveBtn.disabled = false;
    }
  }

  saveBtn.addEventListener("click", save);

  // Apply the current tags to all of this organizer's events.
  applyBtn.addEventListener("click", async () => {
    applyBtn.disabled = true;
    try {
      if (dirty) await save();
      const r = await api("POST", "/api/admin/organizers/apply-tags", {
        id: org.id,
        tags,
      });
      note(`dodano ${r.applied} powiązań tagów ✓`);
    } catch (err) {
      note(err.message, true);
    } finally {
      applyBtn.disabled = false;
    }
  });

  // Scrape all of this organizer's events right now (one-off, no watchlist).
  fetchBtn.addEventListener("click", async () => {
    fetchBtn.disabled = true;
    try {
      const r = await api("POST", "/api/admin/organizers/fetch-events", {
        id: org.id,
      });
      note(
        r.started
          ? "pobieranie uruchomione ✓ (odśwież stronę za chwilę)"
          : "pobieranie już trwa — spróbuj ponownie później",
      );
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

document.addEventListener("DOMContentLoaded", () => {
  const darkEl = document.getElementById("dark-mode");
  darkEl.checked = darkMode;
  darkEl.addEventListener("change", () => {
    darkMode = darkEl.checked;
    localStorage.setItem(LS_DARK, darkMode ? "1" : "0");
    document.documentElement.classList.toggle("dark", darkMode);
  });

  loadOrganizers();
});
