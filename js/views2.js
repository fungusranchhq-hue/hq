// Dashboard, pick list builder and client order history.
// Helpers come from app.js through init() to avoid circular imports.
let X; // { $, $$, esc, norm, money, pct, get, S, toast, openSheet, closeSheet, ask, render, CATEGORIES, guarded, addAlias, me }
export function initViews2(ctx) { X = ctx; }

const PUBLIC_BASE = "https://fungusranchhq-hue.github.io/hq/";
const ORDER_PHONE = "+12398101839"; // Allen's order line (on the public offering sheet)
const UI = { period: "90d", dashSort: "revenue", plWeek: null, plView: "build" };

// ---------- shared numbers ----------
const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const startOfWeek = (d) => { const x = new Date(d); x.setHours(12, 0, 0, 0); x.setDate(x.getDate() - ((x.getDay() + 6) % 7)); return x; }; // Monday
const fmtDate = (s) => new Date(s + "T12:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
const fmtShort = (s) => new Date(s + "T12:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric" });
const k$ = (n) => (Math.abs(n) >= 10000 ? "$" + (n / 1000).toFixed(1) + "k" : X.money(n));

function periodRange(p) {
  const t = new Date(); t.setHours(12, 0, 0, 0);
  const som = new Date(t.getFullYear(), t.getMonth(), 1, 12);
  switch (p) {
    case "week": return [iso(startOfWeek(t)), iso(t), "This week"];
    case "lastweek": { const s = addDays(startOfWeek(t), -7); return [iso(s), iso(addDays(s, 6)), "Last week"]; }
    case "month": return [iso(som), iso(t), "This month"];
    case "lastmonth": { const s = new Date(t.getFullYear(), t.getMonth() - 1, 1, 12); return [iso(s), iso(addDays(som, -1)), "Last month"]; }
    case "30d": return [iso(addDays(t, -29)), iso(t), "Last 30 days"];
    case "90d": return [iso(addDays(t, -89)), iso(t), "Last 90 days"];
    case "ytd": return [`${t.getFullYear()}-01-01`, iso(t), "This year"];
    case "lastyear": return [`${t.getFullYear() - 1}-01-01`, `${t.getFullYear() - 1}-12-31`, "Last year"];
    default: return ["0000-01-01", "9999-12-31", "All time"];
  }
}

// Every non-void sale line with live COGS from the product's current cost.
export function enrichedLines() {
  const products = new Map(X.get("products").map((p) => [p.id, p]));
  return X.get("saleLines").filter((l) => !l.void).map((l) => {
    const p = l.productId ? products.get(l.productId) : null;
    // FIFO lot cost when matched; otherwise the cost that was in effect on the sale date (price history)
    const unitCost = l.matchedUnitCost ?? (l.productId ? X.valueAt(l.productId, "cost", l.date) : null) ?? p?.currentCost ?? null;
    const cogs = l.kind === "product" && unitCost != null && l.quantity != null ? unitCost * l.quantity : null;
    return { ...l, product: p, unitCost, cogs };
  });
}

export function summarize(lines) {
  const prod = lines.filter((l) => l.kind === "product");
  const revenue = prod.reduce((s, l) => s + (l.lineTotal || 0), 0);
  const costed = prod.filter((l) => l.cogs != null);
  const costedRevenue = costed.reduce((s, l) => s + (l.lineTotal || 0), 0);
  const cogs = costed.reduce((s, l) => s + l.cogs, 0);
  const gp = costedRevenue - cogs;
  const other = { fee: 0, shipping: 0, mycopop: 0 };
  lines.forEach((l) => { if (other[l.kind] != null) other[l.kind] += l.lineTotal || 0; });
  const orders = new Set(prod.map((l) => l.saleId)).size;
  return { revenue, cogs, gp, margin: costedRevenue ? gp / costedRevenue : null, coverage: revenue ? costedRevenue / revenue : 0,
           costedRevenue, orders, avgOrder: orders ? revenue / orders : 0, other };
}

