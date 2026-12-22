// Fungus Ranch HQ — Phase 1: catalogue (products, aliases, suppliers) and clients.
import { connect, subscribe, get, randomToken, syncState } from "./store.js";
import { parseCSV, findHeaderRow, guessColumn } from "./csv.js";
import { initViews2, renderDashboard, renderPickList, clientHistoryHtml, publishGuide } from "./views2.js";
import { initViews3, renderPurchases } from "./views3.js";
import { initViews4, renderPayroll } from "./views4.js";
import { initViews5, renderCash } from "./views5.js";

// ---------- tiny helpers ----------
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const money = (n) => (n == null || n === "" || isNaN(n) ? "—" : "$" + Number(n).toFixed(2));
const pct = (n) => (n == null || isNaN(n) ? "—" : Math.round(n * 100) + "%");
const todayISO = () => new Date().toISOString();

export function toE164(raw) {
  const d = String(raw || "").replace(/\D/g, "");
  if (d.length === 10) return "+1" + d;
  if (d.length === 11 && d.startsWith("1")) return "+" + d;
  return null;
}
const fmtPhone = (e) => { const d = String(e || "").replace(/\D/g, "").slice(-10); return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : e || ""; };
const validEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e || "");

export const CATEGORIES = [
  { id: "truffles", label: "Truffles", sellUnit: "oz" },
  { id: "mushrooms", label: "Mushrooms", sellUnit: "lb" },
  { id: "specialty", label: "Specialty", sellUnit: "each" },
  { id: "other", label: "Other", sellUnit: "each" },
];
const UNITS = ["oz", "lb", "g", "kg", "each", "case", "jar", "bunch", "flat"];
const catLabel = (id) => CATEGORIES.find((c) => c.id === id)?.label || "Other";

export function guessCategory(name) {
  const n = String(name || "").toLowerCase();
  if (/truffle|tuber|perigord|périgord|burgundy|bianchetto|melanosporum|magnatum|aestivum|uncinatum/.test(n)) {
    if (/butter|salt|oil|honey|sauce|paste|carpaccio|jar|zest|cream/.test(n)) return "specialty";
    return "truffles";
  }
  if (/butter|salt|oil|honey|koji|powder|dried|jar|sauce|paste|jerky|seasoning|tincture|extract|supplement|gummies/.test(n)) return "specialty";
  if (/ramp|fiddlehead|leek|nettle|spruce tip|wild garlic|asparagus|ramps|miner|sorrel|purslane/.test(n)) return "specialty";
  if (/mushroom|oyster|maitake|morel|chanterelle|porcini|cep|shiitake|lion|enoki|hedgehog|matsutake|chestnut|black pearl|pioppino|trumpet|hen of|cauliflower|lobster|candy cap|beech|nameko|coral|lynx|blewit|black trumpet|yellowfoot|chicken of|bluefoot|shimeji|king/.test(n)) return "mushrooms";
  return "other";
}

let S;            // backend
let ME = null;    // signed-in user
let TAB = "products";
const UI = { q: {}, filter: {} };

function toast(msg, ms = 2400) {
  const t = $("#toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), ms);
}
function openSheet(title, html, mount) {
  $("#sheetTitle").textContent = title;
  $("#sheetBody").innerHTML = html;
  $("#sheet").hidden = false;
  document.body.style.overflow = "hidden";
  mount && mount($("#sheetBody"));
}
// In-app yes/no dialog. Browser confirm() is blocked in some embedded browsers and always returns false there.
function ask(message, { yes = "Yes", no = "Cancel", danger = /delete|remove|dismiss/i.test(message) } = {}) {
  return new Promise((resolve) => {
    const d = $("#ask");
    $("#askText").textContent = message;
    const y = $("#askYes"), n = $("#askNo");
    y.textContent = /^delete/i.test(message) ? "Delete" : yes; n.textContent = no;
    y.className = "btn" + (danger ? " danger-solid" : "");
    const done = (v) => { d.hidden = true; y.onclick = n.onclick = d.onclick = null; document.removeEventListener("keydown", key); resolve(v); };
    const key = (e) => { if (e.key === "Escape") { e.stopImmediatePropagation(); done(false); } if (e.key === "Enter") { e.preventDefault(); done(true); } };
    y.onclick = () => done(true); n.onclick = () => done(false);
    d.onclick = (e) => { if (e.target === d) done(false); };
    document.addEventListener("keydown", key, true);
    d.hidden = false; y.focus();
  });
}
function closeSheet() { $("#sheet").hidden = true; $("#sheetBody").innerHTML = ""; document.body.style.overflow = ""; }
$("#sheet").addEventListener("click", (e) => { if (e.target.id === "sheet" || e.target.matches("[data-close]")) closeSheet(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("#sheet").hidden) closeSheet(); });

async function guarded(btn, fn) {
  const label = btn?.textContent; if (btn) { btn.disabled = true; btn.textContent = "Saving…"; }
  if (!btn) { try { await fn(); } catch (e) { console.error(e); toast("Couldn't save: " + (e.code || e.message)); } return; }
  try { await fn(); } catch (e) { console.error(e); toast("Couldn't save: " + (e.code || e.message)); }
  finally { if (btn) { btn.disabled = false; btn.textContent = label; } }
}

// ---------- boot ----------
(async function boot() {
  S = await connect();
  wireSignIn();
  let started = false;
  S.onAuth((me, staff, why) => {
    ME = me;
    if (!me) { started = false; showGate("Sign in to continue."); return; }
    if (me.unverified) { showVerify(me.email); return; }
    if (!staff && why === "offline") { showGate("No signal: the app needs a connection the first time you sign in on this phone.", true); return; }
    if (!staff) { showGate(`${me.email} isn't on the Fungus Ranch staff list yet. Ask Claude to add you.`, true); return; }
    if (started) return; started = true;
    $("#gate").hidden = true; $("#view").hidden = false; $("#tabs").hidden = false;
    $("#who").textContent = S.demo ? (S.unconfigured ? "Demo mode (Firebase not connected yet)" : "Demo mode") : me.email;
    $("#signOut").hidden = S.demo; $("#signOut").textContent = "Sign out";
    const ctx = { $, $$, esc, norm, money, pct, get, S: () => S, me: () => ME, toast, openSheet, closeSheet, ask, render, CATEGORIES, guarded, addAlias, idToken: () => S.idToken?.(), valueAt, recordChange, syncCurrent, recipients, welcomeCall };
    initViews2(ctx); initViews3(ctx); initViews4(ctx); initViews5(ctx);
    ["products", "productAliases", "suppliers", "clients", "sales", "saleLines", "pickLists", "businesses", "purchases", "purchaseLines", "lots", "priceHistory", "pickListSends", "ownerDraws", "qbInvoices", "qbPayments", "qbBills", "qbBillPayments", "deposits", "collectionLog"].forEach((c) => S.watch(c));
    S.watch("inbox", [["status", "in", ["review", "error"]]]);
    S.watch("optInRequests", [["status", "==", "new"]]);
    ["products", "productAliases", "suppliers", "clients", "optInRequests", "sales", "saleLines", "pickLists", "businesses", "purchases", "purchaseLines", "lots", "inbox", "priceHistory", "pickListSends", "ownerDraws", "qbInvoices", "qbPayments", "qbBills", "qbBillPayments", "deposits", "collectionLog"].forEach((c) => subscribe(c, () => { scheduleRender(); updateOffline(); }));
    const apBadge = () => { const n = get("purchases").filter((p) => p.status !== "logged").length + get("inbox").length; const b = $("#apBadge"); b.hidden = !n; b.textContent = n; };
    subscribe("purchases", apBadge); subscribe("inbox", apBadge);
    const clientBadge = () => { const n = get("optInRequests").filter((r) => r.status === "new").length + get("clients").filter((c) => c.needsReview).length; const b = $("#optinBadge"); b.hidden = !n; b.textContent = n; };
    subscribe("optInRequests", clientBadge); subscribe("clients", clientBadge);
    const t = (location.hash || "").slice(1); if (t) TAB = t;
    render();
  });
})();

function showGate(text, signedIn = false) {
  $("#gate").hidden = false; $("#view").hidden = true; $("#tabs").hidden = true;
  $("#gateText").textContent = text;
  $("#signInBox").hidden = signedIn; $("#verifyBox").hidden = true; $("#signOut").hidden = !signedIn;
  $("#who").textContent = ME?.email || "";
}
function showVerify(email) {
  showGate(`Almost there: confirm ${email}.`, true);
  $("#verifyBox").hidden = false;
}

function wireSignIn() {
  // Google sign-in can't finish inside the iPhone home-screen app or in-app browsers (Messages, Gmail…):
  // its window opens in a separate Safari that can't hand the sign-in back. Offer email there instead.
  const ua = navigator.userAgent, iOS = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const inApp = iOS && (navigator.standalone === true || window.matchMedia("(display-mode: standalone)").matches || !/Safari\//.test(ua) || /CriOS|FxiOS|GSA|FBAN|Instagram/.test(ua));
  if (inApp) {
    $("#signIn").hidden = true; const or = $(".or"); if (or) or.hidden = true;
    $("#gateText").insertAdjacentHTML("afterend", `<p class="fine" id="iosNote">On iPhone, sign in with your email and password. (Forgot it? Type your email and tap "Forgot or set password".)</p>`);
  }
  const keep = $("#keepSignedIn");
  try { const last = localStorage.getItem("frhq-last-email"); if (last && !$("#siEmail").value) $("#siEmail").value = last; } catch {}
  if (S.keepSignedIn) keep.checked = S.keepSignedIn();
  keep.onchange = () => S.keepSignedIn?.(keep.checked);
  const busy = async (btn, fn) => { const t = btn.textContent; btn.disabled = true; btn.textContent = "One moment…"; try { await fn(); } catch (e) { toast(e.message, 5000); } finally { btn.disabled = false; btn.textContent = t; } };
  $("#signIn").onclick = () => { S.keepSignedIn?.(keep.checked); S.signIn().catch((e) => toast(e.message, 5000)); };
  $("#signOut").onclick = () => S.signOut();
  $("#emailForm").onsubmit = (e) => { e.preventDefault(); busy($("#siBtn"), () => S.signInEmail($("#siEmail").value, $("#siPass").value)); };
  $("#siForgot").onclick = () => {
    const email = $("#siEmail").value.trim();
    if (!email) return toast("Type your email above first");
    busy($("#siForgot"), async () => { await S.resetPassword(email); toast("Check your email for a link to set your password", 6000); });
  };
  $("#siCreate").onclick = () => {
    const email = $("#siEmail").value.trim(), pw = $("#siPass").value;
    if (!email || pw.length < 8) return toast("Type your email and a password (8+ characters) above, then tap this again", 6000);
    busy($("#siCreate"), async () => { await S.createLogin(email, pw); toast("Check your email to confirm it's you", 6000); });
  };
  $("#verifyDone").onclick = () => busy($("#verifyDone"), () => S.reloadUser());
  $("#verifyResend").onclick = () => busy($("#verifyResend"), async () => { await S.resendVerification(); toast("Sent again"); });
}

// Offline banner: the app keeps working from the copy saved on this device.
function updateOffline() {
  const el = $("#offline"); if (!el) return;
  const st = syncState();
  if (!navigator.onLine) { el.textContent = "Offline: showing data saved on this phone. Changes will sync when you're back online."; el.hidden = false; }
  else el.hidden = true; // normal autosaves stay silent; only a real lack of signal shows the bar
}
addEventListener("online", updateOffline); addEventListener("offline", updateOffline);
setInterval(updateOffline, 3000);

$("#tabs").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-tab]"); if (!b) return;
  TAB = b.dataset.tab; history.replaceState(null, "", "#" + TAB); render(true);
});

