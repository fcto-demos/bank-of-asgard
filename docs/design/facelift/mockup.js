// Mockup behaviour only: shared header + user menu, theme switch, and the small toggles.
// Not production code; the real implementation uses MUI components in app/src.
(function () {
  const params = new URLSearchParams(location.search);
  const root = document.documentElement;
  const theme = params.get("theme") || localStorage.getItem("boa-mockup-theme") || "light";
  root.dataset.theme = theme;

  const body = document.body;
  const biz = (params.get("account") || body.dataset.account) === "business";
  const active = body.dataset.active || "";
  const user = biz
    ? { initials: "EN", first: "Erik", name: "Erik Nilsson", email: "erik@nordlys-trading.example", label: "Business · Admin", close: "Close business account", home: "business.html" }
    : { initials: "FH", first: "Freya", name: "Freya Hansen", email: "freya@example.com", label: "Personal", close: "Close account", home: "index.html" };

  const icon = (d) => `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">${d}</svg>`;
  const nav = [["overview", "Overview", user.home], ["transfer", "Transfer", "#"], ["assistant", "Assistant", "#"]]
    .map(([id, label, href]) => `<a href="${href}"${id === active ? ' aria-current="page"' : ""}>${label}</a>`).join("");

  const header = document.createElement("header");
  header.className = "app-header";
  header.innerHTML = `
    <div class="bar">
      <a href="${user.home}" aria-label="Bank of Asgard home"><img src="../../../app/public/images/logo.png" alt="Bank of Asgard"></a>
      <nav class="app-nav" aria-label="Main">${nav}</nav>
      <button class="avatar-btn" type="button" aria-haspopup="true" aria-expanded="false" aria-controls="user-menu">
        <span class="avatar">${user.initials}</span>${user.first}
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>
      </button>
    </div>
    <div class="user-menu" id="user-menu" hidden>
      <div class="who"><strong>${user.name}</strong><span class="muted small">${user.email}</span>
        <div class="chips"><span class="chip">${user.label}</span><span class="chip ok">✓ Verified</span></div>
      </div>
      <div class="group">
        <a class="menu-item" href="profile.html${biz ? "?account=business" : ""}">${icon('<circle cx="12" cy="8" r="4"/><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6"/>')}Profile &amp; security</a>
        <a class="menu-item" href="#">${icon('<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/>')}<span class="grow">Daily spending digest</span><span class="small" style="color: var(--ok); font-weight: 600">● Active</span></a>
        <a class="menu-item" href="#">${icon('<path d="M7 7h10l-3-3M17 17H7l3 3"/>')}<span class="grow">Token flow (demo)</span><span class="muted small">↗</span></a>
      </div>
      <div class="group">
        <button class="menu-item danger" type="button" data-close-account>${icon('<path d="M12 9v4M12 17h.01M10.3 4.2L2.6 18a2 2 0 001.7 3h15.4a2 2 0 001.7-3L13.7 4.2a2 2 0 00-3.4 0z"/>')}${user.close}</button>
        <button class="menu-item" type="button">${icon('<path d="M15 4h4a1 1 0 011 1v14a1 1 0 01-1 1h-4M10 16l-4-4 4-4M6 12h10"/>')}Sign out</button>
      </div>
    </div>`;
  body.prepend(header);

  const menuBtn = header.querySelector(".avatar-btn");
  const menu = header.querySelector("#user-menu");
  const setMenu = (open) => { menu.hidden = !open; menuBtn.setAttribute("aria-expanded", String(open)); };
  menuBtn.addEventListener("click", (e) => { e.stopPropagation(); setMenu(menu.hidden); });
  document.addEventListener("click", (e) => { if (!menu.contains(e.target)) setMenu(false); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") setMenu(false); });
  if (params.get("menu") === "open") setMenu(true);
  header.querySelector("[data-close-account]").addEventListener("click", () => {
    setMenu(false);
    window.alert("In the app this opens the existing confirmation dialog, then signs the user out.");
  });

  // Review bar: switch screens and themes (mockup only).
  const page = location.pathname.split("/").pop() || "index.html";
  const screens = [["index.html", "Dashboard"], ["profile.html", "Profile & security"], ["business.html", "Business admin"]]
    .map(([href, label]) => `<a href="${href}"${href === page ? ' aria-current="page"' : ""}>${label}</a>`).join("");
  const bar = document.createElement("div");
  bar.className = "review-bar";
  bar.innerHTML = `<strong>Proposal</strong>${screens}
    <div class="seg" role="group" aria-label="Theme">
      <button type="button" data-theme-pick="light">A · Nordic Light</button>
      <button type="button" data-theme-pick="midnight">B · Midnight Gold</button>
    </div>`;
  body.append(bar);
  const syncTheme = () => bar.querySelectorAll("[data-theme-pick]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.themePick === root.dataset.theme)));
  bar.addEventListener("click", (e) => {
    const pick = e.target.closest("[data-theme-pick]");
    if (!pick) return;
    root.dataset.theme = pick.dataset.themePick;
    localStorage.setItem("boa-mockup-theme", root.dataset.theme);
    syncTheme();
  });
  syncTheme();

  // Generic toggles used by the pages.
  document.querySelectorAll('[role="switch"]').forEach((sw) =>
    sw.addEventListener("click", () => sw.setAttribute("aria-checked", String(sw.getAttribute("aria-checked") !== "true"))));
  document.querySelectorAll("[data-toggle]").forEach((btn) =>
    btn.addEventListener("click", () => {
      const target = document.getElementById(btn.dataset.toggle);
      target.hidden = !target.hidden;
      btn.setAttribute("aria-expanded", String(!target.hidden));
    }));
  document.querySelectorAll("[data-swap]").forEach((btn) =>
    btn.addEventListener("click", () => btn.dataset.swap.split(" ").forEach((id) => {
      const el = document.getElementById(id);
      el.hidden = !el.hidden;
    })));
  const tabs = document.querySelectorAll('[role="tab"]');
  tabs.forEach((tab) => tab.addEventListener("click", () => {
    tabs.forEach((t) => {
      const on = t === tab;
      t.setAttribute("aria-selected", String(on));
      document.getElementById(t.getAttribute("aria-controls")).hidden = !on;
    });
  }));
})();
