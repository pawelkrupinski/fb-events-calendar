"use strict";

// Match the calendar's dark-mode persistence so the pages agree.
const LS_DARK = "fbcal.dark";
document.documentElement.classList.toggle(
  "dark",
  localStorage.getItem(LS_DARK) === "1",
);

function escapeHtml(s) {
  return String(s).replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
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
  if (!res.ok) throw new Error((data && data.error) || `HTTP ${res.status}`);
  return data;
}

function setMsg(id, msg, kind) {
  const el = document.getElementById(id);
  el.textContent = msg || "";
  el.className = "hint" + (kind ? " " + kind : "");
}

// ── Source picker ──────────────────────────────────────────────────────────────

const selected = new Set();
let allSources = [];

const LABELS = { group: "Grupy", organizer: "Organizatorzy" };

/**
 * Render the group/organizer checkboxes (grouped by type, filtered by `query`)
 * into `container`, toggling `selectedSet` and calling `onChange` on each edit.
 * Shared by the create form and each card's inline editor.
 */
function buildPicker(container, selectedSet, query, onChange) {
  container.innerHTML = "";
  for (const type of ["group", "organizer"]) {
    const items = allSources.filter(
      (s) =>
        s.type === type &&
        (!query || s.displayLabel.toLowerCase().includes(query) || s.url.toLowerCase().includes(query)),
    );
    if (!items.length) continue;
    const head = document.createElement("div");
    head.className = "src-group-head";
    head.textContent = LABELS[type];
    container.appendChild(head);
    for (const s of items) {
      const row = document.createElement("label");
      row.className = "src-item";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = selectedSet.has(s.url);
      cb.addEventListener("change", () => {
        if (cb.checked) selectedSet.add(s.url);
        else selectedSet.delete(s.url);
        onChange();
      });
      const name = document.createElement("span");
      name.textContent = s.displayLabel;
      const count = document.createElement("span");
      count.className = "count";
      count.textContent = `(${s.count})`;
      row.append(cb, name, count);
      container.appendChild(row);
    }
  }
}

function renderSources() {
  const q = document.getElementById("src-search").value.trim().toLowerCase();
  buildPicker(document.getElementById("src-picker"), selected, q, updateSrcCount);
  updateSrcCount();
}

function updateSrcCount() {
  document.getElementById("src-count").textContent = String(selected.size);
}

async function loadSources() {
  allSources = await api("GET", "/api/admin/sources");
  renderSources();
}

document.getElementById("src-search").addEventListener("input", renderSources);

// ── Bot + channel verification ─────────────────────────────────────────────────

const tokenEl = () => document.getElementById("bot-token").value.trim();
const chatEl = () => document.getElementById("chat-id");

document.getElementById("verify-bot").addEventListener("click", async () => {
  if (!tokenEl()) return setMsg("bot-status", "Wpisz token bota.", "err");
  setMsg("bot-status", "Sprawdzam…");
  try {
    const { username } = await api("POST", "/api/publishers/verify-bot", {
      botToken: tokenEl(),
    });
    setMsg("bot-status", `Bot @${username} działa.`, "ok");
  } catch (err) {
    setMsg("bot-status", err.message, "err");
  }
});

document.getElementById("find-channels").addEventListener("click", async () => {
  if (!tokenEl()) return setMsg("chat-status", "Najpierw wpisz token bota.", "err");
  setMsg("chat-status", "Pytam bota o kanały…");
  const select = document.getElementById("channel-select");
  try {
    const { channels } = await api("POST", "/api/publishers/discover-channels", {
      botToken: tokenEl(),
    });
    if (!channels.length) {
      select.style.display = "none";
      setMsg(
        "chat-status",
        "Nic nie znaleziono. Dodaj bota do kanału jako administratora (lub napisz coś na kanale), potem spróbuj ponownie. Możesz też wpisać @nazwę ręcznie.",
        "err",
      );
      return;
    }
    select.innerHTML =
      `<option value="">— wybierz kanał (${channels.length}) —</option>` +
      channels
        .map(
          (c) =>
            `<option value="${escapeHtml(c.id)}">${escapeHtml(c.title)} · ${escapeHtml(c.type)}</option>`,
        )
        .join("");
    select.style.display = "";
    setMsg("chat-status", "Wybierz kanał z listy lub wpisz @nazwę ręcznie.", "ok");
  } catch (err) {
    setMsg("chat-status", err.message, "err");
  }
});