// Many collections stream in at once: coalesce re-renders, and don't redraw under an open sheet's inputs.
let rq = false;
// Never redraw the page under someone who's typing: wait until they leave the field.
const typingInView = () => { const a = document.activeElement; return a && $("#view")?.contains(a) && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && a.type !== "checkbox" && a.type !== "radio" && !a.id?.startsWith("q-"); };
let deferred = false;
document.addEventListener("focusout", () => { if (deferred) setTimeout(() => { if (!typingInView()) { deferred = false; render(); } }, 0); });
function scheduleRender() {
  if (typingInView()) { deferred = true; return; }
  if (rq) return; rq = true; requestAnimationFrame(() => { rq = false; if (typingInView()) { deferred = true; return; } render(); });
}
function render(scrollTop = false) {
  if (!ME || $("#view").hidden) return;
  $$("#tabs button").forEach((b) => b.classList.toggle("on", b.dataset.tab === TAB));
  const view = $("#view");
  // keep focus + caret in the search box across live re-renders
  const active = document.activeElement; const focusId = active && view.contains(active) ? active.id : null;
  const caret = focusId && active.selectionStart;
  ({ products: renderProducts, clients: renderClients, suppliers: renderSuppliers, dashboard: renderDashboard, cash: renderCash, payroll: renderPayroll, picklist: renderPickList, purchases: renderPurchases, aliases: renderAliases, import: renderImport }[TAB] || renderProducts)(view);
  if (focusId) { const el = document.getElementById(focusId); if (el) { el.focus(); try { el.setSelectionRange(caret, caret); } catch {} } }
  if (scrollTop) window.scrollTo(0, 0);
}

function searchBox(key, placeholder) {
  return `<input type="search" id="q-${key}" placeholder="${esc(placeholder)}" value="${esc(UI.q[key] || "")}">`;
}
function wireSearch(view, key) {
  const el = $(`#q-${key}`, view); if (!el) return;
  el.oninput = () => { UI.q[key] = el.value; render(); };
}

// =====================================================================
// PRODUCTS
// =====================================================================
function renderProducts(view) {
  const q = norm(UI.q.products);
  const cat = UI.filter.productCat || "all";
  const showInactive = !!UI.filter.productInactive;
  const aliases = get("productAliases");
  let rows = get("products").filter((p) => showInactive || p.active !== false);
  if (cat !== "all") rows = rows.filter((p) => p.category === cat);
  if (q) rows = rows.filter((p) => norm(p.name).includes(q) || aliases.some((a) => a.productId === p.id && norm(a.aliasText).includes(q)));
  rows.sort((a, b) => a.name.localeCompare(b.name));

  const groups = CATEGORIES.map((c) => ({ ...c, items: rows.filter((p) => (p.category || "other") === c.id) })).filter((g) => g.items.length);
  view.innerHTML = `
    <div class="toolbar">
      ${searchBox("products", "Search products or aliases")}
      <select id="catFilter">${[["all", "All categories"], ...CATEGORIES.map((c) => [c.id, c.label])].map(([v, l]) => `<option value="${v}" ${v === cat ? "selected" : ""}>${l}</option>`).join("")}</select>
      <label class="count"><input type="checkbox" id="inactiveToggle" ${showInactive ? "checked" : ""}> show inactive</label>
      <button class="btn small" id="addProduct">+ Product</button>
    </div>
    <div class="count">${rows.length} product${rows.length === 1 ? "" : "s"}</div>
    ${groups.length ? groups.map((g) => `
      <div class="section-title">${g.label} · ${g.items.length}</div>
      <div class="list">${g.items.map(productRow).join("")}</div>`).join("")
      : `<div class="empty">No products yet. Add one, or import your QuickBooks product list from the Import tab.</div>`}
  `;
  wireSearch(view, "products");
  $("#catFilter", view).onchange = (e) => { UI.filter.productCat = e.target.value; render(); };
  $("#inactiveToggle", view).onchange = (e) => { UI.filter.productInactive = e.target.checked; render(); };
  $("#addProduct", view).onclick = () => editProduct(null);
  $$(".row[data-id]", view).forEach((r) => (r.onclick = () => editProduct(r.dataset.id)));
}

// Gross margin on price: (price - cost) / price. Suggested price hits the target margin: cost / (1 - target).
export function marginOf(price, cost) { return price > 0 && cost != null ? (price - cost) / price : null; }
export function suggestedPrice(cost, target) { return cost != null && target < 1 ? cost / (1 - target) : null; }
function marginPill(p) {
  const m = marginOf(p.currentPrice, p.currentCost);
  if (m == null) return p.currentCost == null ? '<span class="pill warn">no cost</span>' : "";
  const below = m < (p.targetMargin ?? 0.4) - 0.0001;
  return `<span class="pill ${below ? "bad" : "ok"}">${pct(m)}${below ? " below target" : ""}</span>`;
}

function productRow(p) {
  const unit = p.sellUnit || "unit";
  return `<div class="row ${p.active === false ? "inactive" : ""}" data-id="${esc(p.id)}">
    ${p.heroPhotoUrl ? `<img class="thumb" src="${esc(p.heroPhotoUrl)}" alt="" loading="lazy">` : `<div class="thumb"></div>`}
    <div class="grow"><div class="t">${esc(p.name)}</div>
      <div class="s">${p.seasonal ? '<span class="pill">seasonal</span>' : ""}${p.active === false ? '<span class="pill">inactive</span>' : ""}target ${pct(p.targetMargin)}</div></div>
    <div class="r"><b>${money(p.currentPrice)}</b><span class="s">/${esc(unit)}</span>
      <div class="s">cost ${money(p.currentCost)}</div><div>${marginPill(p)}</div></div>
  </div>`;
}