// =====================================================================
// DASHBOARD
// =====================================================================
export function renderDashboard(view) {
  const { esc, money, pct, get } = X;
  const [from, to, label] = periodRange(UI.period);
  const all = enrichedLines();
  const lines = all.filter((l) => l.date >= from && l.date <= to);
  const s = summarize(lines);
  // previous period of equal length, for the trend arrow
  const days = Math.max(1, Math.round((new Date(to) - new Date(from)) / 864e5) + 1);
  const prevTo = iso(addDays(new Date(from + "T12:00:00"), -1)), prevFrom = iso(addDays(new Date(from + "T12:00:00"), -days));
  const prev = UI.period === "all" ? null : summarize(all.filter((l) => l.date >= prevFrom && l.date <= prevTo));
  const trend = (a, b) => (b == null || !b ? "" : `<span class="trend ${a >= b ? "up" : "down"}">${a >= b ? "▲" : "▼"} ${Math.abs(Math.round(((a - b) / b) * 100))}%</span>`);

  // by product
  const byP = new Map();
  for (const l of lines.filter((l) => l.kind === "product")) {
    const key = l.productId || "unmapped:" + l.itemName;
    const r = byP.get(key) || { key, name: l.product?.name || l.itemName, unit: l.product?.sellUnit || "", qty: 0, revenue: 0, cogs: 0, costed: 0, mapped: !!l.productId, target: l.product?.targetMargin ?? 0.4, lines: 0 };
    r.qty += l.quantity || 0; r.revenue += l.lineTotal || 0; r.lines++;
    if (l.cogs != null) { r.cogs += l.cogs; r.costed += l.lineTotal || 0; r.costedQty = (r.costedQty || 0) + (l.quantity || 0); }
    byP.set(key, r);
  }
  const prodRows = [...byP.values()].map((r) => ({ ...r, gp: r.costed - r.cogs, margin: r.costed ? (r.costed - r.cogs) / r.costed : null }));
  const sorters = { revenue: (a, b) => b.revenue - a.revenue, gp: (a, b) => (b.gp || 0) - (a.gp || 0), margin: (a, b) => (a.margin ?? 9) - (b.margin ?? 9), qty: (a, b) => b.qty - a.qty };
  prodRows.sort(sorters[UI.dashSort] || sorters.revenue);

  // by client
  const byC = new Map();
  for (const l of lines.filter((l) => l.kind === "product")) {
    const key = l.clientId || "name:" + l.customerName;
    const r = byC.get(key) || { name: (l.clientId && get("clients").find((c) => c.id === l.clientId)?.businessName) || l.customerName, revenue: 0, cogs: 0, costed: 0, orders: new Set(), last: "" };
    r.revenue += l.lineTotal || 0; r.orders.add(l.saleId); if (l.date > r.last) r.last = l.date;
    if (l.cogs != null) { r.cogs += l.cogs; r.costed += l.lineTotal || 0; }
    byC.set(key, r);
  }
  const clientRows = [...byC.values()].sort((a, b) => b.revenue - a.revenue);

  // chart: last 12 weeks or months
  const monthly = ["ytd", "lastyear", "all", "90d"].includes(UI.period);
  const buckets = [];
  const t = new Date(); t.setHours(12, 0, 0, 0);
  for (let i = 11; i >= 0; i--) {
    if (monthly) { const a = new Date(t.getFullYear(), t.getMonth() - i, 1, 12), b = new Date(t.getFullYear(), t.getMonth() - i + 1, 0, 12); buckets.push([iso(a), iso(b), a.toLocaleDateString(undefined, { month: "short" })]); }
    else { const a = addDays(startOfWeek(t), -7 * i); buckets.push([iso(a), iso(addDays(a, 6)), fmtShort(iso(a))]); }
  }
  const series = buckets.map(([a, b, lab]) => ({ lab, ...summarize(all.filter((l) => l.date >= a && l.date <= b)) }));
  const maxRev = Math.max(1, ...series.map((x) => x.revenue));

  // unpaid
  // Once QuickBooks is synced, unpaid comes from its live balances; before that, from imported sale status.
  const todayS = iso(t);
  const open = get("qbInvoices").length
    ? get("qbInvoices").filter((i) => !i.deleted && i.status !== "void" && i.balance > 0.004).map((i) => ({ balance: i.balance, status: i.due && i.due < todayS ? "overdue" : "open" }))
    : get("sales").filter((x) => x.status === "open" || x.status === "overdue");
  const overdueN = open.filter((x) => x.status === "overdue").length;
  const ar = open.reduce((s, x) => s + (x.balance || 0), 0);
  const unmapped = prodRows.filter((r) => !r.mapped);
  const below = prodRows.filter((r) => r.margin != null && r.margin < r.target - 0.0001);
  const noCost = prodRows.filter((r) => r.mapped && r.costed < r.revenue - 0.01);

  view.innerHTML = `
    <div class="toolbar">
      <select id="dashPeriod">${[["week", "This week"], ["lastweek", "Last week"], ["month", "This month"], ["lastmonth", "Last month"], ["30d", "Last 30 days"], ["90d", "Last 90 days"], ["ytd", "This year"], ["lastyear", "Last year"], ["all", "All time"]].map(([v, l]) => `<option value="${v}" ${v === UI.period ? "selected" : ""}>${l}</option>`).join("")}</select>
      <span class="count">${from === "0000-01-01" ? "" : `${fmtDate(from)} – ${fmtDate(to)}`}${prev ? ` · vs previous ${days} days` : ""}</span>
    </div>
    <div class="kpis">
      <div class="kpi"><div class="kl">Sales</div><div class="kv2">${k$(s.revenue)}</div>${prev ? trend(s.revenue, prev.revenue) : ""}<div class="ks">${s.orders} orders · avg ${money(s.avgOrder)}</div></div>
      <div class="kpi"><div class="kl">COGS</div><div class="kv2">${k$(s.cogs)}</div><div class="ks">on ${pct(s.coverage)} of sales with a cost</div></div>
      <div class="kpi"><div class="kl">Gross profit</div><div class="kv2">${k$(s.gp)}</div>${prev ? trend(s.gp, prev.gp) : ""}<div class="ks">sales with a cost − COGS</div></div>
      <div class="kpi ${s.margin != null && s.margin < 0.35 ? "warn" : ""}"><div class="kl">Gross margin</div><div class="kv2">${pct(s.margin)}</div><div class="ks">target 35–45%</div></div>
      <div class="kpi"><div class="kl">Unpaid invoices</div><div class="kv2">${k$(ar)}</div><div class="ks">${open.length} open (all time)${overdueN ? ` · <b style="color:var(--bad)">${overdueN} overdue</b>` : ""}</div></div>
    </div>
    ${s.coverage < 0.999 && s.revenue ? (() => {
      // Name exactly which sales are left out, and why, so the fix is obvious.
      const gap = (rows) => rows.map((r) => `${esc(r.name)} (${money(r.revenue - r.costed)})`).join(", ");
      const parts = [];
      if (unmapped.length) parts.push(`<b>not linked to a product</b> (tap "map" in the table below): ${gap(unmapped)}`);
      if (noCost.length) parts.push(`<b>product has no cost for that date</b> (add one on the Products tab): ${gap(noCost)}`);
      return `<div class="callout fine">COGS and profit cover ${pct(s.coverage)} of sales in this period. Left out: ${parts.join("; ") || "sales without a quantity"}.</div>`;
    })() : ""}

    <div class="section-title">${monthly ? "Monthly" : "Weekly"} sales and gross profit</div>
    <div class="chart" role="img" aria-label="Sales and gross profit by ${monthly ? "month" : "week"}">
      ${series.map((x) => `<div class="bar" title="${esc(x.lab)}: sales ${money(x.revenue)}, gross profit ${money(x.gp)}">
        <div class="bwrap"><div class="b rev" style="height:${(x.revenue / maxRev) * 100}%"></div><div class="b gp" style="height:${(Math.max(0, x.gp) / maxRev) * 100}%"></div></div>
        <div class="bl">${esc(x.lab)}</div><div class="bv">${x.revenue ? k$(x.revenue) : ""}</div></div>`).join("")}
    </div>
    <div class="legend"><span><i class="sw rev"></i>Sales</span><span><i class="sw gp"></i>Gross profit</span></div>

    <div class="section-title">By product · ${label}</div>
    <div class="toolbar"><span class="count">Sort</span><select id="dashSort">${[["revenue", "Sales"], ["gp", "Gross profit"], ["margin", "Lowest margin"], ["qty", "Quantity"]].map(([v, l]) => `<option value="${v}" ${v === UI.dashSort ? "selected" : ""}>${l}</option>`).join("")}</select></div>
    <div class="tbl"><table>
      <tr><th>Product</th><th class="n">Qty</th><th class="n">Avg sold at</th><th class="n">Avg cost</th><th class="n">Sales</th><th class="n">COGS</th><th class="n">Profit</th><th class="n">Margin</th></tr>
      ${prodRows.map((r) => `<tr class="${r.margin != null && r.margin < r.target - 0.0001 ? "lowm" : ""}">
        <td>${esc(r.name)}${!r.mapped ? ` <button class="linkbtn" data-map="${esc(r.name)}">map</button>` : ""}</td>
        <td class="n">${+r.qty.toFixed(2)} ${esc(r.unit)}</td><td class="n">${r.qty ? money(r.revenue / r.qty) : "—"}</td><td class="n">${r.costedQty ? money(r.cogs / r.costedQty) : "—"}</td><td class="n">${money(r.revenue)}</td>
        <td class="n">${r.costed ? money(r.cogs) : "—"}</td><td class="n">${r.costed ? money(r.gp) : "—"}</td>
        <td class="n">${r.margin == null ? '<span class="pill warn">no cost</span>' : `<span class="pill ${r.margin < r.target - 0.0001 ? "bad" : "ok"}">${pct(r.margin)}</span>`}</td></tr>`).join("") || `<tr><td colspan="8" class="fine">No sales in this period.</td></tr>`}
      ${prodRows.length ? `<tr class="tot"><td>Total</td><td></td><td></td><td></td><td class="n">${money(s.revenue)}</td><td class="n">${money(s.cogs)}</td><td class="n">${money(s.gp)}</td><td class="n">${pct(s.margin)}</td></tr>` : ""}
    </table></div>

    ${below.length || noCost.length || unmapped.length ? `<div class="section-title">Needs attention</div><div class="attn">
      ${below.length ? `<div><b>Below target margin</b> (based on what clients actually paid on invoices in this period): ${below.map((r) => `${esc(r.name)} ${pct(r.margin)} vs ${pct(r.target)}, sold at avg ${money(r.revenue / (r.qty || 1))}`).join("; ")}</div>` : ""}
      ${noCost.length ? `<div><b>Needs a cost:</b> ${noCost.map((r) => esc(r.name)).join(", ")}</div>` : ""}
      ${unmapped.length ? `<div><b>QuickBooks items not linked to a product:</b> ${unmapped.map((r) => esc(r.name)).join(", ")}. Tap "map" in the table to link one.</div>` : ""}
    </div>` : ""}

    <div class="section-title">By client · ${label}</div>
    <div class="tbl"><table>
      <tr><th>Client</th><th class="n">Orders</th><th class="n">Sales</th><th class="n">Profit</th><th class="n">Last order</th></tr>
      ${clientRows.slice(0, 40).map((r) => `<tr><td>${esc(r.name)}</td><td class="n">${r.orders.size}</td><td class="n">${money(r.revenue)}</td><td class="n">${r.costed ? money(r.costed - r.cogs) : "—"}</td><td class="n">${r.last ? fmtShort(r.last) : ""}</td></tr>`).join("") || `<tr><td colspan="5" class="fine">No sales in this period.</td></tr>`}
    </table></div>

    <div class="section-title">Other income · ${label}</div>
    <div class="kv">Card fees passed on ${money(s.other.fee)} · Shipping ${money(s.other.shipping)} · Mycopop sold through Fungus Ranch ${money(s.other.mycopop)} <span class="fine">(kept out of product margins)</span></div>
    <p class="fine" style="margin-top:18px">Sales come from QuickBooks invoices (imported ${esc(lastImport())}). COGS = quantity × the product's cost in effect on each sale's date (see a product's price &amp; cost history). Overhead (rent, gas, software) is not included.</p>
  `;
  X.$("#dashPeriod", view).onchange = (e) => { UI.period = e.target.value; X.render(); };
  X.$("#dashSort", view).onchange = (e) => { UI.dashSort = e.target.value; X.render(); };
  X.$$("[data-map]", view).forEach((b) => (b.onclick = () => mapItem(b.dataset.map)));
}
function lastImport() {
  const d = X.get("sales").map((s) => s.importedAt || "").sort().pop();
  return d ? new Date(d).toLocaleDateString() : "never";
}

