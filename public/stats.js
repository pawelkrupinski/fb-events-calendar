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

function setStatus(msg, isError) {
  const el = document.getElementById("status");
  el.textContent = msg;
  el.style.color = isError ? "#c0392b" : "";
}

async function api(method, url) {
  const res = await fetch(url, { method });
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* no body */
  }
  if (!res.ok) throw new Error((data && data.error) || `HTTP ${res.status}`);
  return data;
}

const WHEN_FMT = new Intl.DateTimeFormat("pl-PL", {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
});
const EVENT_FMT = new Intl.DateTimeFormat("pl-PL", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

const KIND = {
  cron: { label: "Cykliczny", title: "wszystkie aktywne źródła" },
  sync: { label: "Synchronizacja", title: "nowe źródła" },
  "organizer-fetch": { label: "Organizator", title: "—" },
  "group-fetch": { label: "Grupa", title: "—" },
  refresh: { label: "Odświeżanie", title: "ponowne sprawdzenie zapisanych wydarzeń" },
};

function statusText(run) {
  if (run.status === "running") return "w toku…";
  if (run.status === "error") return "błąd";
  return "✓ ok";
}

function fmtDuration(run) {
  if (!run.finishedAt) return "w toku…";
  const s = Math.max(0, run.finishedAt - run.startedAt);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}

// Read-only event row (date + title link).
function eventRow(ev) {
  const row = document.createElement("div");
  row.className = "event-row";
  const meta = document.createElement("div");
  meta.className = "event-row-meta";
  const when = EVENT_FMT.format(new Date(ev.start));
  const title = ev.url
    ? `<a href="${escapeHtml(ev.url)}" target="_blank" rel="noopener">${escapeHtml(ev.title)}</a>`
    : escapeHtml(ev.title);
  meta.innerHTML = `<span class="event-row-date">${escapeHtml(when)}</span> <span class="event-row-title">${title}</span>`;
  row.append(meta);
  return row;
}

// Which run ids are expanded — preserved across re-renders on poll.
const expanded = new Set();

function runCard(run) {
  const kind = KIND[run.kind] || { label: run.kind, title: "—" };
  const expandable = run.eventsFetched > 0;

  const card = document.createElement("div");
  card.className = "source-card";

  const head = document.createElement("div");
  head.className = "source-head" + (expandable ? " clickable" : "");
  const titleText = run.label || kind.title;
  const titleHtml = run.labelUrl
    ? `<a href="${escapeHtml(run.labelUrl)}" target="_blank" rel="noopener">${escapeHtml(titleText)}</a>`
    : escapeHtml(titleText);
  head.innerHTML =
    (expandable ? `<span class="expand-caret">▸</span>` : "") +
    `<span class="run-kind ${escapeHtml(run.kind)}">${escapeHtml(kind.label)}</span>` +
    `<span class="source-title">${titleHtml}</span>` +
    `<span class="source-count">${escapeHtml(WHEN_FMT.format(new Date(run.startedAt * 1000)))}</span>` +
    `<span class="run-status ${escapeHtml(run.status)}">${escapeHtml(statusText(run))}</span>` +
    `<span class="source-count">${run.eventsFetched} pobranych</span>`;

  const meta = document.createElement("div");
  meta.className = "source-url";
  let metaText = `pobrano ${run.eventsFetched} · nowych ${run.eventsNew} · ${fmtDuration(run)}`;
  if (run.error) metaText += ` · ${run.error}`;
  meta.textContent = metaText;
  if (run.error) meta.style.color = "#c0392b";

  const eventsBox = document.createElement("div");
  eventsBox.className = "events-box hidden";
  const caret = head.querySelector(".expand-caret");
  let loaded = false;
  async function load() {
    if (loaded) return;
    loaded = true;
    eventsBox.innerHTML = '<p class="row-status">Wczytuję…</p>';
    try {
      const events = await api("GET", `/api/stats/run-events?id=${run.id}`);
      eventsBox.innerHTML = "";
      if (events.length === 0) {
        eventsBox.innerHTML = '<p class="row-status">Brak pobranych wydarzeń.</p>';
      } else {
        for (const ev of events) eventsBox.appendChild(eventRow(ev));
      }
    } catch (err) {
      eventsBox.innerHTML = `<p class="row-status" style="color:#c0392b">${escapeHtml(err.message)}</p>`;
      loaded = false;
    }
  }
  function setOpen(open) {
    eventsBox.classList.toggle("hidden", !open);
    if (caret) caret.textContent = open ? "▾" : "▸";
    if (open) {
      expanded.add(run.id);
      load();
    } else {
      expanded.delete(run.id);
    }
  }
  if (expandable) {
    head.addEventListener("click", (e) => {
      if (e.target.closest("a")) return;
      setOpen(eventsBox.classList.contains("hidden"));
    });
    if (expanded.has(run.id)) setOpen(true); // restore after a poll re-render
  }

  card.append(head, meta, eventsBox);
  return card;
}

// Signature of the run list so polling only re-renders on real change (keeps
// expanded rows from collapsing every 5s).
function signature(runs) {
  return runs
    .map((r) => `${r.id}:${r.status}:${r.eventsFetched}:${r.eventsNew}`)
    .join("|");
}

let lastSig = null;

async function loadRuns(force) {
  let runs;
  try {
    runs = await api("GET", "/api/stats/runs");
  } catch (err) {
    setStatus(`Nie udało się wczytać statystyk: ${err.message}`, true);
    return;
  }
  const sig = signature(runs);
  if (!force && sig === lastSig) return; // nothing changed
  lastSig = sig;

  const container = document.getElementById("runs");
  container.innerHTML = "";
  if (runs.length === 0) {
    container.innerHTML =
      '<p class="admin-status">Brak pobrań. Pierwsze pojawi się po cyklicznym uruchomieniu lub po ręcznym pobraniu organizatora.</p>';
    setStatus("0 pobrań");
    return;
  }
  for (const run of runs) container.appendChild(runCard(run));
  setStatus(`${runs.length} ostatnich pobrań`);
}

document.addEventListener("DOMContentLoaded", () => {
  const darkEl = document.getElementById("dark-mode");
  darkEl.checked = darkMode;
  darkEl.addEventListener("change", () => {
    darkMode = darkEl.checked;
    localStorage.setItem(LS_DARK, darkMode ? "1" : "0");
    document.documentElement.classList.toggle("dark", darkMode);
  });

  loadRuns(true);
  // Poll so an in-progress run (and its growing event count) updates live.
  setInterval(() => loadRuns(false), 5000);
});