function editProduct(id) {
  const p = id ? get("products").find((x) => x.id === id) : { active: true, category: "mushrooms", sellUnit: "lb", buyUnit: "lb", conversionFactor: 1, targetMargin: 0.4 };
  if (!p) return;
  const aliases = id ? get("productAliases").filter((a) => a.productId === id) : [];
  const unitOpts = (sel) => UNITS.map((u) => `<option ${u === sel ? "selected" : ""}>${u}</option>`).join("");
  openSheet(id ? "Edit product" : "New product", `
    <form id="pf">
      <div class="field"><label>Name</label><input name="name" type="text" required value="${esc(p.name || "")}"></div>
      <div class="grid2">
        <div class="field"><label>Category</label><select name="category">${CATEGORIES.map((c) => `<option value="${c.id}" ${c.id === p.category ? "selected" : ""}>${c.label}</option>`).join("")}</select></div>
        <div class="field"><label>Sell price <span class="hint">(per sell unit)</span></label><input name="currentPrice" type="number" step="0.01" min="0" inputmode="decimal" value="${p.currentPrice ?? ""}"></div>
        <div class="field"><label>Cost / COGS <span class="hint">(per buy unit, as invoiced)</span></label><input name="buyCost" type="number" step="0.01" min="0" inputmode="decimal" value="${p.buyCost ?? (p.currentCost != null ? +(p.currentCost * (p.conversionFactor || 1)).toFixed(4) : "")}"><div class="fine" id="costHint"></div></div>
        <div class="field"><label>Buy unit <span class="hint">(on supplier invoices)</span></label><select name="buyUnit">${unitOpts(p.buyUnit)}</select></div>
        <div class="field"><label>Sell unit <span class="hint">(on pick list)</span></label><select name="sellUnit">${unitOpts(p.sellUnit)}</select></div>
        <div class="field"><label>Sell units in 1 buy unit</label><input name="conversionFactor" type="number" step="any" min="0" inputmode="decimal" value="${p.conversionFactor ?? 1}"><div class="fine" id="convHint"></div></div>
        <div class="field"><label>Target margin %</label><input name="targetMargin" type="number" step="1" min="0" max="95" inputmode="numeric" value="${p.targetMargin != null ? Math.round(p.targetMargin * 100) : 40}"></div>
      </div>
      <div class="callout fine" id="unitWarn" hidden>You changed the sell unit. Keep it matching how you invoice this item in QuickBooks (lb for mushrooms, oz for truffles), or past sales won't line up with the new price.</div>
      <div class="field" id="effRow" hidden><label>Price/cost change takes effect <span class="hint">(sales before this date keep the old numbers)</span></label>
        <input name="effectiveFrom" type="date" value="${todayISO().slice(0, 10)}" max="${todayISO().slice(0, 10)}">
        <div class="check"><input type="checkbox" id="pAlways" name="always"><label for="pAlways">It's always been this. Apply it to all past sales too.</label></div></div>
      <div id="marginBox" class="callout" style="margin:4px 0 16px"></div>
      ${id ? `<details class="hist"><summary>Price &amp; cost history (${historyFor(id).length})</summary><div id="histBody"></div></details>` : ""}
      <div class="field"><label>Pick list blurb <span class="hint">(optional)</span></label><textarea name="description" rows="2">${esc(p.description || "")}</textarea></div>
      <div class="check"><input type="checkbox" id="pActive" name="active" ${p.active !== false ? "checked" : ""}><label for="pActive">Active (shows up when building the pick list)</label></div>
      <div class="check"><input type="checkbox" id="pSeasonal" name="seasonal" ${p.seasonal ? "checked" : ""}><label for="pSeasonal">Seasonal</label></div>
      <div class="field"><label>Hero photo</label>
        <div class="hero-edit"><img id="heroImg" src="${esc(p.heroPhotoUrl || "")}" alt="" ${p.heroPhotoUrl ? "" : 'style="visibility:hidden"'}>
        <input type="file" id="heroFile" accept="image/*"></div></div>
      ${id ? `<div class="field"><label>Also known as <span class="hint">(invoice and QuickBooks names that map here)</span></label>
        <div id="aliasChips">${aliases.map((a) => `<span class="pill">${esc(a.aliasText)} <small>(${esc(a.source)})</small></span>`).join(" ") || '<span class="fine">None yet</span>'}</div>
        <div class="toolbar" style="margin-top:8px"><input type="text" id="newAlias" placeholder="Add a name, e.g. 'Burgundy Truffle (Tuber Uncinatum)'"><select id="newAliasSrc"><option value="nickname">nickname</option><option value="quickbooks">QuickBooks</option><option value="supplier">supplier</option></select><button type="button" class="btn small ghost" id="addAliasBtn">Add</button></div></div>` : ""}
      <div class="actions">
        ${id ? `<button type="button" class="btn danger small" id="delProduct">Delete</button>` : ""}
        <div class="right"><button type="button" class="btn ghost" data-close>Cancel</button><button class="btn" id="saveProduct">Save</button></div>
      </div>
    </form>`, (body) => {
    const f = $("#pf", body);
    let newPhoto = null;
    // ---- units: one refresh() keeps conversion, cost per sell unit, margin and the "takes effect" box in step
    const STD = { lb: { oz: 16, lb: 1, g: 453.592, kg: 0.453592 }, oz: { oz: 1, lb: 0.0625, g: 28.3495, kg: 0.0283495 },
                  kg: { kg: 1, lb: 2.20462, oz: 35.274, g: 1000 }, g: { g: 1, kg: 0.001, oz: 0.035274, lb: 0.00220462 } };
    const stdFactor = (from, to) => STD[from]?.[to] ?? (from === to ? 1 : null); // sell units in 1 buy unit
    let lastSell = f.sellUnit.value;
    const sellCost = () => { const c = f.buyCost.value === "" ? null : Number(f.buyCost.value); const cf = Number(f.conversionFactor.value) || 1; return c == null ? null : c / cf; };
    const updMargin = () => {
      const cost = sellCost(), price = f.currentPrice.value === "" ? null : Number(f.currentPrice.value);
      const target = (Number(f.targetMargin.value) || 0) / 100, unit = f.sellUnit.value;
      $("#costHint", body).textContent = cost != null && f.buyUnit.value !== unit ? `= ${money(cost)} per ${unit}` : "";
      const m = marginOf(price, cost), sug = suggestedPrice(cost, target);
      const box = $("#marginBox", body);
      if (cost == null) { box.innerHTML = `Add a cost to see the margin and a suggested price.`; return; }
      box.innerHTML = `<div class="kv">Cost <b>${money(cost)}</b>/${esc(unit)} · Price <b>${money(price)}</b>/${esc(unit)} · Profit <b>${price ? money(price - cost) : "—"}</b>/${esc(unit)}</div>
        <div class="kv">Margin <b style="color:${m != null && m < target ? "var(--bad)" : "var(--ok)"}">${pct(m)}</b> vs target ${pct(target)}
        · Price for ${pct(target)}: <b>${money(sug)}</b>/${esc(unit)} ${sug ? `<button type="button" class="btn small ghost" id="useSug">Use</button>` : ""}</div>`;
      const u = $("#useSug", body); if (u) u.onclick = () => { f.currentPrice.value = sug.toFixed(2); refresh(); };
    };
    const changed = () => {
      const c = sellCost(), pr = f.currentPrice.value === "" ? null : Number(f.currentPrice.value);
      const dc = !id ? false : (c == null) !== (p.currentCost == null) || (c != null && Math.abs(c - p.currentCost) > 0.00005);
      const dp = !id ? false : (pr == null) !== (p.currentPrice == null) || (pr != null && Math.abs(pr - p.currentPrice) > 0.00005);
      return { dc, dp, c, pr };
    };
    const updEff = () => { const ch = changed(); $("#effRow", body).hidden = !(ch.dc || ch.dp); };
    const refresh = () => {
      const std = stdFactor(f.buyUnit.value, f.sellUnit.value);
      if (std != null) { f.conversionFactor.value = +std.toFixed(6); f.conversionFactor.readOnly = true; }
      else f.conversionFactor.readOnly = false; // case, each, flat…: you say how many sell units are in one
      const cf = Number(f.conversionFactor.value) || 0;
      $("#convHint", body).textContent = !cf ? "How many sell units are in one buy unit?" :
        std != null ? `Standard: 1 ${f.buyUnit.value} = ${+cf.toFixed(4)} ${f.sellUnit.value}` : `1 ${f.buyUnit.value} = ${cf} ${f.sellUnit.value} (you set this)`;
      updMargin(); updEff();
    };
    $("#pAlways", body).onchange = (e) => { f.effectiveFrom.disabled = e.target.checked; };
    // Changing the sell unit converts the price so $22/lb doesn't silently become $22/oz.
    f.sellUnit.addEventListener("change", () => {
      const k = stdFactor(lastSell, f.sellUnit.value);
      if (k && k !== 1 && f.currentPrice.value !== "") {
        const was = Number(f.currentPrice.value); f.currentPrice.value = (was / k).toFixed(2);
        toast(`Price converted: ${money(was)}/${lastSell} → ${money(was / k)}/${f.sellUnit.value}`, 4000);
      }
      if (id && lastSell !== f.sellUnit.value) $("#unitWarn", body).hidden = false;
      lastSell = f.sellUnit.value;
    });
    if (id) renderHistory(id, $("#histBody", body));
    ["conversionFactor", "buyUnit", "sellUnit", "buyCost", "currentPrice", "targetMargin"].forEach((n) => { f[n].addEventListener("input", refresh); f[n].addEventListener("change", refresh); });
    refresh();
    f.category.onchange = () => {
      if (!id) { const c = CATEGORIES.find((c) => c.id === f.category.value); f.sellUnit.value = c.sellUnit; f.buyUnit.value = c.sellUnit; lastSell = c.sellUnit; refresh(); }
    };
    $("#heroFile", body).onchange = (e) => {
      newPhoto = e.target.files[0]; if (!newPhoto) return;
      const img = $("#heroImg", body); img.src = URL.createObjectURL(newPhoto); img.style.visibility = "visible";
    };
    if (id) {
      $("#addAliasBtn", body).onclick = () => guarded($("#addAliasBtn", body), async () => {
        const text = $("#newAlias", body).value.trim(); if (!text) return;
        if (!(await addAlias(text, $("#newAliasSrc", body).value, id))) return;
        $("#newAlias", body).value = "";
        const chips = $("#aliasChips", body); if (chips.querySelector(".fine")) chips.innerHTML = "";
        chips.insertAdjacentHTML("beforeend", ` <span class="pill">${esc(text)}</span>`);
      });
      $("#delProduct", body).onclick = async () => {
        if (!await ask(`Delete "${p.name}"? Its aliases will be deleted too. (To just hide it, untick Active instead.)`)) return;
        for (const a of get("productAliases").filter((a) => a.productId === id)) await S.remove("productAliases", a.id);
        await S.remove("products", id); closeSheet(); toast("Product deleted");
      };
    }
    f.onsubmit = (e) => {
      e.preventDefault();
      guarded($("#saveProduct", body), async () => {
        const name = f.name.value.trim(); if (!name) return toast("Name is required");
        const dupe = get("products").find((x) => x.id !== id && norm(x.name) === norm(name));
        if (dupe && !await ask(`There's already a product called "${dupe.name}". Save anyway?`)) return;
        const data = {
          name, category: f.category.value,
          buyUnit: f.buyUnit.value, sellUnit: f.sellUnit.value,
          conversionFactor: Number(f.conversionFactor.value) || 1,
          currentPrice: f.currentPrice.value === "" ? null : Number(f.currentPrice.value),
          buyCost: f.buyCost.value === "" ? null : Number(f.buyCost.value),
          currentCost: sellCost() == null ? null : +sellCost().toFixed(4),
          costSource: "manual",
          targetMargin: Math.min(0.95, Math.max(0, (Number(f.targetMargin.value) || 0) / 100)),
          description: f.description.value.trim(),
          active: f.active.checked, seasonal: f.seasonal.checked,
        };
        const ch = changed(), eff = f.effectiveFrom.value || todayISO().slice(0, 10);
        const pid = await S.save("products", id, data);
        // Log the change with its start date. Past sales keep the value that applied on their own date.
        if (!id) {
          if (data.currentCost != null) await recordChange(pid, name, "cost", data.currentCost, "2000-01-01", "baseline", { buyCost: data.buyCost });
          if (data.currentPrice != null) await recordChange(pid, name, "price", data.currentPrice, "2000-01-01", "baseline");
        } else {
          if (f.always.checked) { // replace the whole history for what changed with one value
            for (const kind of [ch.dc && "cost", ch.dp && "price"].filter(Boolean)) {
              for (const h of historyFor(pid, kind)) await S.remove("priceHistory", h.id);
              const v = kind === "cost" ? data.currentCost : data.currentPrice;
              if (v != null) await S.save("priceHistory", `${pid}-${kind}-baseline`, { productId: pid, productName: name, kind, value: +Number(v).toFixed(4), effectiveFrom: "2000-01-01", source: "baseline", note: "Set as always this value", at: todayISO(), by: ME?.email || null, ...(kind === "cost" ? { buyCost: data.buyCost } : {}) });
            }
          } else {
            if (ch.dc && data.currentCost != null) await recordChange(pid, name, "cost", data.currentCost, eff, "manual", { buyCost: data.buyCost, previous: p.currentCost ?? null });
            if (ch.dp && data.currentPrice != null) await recordChange(pid, name, "price", data.currentPrice, eff, "manual", { previous: p.currentPrice ?? null });
          }
          if (ch.dc || ch.dp) await syncCurrent(pid);
        }
        if (newPhoto) {
          const ext = (newPhoto.name.split(".").pop() || "jpg").toLowerCase().replace(/[^a-z0-9]/g, "");
          const up = await S.upload(`products/${pid}/hero-${Date.now()}.${ext}`, newPhoto);
          await S.save("products", pid, { heroPhotoUrl: up.url, heroPhotoPath: up.path });
        }
        if (!id) await addAlias(name, "nickname", pid, true);
        closeSheet(); toast(id ? "Saved" : "Product added");
      });
    };
  });
}

