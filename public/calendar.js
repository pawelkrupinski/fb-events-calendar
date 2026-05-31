/* global FullCalendar */
"use strict";

const COLORS = {
  group: "#3b5998", // FB blue
  organizer: "#e1306c", // accent pink
};

const LS_KEY = "fbcal.disabledSources"; // store the DISABLED set (empty = all on)

function fmtRange(startIso, endIso) {
  const start = new Date(startIso);
  const opts = {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  };
  const startStr = start.toLocaleString(undefined, opts);
  if (!endIso) return startStr;
  const end = new Date(endIso);
  const sameDay = start.toDateString() === end.toDateString();
  const endStr = end.toLocaleString(
    undefined,
    sameDay ? { hour: "numeric", minute: "2-digit" } : opts,
  );
  return `${startStr} – ${endStr}`;
}

// ── Detail modal ────────────────────────────────────────────────────────────
const modal = document.getElementById("event-modal");

function showModal(event) {
  const p = event.extendedProps;
  document.getElementById("event-title").textContent = event.title;
  document.getElementById("event-when").textContent = fmtRange(
    event.startStr,
    event.endStr,
  );

  const where = document.getElementById("event-where");
  where.textContent = p.location ? `📍 ${p.location}` : "";
  where.classList.toggle("hidden", !p.location);

  const att = document.getElementById("event-attendees");
  att.textContent = p.attendees != null ? `👥 ${p.attendees} responded` : "";
  att.classList.toggle("hidden", p.attendees == null);

  document.getElementById("event-source").textContent =
    `${p.sourceType === "group" ? "Group" : "Organizer"}: ${p.sourceLabel || p.source}`;

  const desc = document.getElementById("event-desc");
  desc.textContent = p.description || "";
  desc.classList.toggle("hidden", !p.description);

  const cover = document.getElementById("event-cover");
  if (p.coverUrl) {
    cover.src = p.coverUrl;
    cover.classList.remove("hidden");
  } else {
    cover.classList.add("hidden");
  }

  const link = document.getElementById("event-link");
  if (event.url) {
    link.href = event.url;
    link.classList.remove("hidden");
  } else {
    link.classList.add("hidden");
  }

  modal.classList.remove("hidden");
}

function hideModal() {
  modal.classList.add("hidden");
}

modal.addEventListener("click", (e) => {
  if (e.target === modal) hideModal();
});
document.querySelector(".modal-close").addEventListener("click", hideModal);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") hideModal();
});

// ── Group filter ──────────────────────────────────────────────────────────────
/** Sources the user has switched OFF. Persisted so the choice survives reloads. */
const disabled = new Set(loadDisabled());
/** source URL → friendly label, for the event modal. */
const labelBySource = new Map();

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
    const text = document.createElement("span");
    text.className = "filter-label";
    text.textContent = s.label;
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
    summaryEl.textContent = on === total ? `(all ${total})` : `(${on}/${total})`;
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

// ── Calendar ────────────────────────────────────────────────────────────────
document.addEventListener("DOMContentLoaded", () => {
  const calendarEl = document.getElementById("calendar");
  const calendar = new FullCalendar.Calendar(calendarEl, {
    initialView: "dayGridMonth",
    headerToolbar: {
      left: "prev,next today",
      center: "title",
      right: "dayGridMonth,timeGridWeek",
    },
    buttonText: { today: "Today", month: "Month", week: "Week" },
    nowIndicator: true,
    height: "auto",
    eventDisplay: "block",
    events: async (info, success, failure) => {
      try {
        const url = `/api/events?start=${encodeURIComponent(
          info.startStr,
        )}&end=${encodeURIComponent(info.endStr)}`;
        const res = await fetch(url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        const visible = data.filter(
          (ev) => !disabled.has(ev.extendedProps.source),
        );
        for (const ev of visible) {
          const color = COLORS[ev.extendedProps.sourceType] || "#666";
          ev.backgroundColor = color;
          ev.borderColor = color;
          // Attach the friendly label for the modal.
          ev.extendedProps.sourceLabel = labelBySource.get(
            ev.extendedProps.source,
          );
        }
        success(visible);
      } catch (err) {
        failure(err);
      }
    },
    eventClick: (arg) => {
      arg.jsEvent.preventDefault();
      showModal(arg.event);
    },
  });
  calendar.render();

  // Build the filter, refetching events whenever the selection changes.
  buildFilters(() => calendar.refetchEvents());

  // Collapse/expand the filter panel.
  const toggle = document.getElementById("filters-toggle");
  const body = document.getElementById("filters-body");
  toggle.addEventListener("click", () => {
    const open = body.classList.toggle("collapsed");
    toggle.setAttribute("aria-expanded", String(!open));
  });
});