// Link an unmapped QuickBooks item name to a product: saves the alias and updates its sale lines.
function mapItem(itemName) {
  const { esc, get } = X;
  const ps = get("products").slice().sort((a, b) => a.name.localeCompare(b.name));
  X.openSheet("Link QuickBooks item", `<form id="mf">
    <p>Which product is <b>${esc(itemName)}</b>?</p>
    <div class="field"><select name="pid">${ps.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join("")}</select></div>
    <p class="fine">Or <a href="#products" id="mfNew">create a new product</a> first, then come back.</p>
    <div class="actions"><div class="right"><button type="button" class="btn ghost" data-close>Cancel</button><button class="btn" id="mfSave">Link</button></div></div></form>`, (body) => {
    const f = X.$("#mf", body);
    X.$("#mfNew", body).onclick = () => X.closeSheet();
    f.onsubmit = (e) => { e.preventDefault(); X.guarded(X.$("#mfSave", body), async () => {
      const pid = f.pid.value;
      await X.addAlias(itemName, "quickbooks", pid, true);
      const ls = get("saleLines").filter((l) => l.itemName === itemName && !l.productId);
      await X.S().saveMany("saleLines", ls.map((l) => ({ id: l.id, data: { productId: pid } })));
      X.closeSheet(); X.toast(`Linked ${ls.length} sale lines`);
    }); };
  });
}

// =====================================================================
// CLIENT ORDER HISTORY
// =====================================================================
export function clientHistory(clientId) {
  const sales = X.get("sales").filter((s) => s.clientId === clientId && s.status !== "void").sort((a, b) => b.date.localeCompare(a.date));
  const lines = enrichedLines().filter((l) => l.clientId === clientId);
  const bySale = new Map(); lines.forEach((l) => { (bySale.get(l.saleId) || bySale.set(l.saleId, []).get(l.saleId)).push(l); });
  const prod = lines.filter((l) => l.kind === "product");
  const usual = new Map();
  prod.forEach((l) => { const k = l.productId || l.itemName; const u = usual.get(k) || { name: l.product?.name || l.itemName, productId: l.productId, unit: l.product?.sellUnit || "", times: 0, qty: 0, last: "" }; u.times++; u.qty += l.quantity || 0; if (l.date > u.last) u.last = l.date; usual.set(k, u); });
  const usualItems = [...usual.values()].sort((a, b) => b.times - a.times || b.last.localeCompare(a.last));
  const total = prod.reduce((s, l) => s + (l.lineTotal || 0), 0);
  const s = summarize(prod);
  return { sales, bySale, usualItems, total, gp: s.gp, margin: s.margin, last: sales[0]?.date || null };
}

