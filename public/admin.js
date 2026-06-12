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
  card.className = "source-card" + (src.count > 0 ? " clickable" : "");

  // Working copy of the source's default tags; edits persist live (below).
  const tags = [...src.tags];

  const rowStatus = document.createElement("span");
  rowStatus.className = "row-status";
  function note(msg, isError) {
    rowStatus.textContent = msg;
    rowStatus.style.color = isError ? "#c0392b" : "";
  }

  // Head: type badge, label, url, count.
  const head = document.createElement("div");
  head.className = "source-head" + (src.count > 0 ? " clickable" : "");
  head.innerHTML =
    (src.count > 0 ? `<span class="expand-caret">▸</span>` : "") +
    `<span class="source-type ${src.type}">${src.type === "group" ? "Grupa" : "Org."}</span>` +
    `<span class="source-title">${escapeHtml(src.displayLabel)}</span>` +
    `<span class="source-count">${src.count} wydarzeń</span>`;
  const urlEl = document.createElement("div");
  urlEl.className = "source-url";
  urlEl.textContent = src.url;

  // Body: tag editor + buttons.
  const body = document.createElement("div");
  body.className = "source-body";

  // Live tag box: every add/remove saves the group's default tags AND
  // tags/detags all its events immediately. Edits are serialized so a fast
  // add-then-remove can't race.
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
      const r = await api("POST", "/api/admin/sources/set-tags", {
        url: src.url,
        tags,
      });
      src.tags = [...r.tags];
      note(
        r.tagged || r.untagged
          ? `zapisano ✓ (+${r.tagged} / −${r.untagged} powiązań)`
          : "zapisano ✓",
      );
      // The save tagged/detagged this source's events server-side; refresh the
      // (lazy-loaded) event list so its per-event chips stay in sync.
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
    "Tagi grupy (dodanie/usunięcie od razu taguje/odznacza jej wydarzenia)";
  tagBox.append(tagLabel, chipEditor(tags, persistTags));

  const buttons = document.createElement("div");
  buttons.className = "source-buttons";

  const activeLabel = document.createElement("label");
  activeLabel.className = "inline";
  const activeCb = document.createElement("input");
  activeCb.type = "checkbox";
  activeCb.checked = src.active;
  activeLabel.append(activeCb, document.createTextNode("aktywna"));

  const delBtn = document.createElement("button");
  delBtn.className = "btn btn-danger";
  delBtn.textContent = "Usuń";

  buttons.append(activeLabel, delBtn, rowStatus);

  // Collapsible per-event list, lazy-loaded on first expand. The whole header
  // row is the toggle.
  const eventsBox = document.createElement("div");
  eventsBox.className = "events-box hidden";
  const caret = head.querySelector(".expand-caret");
  let loaded = false;
  // Fetch (or re-fetch) the source's events and rebuild the rows. Also used to
  // refresh after a group-tag change so per-event chips stay current.
  async function loadEvents() {
    eventsBox.innerHTML = '<p class="row-status">Wczytuję…</p>';
    try {
      const events = await api(
        "GET",
        `/api/admin/sources/events?url=${encodeURIComponent(src.url)}`,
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
    if (src.count === 0) return;
    const willOpen = eventsBox.classList.contains("hidden");
    eventsBox.classList.toggle("hidden");
    if (caret) caret.textContent = willOpen ? "▾" : "▸";
    if (willOpen && !loaded) await loadEvents();
  }
  // The whole card toggles the event list — except clicks on the interactive
  // controls (links, buttons, the active checkbox, the tag editor) and inside
  // the open events list.
  card.addEventListener("click", (e) => {
    if (e.target.closest("a, button, input, label, .tag-editor, .events-box")) {
      return;
    }
    toggleEvents();
  });

  body.append(tagBox, buttons);
  card.append(head, urlEl, body, eventsBox);

  // The active toggle persists on its own (tags persist live via the box above).
  activeCb.addEventListener("change", async () => {
    try {
      await api("POST", "/api/admin/sources", {
        url: src.url,
        active: activeCb.checked,
      });
      src.active = activeCb.checked;
      note("zapisano ✓");
    } catch (err) {
      activeCb.checked = src.active; // revert the toggle on failure
      note(err.message, true);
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
let allSources = [];

async function loadSources() {
  try {
    allSources = await api("GET", "/api/admin/sources");
  } catch (err) {
    setStatus(`Nie udało się wczytać źródeł: ${err.message}`, true);
    return;
  }
  renderSources();
}

/** Render the source cards filtered by the search box (name/label + url). */
function renderSources() {
  const container = document.getElementById("sources");
  const q = (document.getElementById("source-search")?.value || "")
    .trim()
    .toLowerCase();
  const list = q
    ? allSources.filter((s) =>
        `${s.displayLabel} ${s.url}`.toLowerCase().includes(q),
      )
    : allSources;

  container.innerHTML = "";
  if (allSources.length === 0) {
    container.innerHTML =
      '<p class="admin-status">Brak źródeł. Dodaj grupę powyżej.</p>';
    setStatus("0 źródeł");
    return;
  }
  if (list.length === 0) {
    container.innerHTML =
      '<p class="admin-status">Brak źródeł pasujących do wyszukiwania.</p>';
  } else {
    for (const s of list) container.appendChild(sourceCard(s));
  }
  setStatus(
    q ? `${list.length} z ${allSources.length} źródeł` : `${allSources.length} źródeł`,
  );
}

document.addEventListener("DOMContentLoaded", () => {
  const darkEl = document.getElementById("dark-mode");
  darkEl.checked = darkMode;
  darkEl.addEventListener("change", () => {
    darkMode = darkEl.checked;
    localStorage.setItem(LS_DARK, darkMode ? "1" : "0");
    document.documentElement.classList.toggle("dark", darkMode);
  });

  document.getElementById("source-search").addEventListener("input", renderSources);

  // Live name fill: every time the Facebook URL changes, auto-pick the type and
  // re-fetch the real group/page name into the Nazwa field — unless you've typed
  // a name yourself, in which case we leave it alone.
  const urlEl = document.getElementById("add-url");
  const labelEl = document.getElementById("add-label");
  const typeEl = document.getElementById("add-type");
  let resolveTimer = null;
  let lastResolvedUrl = "";
  let labelManual = false; // true once you edit the name field by hand

  labelEl.addEventListener("input", () => {
    labelManual = labelEl.value.trim() !== "";
  });

  urlEl.addEventListener("input", () => {
    const u = urlEl.value.trim();
    if (u) typeEl.value = /\/groups\//i.test(u) ? "group" : "organizer";
    clearTimeout(resolveTimer);
    if (!/facebook\.com\/.+/i.test(u) || u === lastResolvedUrl || labelManual) return;
    resolveTimer = setTimeout(async () => {
      lastResolvedUrl = u;
      setStatus("Pobieram nazwę z Facebooka…");
      try {
        const r = await api("POST", "/api/admin/sources/resolve-name", { url: u });
        // Apply only if the URL hasn't changed again and you haven't taken over
        // the field meanwhile. Clear a stale auto-filled name when none resolves.
        if (urlEl.value.trim() !== u || labelManual) return;
        labelEl.value = r && r.name ? r.name : "";
        setStatus(r && r.name ? "Nazwa pobrana ✓" : "");
      } catch {
        setStatus("");
      }
    }, 700);
  });

  document.getElementById("add-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const url = urlEl.value.trim();
    const type = typeEl.value;
    const label = labelEl.value.trim();
    const tags = document
      .getElementById("add-tags")
      .value.split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (!url) return;
    try {
      setStatus("Dodaję źródło…");
      await api("POST", "/api/admin/sources", {
        url,
        type,
        label: label || null,
        tags,
      });
      e.target.reset();
      lastResolvedUrl = "";
      labelManual = false;
      await loadSources();
      setStatus("Dodano źródło ✓ — pobieram jego wydarzenia w tle…");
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

  document.getElementById("scrape-btn").addEventListener("click", async () => {
    try {
      const r = await api("POST", "/api/admin/scrape-now");
      setStatus(
        r.started
          ? "Pełne skanowanie uruchomione w tle — postęp w logu skanowania."
          : "Pobieranie już trwa — spróbuj ponownie później.",
      );
    } catch (err) {
      setStatus(err.message, true);
    }
  });

  loadSources();
});