// ---------- welcome messages (sent by the server, which re-checks consent) ----------
const WELCOME_URL = "https://us-central1-mycopop-hq.cloudfunctions.net/frSendWelcome";
async function welcomeCall(payload) {
  const token = await S.idToken?.(); if (!token) return { ok: false };
  const r = await fetch(WELCOME_URL, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(payload) });
  return r.json();
}
async function sendWelcome(clientId) {
  if (S.demo) return;
  try {
    const j = await welcomeCall({ clientId });
    const sent = (j.results || []).filter((r) => r.status === "sent").length, waiting = (j.results || []).some((r) => r.status.startsWith("waiting"));
    if (sent || waiting) toast(`${sent ? `Welcome ${sent === 1 ? "message" : "messages"} sent. ` : ""}${waiting ? "Welcome text goes out once Twilio approves." : ""}`, 5000);
  } catch (e) { console.warn("welcome", e); }
}

// ---------- price / cost history ----------
// priceHistory: {productId, kind: "cost"|"price", value (per sell unit), effectiveFrom YYYY-MM-DD, source}.
// A value applies from its date until the next entry. The earliest entry also covers anything before it.
function historyFor(pid, kind) {
  return get("priceHistory").filter((h) => h.productId === pid && (!kind || h.kind === kind))
    .sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom) || String(a.at || "").localeCompare(String(b.at || "")));
}
export function valueAt(pid, kind, date) {
  const hs = historyFor(pid, kind);
  if (!hs.length) return null;
  let v = hs[0].value;
  for (const h of hs) { if (h.effectiveFrom <= date) v = h.value; else break; }
  return v;
}
async function recordChange(pid, productName, kind, value, effectiveFrom, source, extra = {}) {
  // one entry per product/kind/day: a second edit the same day replaces the first
  const id = `${pid}-${kind}-${effectiveFrom}`;
  await S.save("priceHistory", id, { productId: pid, productName, kind, value: +Number(value).toFixed(4), effectiveFrom, source, at: todayISO(), by: ME?.email || null, ...extra });
}
// Keep the product's current cost/price equal to what's in effect today (after back-dated edits or deletions).
async function syncCurrent(pid) {
  await new Promise((r) => setTimeout(r, 50));
  const today = todayISO().slice(0, 10), p = get("products").find((x) => x.id === pid);
  const c = valueAt(pid, "cost", today), pr = valueAt(pid, "price", today);
  const upd = {};
  if (c != null && c !== p?.currentCost) { upd.currentCost = c; upd.buyCost = +(c * (p?.conversionFactor || 1)).toFixed(4); }
  if (pr != null && pr !== p?.currentPrice) upd.currentPrice = pr;
  if (Object.keys(upd).length) await S.save("products", pid, upd);
}
function renderHistory(pid, el) {
  const p = get("products").find((x) => x.id === pid);
  const draw = () => {
    const hs = historyFor(pid).slice().reverse();
    el.innerHTML = `<p class="fine">Each sale's COGS uses the cost that applied on its date. Add a past change if a cost was different before.</p>
      <table class="hist-t"><tr><th>From</th><th>What</th><th class="n">Value</th><th>Source</th><th></th></tr>
      ${hs.map((h) => `<tr><td>${h.effectiveFrom === "2000-01-01" ? "start" : esc(h.effectiveFrom)}</td><td>${h.kind}</td><td class="n">${money(h.value)}/${esc(p?.sellUnit || "")}</td><td>${esc(h.source)}</td>
        <td>${h.source === "baseline" ? "" : `<button type="button" class="linkbtn" data-hdel="${esc(h.id)}">remove</button>`}</td></tr>`).join("") || `<tr><td colspan="5" class="fine">No history yet.</td></tr>`}</table>
      <div class="toolbar" style="margin-top:8px"><select id="hKind"><option value="cost">Cost</option><option value="price">Price</option></select>
        <input type="number" id="hVal" step="0.01" min="0" inputmode="decimal" placeholder="$ per ${esc(p?.sellUnit || "unit")}" style="width:120px">
        <input type="date" id="hDate" max="${todayISO().slice(0, 10)}" style="width:auto">
        <button type="button" class="btn small ghost" id="hAdd">Add change</button></div>`;
    $$("[data-hdel]", el).forEach((b) => (b.onclick = async () => {
      if (!(await ask("Remove this change? Sales in its date range go back to the previous value."))) return;
      await S.remove("priceHistory", b.dataset.hdel); await syncCurrent(pid); setTimeout(draw, 300);
    }));
    $("#hAdd", el).onclick = () => guarded($("#hAdd", el), async () => {
      const v = $("#hVal", el).value, d = $("#hDate", el).value;
      if (v === "" || !d) return toast("Enter a value and the date it started");
      await recordChange(pid, p?.name || "", $("#hKind", el).value, Number(v), d, "manual (back-dated)");
      await syncCurrent(pid); setTimeout(draw, 300); toast("Change added. The dashboard has been updated.");
    });
  };
  draw();
}

// Alias keys are normalised so "Black Truffle - Winter" and "black truffle winter" are the same alias.
async function addAlias(text, source, productId, quiet = false) {
  const key = norm(text);
  if (!key) return false;
  const existing = get("productAliases").find((a) => a.aliasKey === key);
  if (existing) {
    if (existing.productId === productId) { if (!quiet) toast("That alias already points here"); return false; }
    const other = get("products").find((p) => p.id === existing.productId);
    if (!await ask(`"${text}" currently maps to "${other?.name || "a deleted product"}". Move it here?`)) return false;
    await S.save("productAliases", existing.id, { productId, source });
    return true;
  }
  await S.save("productAliases", null, { aliasText: text, aliasKey: key, source, productId });
  return true;
}

// =====================================================================
// CLIENTS
// =====================================================================
const SMS_CONSENT_TEXT = "Client agreed in person to receive recurring automated marketing and order-related texts from Fungus Ranch LLC (weekly pick list; typically 1–4 msgs/week; msg & data rates may apply; reply STOP to opt out, HELP for help). Consent is not a condition of purchase.";
const EMAIL_CONSENT_TEXT = "Client agreed in person to receive the Fungus Ranch weekly pick list by email (unsubscribe link in every email).";

function optStatus(c, ch) { return c.optIn?.[ch]?.status || "none"; }
// Main contact (top-level fields) + additional contacts, each with its own channel and consent.
export function recipients(c) {
  const main = { id: "main", name: c.contactName || "", role: "main contact", email: c.email || null, mobile: c.mobile || null, channel: c.channel, optIn: c.optIn || {} };
  return [main, ...(c.contacts || [])];
}
const canGet = (r, ch) => (ch === "email" ? ["email", "both"].includes(r.channel) && r.email && r.optIn?.email?.status === "opted-in"
                                           : ["text", "both"].includes(r.channel) && r.mobile && r.optIn?.sms?.status === "opted-in");
function clientPills(c) {
  const out = [];
  const e = optStatus(c, "email"), s = optStatus(c, "sms");
  if (c.channel === "email" || c.channel === "both") out.push(`<span class="pill ${e === "opted-in" ? "ok" : e === "opted-out" ? "bad" : "warn"}">email ${e === "opted-in" ? "✓" : e === "opted-out" ? "unsubscribed" : "no consent"}</span>`);
  if (c.channel === "text" || c.channel === "both") out.push(`<span class="pill ${s === "opted-in" ? "ok" : s === "opted-out" ? "bad" : "warn"}">text ${s === "opted-in" ? "✓" : s === "opted-out" ? "STOPPED" : "no consent"}</span>`);
  if (!c.channel || c.channel === "none") out.push(`<span class="pill">no channel</span>`);
  if (c.contacts?.length) { const ok = c.contacts.filter((r) => canGet(r, "email") || canGet(r, "sms")).length;
    out.push(`<span class="pill ${ok ? "ok" : ""}">+${c.contacts.length} contact${c.contacts.length > 1 ? "s" : ""}${ok ? ` (${ok} opted in)` : ""}</span>`); }
  if (c.standingOrder) out.push(`<span class="pill">standing order</span>`);
  return out.join("");
}