export function clientHistoryHtml(clientId) {
  const { esc, money, pct } = X;
  const h = clientHistory(clientId);
  if (!h.sales.length) return `<div class="section-title">Order history</div><p class="fine">No QuickBooks invoices matched to this client yet.</p>`;
  return `<div class="section-title">Order history</div>
    <div class="kv">Lifetime <b>${money(h.total)}</b> · ${h.sales.length} orders · profit ${money(h.gp)} (${pct(h.margin)}) · last order ${fmtDate(h.last)}</div>
    <div class="kv" style="margin:6px 0 10px">Usually orders: ${h.usualItems.slice(0, 5).map((u) => `${esc(u.name)} ×${u.times}`).join(", ")}</div>
    <div class="orders">${h.sales.slice(0, 25).map((sale) => `<details><summary><span>${fmtDate(sale.date)} · #${esc(sale.invoiceNumber)}</span><span>${money(sale.total)} <span class="pill ${sale.status === "paid" ? "ok" : sale.status === "overdue" ? "bad" : "warn"}">${sale.status}</span></span></summary>
      ${(h.bySale.get(sale.id) || []).map((l) => `<div class="ol"><span>${esc(l.product?.name || l.itemName)}${l.quantity != null ? ` · ${+l.quantity.toFixed(2)} ${esc(l.product?.sellUnit || "")}` : ""}${l.unitPrice != null ? ` @ ${money(l.unitPrice)}` : ""}</span><span>${money(l.lineTotal)}</span></div>`).join("")}
    </details>`).join("")}</div>
    ${h.sales.length > 25 ? `<p class="fine">Showing the latest 25 of ${h.sales.length}.</p>` : ""}
    <div class="toolbar" style="margin-top:12px"><button type="button" class="btn small" id="shareGuide">Share order history with client</button><span class="fine" id="guideMsg"></span></div>`;
}

// Writes the client's private order guide (public by unguessable link, no login) and copies the link.
export async function publishGuide(client) {
  const h = clientHistory(client.id);
  const pl = latestPublishedPickList();
  const prices = new Map((pl?.items || []).map((i) => [i.productId, i]));
  const guide = {
    businessId: "fungus-ranch", clientName: client.businessName || client.contactName || "", updatedAt: new Date().toISOString(),
    usual: h.usualItems.slice(0, 12).map((u) => ({ name: u.name, unit: u.unit, times: u.times, last: u.last,
      thisWeek: u.productId && prices.has(u.productId) ? { price: prices.get(u.productId).price, unit: prices.get(u.productId).unit } : null })),
    orders: h.sales.slice(0, 20).map((s) => ({ date: s.date, number: s.invoiceNumber, total: s.total, status: s.status,
      lines: (h.bySale.get(s.id) || []).filter((l) => l.kind === "product").map((l) => ({ name: l.product?.name || l.itemName, qty: l.quantity, unit: l.product?.sellUnit || "", price: l.unitPrice, total: l.lineTotal })) })),
    pickListWeek: pl?.id || null,
  };
  await X.S().save("guides", client.orderGuideToken, guide);
  return PUBLIC_BASE + "guide.html?t=" + client.orderGuideToken;
}

// =====================================================================
// PICK LIST BUILDER
// =====================================================================
// A pick list is keyed by its Tuesday send date. Order cutoff Thursday; delivery the following Wednesday.
function weekFor(d = new Date()) {
  const x = new Date(d); x.setHours(12, 0, 0, 0);
  const tue = addDays(x, (2 - x.getDay() + 7) % 7); // next Tuesday (or today if Tuesday)
  return { id: iso(tue), send: iso(tue), cutoff: iso(addDays(tue, 2)), delivery: iso(addDays(tue, 8)) };
}
function latestPublishedPickList() {
  return X.get("pickLists").filter((p) => p.status === "published" || p.status === "sent").sort((a, b) => b.id.localeCompare(a.id))[0] || null;
}
const unitLabel = (p) => p.sellUnit || (p.category === "truffles" ? "oz" : p.category === "mushrooms" ? "lb" : "each");

