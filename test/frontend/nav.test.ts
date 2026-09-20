/**
 * public/nav.js — shared top nav. It's an IIFE (not gated on DOMContentLoaded)
 * that fills the page's empty `<header class="topbar" data-page="...">` with
 * the title, the link set (current page marked active), and the dark-mode
 * toggle, preserving a page-specific `.legend` if one was already there.
 */
import { describe, it, expect } from "vitest";
import { loadPage, ready } from "./dom-helpers.js";

describe("nav.js", () => {
  it("marks the current page's link active and titles the header from PAGES", async () => {
    const dom = loadPage("admin.html", ["nav.js"]);
    await ready(dom);
    const { document } = dom.window;

    expect(document.querySelector("h1")!.textContent).toBe("Grupy i tagi");
    const active = document.querySelectorAll("a.topbar-link.active");
    expect(active).toHaveLength(1);
    expect(active[0].textContent).toContain("Grupy i tagi");
    expect(active[0].getAttribute("href")).toBe("/admin.html");

    // Every other page is linked but not active.
    const links = [...document.querySelectorAll("a.topbar-link")];
    expect(links).toHaveLength(5);
    expect(links.filter((a) => a.classList.contains("active"))).toHaveLength(1);
  });

  it("adds the dark-mode checkbox", async () => {
    const dom = loadPage("stats.html", ["nav.js"]);
    await ready(dom);
    expect(dom.window.document.getElementById("dark-mode")).not.toBeNull();
  });

  it("preserves the calendar page's legend across the header rebuild", async () => {
    const dom = loadPage("index.html", ["nav.js"]);
    await ready(dom);
    const { document } = dom.window;

    const legend = document.querySelector(".legend");
    expect(legend).not.toBeNull();
    expect(legend!.textContent).toContain("Grupa");
    expect(legend!.textContent).toContain("Organizator");
    // Still inside the rebuilt header, not dropped.
    expect(document.querySelector("header.topbar .legend")).not.toBeNull();
  });

  it("titles every other page from its PAGES entry (no static <h1> to fall back on)", async () => {
    const dom = loadPage("publishers.html", ["nav.js"]);
    await ready(dom);
    const { document } = dom.window;
    expect(document.querySelector("h1")!.textContent).toBe("Kanały Telegram");
    const active = document.querySelectorAll("a.topbar-link.active");
    expect(active).toHaveLength(1);
    expect(active[0].getAttribute("href")).toBe("/publishers.html");
  });
});