function renderClients(view) {
  const q = norm(UI.q.clients);
  const f = UI.filter.clients || "all";
  let rows = get("clients").slice();
  if (q) rows = rows.filter((c) => norm(`${c.businessName} ${recipients(c).map((r) => `${r.name} ${r.email} ${r.mobile}`).join(" ")}`).includes(q));
  const reachable = (c) => recipients(c).some((r) => canGet(r, "email") || canGet(r, "sms"));
  if (f === "reachable") rows = rows.filter(reachable);
  if (f === "unreachable") rows = rows.filter((c) => !reachable(c) && c.active !== false);
  if (f === "standing") rows = rows.filter((c) => c.standingOrder);
  if (f !== "inactive") rows = rows.filter((c) => c.active !== false); else rows = rows.filter((c) => c.active === false);
  rows.sort((a, b) => (a.businessName || a.contactName || "").localeCompare(b.businessName || b.contactName || ""));
  const reqs = get("optInRequests").filter((r) => r.status === "new");
  const review = get("clients").filter((c) => c.needsReview);
  const all = get("clients").filter((c) => c.active !== false);

  view.innerHTML = `
    ${review.length ? `<div class="section-title" style="margin-top:0">Needs attention · ${review.length}</div>
      <div class="list attn-list">${review.map((c) => `<div class="row" style="cursor:default"><div class="grow">
        <div class="t">${esc(c.businessName)}</div>
        <div class="s">${esc(c.needsReviewReason || "New client")}${c.possibleMatch ? ` · looks like <b>${esc(c.possibleMatch.name)}</b>?` : ""}</div></div>
        <div class="r"><button class="btn small" data-setup="${esc(c.id)}">Set up</button> <button class="btn small ghost" data-merge="${esc(c.id)}">Same as…</button> <button class="btn small ghost" data-notclient="${esc(c.id)}">Not a client</button></div></div>`).join("")}</div>` : ""}
    ${reqs.length ? `<div class="section-title" style="${review.length ? "" : "margin-top:0"}">New web sign-ups · ${reqs.length}</div>
      <div class="list">${reqs.map((r) => `<div class="row" data-req="${esc(r.id)}">
        <div class="grow"><div class="t">${esc(r.business)} · ${esc(r.name)}</div>
        <div class="s">${esc([r.email, r.mobile && fmtPhone(r.mobile)].filter(Boolean).join(" · "))} · wants ${esc(r.channel)}</div></div>
        <div class="r"><button class="btn small" data-accept="${esc(r.id)}">Add</button> <button class="btn small ghost" data-dismiss="${esc(r.id)}">Dismiss</button></div></div>`).join("")}</div>` : ""}
    <div class="toolbar" style="margin-top:${reqs.length ? 18 : 0}px">
      ${searchBox("clients", "Search clients")}
      <select id="clientFilter">${[["all", "All active"], ["reachable", "Opted in"], ["unreachable", "Need consent"], ["standing", "Standing orders"], ["inactive", "Inactive"]].map(([v, l]) => `<option value="${v}" ${v === f ? "selected" : ""}>${l}</option>`).join("")}</select>
      <button class="btn small" id="quickAdd">+ Quick add</button>
    </div>
    <div class="count">${rows.length} shown · ${all.filter(reachable).length} of ${all.length} active clients can receive the pick list</div>
    <div class="list" style="margin-top:8px">${rows.map((c) => `<div class="row" data-id="${esc(c.id)}">
      <div class="grow"><div class="t">${esc(c.businessName || c.contactName || "(no name)")}</div>
      <div class="s">${esc([c.contactName, c.mobile && fmtPhone(c.mobile), c.email].filter(Boolean).join(" · "))}</div>
      <div class="s" style="margin-top:3px">${clientPills(c)}</div></div></div>`).join("") || `<div class="empty">No clients match. Import your QuickBooks customer list from the Import tab, or use Quick add.</div>`}</div>
  `;
  wireSearch(view, "clients");
  $("#clientFilter", view).onchange = (e) => { UI.filter.clients = e.target.value; render(); };
  $("#quickAdd", view).onclick = () => editClient(null);
  $$(".row[data-id]", view).forEach((r) => (r.onclick = () => editClient(r.dataset.id)));
  $$("[data-accept]", view).forEach((b) => (b.onclick = (e) => { e.stopPropagation(); acceptOptIn(b.dataset.accept); }));
  $$("[data-setup]", view).forEach((b) => (b.onclick = () => editClient(b.dataset.setup)));
  $$("[data-notclient]", view).forEach((b) => (b.onclick = async () => {
    const c = get("clients").find((x) => x.id === b.dataset.notclient);
    if (!(await ask(`Hide ${c.businessName}? Its sales stay on the dashboard; it just won't show as a client.`, { yes: "Hide" }))) return;
    await S.save("clients", c.id, { needsReview: false, active: false }); toast("Hidden");
  }));
  $$("[data-merge]", view).forEach((b) => (b.onclick = () => mergeClient(b.dataset.merge)));
  $$("[data-dismiss]", view).forEach((b) => (b.onclick = async (e) => {
    e.stopPropagation(); if (!await ask("Dismiss this sign-up without adding the client?")) return;
    await S.save("optInRequests", b.dataset.dismiss, { status: "dismissed", handledAt: todayISO(), handledBy: ME.email });
  }));
}

// QuickBooks used a different name for a client we already have: move its sales over and remember the name.
function mergeClient(dupId) {
  const dup = get("clients").find((x) => x.id === dupId); if (!dup) return;
  const others = get("clients").filter((x) => x.id !== dupId && x.active !== false).sort((a, b) => (a.businessName || "").localeCompare(b.businessName || ""));
  openSheet("Same client as…", `<form id="mg">
    <p><b>${esc(dup.businessName)}</b> from QuickBooks is the same as:</p>
    <div class="field"><select name="target">${others.map((o) => `<option value="${esc(o.id)}" ${o.id === dup.possibleMatch?.id ? "selected" : ""}>${esc(o.businessName || o.contactName)}</option>`).join("")}</select></div>
    <p class="fine">Its invoices move to that client, and "${esc(dup.quickbooksName || dup.businessName)}" is remembered so future invoices match automatically.</p>
    <div class="actions"><div class="right"><button type="button" class="btn ghost" data-close>Cancel</button><button class="btn" id="mgOk">Merge</button></div></div></form>`, (body) => {
    const f = $("#mg", body);
    f.onsubmit = (e) => { e.preventDefault(); guarded($("#mgOk", body), async () => {
      const target = get("clients").find((x) => x.id === f.target.value);
      const names = [...new Set([...(target.otherQuickbooksNames || []), dup.quickbooksName, dup.businessName].filter((n) => n && n !== target.quickbooksName && n !== target.businessName))];
      await S.save("clients", target.id, { otherQuickbooksNames: names });
      const sales = get("sales").filter((s) => s.clientId === dupId), lines = get("saleLines").filter((l) => l.clientId === dupId);
      if (sales.length) await S.saveMany("sales", sales.map((s) => ({ id: s.id, data: { clientId: target.id } })));
      if (lines.length) await S.saveMany("saleLines", lines.map((l) => ({ id: l.id, data: { clientId: target.id } })));
      await S.remove("clients", dupId);
      closeSheet(); toast(`Merged into ${target.businessName}: ${sales.length} invoice${sales.length === 1 ? "" : "s"} moved`);
    }); };
  });
}

function findClientMatch({ email, mobile, businessName }, excludeId) {
  const cs = get("clients").filter((c) => c.id !== excludeId);
  return (email && cs.find((c) => c.email && c.email.toLowerCase() === email.toLowerCase()))
    || (mobile && cs.find((c) => c.mobile === mobile))
    || (businessName && cs.find((c) => norm(c.businessName) === norm(businessName)))
    || null;
}

async function acceptOptIn(reqId) {
  const r = get("optInRequests").find((x) => x.id === reqId); if (!r) return;
  const match = findClientMatch({ email: r.email, mobile: r.mobile, businessName: r.business });
  const at = r.createdAt?.toDate ? r.createdAt.toDate().toISOString() : todayISO();
  // Someone new at a client we already have → add them as another contact instead of replacing the main one.
  const samePerson = match && ((r.email && match.email === r.email) || (r.mobile && match.mobile === r.mobile) || (!match.email && !match.mobile));
  if (match && !samePerson) {
    if (!await ask(`${r.name} at ${match.businessName || match.contactName} isn't their main contact. Add ${r.name} as another contact?`)) return;
    const at = r.createdAt?.toDate ? r.createdAt.toDate().toISOString() : todayISO();
    const others = (match.contacts || []).slice();
    let k = others.find((x) => (r.email && x.email === r.email) || (r.mobile && x.mobile === r.mobile));
    if (!k) { k = { id: randomToken(10), name: r.name, role: "", email: r.email || null, mobile: r.mobile || null, channel: r.channel, optIn: {}, welcome: {} }; others.push(k); }
    k.email = r.email || k.email; k.mobile = r.mobile || k.mobile; k.channel = mergeChannel(k.channel, r.channel);
    if (r.emailConsent) { k.optIn.email = { status: "opted-in", at, method: "web-form", by: null, text: "Web sign-up form email checkbox", requestId: reqId }; k.welcome.email = "pending"; }
    if (r.smsConsent) { k.optIn.sms = { status: "opted-in", at, method: "web-form", by: null, text: r.smsConsentText, requestId: reqId }; k.welcome.sms = "pending"; }
    await S.save("clients", match.id, { contacts: others });
    await S.save("optInRequests", reqId, { status: "added", clientId: match.id, contactId: k.id, handledAt: todayISO(), handledBy: ME.email });
    toast(`${r.name} added as a contact`); sendWelcome(match.id); return;
  }
  const optIn = { ...(match?.optIn || {}) };
  if (r.emailConsent) optIn.email = { status: "opted-in", at, method: "web-form", by: null, text: "Web sign-up form (join.html) email checkbox", requestId: reqId };
  if (r.smsConsent) optIn.sms = { status: "opted-in", at, method: "web-form", by: null, text: r.smsConsentText, requestId: reqId };
  const data = {
    businessName: match?.businessName || r.business,
    contactName: match?.contactName || r.name,
    email: r.email || match?.email || null,
    mobile: r.mobile || match?.mobile || null,
    channel: mergeChannel(match?.channel, r.channel),
    optIn, active: true,
    welcome: { ...(match?.welcome || {}), ...(r.emailConsent ? { email: "pending" } : {}), ...(r.smsConsent ? { sms: "pending" } : {}) },
  };
  if (!match) { data.orderGuideToken = randomToken(); data.standingOrder = false; data.source = "web-form"; }
  if (match && !await ask(`This looks like ${match.businessName || match.contactName}'s main contact. Update them with this sign-up?`)) return;
  const cid = await S.save("clients", match?.id || null, data);
  await S.save("optInRequests", reqId, { status: "added", clientId: cid, handledAt: todayISO(), handledBy: ME.email });
  toast(match ? "Client updated with opt-in" : "Client added");
  sendWelcome(cid);
}
function mergeChannel(a, b) {
  if (!a || a === "none") return b; if (!b || a === b) return a; return "both";
}