export function renderPickList(view) {
  const { esc, money, pct, get, CATEGORIES } = X;
  const lists = get("pickLists").slice().sort((a, b) => b.id.localeCompare(a.id));
  const wk = weekFor();
  if (!UI.plWeek) UI.plWeek = wk.id;
  const pl = lists.find((p) => p.id === UI.plWeek);
  const weeks = [...new Set([wk.id, iso(addDays(new Date(wk.id + "T12:00:00"), 7)), ...lists.map((p) => p.id)])].sort().reverse();

  if (!pl) {
    const prevList = lists.find((p) => p.id < UI.plWeek);
    view.innerHTML = `<div class="toolbar"><select id="plWeek">${weeks.map((w) => `<option value="${w}" ${w === UI.plWeek ? "selected" : ""}>Tue ${fmtDate(w)}</option>`).join("")}</select></div>
      <div class="empty"><p>No pick list for Tuesday ${fmtDate(UI.plWeek)} yet.</p>
      ${prevList ? `<button class="btn" id="plCopy">Start from ${fmtShort(prevList.id)}'s list</button> ` : ""}<button class="btn ${prevList ? "ghost" : ""}" id="plNew">Start blank</button></div>`;
    X.$("#plWeek", view).onchange = (e) => { UI.plWeek = e.target.value; X.render(); };
    const create = (from) => X.guarded(null, async () => {
      const w = weekFor(new Date(UI.plWeek + "T12:00:00"));
      await X.S().save("pickLists", UI.plWeek, {
        week: w.id, sendDate: w.send, cutoff: w.cutoff, deliveryDate: w.delivery, status: "draft",
        intro: from?.intro || "Here's what's fresh this week.", items: (from?.items || []).map((i) => ({ ...i, price: get("products").find((p) => p.id === i.productId)?.currentPrice ?? i.price })),
        sendLog: [],
      });
    });
    if (prevList) X.$("#plCopy", view).onclick = () => create(prevList);
    X.$("#plNew", view).onclick = () => create(null);
    return;
  }

  const items = pl.items || [];
  const inList = new Map(items.map((i) => [i.productId, i]));
  const products = get("products").filter((p) => p.active !== false || inList.has(p.id));
  const biz = get("businesses")[0] || {};
  const missingAddr = !biz.mailingAddress;
  view.innerHTML = `
    <div class="toolbar">
      <select id="plWeek">${weeks.map((w) => `<option value="${w}" ${w === UI.plWeek ? "selected" : ""}>Tue ${fmtDate(w)}</option>`).join("")}</select>
      <span class="pill ${pl.status === "draft" ? "warn" : "ok"}">${pl.status}</span>
      <span class="count">Order by Thu ${fmtShort(pl.cutoff)} · delivery Wed ${fmtShort(pl.deliveryDate)}</span>
      <span class="spacer"></span>
      <div class="seg small-seg">${["build", "email", "text", "send"].map((v) => `<label><input type="radio" name="plv" value="${v}" ${UI.plView === v ? "checked" : ""}><span>${{ build: "Build", email: "Email", text: "Text", send: "Send" }[v]}</span></label>`).join("")}</div>
    </div>
    <div id="plBody"></div>`;
  X.$("#plWeek", view).onchange = (e) => { UI.plWeek = e.target.value; X.render(); };
  X.$$('input[name="plv"]', view).forEach((r) => (r.onchange = () => { UI.plView = r.value; X.render(); }));
  const body = X.$("#plBody", view);

  if (UI.plView === "send") { renderSend(body, pl, biz); return; }
  if (UI.plView === "email") {
    body.innerHTML = `<div class="toolbar"><button class="btn small" id="copyEmail">Copy email</button><button class="btn small ghost" id="publish">${pl.status === "draft" ? "Publish web page" : "Update web page"}</button>
      <a class="btn small ghost" href="${PUBLIC_BASE}picklist.html?w=${pl.id}" target="_blank">Open web page</a>
      <button class="btn small ghost" id="markSent">${pl.status === "sent" ? "Sent ✓" : "Mark as sent"}</button></div>
      ${missingAddr ? `<div class="callout fine">Marketing emails must show a mailing address (US CAN-SPAM). Tell Claude the Fungus Ranch mailing address and it'll be added to the footer.</div>` : ""}
      <p class="fine">Ready? Use the <b>Send</b> tab to pick who gets it and send. (Copy email + BCC still works as a backup.)</p>
      <iframe id="emailFrame" class="email-frame" title="Email preview"></iframe>
      <div class="section-title">Who would get it</div><div id="recips" class="fine"></div>`;
    X.$("#emailFrame", body).srcdoc = emailHtml(pl, biz);
    // every opted-in email address at every active client (main + other contacts), once each
    const opted = [...new Map(get("clients").filter((c) => c.active !== false).flatMap((c) => X.recipients(c)
      .filter((r) => ["email", "both"].includes(r.channel) && r.email && r.optIn?.email?.status === "opted-in")
      .map((r) => [r.email.toLowerCase(), { email: r.email, who: `${r.name || ""}${r.name ? ", " : ""}${c.businessName || ""}` }]))).values()];
    X.$("#recips", body).innerHTML = opted.length ? `${opted.length} opted-in: ${opted.map((r) => `<span title="${esc(r.who)}">${esc(r.email)}</span>`).join(", ")} <button class="linkbtn" id="copyBcc">copy BCC list</button>` : "Nobody has opted in to email yet. Clients need to sign up on the join page or be added with Quick add and consent.";
    const cb = X.$("#copyBcc", body); if (cb) cb.onclick = () => navigator.clipboard.writeText(opted.map((c) => c.email).join(", ")).then(() => X.toast("BCC list copied"));
    X.$("#copyEmail", body).onclick = async () => {
      const html = emailHtml(pl, biz);
      try { await navigator.clipboard.write([new ClipboardItem({ "text/html": new Blob([html], { type: "text/html" }), "text/plain": new Blob([textMessage(pl)], { type: "text/plain" }) })]); X.toast("Email copied. Paste it into Gmail"); }
      catch { await navigator.clipboard.writeText(html); X.toast("Copied as HTML"); }
    };
    X.$("#publish", body).onclick = () => publish(pl);
    X.$("#markSent", body).onclick = () => X.guarded(null, async () => { await publish(pl, true); await X.S().save("pickLists", pl.id, { status: "sent", sendLog: [...(pl.sendLog || []), { at: new Date().toISOString(), by: X.me()?.email, how: "manual (Gmail)" }] }); });
    return;
  }
  if (UI.plView === "text") {
    const msg = textMessage(pl), feat = (pl.items || []).find((i) => i.featured && i.photo);
    body.innerHTML = `<div class="sms-wrap"><div class="sms"><div class="bubble" id="smsBubble">${esc(msg).replace(/\n/g, "<br>")}</div><div class="fine" id="smsInfo">${smsInfo(msg, !!feat)}</div></div>
      <div class="sms-edit"><div class="field"><label>Text message <span class="hint">${pl.smsText ? "(edited by you)" : "(written automatically from the list)"}</span></label>
        <textarea id="smsText" rows="14">${esc(msg)}</textarea></div>
        <div class="toolbar"><button class="btn small" id="copyText">Copy text</button>${pl.smsText ? `<button class="btn small ghost" id="resetText">Reset to automatic</button>` : ""}</div>
        <p class="fine">The text follows the list automatically until you edit it here. Texting turns on after Twilio approves the 10DLC registration.</p></div></div>`;
    let t; const ta = X.$("#smsText", body);
    ta.oninput = () => {
      X.$("#smsBubble", body).innerHTML = esc(ta.value).replace(/\n/g, "<br>"); X.$("#smsInfo", body).textContent = smsInfo(ta.value, !!feat);
      clearTimeout(t); t = setTimeout(() => X.S().save("pickLists", pl.id, { smsText: ta.value.trim() === autoText(pl).trim() ? null : ta.value }), 700);
    };
    X.$("#copyText", body).onclick = () => navigator.clipboard.writeText(ta.value).then(() => X.toast("Text copied"));
    const rs = X.$("#resetText", body); if (rs) rs.onclick = async () => { await X.S().save("pickLists", pl.id, { smsText: null }); X.toast("Back to automatic"); };
    return;
  }

  // ---- build view ----
  const groups = CATEGORIES.map((c) => ({ ...c, ps: products.filter((p) => (p.category || "other") === c.id).sort((a, b) => (inList.has(b.id) - inList.has(a.id)) || a.name.localeCompare(b.name)) })).filter((g) => g.ps.length);
  body.innerHTML = `
    <div class="field"><label>Intro <span class="hint">(top of the email and web page)</span></label><textarea id="plIntro" rows="3">${esc(pl.intro || "")}</textarea></div>
    <div class="field"><label>Always included <span class="hint">(goes on every pick list: email, text and web page)</span></label>
      <textarea id="plStanding" rows="2">${esc(standingNote(pl, biz))}</textarea></div>
    <div class="count" style="margin-bottom:6px">${items.length} items on the list · tick to add, ★ = featured</div>
    ${groups.map((g) => `<div class="section-title">${g.label}</div><div class="pl-list">${g.ps.map((p) => {
      const it = inList.get(p.id); const price = it ? it.price : p.currentPrice; const m = p.currentCost != null && price ? (price - p.currentCost) / price : null;
      return `<div class="pl-row ${it ? "on" : ""}" data-pid="${esc(p.id)}">
        <input type="checkbox" class="pl-on" ${it ? "checked" : ""} aria-label="Include ${esc(p.name)}">
        <div class="grow"><div class="t">${esc(p.name)}</div>${it ? `<input type="text" class="pl-note" placeholder="Note (e.g. Oregon, limited)" value="${esc(it.note || "")}">` : ""}</div>
        <div class="pl-price">$<input type="number" step="0.01" min="0" inputmode="decimal" class="pl-p" value="${price ?? ""}" ${it ? "" : "disabled"}><span>/${esc(unitLabel(p))}</span>
          <div class="fine">${p.currentCost != null ? `cost ${money(p.currentCost)} · ${m == null ? "" : `<b style="color:${m < (p.targetMargin ?? 0.4) ? "var(--bad)" : "var(--ok)"}">${pct(m)}</b>`}` : "no cost"}</div></div>
        <button type="button" class="star ${it?.featured ? "on" : ""}" title="Featured" ${it ? "" : "disabled"}>★</button>
      </div>`;
    }).join("")}</div>`).join("")}
    <div class="actions"><span class="fine">Saved automatically.</span><div class="right"><button class="btn ghost" id="delPl">Delete this week</button><button class="btn" id="toEmail">Preview →</button><button class="btn gold" id="toSend">Send →</button></div></div>`;

  let timer;
  const collect = () => {
    const next = [];
    X.$$(".pl-row", body).forEach((r) => {
      if (!X.$(".pl-on", r).checked) return;
      const p = products.find((x) => x.id === r.dataset.pid);
      const v = X.$(".pl-p", r).value;
      next.push({ productId: p.id, name: p.name, category: p.category || "other", unit: unitLabel(p), price: v === "" ? null : Number(v),
                  note: X.$(".pl-note", r)?.value.trim() || "", featured: X.$(".star", r).classList.contains("on"), photo: p.heroPhotoUrl || null });
    });
    return next;
  };
  const save = (now = false) => { clearTimeout(timer); timer = setTimeout(() => X.S().save("pickLists", pl.id, { items: collect(), intro: X.$("#plIntro", body).value }), now ? 0 : 700); };
  X.$("#plIntro", body).oninput = () => save();
  let st; X.$("#plStanding", body).oninput = (e) => { clearTimeout(st); st = setTimeout(() => X.S().save("businesses", "fungus-ranch", { standingNote: e.target.value.trim() }), 700); };
  X.$$(".pl-row", body).forEach((r) => {
    X.$(".pl-on", r).onchange = () => save(true);
    X.$(".pl-p", r).oninput = () => save();
    const n = X.$(".pl-note", r); if (n) n.oninput = () => save();
    X.$(".star", r).onclick = (e) => { e.currentTarget.classList.toggle("on"); save(true); };
  });
  X.$("#toEmail", body).onclick = () => { UI.plView = "email"; X.render(); };
  X.$("#toSend", body).onclick = () => { UI.plView = "send"; X.render(); };
  X.$("#delPl", body).onclick = async () => { if (await X.ask(`Delete the pick list for ${fmtDate(pl.id)}?`)) { await X.S().remove("pickLists", pl.id); X.toast("Deleted"); } };
}

async function publish(pl, quiet = false) {
  const biz = X.get("businesses")[0] || {};
  await X.S().save("publicPickLists", pl.id, {
    week: pl.id, cutoff: pl.cutoff, deliveryDate: pl.deliveryDate, intro: pl.intro || "",
    items: (pl.items || []).map(({ productId, name, category, unit, price, note, featured, photo }) => ({ productId, name, category, unit, price, note, featured, photo })),
    publishedAt: new Date().toISOString(), orderPhone: ORDER_PHONE, mailingAddress: biz.mailingAddress || "", standingNote: standingNote(pl, biz),
  });
  if (pl.status === "draft") await X.S().save("pickLists", pl.id, { status: "published" });
  if (!quiet) X.toast("Web page published");
}

export const DEFAULT_STANDING = "Our local organic mushrooms are always available, starting at $12/lb, through your distributor of choice.";
const standingNote = (pl, biz) => (pl.standingNote ?? biz?.standingNote ?? DEFAULT_STANDING).trim();
const SECTIONS = [["truffles", "Truffles"], ["mushrooms", "Mushrooms"], ["specialty", "Specialty"], ["other", "Also available"]];
// The whole list goes in the text so a chef can order straight from it; the link is optional.
// Plain characters only (no star / accents) so carriers don't switch to the shorter Unicode format.
const plain = (t) => String(t || "").normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, "-");
const shortDate = (d) => { const x = new Date(d + "T12:00:00"); return `${x.toLocaleDateString(undefined, { weekday: "short" })} ${x.getMonth() + 1}/${x.getDate()}`; };
const smsPrice = (p) => (p == null ? "ask" : Number.isInteger(+p) ? `$${+p}` : `$${Number(p).toFixed(2)}`);
export function autoText(pl) {
  const items = pl.items || [];
  const lines = ["Fungus Ranch pick list", `Order by ${shortDate(pl.cutoff)} for ${shortDate(pl.deliveryDate)} delivery`];
  for (const [id, label] of SECTIONS) {
    const rows = items.filter((i) => (i.category || "other") === id);
    if (!rows.length) continue;
    lines.push("", label.toUpperCase());
    rows.forEach((i) => lines.push(`${i.featured ? "*" : ""}${plain(i.name)} ${smsPrice(i.price)}/${i.unit}${i.note ? ` (${plain(i.note)})` : ""}`));
  }
  const sn = standingNote(pl, X.get("businesses")[0]);
  if (sn) lines.push("", plain(sn));
  lines.push("", `Reply with your order, e.g. "5 lb chanterelle". Photos + full list: ${PUBLIC_BASE}picklist.html?w=${pl.id}`, "Reply STOP to opt out.");
  return lines.join("\n");
}
function textMessage(pl) { return pl.smsText || autoText(pl); }
// SMS: 160 plain characters per segment (153 when split; 70/67 with special characters). With a photo it's one MMS up to 1600.
function smsInfo(msg, hasPhoto) {
  const gsm = /^[\x20-\x7E\n]*$/.test(msg);
  const per = gsm ? 153 : 67, single = gsm ? 160 : 70;
  const segs = msg.length <= single ? 1 : Math.ceil(msg.length / per);
  if (hasPhoto) return `${msg.length} characters · goes as one picture message (MMS)${msg.length > 1600 ? " (too long for one MMS: trim it)" : ""}`;
  return `${msg.length} characters · ${segs} text segment${segs > 1 ? "s" : ""}${gsm ? "" : " (special characters make segments shorter)"} · shows as one message on their phone`;
}


// ---------- SEND: choose recipients, test, send ----------
const SEND_URL = "https://us-central1-mycopop-hq.cloudfunctions.net/frSendPickList";
const SEL = new Map(); // pickListId -> Map(key -> bool)
async function callSend(payload) {
  const token = await X.idToken();
  if (!token) throw new Error("Sign in again to send.");
  const r = await fetch(SEND_URL, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(payload) });
  const j = await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }));
  if (!r.ok || j.ok === false) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}
function audience() {
  const rows = [];
  for (const c of X.get("clients").filter((c) => c.active !== false).sort((a, b) => (a.businessName || "").localeCompare(b.businessName || ""))) {
    for (const k of X.recipients(c)) {
      const em = ["email", "both"].includes(k.channel) && k.email && k.optIn?.email?.status === "opted-in";
      const tx = ["text", "both"].includes(k.channel) && k.mobile && k.optIn?.sms?.status === "opted-in";
      if (!k.email && !k.mobile) continue;
      rows.push({ key: `${c.id}|${k.id}`, clientId: c.id, contactId: k.id, client: c.businessName || c.contactName || "", name: k.name || "", role: k.role || "",
                  email: k.email, mobile: k.mobile, em, tx, standing: !!c.standingOrder,
                  why: em || tx ? "" : (k.optIn?.email?.status === "opted-out" || k.optIn?.sms?.status === "opted-out") ? "unsubscribed" : "no consent yet" });
    }
  }
  return rows;
}
function renderSend(body, pl, biz) {
  const { esc } = X;
  const rows = audience();
  const sel = SEL.get(pl.id) || new Map(); SEL.set(pl.id, sel);
  rows.forEach((r) => { if (!sel.has(r.key)) sel.set(r.key, r.em || r.tx); });
  const texting = !!biz.textingEnabled;
  const q = (UI.sendQ || "").toLowerCase();
  const shown = rows.filter((r) => !q || `${r.client} ${r.name} ${r.email} ${r.mobile}`.toLowerCase().includes(q));
  const chosen = rows.filter((r) => sel.get(r.key));
  const nEmail = chosen.filter((r) => r.em).length, nText = chosen.filter((r) => r.tx).length;
  const sends = X.get("pickListSends").filter((s) => s.pickListId === pl.id).sort((a, b) => (b.at || "").localeCompare(a.at || ""));
  body.innerHTML = `
    <div class="send-status" id="sendStatus"><span class="spinner"></span> Checking email connection…</div>
    <div class="send-status" id="textStatus"><span class="spinner"></span> Checking texting…</div>
    <div class="toolbar"><input type="search" id="sendQ" placeholder="Search clients or contacts" value="${esc(UI.sendQ || "")}">
      <button class="btn small ghost" id="selAll">Select all</button><button class="btn small ghost" id="selNone">Select none</button></div>
    <div class="count">${rows.filter((r) => r.em || r.tx).length} of ${rows.length} contacts can receive it · ${nEmail} email · ${nText} text selected</div>
    <div class="recips">${shown.map((r) => `<label class="recip ${r.em || r.tx ? "" : "off"}">
      <input type="checkbox" data-key="${esc(r.key)}" ${sel.get(r.key) ? "checked" : ""} ${r.em || r.tx ? "" : "disabled"}>
      <span class="grow"><b>${esc(r.client)}</b>${r.name ? ` · ${esc(r.name)}` : ""}${r.role ? ` <span class="fine">(${esc(r.role)})</span>` : ""}
        <span class="fine">${[r.email, r.mobile].filter(Boolean).map(esc).join(" · ")}</span></span>
      <span class="chans">${r.em ? '<span class="pill ok">email</span>' : ""}${r.tx ? `<span class="pill ${texting ? "ok" : ""}">text</span>` : ""}${r.why ? `<span class="pill warn">${r.why}</span>` : ""}${r.standing ? '<span class="pill">standing</span>' : ""}</span>
    </label>`).join("") || `<div class="empty">No contacts match.</div>`}</div>
    <div class="send-actions">
      <button class="btn ghost" id="sendTest">Send test email to me</button>
      <button class="btn gold" id="sendEmail" ${nEmail ? "" : "disabled"}>Send email to ${nEmail}</button>
      <button class="btn" id="sendText" ${texting && nText ? "" : "disabled"} title="${texting ? "" : "Turns on after Twilio approves the 10DLC registration"}">Send text to ${nText}</button>
    </div>
    ${texting ? `<p class="fine">Each person gets their own text from (551) 386-4870 with the full list in it. Replies come to you by text and email.</p>` : `<p class="fine">Texting turns on after Twilio approves the 10DLC registration. Texts will go one-to-one from the Fungus Ranch number.</p>`}
    <div id="sendResult"></div>
    ${sends.length ? `<div class="section-title">Send log</div><div class="tbl"><table><tr><th>When</th><th>Client</th><th>To</th><th>How</th><th>Result</th></tr>
      ${sends.slice(0, 200).map((s) => `<tr><td>${new Date(s.at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</td><td>${esc(s.client)}${s.name ? ` · ${esc(s.name)}` : ""}</td><td>${esc(s.to || "")}</td><td>${s.channel}</td>
        <td><span class="pill ${s.status === "sent" ? "ok" : s.status === "failed" ? "bad" : "warn"}">${s.status}</span>${s.error ? ` <span class="fine">${esc(s.error)}</span>` : ""}</td></tr>`).join("")}</table></div>` : ""}`;

  callSend({ quotaOnly: true }).then((j) => {
    const el = X.$("#sendStatus", body); if (!el) return;
    el.innerHTML = j.connected ? `✅ Email sending is connected · sends from ${esc(j.from || "fungusranchhq@gmail.com")}${j.remaining != null ? ` · ${j.remaining} emails left today` : ""}`
      : `⚠️ Email sending isn't connected yet. Finish the Gmail script setup (step 3: deploy it as a web app) and send Claude the link.`;
    el.className = "send-status " + (j.connected ? "ok" : "warn");
  }).catch((e) => { const el = X.$("#sendStatus", body); if (el) { el.textContent = "Couldn't check email sending: " + e.message; el.className = "send-status warn"; } });
  X.welcomeCall({ statusOnly: true }).then((j) => {
    const el = X.$("#textStatus", body); if (!el) return;
    const t = j.twilio || {};
    el.innerHTML = j.textingEnabled && t.connected ? "✅ Texting is on · sends from (551) 386-4870"
      : !t.connected ? "💬 Texting: Twilio isn't connected to the app yet."
      : "💬 Texting is connected but switched off until Twilio approves the 10DLC registration.";
    el.className = "send-status " + (j.textingEnabled && t.connected ? "ok" : "warn");
  }).catch((e) => { const el = X.$("#textStatus", body); if (el) { el.textContent = "Couldn't check texting: " + e.message; el.className = "send-status warn"; } });

  const sq = X.$("#sendQ", body); sq.oninput = () => { UI.sendQ = sq.value; X.render(); };
  X.$$("input[data-key]", body).forEach((cb) => (cb.onchange = () => { sel.set(cb.dataset.key, cb.checked); X.render(); }));
  X.$("#selAll", body).onclick = () => { shown.forEach((r) => (r.em || r.tx) && sel.set(r.key, true)); X.render(); };
  X.$("#selNone", body).onclick = () => { shown.forEach((r) => sel.set(r.key, false)); X.render(); };
  const subject = `Fungus Ranch pick list · order by ${fmtShort(pl.cutoff)}`;
  const content = () => ({ pickListId: pl.id, subject, html: emailHtml(pl, biz, "{{UNSUB}}"), text: textMessage(pl) });
  const result = (html) => { X.$("#sendResult", body).innerHTML = html; };
  X.$("#sendTest", body).onclick = () => X.guarded(X.$("#sendTest", body), async () => {
    const j = await callSend({ ...content(), test: true });
    result(j.ok ? `<div class="msg ok">Test sent to ${esc(j.to)}. Check your inbox.</div>` : `<div class="msg err">Test failed: ${esc(j.error || "")}</div>`);
  });
  X.$("#sendEmail", body).onclick = async () => {
    const list = chosen.filter((r) => r.em);
    if (!(await X.ask(`Send this week's pick list by email to ${list.length} ${list.length === 1 ? "person" : "people"} now?`, { yes: "Send" }))) return;
    await X.guarded(X.$("#sendEmail", body), async () => {
      await publish(pl, true); // make sure the "See the list & order" link works
      const j = await callSend({ ...content(), recipients: list.map((r) => ({ clientId: r.clientId, contactId: r.contactId, channel: "email" })) });
      result(`<div class="msg ${j.failed ? "err" : "ok"}">Sent to ${j.sent}${j.failed ? `, ${j.failed} failed` : ""}${j.skipped ? `, ${j.skipped} skipped` : ""}.${j.remaining != null ? ` ${j.remaining} emails left today.` : ""}</div>`);
      X.toast(`Pick list emailed to ${j.sent}`);
    });
  };
  X.$("#sendText", body).onclick = async () => {
    const list = chosen.filter((r) => r.tx);
    if (!(await X.ask(`Text this week's pick list to ${list.length} ${list.length === 1 ? "person" : "people"} now? Each gets their own private text.`, { yes: "Send texts" }))) return;
    await X.guarded(X.$("#sendText", body), async () => {
      await publish(pl, true);
      const j = await callSend({ ...content(), smsText: textMessage(pl), recipients: list.map((r) => ({ clientId: r.clientId, contactId: r.contactId, channel: "text" })) });
      result(`<div class="msg ${j.failed ? "err" : "ok"}">Texted ${j.sent}${j.failed ? `, ${j.failed} failed` : ""}${j.skipped ? `, ${j.skipped} skipped` : ""}.</div>`);
      X.toast(`Pick list texted to ${j.sent}`);
    });
  };
}

// Email-safe HTML: tables + inline styles, absolute image URLs.
export function emailHtml(pl, biz = {}, unsubUrl = "#") {
  const e = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const items = pl.items || [];
  const feat = items.find((i) => i.featured && i.photo);
  const url = `${PUBLIC_BASE}picklist.html?w=${pl.id}`;
  const sec = SECTIONS.map(([id, label]) => {
    const rows = items.filter((i) => (i.category || "other") === id);
    if (!rows.length) return "";
    return `<tr><td style="padding:22px 24px 6px;font:700 13px Arial,sans-serif;letter-spacing:.12em;text-transform:uppercase;color:#c8102e;border-bottom:2px solid #111">${label}</td></tr>
      ${rows.map((i) => `<tr><td style="padding:10px 24px;border-bottom:1px solid #eee"><table width="100%" cellpadding="0" cellspacing="0"><tr>
        <td style="font:600 16px Arial,sans-serif;color:#111">${i.featured ? "★ " : ""}${e(i.name)}${i.note ? `<div style="font:400 13px Arial,sans-serif;color:#666;margin-top:2px">${e(i.note)}</div>` : ""}</td>
        <td align="right" style="font:700 16px Arial,sans-serif;color:#111;white-space:nowrap">${i.price != null ? "$" + Number(i.price).toFixed(2) : "Ask"}<span style="font:400 13px Arial,sans-serif;color:#666">/${e(i.unit)}</span></td></tr></table></td></tr>`).join("")}`;
  }).join("");
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head><body style="margin:0;background:#f2f2f2">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f2f2f2"><tr><td align="center" style="padding:16px 8px">
  <table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#fff">
    <tr><td align="center" style="background:#111;padding:0;border-bottom:4px solid #c8102e"><img src="${PUBLIC_BASE}assets/email-header.png" width="600" alt="Fungus Ranch" style="display:block;width:100%;max-width:600px;height:auto;border:0"></td></tr>
    <tr><td style="padding:22px 24px 4px;font:700 22px Arial,sans-serif;color:#111">This week's pick list</td></tr>
    <tr><td style="padding:0 24px;font:400 14px Arial,sans-serif;color:#c8102e">Order by Thursday ${fmtShort(pl.cutoff)} · Delivery Wednesday ${fmtShort(pl.deliveryDate)}</td></tr>
    ${pl.intro ? `<tr><td style="padding:14px 24px 0;font:400 16px/1.5 Arial,sans-serif;color:#333">${e(pl.intro).replace(/\n/g, "<br>")}</td></tr>` : ""}
    ${feat ? `<tr><td style="padding:16px 24px 0"><img src="${e(feat.photo)}" width="552" alt="${e(feat.name)}" style="display:block;width:100%;height:auto;border-radius:8px"></td></tr>` : ""}
    ${sec}
    ${standingNote(pl, biz) ? `<tr><td style="padding:22px 24px 0"><table width="100%" cellpadding="0" cellspacing="0"><tr><td style="background:#111;color:#fff;border-left:5px solid #c8102e;padding:14px 16px;font:600 15px/1.45 Arial,sans-serif">${e(standingNote(pl, biz))}</td></tr></table></td></tr>` : ""}
    <tr><td align="center" style="padding:26px 24px"><a href="${url}" style="display:inline-block;background:#c8102e;color:#fff;font:700 16px Arial,sans-serif;text-decoration:none;padding:14px 28px;border-radius:999px">See the list &amp; order</a>
      <div style="font:400 14px Arial,sans-serif;color:#333;margin-top:12px">Or just text your order to (239) 810-1839</div></td></tr>
    <tr><td style="padding:18px 24px;background:#111;font:400 12px/1.6 Arial,sans-serif;color:#bbb;text-align:center">
      Fungus Ranch LLC${biz.mailingAddress ? " · " + e(biz.mailingAddress) : ""}<br>
      You're getting this because you signed up for the Fungus Ranch pick list.
      <a href="${unsubUrl}" style="color:#fff">Unsubscribe</a> · <a href="${PUBLIC_BASE}privacy.html" style="color:#fff">Privacy</a></td></tr>
  </table></td></tr></table></body></html>`;
}
