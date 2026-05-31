/* global FullCalendar */
"use strict";

const COLORS = {
  group: "#3b5998", // FB blue
  organizer: "#e1306c", // accent pink
};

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
    `${p.sourceType === "group" ? "Group" : "Organizer"}: ${p.source}`;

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
        // Color each event by its source type.
        for (const ev of data) {
          const color = COLORS[ev.extendedProps.sourceType] || "#666";
          ev.backgroundColor = color;
          ev.borderColor = color;
        }
        success(data);
      } catch (err) {
        failure(err);
      }
    },
    // Open our detail modal instead of navigating to the FB URL directly.
    eventClick: (arg) => {
      arg.jsEvent.preventDefault();
      showModal(arg.event);
    },
  });
  calendar.render();
});