function editClient(id) {
  const c = id ? get("clients").find((x) => x.id === id) : { channel: "text", standingOrder: false, active: true };
  if (!c) return;
  const e = optStatus(c, "email"), s = optStatus(c, "sms");
  const consentLine = (ch, st) => {
    const o = c.optIn?.[ch];
    if (st === "opted-in") return `<div class="kv"><span class="pill ok">opted in</span> ${esc(o.method)} · ${new Date(o.at).toLocaleDateString()} <button type="button" class="btn small ghost" data-optout="${ch}">Record opt-out</button></div>`;
    if (st === "opted-out") return `<div class="kv"><span class="pill bad">opted out</span> ${o.at ? new Date(o.at).toLocaleDateString() : ""} ${esc(o.method || "")}</div>`;
    return `<div class="kv"><span class="pill warn">no consent on file</span></div>`;
  };
  openSheet(id ? (c.businessName || c.contactName || "Client") : "Quick add client", `
    <form id="cf">
      <div class="field"><label>Restaurant / business</label><input name="businessName" type="text" autocomplete="organization" value="${esc(c.businessName || "")}"></div>
      <div class="field"><label>Chef / contact name</label><input name="contactName" type="text" autocomplete="name" value="${esc(c.contactName || "")}"></div>
      <div class="grid2">
        <div class="field"><label>Mobile</label><input name="mobile" type="tel" inputmode="tel" autocomplete="tel" value="${esc(c.mobile ? fmtPhone(c.mobile) : "")}"></div>
        <div class="field"><label>Email</label><input name="email" type="email" inputmode="email" autocomplete="email" value="${esc(c.email || "")}"></div>
      </div>
      <div class="field"><label>Send the pick list by</label>
        <div class="seg">${["text", "email", "both"].map((v) => `<label><input type="radio" name="channel" value="${v}" ${c.channel === v ? "checked" : ""}><span>${v[0].toUpperCase() + v.slice(1)}</span></label>`).join("")}</div></div>
      <div class="check"><input type="checkbox" id="cStanding" name="standingOrder" ${c.standingOrder ? "checked" : ""}><label for="cStanding">Standing order (don't chase for weekly orders)</label></div>

      <div class="section-title">Consent</div>
      ${id ? `<div class="field"><b>Email</b> ${consentLine("email", e)}</div><div class="field"><b>Text</b> ${consentLine("sms", s)}</div>` : ""}
      <div class="check" id="consentRow"><input type="checkbox" id="cConsent"><label for="cConsent" id="consentLabel"></label></div>

      <div class="section-title">Other contacts <span class="fine">(sous chef, owner, buyer: each gets the pick list their own way)</span></div>
      <div id="contactsBox" class="contacts"></div>
      <button type="button" class="btn small ghost" id="addContact">+ Add contact</button>

      <div class="field" style="margin-top:16px"><label>Notes</label><textarea name="notes" rows="2">${esc(c.notes || "")}</textarea></div>
      ${id ? `<div class="fine">${c.quickbooksName ? `QuickBooks: ${esc(c.quickbooksName)} · ` : ""}</div>
      <div class="check"><input type="checkbox" id="cActive" name="active" ${c.active !== false ? "checked" : ""}><label for="cActive">Active client</label></div>` : ""}
      ${id ? clientHistoryHtml(id) : ""}
      <div class="actions">
        ${id ? `<button type="button" class="btn danger small" id="delClient">Delete</button>` : ""}
        <div class="right"><button type="button" class="btn ghost" data-close>Cancel</button><button class="btn" id="saveClient">${id ? "Save" : "Save & sign up"}</button></div>
      </div>
    </form>`, (body) => {
    const f = $("#cf", body);
    // Which channels would this save newly opt in?
    const pending = () => {
      const ch = f.channel.value;
      const need = [];
      if ((ch === "email" || ch === "both") && e !== "opted-in") need.push("email");
      if ((ch === "text" || ch === "both") && s !== "opted-in") need.push("sms");
      return need;
    };
    const updConsent = () => {
      const need = pending();
      $("#consentRow", body).hidden = !need.length;
      $("#consentLabel", body).textContent = need.length === 2 ? `${SMS_CONSENT_TEXT} Also agreed to receive it by email.`
        : need[0] === "sms" ? SMS_CONSENT_TEXT : EMAIL_CONSENT_TEXT;
      const blocked = need.some((n) => optStatus(c, n) === "opted-out");
      if (blocked) $("#consentLabel", body).textContent += " (They previously opted out. Only tick this if they've asked to rejoin.)";
    };
    $$('input[name="channel"]', f).forEach((r) => (r.onchange = updConsent)); updConsent();

    // ---- additional contacts (edited in place, saved with the client)
    const contacts = JSON.parse(JSON.stringify(c.contacts || []));
    const needFor = (k) => { const n = []; if (["email", "both"].includes(k.channel) && k.optIn?.email?.status !== "opted-in") n.push("email"); if (["text", "both"].includes(k.channel) && k.optIn?.sms?.status !== "opted-in") n.push("sms"); return n; };
    const stat = (k, ch) => { const o = k.optIn?.[ch]; return !o ? "" : o.status === "opted-in" ? `<span class="pill ok">${ch === "sms" ? "text" : "email"} ✓</span>` : o.status === "opted-out" ? `<span class="pill bad">${ch === "sms" ? "text STOPPED" : "unsubscribed"}</span>` : ""; };
    const drawContacts = () => {
      const box = $("#contactsBox", body);
      box.innerHTML = contacts.map((k, i) => `<div class="contact" data-i="${i}">
        <div class="grid2">
          <div class="field"><label>Name</label><input data-k="name" type="text" value="${esc(k.name || "")}"></div>
          <div class="field"><label>Role</label><input data-k="role" type="text" placeholder="Sous chef, owner, buyer…" value="${esc(k.role || "")}"></div>
          <div class="field"><label>Mobile</label><input data-k="mobile" type="tel" inputmode="tel" value="${esc(k.mobile ? fmtPhone(k.mobile) : "")}"></div>
          <div class="field"><label>Email</label><input data-k="email" type="email" inputmode="email" value="${esc(k.email || "")}"></div>
        </div>
        <div class="field"><label>Pick list by</label><div class="seg">${["text", "email", "both"].map((v) => `<label><input type="radio" name="ch${i}" value="${v}" ${k.channel === v ? "checked" : ""}><span>${v[0].toUpperCase() + v.slice(1)}</span></label>`).join("")}</div>
          ${stat(k, "email")} ${stat(k, "sms")}
          ${k.optIn?.email?.status === "opted-in" ? `<button type="button" class="linkbtn" data-out="email">record email opt-out</button>` : ""} ${k.optIn?.sms?.status === "opted-in" ? `<button type="button" class="linkbtn" data-out="sms">record text opt-out</button>` : ""}</div>
        ${needFor(k).length ? `<div class="check"><input type="checkbox" id="kc${i}" data-consent ${k._consent ? "checked" : ""}><label for="kc${i}">${needFor(k).includes("sms") ? SMS_CONSENT_TEXT : EMAIL_CONSENT_TEXT}${needFor(k).length === 2 ? " Also agreed to receive it by email." : ""}</label></div>` : ""}
        <button type="button" class="linkbtn danger-link" data-rm>Remove contact</button>
      </div>`).join("") || `<p class="fine">None yet.</p>`;
      $$(".contact", box).forEach((el) => {
        const k = contacts[+el.dataset.i];
        $$("[data-k]", el).forEach((inp) => (inp.oninput = () => { k[inp.dataset.k] = inp.value; }));
        $$(`input[name="ch${el.dataset.i}"]`, el).forEach((r) => (r.onchange = () => { k.channel = r.value; drawContacts(); }));
        const cb = $("[data-consent]", el); if (cb) cb.onchange = () => { k._consent = cb.checked; };
        $$("[data-out]", el).forEach((b) => (b.onclick = () => { k.optIn = { ...k.optIn, [b.dataset.out]: { ...(k.optIn?.[b.dataset.out] || {}), status: "opted-out", at: todayISO(), method: "manual", by: ME.email } }; drawContacts(); toast("Opt-out will be saved when you tap Save"); }));
        $("[data-rm]", el).onclick = async () => { if (await ask(`Remove ${k.name || "this contact"}? Their consent record goes with them.`)) { contacts.splice(+el.dataset.i, 1); drawContacts(); } };
      });
    };
    $("#addContact", body).onclick = () => { contacts.push({ id: randomToken(10), name: "", role: "", mobile: null, email: null, channel: "text", optIn: {} }); drawContacts(); $$(".contact", body).at(-1)?.querySelector("input")?.focus(); };
    drawContacts();
    const finishContacts = () => {
      const out = [];
      for (const k of contacts) {
        const name = (k.name || "").trim(), email = (k.email || "").trim().toLowerCase(), mobileRaw = (k.mobile || "").trim();
        if (!name && !email && !mobileRaw) continue; // empty card
        const mobile = mobileRaw ? toE164(mobileRaw) : null;
        if (mobileRaw && !mobile) throw new Error(`${name || "Contact"}: mobile must be a 10-digit US number`);
        if (email && !validEmail(email)) throw new Error(`${name || "Contact"}: that email doesn't look right`);
        if (["text", "both"].includes(k.channel) && !mobile) throw new Error(`${name || "Contact"}: text needs a mobile number`);
        if (["email", "both"].includes(k.channel) && !email) throw new Error(`${name || "Contact"}: email needs an email address`);
        const optIn = { ...(k.optIn || {}) }, welcome = { ...(k.welcome || {}) };
        if (k._consent) for (const n of needFor({ ...k, optIn })) { optIn[n] = { status: "opted-in", at: todayISO(), method: "in-person", by: ME.email, text: n === "sms" ? SMS_CONSENT_TEXT : EMAIL_CONSENT_TEXT }; welcome[n] = "pending"; }
        out.push({ id: k.id || randomToken(10), name, role: (k.role || "").trim(), email: email || null, mobile, channel: k.channel || "text", optIn, welcome });
      }
      return out;
    };
    $$("[data-optout]", body).forEach((b) => (b.onclick = async () => {
      const ch = b.dataset.optout;
      if (!await ask(`Record that ${c.businessName || c.contactName} opted out of ${ch === "sms" ? "texts" : "email"}?`)) return;
      await S.save("clients", id, { optIn: { ...c.optIn, [ch]: { ...(c.optIn?.[ch] || {}), status: "opted-out", at: todayISO(), method: "manual", by: ME.email } } });
      closeSheet(); toast("Opt-out recorded");
    }));
    const sg = $("#shareGuide", body);
    if (sg) sg.onclick = () => guarded(sg, async () => {
      if (!c.orderGuideToken) { c.orderGuideToken = randomToken(); await S.save("clients", id, { orderGuideToken: c.orderGuideToken }); }
      const url = await publishGuide(c);
      try { await navigator.clipboard.writeText(url); } catch {}
      $("#guideMsg", body).innerHTML = `Link copied: <a href="${esc(url)}" target="_blank">open</a>. Text it to the chef; it updates each time you tap this.`;
    });
    if (id) $("#delClient", body).onclick = async () => {
      if (!await ask(`Delete ${c.businessName || c.contactName}? This removes their consent record too. Untick "Active client" instead if you just want to hide them.`)) return;
      await S.remove("clients", id); closeSheet(); toast("Client deleted");
    };
    f.onsubmit = (ev) => {
      ev.preventDefault();
      guarded($("#saveClient", body), async () => {
        const businessName = f.businessName.value.trim(), contactName = f.contactName.value.trim();
        const email = f.email.value.trim().toLowerCase(), mobileRaw = f.mobile.value.trim();
        const mobile = mobileRaw ? toE164(mobileRaw) : null;
        const channel = f.channel.value;
        if (!businessName && !contactName) return toast("Add a business or contact name");
        if (mobileRaw && !mobile) return toast("Mobile must be a 10-digit US number");
        if (email && !validEmail(email)) return toast("That email doesn't look right");
        if ((channel === "text" || channel === "both") && !mobile) return toast("Text needs a mobile number");
        if ((channel === "email" || channel === "both") && !email) return toast("Email needs an email address");
        const need = pending();
        const consent = need.length && $("#cConsent", body).checked;
        if (!id && need.length && !consent && !await ask("Save without recording consent? They won't get the pick list until they opt in.")) return;
        const match = !id && findClientMatch({ email, mobile, businessName });
        if (match && !await ask(`${match.businessName || match.contactName} already has this ${match.email === email ? "email" : match.mobile === mobile ? "number" : "name"}. Add a separate client anyway?`)) return;

        let extra; try { extra = finishContacts(); } catch (err) { return toast(err.message, 5000); }
        const data = { businessName, contactName, email: email || null, mobile, channel, standingOrder: f.standingOrder.checked, notes: f.notes.value.trim(), contacts: extra };
        if (id) data.active = f.active.checked;
        if (id && c.needsReview) data.needsReview = false;
        if (consent) {
          const at = todayISO(); const optIn = { ...(c.optIn || {}) }; const welcome = { ...(c.welcome || {}) };
          for (const n of need) {
            optIn[n] = { status: "opted-in", at, method: "in-person", by: ME.email, text: n === "sms" ? SMS_CONSENT_TEXT : EMAIL_CONSENT_TEXT };
            welcome[n] = "pending";
          }
          data.optIn = optIn; data.welcome = welcome;
        }
        if (!id) { data.orderGuideToken = randomToken(); data.active = true; data.source = "quick-add"; }
        const savedId = await S.save("clients", id, data);
        const newConsent = consent || (data.contacts || []).some((k) => Object.values(k.welcome || {}).includes("pending"));
        closeSheet();
        if (newConsent) sendWelcome(savedId);
        toast(consent ? (need.includes("sms") ? "Signed up. Welcome text will go out once Twilio is approved." : "Signed up. Welcome email queued.") : "Saved");
      });
    };
  });
}

