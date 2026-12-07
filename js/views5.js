// Cash: money actually collected vs what's still owed, week by week.
// Read-only copies of QuickBooks invoices (status + balance) and customer payments, kept current by the frQbo function.
let X;
export function initViews5(ctx) { X = ctx; }
const UI = { range: "12w", busy: "" };
const QBO_URL = "https://us-central1-mycopop-hq.cloudfunctions.net/frQbo";

const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const monday = (d) => { const x = new Date(d); x.setHours(12, 0, 0, 0); x.setDate(x.getDate() - ((x.getDay() + 6) % 7)); return x; };
const fmt = (s) => new Date(s + "T12:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric" });
const daysBetween = (a, b) => Math.round((new Date(b + "T12:00:00") - new Date(a + "T12:00:00")) / 864e5);
const ago = (t) => { const m = Math.round((Date.now() - new Date(t)) / 60e3); return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`; };

async function call(route, body = {}) {
  const tok = await X.idToken();
  const r = await fetch(`${QBO_URL}/${route}`, { method: "POST", headers: { "Content-Type": "application/json", ...(tok ? { Authorization: `Bearer ${tok}` } : {}) }, body: JSON.stringify(body) });
  return r.json().catch(() => ({ ok: false, error: `Error ${r.status}` }));
}

// Open balance of every invoice as of a date: total minus the payments dated on or before it.
export function cashModel() {
  const { get } = X;
  const invoices = get("qbInvoices").filter((i) => !i.deleted && i.status !== "void" && i.date);
  const payments = get("qbPayments").filter((p) => p.date);
  const paidBy = new Map(); // invoiceId → [{date, amount}]
  payments.forEach((p) => (p.applied || []).forEach((a) => { if (!paidBy.has(a.invoiceId)) paidBy.set(a.invoiceId, []); paidBy.get(a.invoiceId).push({ date: p.date, amount: a.amount }); }));
  const openAt = (inv, day) => Math.max(0, inv.total - (paidBy.get(inv.qbId) || []).filter((x) => x.date <= day).reduce((t, x) => t + x.amount, 0));
  return { invoices, payments, openAt };
}

export function renderCash(view) {
  const { esc, money, get } = X;
  const biz = get("businesses")[0] || {};
  const qb = biz.qb || {};
  const { invoices, payments, openAt } = cashModel();
  const has = invoices.length || payments.length;
  const today = new Date(); today.setHours(12, 0, 0, 0);
  const todayS = iso(today), thisMon = monday(today);
  const k$ = (n) => "$" + Math.round(n || 0).toLocaleString();

  // ---- connection line ----
  const status = X.S().demo ? `<span class="pill">demo</span> Sample data only. QuickBooks connects in the live app.`
    : qb.connected ? `<span class="pill ok">connected</span> ${qb.company ? esc(qb.company) + " · " : ""}${qb.lastSyncAt ? `synced ${ago(qb.lastSyncAt)}` : "first sync pending"}${qb.lastError ? ` · <span style="color:var(--bad)">last try failed: ${esc(qb.lastError)}</span>` : ""}`
    : `<span class="pill warn">not connected</span> Connect QuickBooks once and invoices, payments and status keep themselves up to date.`;
  const head = `<div class="toolbar cash-head"><span class="count">${status}</span>
    ${qb.connected ? `<button class="btn" id="qbSync" ${UI.busy ? "disabled" : ""}>${UI.busy === "sync" ? '<span class="spinner"></span>Syncing…' : "Sync now"}</button>`
                   : `<button class="btn primary" id="qbConnect" ${UI.busy ? "disabled" : ""}>${UI.busy === "connect" ? '<span class="spinner"></span>Opening…' : "Connect QuickBooks"}</button>`}</div>`;

  if (!has) {
    view.innerHTML = `${head}<div class="empty">Nothing synced yet. Once QuickBooks is connected, this tab shows each week's cash collected against what was invoiced, who still owes you, and how late it is.<br><br>The app only <b>reads</b> invoices and payments. It never creates or changes anything in QuickBooks.</div>`;
    wire(view, qb); return;
  }

  // ---- right now ----
  const open = invoices.filter((i) => i.balance > 0.004);
  const lateDays = (i) => (i.due && i.due < todayS ? daysBetween(i.due, todayS) : 0);
  const overdue = open.filter((i) => lateDays(i) > 0);
  const sum = (arr, f) => arr.reduce((t, x) => t + (f ? f(x) : x), 0);
  const openAmt = sum(open, (i) => i.balance), overAmt = sum(overdue, (i) => i.balance);
  const collected = (a, b) => sum(payments.filter((p) => p.date >= a && p.date <= b), (p) => p.amount);
  const lastMon = addDays(thisMon, -7);
  const cThis = collected(iso(thisMon), todayS), cLast = collected(iso(lastMon), iso(addDays(lastMon, 6)));
  const mStart = iso(new Date(today.getFullYear(), today.getMonth(), 1, 12)), cMonth = collected(mStart, todayS);
  const aging = [["Not due yet", (d) => d === 0], ["1–30 days late", (d) => d >= 1 && d <= 30], ["31–60 days late", (d) => d >= 31 && d <= 60], ["61+ days late", (d) => d > 60]]
    .map(([label, f], k) => ({ label, k, amt: sum(open.filter((i) => f(lateDays(i))), (i) => i.balance) }));

  // ---- week by week ----
  const startMon = UI.range === "ytd" ? monday(new Date(today.getFullYear(), 0, 1, 12)) : addDays(thisMon, -7 * ((UI.range === "26w" ? 26 : 12) - 1));
  const weeks = [];
  for (let m = new Date(startMon); m <= thisMon; m = addDays(m, 7)) {
    const a = iso(m), b = iso(addDays(m, 6)), current = a === iso(thisMon);
    const end = current ? todayS : b;
    const inv = sum(invoices.filter((i) => i.date >= a && i.date <= b), (i) => i.total);
    const col = collected(a, b);
    const owed = current ? openAmt : sum(invoices.filter((i) => i.date <= end), (i) => openAt(i, end));
    weeks.push({ a, b, inv, col, owed, current });
  }
  const maxBar = Math.max(1, ...weeks.map((w) => Math.max(w.inv, w.col)));
  const tot = { inv: sum(weeks, (w) => w.inv), col: sum(weeks, (w) => w.col) };
  const chartWeeks = weeks.slice(-12);

  // ---- who owes ----
  const byClient = new Map();
  open.forEach((i) => {
    const key = i.clientId || "n:" + i.customer;
    const r = byClient.get(key) || { name: (i.clientId && get("clients").find((c) => c.id === i.clientId)?.businessName) || i.customer || "Unknown", open: 0, over: 0, oldest: 0, nums: [] };
    r.open += i.balance; const d = lateDays(i); if (d > 0) { r.over += i.balance; r.oldest = Math.max(r.oldest, d); }
    r.nums.push(`#${i.num}${d > 0 ? ` (${d}d late)` : ""}`); byClient.set(key, r);
  });
  const owers = [...byClient.values()].sort((a, b) => b.over - a.over || b.open - a.open);

  view.innerHTML = `${head}
    <div class="kpis">
      <div class="kpi"><div class="kl">Collected this week</div><div class="kv2">${k$(cThis)}</div><div class="ks">last week ${k$(cLast)}</div></div>
      <div class="kpi"><div class="kl">Collected this month</div><div class="kv2">${k$(cMonth)}</div><div class="ks">${today.toLocaleDateString(undefined, { month: "long" })} so far</div></div>
      <div class="kpi"><div class="kl">Still owed to you</div><div class="kv2">${k$(openAmt)}</div><div class="ks">${open.length} open invoice${open.length === 1 ? "" : "s"}</div></div>
      <div class="kpi ${overAmt > 0 ? "warn" : ""}"><div class="kl">Overdue</div><div class="kv2" style="${overAmt > 0 ? "color:var(--bad)" : ""}">${k$(overAmt)}</div><div class="ks">${overdue.length} invoice${overdue.length === 1 ? "" : "s"} past due</div></div>
    </div>

    <div class="section-title">How late is what's owed</div>
    <div class="aging">${openAmt ? aging.filter((x) => x.amt > 0).map((x) => `<div class="ag ag${x.k}" style="flex:${x.amt}" title="${x.label}: ${money(x.amt)}"></div>`).join("") : '<div class="ag ag0" style="flex:1;opacity:.25"></div>'}</div>
    <div class="legend">${aging.map((x) => `<span><i class="sw ag${x.k}"></i>${x.label} <b>${k$(x.amt)}</b></span>`).join("")}</div>

    <div class="section-title">Weekly: invoiced vs collected</div>
    <div class="chart" role="img" aria-label="Invoiced and collected by week">
      ${chartWeeks.map((w) => `<div class="bar" title="Week of ${fmt(w.a)}: invoiced ${money(w.inv)}, collected ${money(w.col)}">
        <div class="bwrap"><div class="b inv" style="height:${(w.inv / maxBar) * 100}%"></div><div class="b col" style="height:${(w.col / maxBar) * 100}%"></div></div>
        <div class="bl">${fmt(w.a)}</div><div class="bv">${w.col ? k$(w.col) : ""}</div></div>`).join("")}
    </div>
    <div class="legend"><span><i class="sw inv"></i>Invoiced (billed that week)</span><span><i class="sw col"></i>Collected (cash in that week)</span></div>

    <div class="section-title">Week by week
      <select id="cashRange" style="width:auto;margin-left:8px">${[["12w", "Last 12 weeks"], ["26w", "Last 26 weeks"], ["ytd", "This year"]].map(([v, l]) => `<option value="${v}" ${v === UI.range ? "selected" : ""}>${l}</option>`).join("")}</select></div>
    <div class="tbl"><table>
      <tr><th>Week of</th><th class="n">Invoiced</th><th class="n">Collected</th><th class="n">Net</th><th class="n">Still owed</th></tr>
      ${weeks.slice().reverse().map((w) => { const d = w.col - w.inv; return `<tr class="${w.current ? "cur" : ""}"><td>${fmt(w.a)}${w.current ? ' <span class="pill">this week</span>' : ""}</td>
        <td class="n">${money(w.inv)}</td><td class="n"><b>${money(w.col)}</b></td>
        <td class="n ${d < 0 ? "neg" : ""}">${d < 0 ? "−" + money(-d) : "+" + money(d)}</td><td class="n">${money(w.owed)}</td></tr>`; }).join("")}
      <tr class="tot"><td>Total</td><td class="n">${money(tot.inv)}</td><td class="n">${money(tot.col)}</td><td class="n ${tot.col - tot.inv < 0 ? "neg" : ""}">${tot.col - tot.inv < 0 ? "−" + money(tot.inv - tot.col) : "+" + money(tot.col - tot.inv)}</td><td></td></tr>
    </table></div>

    <div class="section-title">Who owes you</div>
    <div class="tbl"><table>
      <tr><th>Client</th><th class="n">Owed</th><th class="n">Overdue</th><th class="n">Oldest</th><th>Invoices</th></tr>
      ${owers.map((r) => `<tr class="${r.over ? "lowm" : ""}"><td>${esc(r.name)}</td><td class="n">${money(r.open)}</td><td class="n ${r.over ? "neg" : ""}">${r.over ? money(r.over) : "—"}</td>
        <td class="n">${r.oldest ? `${r.oldest} days late` : "not due"}</td><td class="fine">${esc(r.nums.join(", "))}</td></tr>`).join("") || `<tr><td colspan="5" class="fine">Nobody owes you anything right now.</td></tr>`}
    </table></div>
    <p class="fine" style="margin-top:14px">From QuickBooks: invoices by invoice date, cash by the date each payment was received. "Net" is collected minus invoiced: negative means you billed more than came in that week (normal when clients pay on terms). "Still owed" is what was unpaid at the end of that week. Supplier bills and expenses aren't included.</p>`;
  wire(view, qb);
}

function wire(view, qb) {
  const run = async (busy, route, done) => {
    if (X.S().demo) { X.toast("Demo mode: QuickBooks only connects in the live app."); return; }
    UI.busy = busy; X.render();
    try { const r = await call(route); done(r); }
    catch (e) { X.toast("Couldn't reach the app server: " + e.message); }
    finally { UI.busy = ""; X.render(); }
  };
  const c = X.$("#qbConnect", view);
  if (c) c.onclick = () => run("connect", "connect", (r) => {
    if (r.ok && r.url) { location.href = r.url; return; }
    X.toast(r.notSetUp ? "QuickBooks keys aren't set up yet. Send Claude the Intuit app's Client ID and Secret." : "Couldn't start: " + (r.error || "unknown error"));
  });
  const s = X.$("#qbSync", view);
  if (s) s.onclick = () => run("sync", "sync", (r) => X.toast(r.ok ? `Synced: ${r.invoices} invoice${r.invoices === 1 ? "" : "s"} and ${r.payments} payment${r.payments === 1 ? "" : "s"} changed.` : "Sync failed: " + (r.error || "unknown error")));
  const rg = X.$("#cashRange", view);
  if (rg) rg.onchange = (e) => { UI.range = e.target.value; X.render(); };
}
