"use strict";

// Shared top navigation, rendered identically on every page so the menu never
// drifts between pages. Each page carries an empty
// `<header class="topbar" data-page="..."></header>`; this fills it with the
// page title, the same set of links (current page marked active), the dark-mode
// toggle, and — on the calendar — its pre-existing legend (preserved if found).
(function () {
  const PAGES = [
    { id: "calendar", href: "/", label: "📅 Kalendarz", title: "Wydarzenia FB" },
    {
      id: "organizers",
      href: "/organizers.html",
      label: "👤 Organizatorzy",
      title: "Organizatorzy",
    },
    {
      id: "admin",
      href: "/admin.html",
      label: "⚙ Grupy i tagi",
      title: "Grupy i tagi",
    },
    {
      id: "publishers",
      href: "/publishers.html",
      label: "📣 Kanały",
      title: "Kanały Telegram",
    },
    {
      id: "stats",
      href: "/stats.html",
      label: "📊 Statystyki",
      title: "Statystyki pobierań",
    },
  ];

  const header = document.querySelector("header.topbar");
  if (!header) return;
  const current = header.getAttribute("data-page") || "";
  const page = PAGES.find((p) => p.id === current);
  const title =
    (page && page.title) ||
    (header.querySelector("h1") && header.querySelector("h1").textContent) ||
    "Wydarzenia FB";

  // Preserve a page-specific legend (the calendar's) across the rebuild.
  const legend = header.querySelector(".legend");
  if (legend) legend.remove();

  const links = PAGES.map((p) => {
    const cls = "topbar-link" + (p.id === current ? " active" : "");
    return `<a class="${cls}" href="${p.href}">${p.label}</a>`;
  }).join("");

  header.innerHTML =
    `<h1>${title}</h1>` +
    `<div class="topbar-right">` +
    links +
    `<label class="cal-check"><input type="checkbox" id="dark-mode" /> Tryb ciemny</label>` +
    `</div>`;

  if (legend) header.querySelector(".topbar-right").appendChild(legend);
})();