// =====================================================================
// SUPPLIERS
// =====================================================================
function renderSuppliers(view) {
  const q = norm(UI.q.suppliers);
  let rows = get("suppliers").filter((s) => !q || norm(`${s.name} ${(s.aka || []).join(" ")} ${(s.invoiceEmails || []).join(" ")} ${s.contactName}`).includes(q));
  rows.sort((a, b) => a.name.localeCompare(b.name));
  const products = get("products");
  view.innerHTML = `
    <div class="toolbar">${searchBox("suppliers", "Search suppliers")}<button class="btn small" id="addSupplier">+ Supplier</button></div>
    <div class="list">${rows.map((s) => `<div class="row" data-id="${esc(s.id)}"><div class="grow">
      <div class="t">${esc(s.name)}${s.contactName ? ` <span class="s">· ${esc(s.contactName)}</span>` : ""}</div>
      <div class="s">${(s.invoiceEmails || []).length ? esc(s.invoiceEmails.join(", ")) : '<span class="pill warn">no invoice email yet</span>'}</div>
      <div class="s">${(s.productIds || []).map((pid) => products.find((p) => p.id === pid)?.name).filter(Boolean).map(esc).join(", ")}</div>
    </div></div>`).join("") || `<div class="empty">No suppliers yet. Add Team Tartufi, Totally Mushrooms, Gourmet Mushrooms and the rest, each with the address their invoices come from.</div>`}</div>`;
  wireSearch(view, "suppliers");
  $("#addSupplier", view).onclick = () => editSupplier(null);
  $$(".row[data-id]", view).forEach((r) => (r.onclick = () => editSupplier(r.dataset.id)));
}

