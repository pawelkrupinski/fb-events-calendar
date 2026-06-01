"use strict";

// Match the calendar's dark-mode persistence so the two pages agree.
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

// ── Chip editor ───────────────────────────────────────────────────────────────
/**
 * A small tag editor: renders `tags` as removable chips plus a text input that
 * adds a tag on Enter or comma. Mutates the passed `tags` array in place and
 * calls `onChange` after every edit. Returns the container element.
 */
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

// ── Source card ─────────────────────────────────────────────────────────────
function sourceCard(src) {
  const card = document.createElement("div");
  card.className = "source-card";

  // Working copy of the tags so edits aren't committed until Save/Apply.
  const tags = [...src.tags];
  let dirty = false;

  const rowStatus = document.createElement("span");
  rowStatus.className = "row-status";
  function note(msg, isError) {
    rowStatus.textContent = msg;
    rowStatus.style.color = isError ? "#c0392b" : "";
  }

  // Head: type badge, label, url, count.
  const head = document.createElement("div");
  head.className = "source-head";
  head.innerHTML =
    `<span class="source-type ${src.type}">${src.type === "group" ? "Grupa" : "Org."}</span>` +
    `<span class="source-title">${escapeHtml(src.displayLabel)}</span>` +
    `<span class="source-count">${src.count} wydarzeń</span>`;
  const urlEl = document.createElement("div");
  urlEl.className = "source-url";
  urlEl.textContent = src.url;

  // Body: tag editor + buttons.
  const body = document.createElement("div");
  body.className = "source-body";

  const tagBox = document.createElement("div");
  tagBox.className = "tag-editor";
  const tagLabel = document.createElement("label");
  tagLabel.className = "tag-editor-label";
  tagLabel.textContent = "Tagi grupy (nowe wydarzenia dziedziczą je automatycznie)";
  tagBox.append(
    tagLabel,
    chipEditor(tags, () => {
      dirty = true;
      note("niezapisane zmiany");
    }),
  );

  const buttons = document.createElement("div");
  buttons.className = "source-buttons";

  const activeLabel = document.createElement("label");
  activeLabel.className = "inline";
  const activeCb = document.createElement("input");
  activeCb.type = "checkbox";
  activeCb.checked = src.active;
  activeLabel.append(activeCb, document.createTextNode("aktywna"));

  const saveBtn = document.createElement("button");
  saveBtn.className = "btn btn-primary";
  saveBtn.textContent = "Zapisz tagi";

  const applyBtn = document.createElement("button");
  applyBtn.className = "btn";
  applyBtn.textContent = `Otaguj ${src.count} wydarzeń`;

  const eventsBtn = document.createElement("button");
  eventsBtn.className = "btn";
  eventsBtn.textContent = `▸ Wydarzenia (${src.count})`;
  eventsBtn.disabled = src.count === 0;

  const delBtn = document.createElement("button");
  delBtn.className = "btn btn-danger";
  delBtn.textContent = "Usuń";

  buttons.append(activeLabel, saveBtn, applyBtn, eventsBtn, delBtn, rowStatus);

  // Collapsible per-event list, lazy-loaded on first expand.
  const eventsBox = document.createElement("div");
  eventsBox.className = "events-box hidden";
  let loaded = false;
  eventsBtn.addEventListener("click", async () => {
    const willOpen = eventsBox.classList.contains("hidden");
    eventsBox.classList.toggle("hidden");
    eventsBtn.textContent = `${willOpen ? "▾" : "▸"} Wydarzenia (${src.count})`;
    if (willOpen && !loaded) {
      loaded = true;
      eventsBox.innerHTML = '<p class="row-status">Wczytuję…</p>';
      try {
        const events = await api(
          "GET",
          `/api/admin/sources/events?url=${encodeURIComponent(src.url)}`,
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

  // Persist label/type/active/tags defaults.
  async function save() {
    saveBtn.disabled = true;
    try {
      await api("POST", "/api/admin/sources", {
        url: src.url,
        type: src.type,
        active: activeCb.checked,
        tags,
      });
      src.tags = [...tags];
      src.active = activeCb.checked;
      dirty = false;
      note("zapisano ✓");
    } catch (err) {
      note(err.message, true);
    } finally {
      saveBtn.disabled = false;
    }
  }

  saveBtn.addEventListener("click", save);
  activeCb.addEventListener("change", save);

  // Apply the current tags to all of this source's existing events.
  applyBtn.addEventListener("click", async () => {
    applyBtn.disabled = true;
    try {
      if (dirty) await save();
      const r = await api("POST", "/api/admin/sources/apply-tags", {
        url: src.url,
        tags,
      });
      note(`dodano ${r.applied} powiązań tagów ✓`);
    } catch (err) {
      note(err.message, true);
    } finally {
      applyBtn.disabled = false;
    }
  });

  delBtn.addEventListener("click", async () => {
    const withEvents = confirm(
      `Usunąć źródło "${src.displayLabel}"?\n\n` +
        `OK = usuń też jego ${src.count} wydarzeń z kalendarza.\n` +
        `Anuluj = nie usuwaj (przerwij).`,
    );
    // confirm() is yes/no only; treat Cancel as "abort delete" entirely.
    if (!withEvents) return;
    delBtn.disabled = true;
    try {
      await api("DELETE", "/api/admin/sources", {
        url: src.url,
        withEvents: true,
      });
      card.remove();
    } catch (err) {
      note(err.message, true);
      delBtn.disabled = false;
    }
  });

  return card;
}

// ── Page wiring ───────────────────────────────────────────────────────────────
async function loadSources() {
  const container = document.getElementById("sources");
  container.innerHTML = "";
  let sources = [];
  try {
    sources = await api("GET", "/api/admin/sources");
  } catch (err) {
    setStatus(`Nie udało się wczytać źródeł: ${err.message}`, true);
    return;
  }
  if (sources.length === 0) {
    container.innerHTML =
      '<p class="admin-status">Brak źródeł. Dodaj grupę powyżej.</p>';
    return;
  }
  for (const s of sources) container.appendChild(sourceCard(s));
  setStatus(`${sources.length} źródeł`);
}

document.addEventListener("DOMContentLoaded", () => {
  const darkEl = document.getElementById("dark-mode");
  darkEl.checked = darkMode;
  darkEl.addEventListener("change", () => {
    darkMode = darkEl.checked;
    localStorage.setItem(LS_DARK, darkMode ? "1" : "0");
    document.documentElement.classList.toggle("dark", darkMode);
  });

  document.getElementById("add-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const url = document.getElementById("add-url").value.trim();
    const type = document.getElementById("add-type").value;
    const label = document.getElementById("add-label").value.trim();
    const tags = document
      .getElementById("add-tags")
      .value.split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (!url) return;
    try {
      await api("POST", "/api/admin/sources", {
        url,
        type,
        label: label || null,
        tags,
      });
      e.target.reset();
      await loadSources();
      setStatus("Dodano źródło ✓");
    } catch (err) {
      setStatus(err.message, true);
    }
  });

  document.getElementById("sync-btn").addEventListener("click", async () => {
    try {
      const r = await api("POST", "/api/admin/sync");
      setStatus(
        r.started
          ? "Synchronizacja uruchomiona w tle — wydarzenia pojawią się za chwilę."
          : "Pobieranie już trwa — spróbuj ponownie później.",
      );
    } catch (err) {
      setStatus(err.message, true);
    }
  });

  loadSources();
});