document.getElementById("channel-select").addEventListener("change", (e) => {
  if (e.target.value) chatEl().value = e.target.value;
});

// ── Create ──────────────────────────────────────────────────────────────────────

document.getElementById("create-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const sources = [...selected];
  if (!sources.length) return setMsg("create-status", "Wybierz co najmniej jedno źródło.", "err");
  setMsg("create-status", "Tworzę kanał i wysyłam przyszłe wydarzenia…");
  try {
    const pub = await api("POST", "/api/publishers", {
      botToken: tokenEl(),
      chatId: chatEl().value.trim(),
      label: document.getElementById("pub-label").value.trim() || undefined,
      sources,
    });
    setMsg(
      "create-status",
      `Utworzono „${pub.label}”. Wysyłam ${pub.upcomingCount} przyszłych wydarzeń w tle…`,
      "ok",
    );
    // Reset the form for the next one.
    document.getElementById("create-form").reset();
    selected.clear();
    document.getElementById("channel-select").style.display = "none";
    renderSources();
    loadPublishers();
  } catch (err) {
    setMsg("create-status", err.message, "err");
  }
});

// ── Existing publishers ──────────────────────────────────────────────────────────

function fmtDate(ts) {
  if (!ts) return "—";
  return new Date(ts * 1000).toLocaleString("pl-PL", {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

/** Open (or close) the inline label + sources editor inside a publisher card. */
function toggleEditor(card, p, say) {
  const box = card.querySelector('[data-role="editor"]');
  if (box.style.display !== "none") {
    box.style.display = "none";
    box.innerHTML = "";
    return;
  }
  const editSel = new Set(p.sources.map((s) => s.url));
  box.innerHTML = `
    <div class="pub-row" style="margin:.7rem 0 .3rem">
      <label class="lbl">Nazwa</label>
      <input type="text" class="field" data-role="ed-label" value="${escapeHtml(p.label)}" />
    </div>
    <div class="pub-row" style="align-items:flex-start">
      <label class="lbl">Źródła</label>
      <div style="flex:1 1 100%">
        <input type="search" class="field" data-role="ed-search" placeholder="Filtruj źródła…" style="margin-bottom:.4rem" />
        <div class="src-picker" data-role="ed-picker"></div>
        <p class="hint"><span data-role="ed-count"></span> wybranych. Dodanie źródła wyśle też jego przyszłe wydarzenia.</p>
      </div>
    </div>
    <div class="pub-row" style="margin:0">
      <button class="btn btn-primary" data-role="ed-save">Zapisz</button>
      <button class="btn" data-role="ed-cancel">Anuluj</button>
    </div>
  `;
  box.style.display = "";

  const picker = box.querySelector('[data-role="ed-picker"]');
  const countEl = box.querySelector('[data-role="ed-count"]');
  const search = box.querySelector('[data-role="ed-search"]');
  const updateCount = () => (countEl.textContent = String(editSel.size));
  const render = () => {
    buildPicker(picker, editSel, search.value.trim().toLowerCase(), updateCount);
    updateCount();
  };
  render();
  search.addEventListener("input", render);

  box.querySelector('[data-role="ed-cancel"]').addEventListener("click", () => {
    box.style.display = "none";
    box.innerHTML = "";
  });
  box.querySelector('[data-role="ed-save"]').addEventListener("click", async () => {
    const sources = [...editSel];
    if (!sources.length) return say("Wybierz co najmniej jedno źródło.", "err");
    try {
      await api("POST", "/api/publishers/update", {
        id: p.id,
        label: box.querySelector('[data-role="ed-label"]').value.trim() || undefined,
        sources,
      });
      loadPublishers();
    } catch (err) {
      say(err.message, "err");
    }
  });
}

function publisherCard(p) {
  const card = document.createElement("div");
  card.className = "pub-card";

  const status = p.backfilling
    ? '<span class="pill">wysyłanie…</span>'
    : p.backfilledAt
      ? `<span class="pill">wysłano ${escapeHtml(fmtDate(p.backfilledAt))}</span>`
      : '<span class="pill">oczekuje</span>';
  const live = p.active
    ? '<span class="ok">● aktywny</span>'
    : '<span class="err">○ wstrzymany</span>';

  const srcList = p.sources
    .map((s) => `<span class="pill">${escapeHtml(s.label)}</span>`)
    .join(" ");

  card.innerHTML = `
    <div class="pub-list-item">
      <div>
        <h2 style="margin:0">${escapeHtml(p.label)} ${live}</h2>
        <div class="pub-meta">
          ${p.botUsername ? "@" + escapeHtml(p.botUsername) : "bot"} →
          ${escapeHtml(p.chatId)} · ${p.upcomingCount} przyszłych · ${status}
        </div>
      </div>
      <div class="pub-row" style="margin:0">
        <a class="btn" href="${escapeHtml(p.calendarUrl)}" target="_blank">Kalendarz ↗</a>
        <button class="btn" data-act="edit">Edytuj</button>
        <button class="btn" data-act="toggle">${p.active ? "Wstrzymaj" : "Wznów"}</button>
        <button class="btn" data-act="backfill">Wyślij brakujące</button>
        <button class="btn" data-act="delete">Usuń</button>
      </div>
    </div>
    <div class="pub-srcs">${srcList || "—"}</div>
    <div class="pub-editor" data-role="editor" style="display:none"></div>
    <p class="hint" data-role="msg"></p>
  `;

  const msg = card.querySelector('[data-role="msg"]');
  const say = (m, kind) => {
    msg.textContent = m || "";
    msg.className = "hint" + (kind ? " " + kind : "");
  };

  card.querySelector('[data-act="edit"]').addEventListener("click", () =>
    toggleEditor(card, p, say),
  );

  card.querySelector('[data-act="toggle"]').addEventListener("click", async () => {
    try {
      await api("POST", "/api/publishers/toggle", { id: p.id, active: !p.active });
      loadPublishers();
    } catch (err) {
      say(err.message, "err");
    }
  });
  card.querySelector('[data-act="backfill"]').addEventListener("click", async () => {
    try {
      const r = await api("POST", "/api/publishers/backfill", { id: p.id });
      say(r.started ? "Wysyłam brakujące wydarzenia…" : "Wysyłka już trwa.", "ok");
      setTimeout(loadPublishers, 1500);
    } catch (err) {
      say(err.message, "err");
    }
  });
  card.querySelector('[data-act="delete"]').addEventListener("click", async () => {
    if (!confirm(`Usunąć kanał „${p.label}”?`)) return;
    try {
      await api("DELETE", "/api/publishers", { id: p.id });
      loadPublishers();
    } catch (err) {
      say(err.message, "err");
    }
  });

  return card;
}

let pollTimer = null;

async function loadPublishers() {
  const list = document.getElementById("publishers");
  let pubs;
  try {
    pubs = await api("GET", "/api/publishers");
  } catch {
    return;
  }
  list.innerHTML = "";
  if (!pubs.length) {
    const empty = document.createElement("p");
    empty.className = "hint";
    empty.textContent = "Brak kanałów. Utwórz pierwszy powyżej.";
    list.appendChild(empty);
  } else {
    for (const p of pubs) list.appendChild(publisherCard(p));
  }
  // While any channel is still backfilling, refresh so the status updates live.
  if (pollTimer) clearTimeout(pollTimer);
  if (pubs.some((p) => p.backfilling)) pollTimer = setTimeout(loadPublishers, 4000);
}

loadSources();
loadPublishers();