function editSupplier(id) {
  const s = id ? get("suppliers").find((x) => x.id === id) : {};
  if (!s) return;
  const products = get("products").filter((p) => p.active !== false || (s.productIds || []).includes(p.id)).sort((a, b) => a.name.localeCompare(b.name));
  openSheet(id ? s.name : "New supplier", `
    <form id="sf">
      <div class="field"><label>Name</label><input name="name" type="text" required value="${esc(s.name || "")}"></div>
      <div class="field"><label>Also known as <span class="hint">(other names on invoices, comma-separated)</span></label><input name="aka" type="text" value="${esc((s.aka || []).join(", "))}"></div>
      <div class="field"><label>Invoice sender emails <span class="hint">(comma-separated; invoices from these go to purchases)</span></label><input name="invoiceEmails" type="text" value="${esc((s.invoiceEmails || []).join(", "))}"></div>
      <div class="grid2">
        <div class="field"><label>Contact name</label><input name="contactName" type="text" value="${esc(s.contactName || "")}"></div>
        <div class="field"><label>Contact phone</label><input name="phone" type="tel" value="${esc(s.phone || "")}"></div>
      </div>
      <div class="field"><label>Contact email</label><input name="contactEmail" type="email" value="${esc(s.contactEmail || "")}"></div>
      <div class="field"><label>Products carried</label>
        <input type="search" id="spSearch" placeholder="Filter products" style="margin-bottom:6px">
        <div id="spList" style="max-height:220px;overflow:auto;border:1px solid var(--line);border-radius:8px;padding:4px 10px;background:#fff">
          ${products.map((p) => `<label style="display:flex;gap:8px;padding:4px 0;font-size:15px" data-n="${esc(norm(p.name))}"><input type="checkbox" value="${esc(p.id)}" ${(s.productIds || []).includes(p.id) ? "checked" : ""}> ${esc(p.name)}</label>`).join("") || '<span class="fine">Add products first.</span>'}
        </div></div>
      <div class="field"><label>Notes</label><textarea name="notes" rows="2">${esc(s.notes || "")}</textarea></div>
      <div class="actions">${id ? `<button type="button" class="btn danger small" id="delSupplier">Delete</button>` : ""}
        <div class="right"><button type="button" class="btn ghost" data-close>Cancel</button><button class="btn" id="saveSupplier">Save</button></div></div>
    </form>`, (body) => {
    const f = $("#sf", body);
    $("#spSearch", body).oninput = (e) => { const q = norm(e.target.value); $$("#spList label", body).forEach((l) => (l.hidden = q && !l.dataset.n.includes(q))); };
    if (id) $("#delSupplier", body).onclick = async () => { if (!await ask(`Delete ${s.name}?`)) return; await S.remove("suppliers", id); closeSheet(); toast("Supplier deleted"); };
    f.onsubmit = (e) => {
      e.preventDefault();
      guarded($("#saveSupplier", body), async () => {
        const name = f.name.value.trim(); if (!name) return toast("Name is required");
        const invoiceEmails = f.invoiceEmails.value.split(/[,;\s]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
        const bad = invoiceEmails.filter((x) => !validEmail(x)); if (bad.length) return toast("Check: " + bad.join(", "));
        const clash = get("suppliers").find((o) => o.id !== id && (o.invoiceEmails || []).some((x) => invoiceEmails.includes(x)));
        if (clash) return toast(`${clash.name} already uses one of those emails`);
        await S.save("suppliers", id, {
          name, invoiceEmails, aka: f.aka.value.split(",").map((x) => x.trim()).filter(Boolean), contactName: f.contactName.value.trim(), phone: f.phone.value.trim(),
          contactEmail: f.contactEmail.value.trim().toLowerCase(), notes: f.notes.value.trim(),
          productIds: $$("#spList input:checked", body).map((i) => i.value),
        });
        closeSheet(); toast("Saved");
      });
    };
  });
}

// =====================================================================
// ALIASES
// =====================================================================
function renderAliases(view) {
  const q = norm(UI.q.aliases);
  const products = get("products");
  const pname = (id) => products.find((p) => p.id === id)?.name || "⚠ missing product";
  let rows = get("productAliases").filter((a) => !q || norm(a.aliasText).includes(q) || norm(pname(a.productId)).includes(q));
  rows.sort((a, b) => pname(a.productId).localeCompare(pname(b.productId)) || a.aliasText.localeCompare(b.aliasText));
  view.innerHTML = `
    <p class="fine" style="margin-top:0">Every name that should match a product: QuickBooks item names, supplier invoice names and nicknames. Invoice lines that don't match any alias land in the review queue (Phase 2), and picking the product there saves a new alias here.</p>
    <div class="toolbar">${searchBox("aliases", "Search aliases or products")}<button class="btn small" id="addAliasTop">+ Alias</button></div>
    <div class="count">${rows.length} aliases</div>
    <div class="list" style="margin-top:8px">${rows.map((a) => `<div class="row" style="cursor:default"><div class="grow">
      <div class="t">${esc(a.aliasText)}</div><div class="s"><span class="pill">${esc(a.source)}</span>→ ${esc(pname(a.productId))}</div></div>
      <div class="r"><button class="btn small ghost" data-del="${esc(a.id)}">Remove</button></div></div>`).join("") || `<div class="empty">No aliases yet.</div>`}</div>`;
  wireSearch(view, "aliases");
  $$("[data-del]", view).forEach((b) => (b.onclick = async () => { await S.remove("productAliases", b.dataset.del); toast("Alias removed"); }));
  $("#addAliasTop", view).onclick = () => {
    const ps = products.slice().sort((a, b) => a.name.localeCompare(b.name));
    openSheet("New alias", `<form id="af">
      <div class="field"><label>Name as it appears on invoices</label><input name="text" type="text" required></div>
      <div class="field"><label>Source</label><select name="source"><option value="supplier">supplier invoice</option><option value="quickbooks">QuickBooks item</option><option value="nickname">nickname</option></select></div>
      <div class="field"><label>Maps to product</label><select name="productId" required>${ps.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join("")}</select></div>
      <div class="actions"><div class="right"><button type="button" class="btn ghost" data-close>Cancel</button><button class="btn" id="saveAlias">Save</button></div></div></form>`, (body) => {
      const f = $("#af", body);
      f.onsubmit = (e) => { e.preventDefault(); guarded($("#saveAlias", body), async () => { if (await addAlias(f.text.value.trim(), f.source.value, f.productId.value)) { closeSheet(); toast("Alias added"); } }); };
    });
  };
}

// =====================================================================
// IMPORT (QuickBooks CSVs)
// =====================================================================
const IMPORTS = {
  clients: {
    title: "QuickBooks customers",
    help: "In QuickBooks: Sales → Customers → Export to Excel (or the gear → Export data → Customers). Save as CSV.",
    fields: [
      { key: "displayName", label: "Customer (display name)", re: /^(customer|name|display name|customer full name|full name)$/i, required: true },
      { key: "businessName", label: "Company name", re: /company/i },
      { key: "contactName", label: "Contact name", re: /^(contact|full name|first name)$/i },
      { key: "lastName", label: "Last name", re: /last name/i },
      { key: "email", label: "Email", re: /e-?mail/i },
      { key: "mobile", label: "Mobile", re: /mobile|cell/i },
      { key: "phone", label: "Phone", re: /^phone|phone numbers?$/i },
    ],
  },
  products: {
    title: "QuickBooks products & services",
    help: "In QuickBooks: Sales → Products and services → Export to Excel (or More → Run report). Save as CSV.",
    fields: [
      { key: "name", label: "Product/Service name", re: /^(product\/service( name)?|name|item|product)$/i, required: true },
      { key: "type", label: "Type", re: /^type$/i },
      { key: "description", label: "Sales description", re: /description/i },
      { key: "price", label: "Sales price / rate", re: /sales price|price|rate/i },
      { key: "cost", label: "Purchase cost", re: /cost/i },
      { key: "sku", label: "SKU", re: /sku/i },
      { key: "qbCategory", label: "Category", re: /categor/i },
    ],
  },
};
const IMP = { kind: null, header: [], rows: [], map: {}, include: [], cats: [] };

function renderImport(view) {
  if (IMP.kind) return renderImportReview(view);
  view.innerHTML = `
    <p class="fine" style="margin-top:0">One-time imports from QuickBooks. Nothing is saved until you review and press Import. Re-importing the same file updates existing records instead of duplicating them.</p>
    ${Object.entries(IMPORTS).map(([k, d]) => `<div class="form-card"><h3 style="margin:0 0 4px">${d.title}</h3>
      <p class="fine">${d.help}</p><input type="file" accept=".csv,text/csv" data-kind="${k}"></div>`).join("")}
    <div class="callout fine"><b>About consent:</b> imported clients start with <i>no consent on file</i>, so they won't get the pick list until they opt in, either through the sign-up page or in person with Quick add. This keeps texting compliant with the 10DLC rules.</div>`;
  $$("input[type=file][data-kind]", view).forEach((inp) => (inp.onchange = async () => {
    const file = inp.files[0]; if (!file) return;
    const text = await file.text();
    const all = parseCSV(text);
    const hi = findHeaderRow(all, IMPORTS[inp.dataset.kind].fields.map((f) => f.re));
    IMP.kind = inp.dataset.kind; IMP.header = all[hi] || [];
    IMP.rows = all.slice(hi + 1).filter((r) => r.some((c) => c.trim()) && !/^total/i.test(r[0] || ""));
    IMP.map = {}; for (const f of IMPORTS[IMP.kind].fields) IMP.map[f.key] = guessColumn(IMP.header, f.re, Object.values(IMP.map));
    IMP.include = IMP.rows.map(() => true); IMP.cats = [];
    render();
  }));
}

function cell(row, key) { const i = IMP.map[key]; return i == null || i < 0 ? "" : String(row[i] ?? "").trim(); }
function num(s) { const n = parseFloat(String(s).replace(/[$,\s]/g, "")); return isNaN(n) ? null : n; }

function renderImportReview(view) {
  const def = IMPORTS[IMP.kind];
  const opts = (sel) => `<option value="-1">— not in file —</option>` + IMP.header.map((h, i) => `<option value="${i}" ${i === sel ? "selected" : ""}>${esc(h || `Column ${i + 1}`)}</option>`).join("");
  const mapped = IMP.map[def.fields.find((f) => f.required).key] >= 0;
  let preview = "";
  if (mapped && IMP.kind === "products") {
    const existing = get("productAliases");
    preview = `<table><tr><th>Import</th><th>Name</th><th>Type</th><th>Price</th><th>Category</th><th>Status</th></tr>${IMP.rows.map((r, i) => {
      const name = cell(r, "name"); const type = cell(r, "type");
      if (IMP.cats[i] == null) { IMP.cats[i] = guessCategory(name + " " + cell(r, "description")); if (/service|bundle/i.test(type) || !name) IMP.include[i] = false; }
      const known = existing.find((a) => a.aliasKey === norm(name));
      return `<tr><td><input type="checkbox" data-inc="${i}" ${IMP.include[i] ? "checked" : ""}></td><td>${esc(name)}</td><td>${esc(type)}</td><td>${esc(cell(r, "price"))}</td>
        <td><select data-cat="${i}">${CATEGORIES.map((c) => `<option value="${c.id}" ${c.id === IMP.cats[i] ? "selected" : ""}>${c.label}</option>`).join("")}</select></td>
        <td>${known ? '<span class="pill">update</span>' : '<span class="pill ok">new</span>'}</td></tr>`;
    }).join("")}</table>`;
  } else if (mapped) {
    preview = `<table><tr><th>Import</th><th>Customer</th><th>Company</th><th>Email</th><th>Mobile/phone</th><th>Status</th></tr>${IMP.rows.map((r, i) => {
      const c = clientFromRow(r); if (!c.quickbooksName) IMP.include[i] = false;
      const ex = existingClientFor(c);
      return `<tr><td><input type="checkbox" data-inc="${i}" ${IMP.include[i] ? "checked" : ""}></td><td>${esc(c.quickbooksName)}</td><td>${esc(c.businessName)}</td><td>${esc(c.email || "")}</td>
        <td>${esc(c.mobile ? fmtPhone(c.mobile) : c.phone || "")}</td><td>${ex ? '<span class="pill">update</span>' : '<span class="pill ok">new</span>'}</td></tr>`;
    }).join("")}</table>`;
  }
  view.innerHTML = `
    <div class="toolbar"><button class="btn small ghost" id="impBack">← Back</button><b>${def.title}</b><span class="count">${IMP.rows.length} rows</span></div>
    <div class="form-card"><h3 style="margin:0 0 8px">Match the columns</h3>
      <table class="map">${def.fields.map((f) => `<tr><td>${f.label}${f.required ? " *" : ""}</td><td><select data-map="${f.key}">${opts(IMP.map[f.key])}</select></td></tr>`).join("")}</table></div>
    ${mapped ? `<div class="toolbar"><span class="count" id="incCount"></span><span class="spacer"></span>
      <button class="btn small ghost" id="incAll">Select all</button><button class="btn small ghost" id="incNone">Select none</button><button class="btn" id="doImport">Import</button></div>
      <div class="preview-table">${preview}</div>` : `<div class="empty">Pick which column holds the ${def.fields.find((f) => f.required).label}.</div>`}`;
  const upd = () => { const n = IMP.include.filter(Boolean).length; const el = $("#incCount", view); if (el) el.textContent = `${n} selected`; };
  upd();
  $("#impBack", view).onclick = () => { IMP.kind = null; render(); };
  $$("[data-map]", view).forEach((s) => (s.onchange = () => { IMP.map[s.dataset.map] = Number(s.value); IMP.cats = []; render(); }));
  $$("[data-inc]", view).forEach((c) => (c.onchange = () => { IMP.include[c.dataset.inc] = c.checked; upd(); }));
  $$("[data-cat]", view).forEach((s) => (s.onchange = () => (IMP.cats[s.dataset.cat] = s.value)));
  if (!mapped) return;
  $("#incAll", view).onclick = () => { IMP.include = IMP.include.map(() => true); render(); };
  $("#incNone", view).onclick = () => { IMP.include = IMP.include.map(() => false); render(); };
  $("#doImport", view).onclick = () => guarded($("#doImport", view), () => (IMP.kind === "products" ? importProducts() : importClients()));
}

function clientFromRow(r) {
  const display = cell(r, "displayName");
  const company = cell(r, "businessName");
  const contact = [cell(r, "contactName"), cell(r, "lastName")].filter(Boolean).join(" ");
  const emailRaw = cell(r, "email").split(/[,;\s]+/)[0] || "";
  const email = validEmail(emailRaw) ? emailRaw.toLowerCase() : null;
  const mobile = toE164(cell(r, "mobile")) || null;
  const phone = cell(r, "phone");
  return { quickbooksName: display, businessName: company || display, contactName: contact && contact !== (company || display) ? contact : "", email, mobile, phone };
}
function existingClientFor(c) {
  return get("clients").find((x) => x.quickbooksName && norm(x.quickbooksName) === norm(c.quickbooksName)) || findClientMatch({ email: c.email, mobile: c.mobile, businessName: c.businessName });
}

async function importClients() {
  const rows = [];
  IMP.rows.forEach((r, i) => {
    if (!IMP.include[i]) return;
    const c = clientFromRow(r); if (!c.quickbooksName) return;
    const ex = existingClientFor(c);
    // Never touch consent on import; only fill contact gaps.
    const data = ex
      ? { quickbooksName: c.quickbooksName, email: ex.email || c.email, mobile: ex.mobile || c.mobile, phone: ex.phone || c.phone || null, contactName: ex.contactName || c.contactName }
      : { ...c, phone: c.phone || null, channel: c.mobile ? "text" : c.email ? "email" : "none", standingOrder: false, active: true, optIn: {}, orderGuideToken: randomToken(), source: "quickbooks-import" };
    rows.push({ id: ex?.id, data });
  });
  if (!rows.length) return toast("Nothing selected");
  if (!await ask(`Import ${rows.length} clients? (${rows.filter((r) => r.id).length} update existing.)`)) return;
  await S.saveMany("clients", rows);
  IMP.kind = null; TAB = "clients"; history.replaceState(null, "", "#clients"); render(true);
  toast(`Imported ${rows.length} clients`);
}

async function importProducts() {
  const aliases = get("productAliases");
  const plan = [];
  IMP.rows.forEach((r, i) => {
    if (!IMP.include[i]) return;
    const name = cell(r, "name"); if (!name) return;
    const known = aliases.find((a) => a.aliasKey === norm(name));
    const cat = IMP.cats[i] || guessCategory(name);
    const cu = CATEGORIES.find((c) => c.id === cat).sellUnit;
    const price = num(cell(r, "price"));
    plan.push({ name, known, data: known
      ? { quickbooksName: name, ...(price != null ? { currentPrice: price } : {}) }
      : { name, category: cat, buyUnit: cu, sellUnit: cu, conversionFactor: 1, currentPrice: price, targetMargin: 0.4, description: cell(r, "description"), sku: cell(r, "sku") || null, quickbooksName: name, active: true, seasonal: false } });
  });
  if (!plan.length) return toast("Nothing selected");
  if (!await ask(`Import ${plan.length} products? (${plan.filter((p) => p.known).length} update existing.) Check units afterwards: truffles default to oz, mushrooms to lb.`)) return;
  const ids = await S.saveMany("products", plan.map((p) => ({ id: p.known?.productId, data: p.data })));
  const newAliases = plan.map((p, i) => (p.known ? null : { data: { aliasText: p.name, aliasKey: norm(p.name), source: "quickbooks", productId: ids[i] } })).filter(Boolean);
  if (newAliases.length) await S.saveMany("productAliases", newAliases);
  IMP.kind = null; TAB = "products"; history.replaceState(null, "", "#products"); render(true);
  toast(`Imported ${plan.length} products`);
}
