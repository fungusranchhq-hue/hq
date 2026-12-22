// Cash: money actually collected vs what's still owed, week by week.
// Read-only copies of QuickBooks invoices (status + balance) and customer payments, kept current by the frQbo function.
let X;
export function initViews5(ctx) { X = ctx; }
const UI = { range: "12w", busy: "", sub: "overview" };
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
  const bills = get("qbBills").filter((b) => !b.deleted && b.status !== "void" && b.date);
  const billPayments = get("qbBillPayments").filter((p) => p.date);
  const deposits = get("deposits").filter((d) => d.date && d.total && d.status !== "rejected").sort((a, b) => b.date.localeCompare(a.date));
  return { invoices, payments, openAt, bills, billPayments, deposits };
}

export function renderCash(view) {
  if (UI.sub === "late") return renderLate(view);
  const { esc, money, get } = X;
  const biz = get("businesses")[0] || {};
  const qb = biz.qb || {};
  const { invoices, payments, openAt, bills, billPayments, deposits } = cashModel();
  const has = invoices.length || payments.length || bills.length || deposits.length;
  const today = new Date(); today.setHours(12, 0, 0, 0);
  const todayS = iso(today), thisMon = monday(today);
  const k$ = (n) => "$" + Math.round(n || 0).toLocaleString();

  // ---- connection line ----
  const status = X.S().demo ? `<span class="pill">demo</span> Sample data only. QuickBooks connects in the live app.`
    : qb.connected ? `<span class="pill ok">connected</span> ${qb.company ? esc(qb.company) + " · " : ""}${qb.lastSyncAt ? `synced ${ago(qb.lastSyncAt)}` : "first sync pending"}${qb.lastError ? ` · <span style="color:var(--bad)">last try failed: ${esc(qb.lastError)}</span>` : ""}`
    : `<span class="pill warn">not connected</span> Connect QuickBooks once and invoices, payments and bills keep themselves up to date.`;
  const head = `${subTabs()}<div class="toolbar cash-head"><span class="count">${status}</span>
    ${qb.connected ? `<button class="btn" id="qbSync" ${UI.busy ? "disabled" : ""}>${UI.busy === "sync" ? '<span class="spinner"></span>Syncing…' : "Sync now"}</button>`
                   : `<button class="btn primary" id="qbConnect" ${UI.busy ? "disabled" : ""}>${UI.busy === "connect" ? '<span class="spinner"></span>Opening…' : "Connect QuickBooks"}</button>`}</div>`;

  if (!has) {
    view.innerHTML = `${head}<div class="empty">Nothing synced yet. Once QuickBooks is connected, this tab shows each week's cash collected and paid out, who still owes you and how late it is, and bills you owe.<br><br>The app only <b>reads</b> from QuickBooks. It never creates or changes anything in QuickBooks.</div>`;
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
  const paidOut = (a, b) => sum(billPayments.filter((p) => p.date >= a && p.date <= b), (p) => p.amount);
  const pThis = paidOut(iso(thisMon), todayS), pLast = paidOut(iso(lastMon), iso(addDays(lastMon, 6))), pMonth = paidOut(mStart, todayS);
  const openBills = bills.filter((b) => b.balance > 0.004).sort((a, b) => (a.due || "").localeCompare(b.due || ""));
  const billsAmt = sum(openBills, (b) => b.balance);
  const billsLate = openBills.filter((b) => b.due && b.due < todayS);
  const in7 = iso(addDays(today, 7)), billsSoon = openBills.filter((b) => b.due && b.due >= todayS && b.due <= in7);
  // Deposits: does QuickBooks have a customer payment for each check (same amount, within 3 weeks before the deposit)?
  const usedPay = new Set();
  const depRows = deposits.slice(0, 30).map((d) => {
    const parts = d.items?.length && d.items.every((i) => i.amount) ? d.items.map((i) => ({ ...i })) : [{ payer: "", checkNumber: "", amount: d.total }];
    parts.forEach((it) => {
      const lo = iso(addDays(new Date(d.date + "T12:00:00"), -21)), hi = iso(addDays(new Date(d.date + "T12:00:00"), 3));
      const hit = payments.find((p) => !usedPay.has(p.qbId) && Math.abs(p.amount - it.amount) < 0.01 && p.date >= lo && p.date <= hi);
      if (hit) { usedPay.add(hit.qbId); it.match = hit; }
    });
    return { ...d, parts, matched: parts.every((x) => x.match) };
  });
  const unmatchedDep = depRows.filter((d) => !d.matched);
  const depWeek = deposits.filter((d) => d.date >= iso(thisMon));
  const depIn = sum(depWeek.filter((d) => d.status !== "pending"), (d) => d.total), depPending = sum(deposits.filter((d) => d.status === "pending"), (d) => d.total);
  const aging = [["Not due yet", (d) => d === 0], ["1–30 days late", (d) => d >= 1 && d <= 30], ["31–60 days late", (d) => d >= 31 && d <= 60], ["61+ days late", (d) => d > 60]]
    .map(([label, f], k) => ({ label, k, amt: sum(open.filter((i) => f(lateDays(i))), (i) => i.balance) }));

  // ---- week by week ----
  const startMon = UI.range === "ytd" ? monday(new Date(today.getFullYear(), 0, 1, 12)) : addDays(thisMon, -7 * ((UI.range === "26w" ? 26 : 12) - 1));
  const weeks = [];
  for (let m = new Date(startMon); m <= thisMon; m = addDays(m, 7)) {
    const a = iso(m), b = iso(addDays(m, 6)), current = a === iso(thisMon);
    const end = current ? todayS : b;
    const inv = sum(invoices.filter((i) => i.date >= a && i.date <= b), (i) => i.total);
    const col = collected(a, b), out = paidOut(a, b);
    const owed = current ? openAmt : sum(invoices.filter((i) => i.date <= end), (i) => openAt(i, end));
    weeks.push({ a, b, inv, col, out, owed, current });
  }
  const maxBar = Math.max(1, ...weeks.slice(-12).map((w) => Math.max(w.inv, w.col, w.out)));
  const tot = { inv: sum(weeks, (w) => w.inv), col: sum(weeks, (w) => w.col), out: sum(weeks, (w) => w.out) };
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
      ${deposits.length ? `<div class="kpi"><div class="kl">Bank deposits this week</div><div class="kv2">${k$(depIn)}</div><div class="ks">${depPending ? `<b style="color:var(--warn)">${k$(depPending)} pending</b>` : "nothing pending"}</div></div>` : ""}
      <div class="kpi"><div class="kl">Paid out this week</div><div class="kv2">${k$(pThis)}</div><div class="ks">last week ${k$(pLast)}</div></div>
      <div class="kpi"><div class="kl">Net cash this month</div><div class="kv2" style="${cMonth - pMonth < 0 ? "color:var(--bad)" : ""}">${cMonth - pMonth < 0 ? "−" + k$(pMonth - cMonth) : k$(cMonth - pMonth)}</div><div class="ks">in ${k$(cMonth)} · out ${k$(pMonth)}</div></div>
      <div class="kpi"><div class="kl">Still owed to you</div><div class="kv2">${k$(openAmt)}</div><div class="ks">${open.length} open invoice${open.length === 1 ? "" : "s"}</div></div>
      <div class="kpi ${overAmt > 0 ? "warn" : ""}"><div class="kl">Overdue</div><div class="kv2" style="${overAmt > 0 ? "color:var(--bad)" : ""}">${k$(overAmt)}</div><div class="ks">${overdue.length} invoice${overdue.length === 1 ? "" : "s"} past due</div></div>
      <div class="kpi ${billsLate.length ? "warn" : ""}"><div class="kl">Bills you owe</div><div class="kv2">${k$(billsAmt)}</div><div class="ks">${billsLate.length ? `<b style="color:var(--bad)">${billsLate.length} past due</b> · ` : ""}${billsSoon.length ? `${billsSoon.length} due this week` : `${openBills.length} open`}</div></div>
    </div>

    <div class="section-title">How late is what's owed</div>
    <div class="aging">${openAmt ? aging.filter((x) => x.amt > 0).map((x) => `<div class="ag ag${x.k}" style="flex:${x.amt}" title="${x.label}: ${money(x.amt)}"></div>`).join("") : '<div class="ag ag0" style="flex:1;opacity:.25"></div>'}</div>
    <div class="legend">${aging.map((x) => `<span><i class="sw ag${x.k}"></i>${x.label} <b>${k$(x.amt)}</b></span>`).join("")}</div>

    <div class="section-title">Weekly: invoiced, collected, paid out</div>
    <div class="chart" role="img" aria-label="Invoiced, collected and paid out by week">
      ${chartWeeks.map((w) => `<div class="bar" title="Week of ${fmt(w.a)}: invoiced ${money(w.inv)}, collected ${money(w.col)}, paid out ${money(w.out)}">
        <div class="bwrap"><div class="b inv" style="height:${(w.inv / maxBar) * 100}%"></div><div class="b col" style="height:${(w.col / maxBar) * 100}%"></div><div class="b out" style="height:${(w.out / maxBar) * 100}%"></div></div>
        <div class="bl">${fmt(w.a)}</div><div class="bv">${w.col ? k$(w.col) : ""}</div></div>`).join("")}
    </div>
    <div class="legend"><span><i class="sw inv"></i>Invoiced (billed that week)</span><span><i class="sw col"></i>Collected (cash in)</span><span><i class="sw out"></i>Paid out (bills paid)</span></div>

    <div class="section-title">Week by week
      <select id="cashRange" style="width:auto;margin-left:8px">${[["12w", "Last 12 weeks"], ["26w", "Last 26 weeks"], ["ytd", "This year"]].map(([v, l]) => `<option value="${v}" ${v === UI.range ? "selected" : ""}>${l}</option>`).join("")}</select></div>
    <div class="tbl"><table>
      <tr><th>Week of</th><th class="n">Invoiced</th><th class="n">Collected</th><th class="n">Paid out</th><th class="n">Net cash</th><th class="n">Still owed</th></tr>
      ${weeks.slice().reverse().map((w) => { const d = w.col - w.out; return `<tr class="${w.current ? "cur" : ""}"><td>${fmt(w.a)}${w.current ? ' <span class="pill">this week</span>' : ""}</td>
        <td class="n">${money(w.inv)}</td><td class="n"><b>${money(w.col)}</b></td><td class="n">${w.out ? money(w.out) : "—"}</td>
        <td class="n ${d < 0 ? "neg" : ""}">${d < 0 ? "−" + money(-d) : "+" + money(d)}</td><td class="n">${money(w.owed)}</td></tr>`; }).join("")}
      <tr class="tot"><td>Total</td><td class="n">${money(tot.inv)}</td><td class="n">${money(tot.col)}</td><td class="n">${money(tot.out)}</td><td class="n ${tot.col - tot.out < 0 ? "neg" : ""}">${tot.col - tot.out < 0 ? "−" + money(tot.out - tot.col) : "+" + money(tot.col - tot.out)}</td><td></td></tr>
    </table></div>

    <div class="section-title">Who owes you</div>
    <div class="tbl"><table>
      <tr><th>Client</th><th class="n">Owed</th><th class="n">Overdue</th><th class="n">Oldest</th><th>Invoices</th></tr>
      ${owers.map((r) => `<tr class="${r.over ? "lowm" : ""}"><td>${esc(r.name)}</td><td class="n">${money(r.open)}</td><td class="n ${r.over ? "neg" : ""}">${r.over ? money(r.over) : "—"}</td>
        <td class="n">${r.oldest ? `${r.oldest} days late` : "not due"}</td><td class="fine">${esc(r.nums.join(", "))}</td></tr>`).join("") || `<tr><td colspan="5" class="fine">Nobody owes you anything right now.</td></tr>`}
    </table></div>
    ${openBills.length ? `<div class="section-title">Bills you owe</div>
    <div class="tbl"><table>
      <tr><th>Supplier</th><th>Bill</th><th class="n">Owed</th><th class="n">Due</th></tr>
      ${openBills.slice(0, 25).map((b) => { const late = b.due && b.due < todayS ? daysBetween(b.due, todayS) : 0; return `<tr class="${late ? "lowm" : ""}"><td>${esc(b.vendor)}</td><td class="fine">${esc(b.num ? "#" + b.num : "")} · ${fmt(b.date)}</td><td class="n">${money(b.balance)}</td>
        <td class="n ${late ? "neg" : ""}">${late ? `${late} days late` : b.due ? fmt(b.due) : ""}</td></tr>`; }).join("")}
    </table></div>` : ""}

    ${depRows.length ? `<div class="section-title">Bank deposits ${unmatchedDep.length ? `<span class="pill warn">${unmatchedDep.length} not in QuickBooks yet</span>` : ""}</div>
    <div class="tbl"><table>
      <tr><th>Deposited</th><th class="n">Amount</th><th>Checks</th><th>QuickBooks</th></tr>
      ${depRows.map((d) => `<tr class="${d.matched ? "" : "lowm"}"><td>${fmt(d.date)} ${d.status === "pending" ? '<span class="pill warn">pending</span>' : d.status === "approved" ? '<span class="pill ok">approved</span>' : ""}${d.account ? `<div class="fine">${esc(d.account)}</div>` : ""}</td><td class="n">${money(d.total)}</td>
        <td class="fine">${d.items?.length ? d.items.map((i) => esc([i.payer, i.checkNumber && "#" + i.checkNumber, i.amount != null && money(i.amount)].filter(Boolean).join(" "))).join("<br>") : "—"}</td>
        <td>${d.matched ? '<span class="pill ok">recorded</span>' : '<span class="pill warn">not recorded</span>'}${d.parts.some((x) => x.match) && !d.matched ? `<div class="fine">${d.parts.filter((x) => x.match).length} of ${d.parts.length} checks found</div>` : ""}</td></tr>`).join("")}
    </table></div>
    <p class="fine">Deposits come from Pinnacle Bank emails forwarded to the HQ inbox; a "pending" deposit turns "approved" when the bank's next email arrives. "Recorded" means QuickBooks has a customer payment for the same amount within the 3 weeks before the deposit. "Not recorded" usually means the check still needs to be received against its invoice in QuickBooks.</p>` : ""}

    <p class="fine" style="margin-top:14px">From QuickBooks: invoices by invoice date, cash by the date each payment was received. "Net" is collected minus invoiced: negative means you billed more than came in that week (normal when clients pay on terms). "Still owed" is what was unpaid at the end of that week. "Paid out" is bills paid through QuickBooks (bill payments); card swipes and expenses entered elsewhere aren't included.</p>`;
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
  if (s) s.onclick = () => run("sync", "sync", (r) => X.toast(r.ok ? `Synced: ${r.qbInvoices} invoices, ${r.qbPayments} payments, ${r.qbBills} bills, ${r.qbBillPayments} bill payments changed.` : "Sync failed: " + (r.error || "unknown error")));
  const rg = X.$("#cashRange", view);
  if (rg) rg.onchange = (e) => { UI.range = e.target.value; X.render(); };
  wireSub(view);
}

// =====================================================================
// LATE PAYERS (collections). The frCollections function sends the reminders; this screen shows
// where each customer stands and lets you set contacts, log a promise to pay, pause, or mark handled.
// =====================================================================
const COL_URL = "https://us-central1-mycopop-hq.cloudfunctions.net/frCollections";
const COL_DEFAULTS = { testMode: true, testTo: "allen@fungusranch.com", alertEmail: "allen@fungusranch.com", step2Days: 7, step3Days: 10, uncollectableDays: 60, cc2OnStep2: true, holdEmailsWhenCalling: true, signature: "Allen\nFungus Ranch" };
const STAGES = [
  { k: 3, title: "Call now", note: "10+ days late. No more emails; call the chef." },
  { k: 2, title: "Firmer reminder sent", note: "A week late." },
  { k: 1, title: "Reminder sent", note: "Friendly reminder on the due date." },
  { k: 0, title: "Due, reminder goes out next run", note: "Weekdays at 9am." },
];
function lateCount() {
  const t = iso(new Date());
  return new Set(X.get("qbInvoices").filter((i) => !i.deleted && i.status !== "void" && i.balance > 0.004 && i.due && i.due <= t).map((i) => i.clientId || i.customer)).size;
}
function subTabs() {
  const n = lateCount();
  return `<div class="toolbar"><div class="seg" role="tablist">
    <label><input type="radio" name="cashSub" value="overview" ${UI.sub === "overview" ? "checked" : ""}><span>Overview</span></label>
    <label><input type="radio" name="cashSub" value="late" ${UI.sub === "late" ? "checked" : ""}><span>Late payers${n ? ` (${n})` : ""}</span></label></div></div>`;
}
function wireSub(view) { X.$$('input[name="cashSub"]', view).forEach((r) => (r.onchange = () => { UI.sub = r.value; X.render(); })); }
async function colCall(route) {
  const tok = await X.idToken();
  const r = await fetch(`${COL_URL}/${route}`, { method: "POST", headers: { "Content-Type": "application/json", ...(tok ? { Authorization: `Bearer ${tok}` } : {}) }, body: "{}" });
  return r.json().catch(() => ({ ok: false, error: `Error ${r.status}` }));
}
const telOf = (p) => String(p || "").replace(/[^\d+]/g, "");

export function renderLate(view) {
  const { esc, money, get } = X;
  const biz = get("businesses")[0] || {};
  const cfg = { ...COL_DEFAULTS, ...(biz.collections || {}) };
  const last = biz.collectionsLastRun;
  const todayS = iso(new Date());
  const clients = new Map(get("clients").map((c) => [c.id, c]));
  const logs = get("collectionLog").filter((l) => cfg.testMode || !l.test);
  const sentBy = new Map(); // qbId -> {step, sentAt}
  logs.forEach((l) => { const p = sentBy.get(l.qbId); if (!p || l.step > p.step) sentBy.set(l.qbId, l); });
  const open = get("qbInvoices").filter((i) => !i.deleted && i.status !== "void" && i.balance > 0.004 && i.due && i.due <= todayS);
  const byC = new Map();
  for (const i of open) {
    const key = i.clientId || "n:" + i.customer, c = clients.get(i.clientId);
    const b = c?.billing || {};
    if (b.handled?.[i.qbId]) continue;
    const late = daysBetween(i.due, todayS), sent = sentBy.get(i.qbId);
    const r = byC.get(key) || { key, c, b, name: c?.businessName || i.customer, invs: [], total: 0, oldest: 0, stage: 0, last: null, billEmail: i.billEmail };
    r.invs.push({ ...i, late, sent }); r.total += i.balance; r.oldest = Math.max(r.oldest, late);
    if (late >= cfg.step3Days) r.stage = 3; else if (sent) r.stage = Math.max(r.stage, sent.step);
    if (sent && (!r.last || sent.sentAt > r.last.sentAt)) r.last = sent;
    byC.set(key, r);
  }
  const rows = [...byC.values()].sort((a, b) => b.total - a.total);
  const promised = rows.filter((r) => r.b.promiseDate && r.b.promiseDate >= todayS), paused = rows.filter((r) => r.b.paused && !promised.includes(r));
  const active = rows.filter((r) => !promised.includes(r) && !paused.includes(r));
  const totalLate = rows.reduce((t, r) => t + r.total, 0);
  const stepName = (n) => ["", "reminder", "firmer reminder", "call alert"][n] || "";

  const card = (r) => {
    const chefName = r.b.chefName || r.c?.contactName || "", chefPhone = r.b.chefPhone || r.c?.mobile || "", chefEmail = r.b.chefEmail || "";
    const billing = r.b.email || r.billEmail || "";
    return `<div class="tbl" style="margin:8px 0"><table><tr class="${r.stage === 3 ? "lowm" : ""}"><td>
      <b>${esc(r.name)}</b> · <b style="color:var(--bad)">${money(r.total)}</b> late · oldest ${r.oldest} day${r.oldest === 1 ? "" : "s"}
      ${r.oldest > cfg.uncollectableDays ? ` <span class="pill bad">over ${cfg.uncollectableDays} days: may be uncollectable</span>` : ""}
      ${r.b.promiseDate && r.b.promiseDate >= todayS ? ` <span class="pill ok">promised by ${fmt(r.b.promiseDate)}</span>` : ""}${r.b.paused ? ' <span class="pill warn">reminders paused</span>' : ""}
      <div class="fine">${r.invs.sort((a, b) => b.late - a.late).map((i) => `#${esc(i.num)} ${money(i.balance)} · ${i.late ? `${i.late}d late` : "due today"}${i.sent ? ` · ${stepName(i.sent.step)} ${fmt(i.sent.sentAt.slice(0, 10))}${i.sent.test ? " (test)" : ""}` : ""}`).join("<br>")}</div>
      <div class="fine" style="margin-top:4px">Chef: ${chefName ? esc(chefName) : "<i>none</i>"}${chefPhone ? ` · <a href="tel:${esc(telOf(chefPhone))}">call</a> · <a href="sms:${esc(telOf(chefPhone))}">text</a>` : ""}${chefEmail ? ` · ${esc(chefEmail)}` : ""}
        · Billing: ${billing ? esc(billing) : '<b style="color:var(--bad)">no email</b>'}${r.b.email2 ? `, ${esc(r.b.email2)}` : ""}</div>
      ${r.c ? `<div style="margin-top:6px;display:flex;gap:6px;flex-wrap:wrap">
        <button class="btn small ghost" data-act="contacts" data-k="${esc(r.key)}">Contacts</button>
        <button class="btn small ghost" data-act="promise" data-k="${esc(r.key)}">Promise to pay</button>
        <button class="btn small ghost" data-act="pause" data-k="${esc(r.key)}">${r.b.paused ? "Resume reminders" : "Pause reminders"}</button>
        <button class="btn small ghost" data-act="handled" data-k="${esc(r.key)}">Mark handled</button></div>` : `<div class="fine">Not linked to a client in the app, so contacts can't be saved yet.</div>`}
    </td></tr></table></div>`;
  };

  view.innerHTML = `${subTabs()}
    <div class="send-status ${cfg.testMode ? "warn" : "ok"}" style="margin-bottom:10px">${cfg.testMode
      ? `<b>Test mode:</b> every customer reminder goes to ${esc(cfg.testTo)} only, marked with who it would have gone to.`
      : `<b>Live:</b> reminders go to customers' billing contacts.`}
      Runs weekdays at 9am Central.${last ? ` Last run ${fmt(last.at.slice(0, 10))}: ${last.sent} email${last.sent === 1 ? "" : "s"}${last.calls ? `, ${last.calls} to call` : ""}${last.testMode ? " (test)" : ""}.` : " Hasn't run yet."}</div>
    <div class="toolbar"><span class="count">${rows.length} customer${rows.length === 1 ? "" : "s"} late · ${money(totalLate)}</span>
      <button class="btn small ghost" id="colPreview" ${UI.busy ? "disabled" : ""}>${UI.busy === "preview" ? '<span class="spinner"></span>Checking…' : "Preview next run"}</button>
      <button class="btn small" id="colRun" ${UI.busy ? "disabled" : ""}>${UI.busy === "run" ? '<span class="spinner"></span>Sending…' : "Run now"}</button>
      <button class="btn small ghost" id="colSettings">Settings</button></div>
    ${STAGES.map((st) => { const rs = active.filter((r) => r.stage === st.k); return rs.length ? `<div class="section-title">${st.title} · ${rs.length} <span class="fine" style="font-weight:400">${st.note}</span></div>${rs.map(card).join("")}` : ""; }).join("")}
    ${promised.length ? `<div class="section-title">Promised to pay · ${promised.length} <span class="fine" style="font-weight:400">No reminders until the promised date passes.</span></div>${promised.map(card).join("")}` : ""}
    ${paused.length ? `<div class="section-title">Reminders paused · ${paused.length}</div>${paused.map(card).join("")}` : ""}
    ${rows.length ? "" : '<div class="empty">Nobody is late. 🎉</div>'}
    <p class="fine" style="margin-top:14px">Each invoice gets a friendly email on its due date and a firmer one at ${cfg.step2Days} days late (one email per customer, listing all their invoices). At ${cfg.step3Days} days you get an alert to call, and the customer gets no more emails. QuickBooks is re-checked right before anything is sent, so a paid invoice never gets a reminder. The app never charges anyone or changes QuickBooks.</p>`;

  const find = (k) => byC.get(k);
  const saveBilling = (r, patch) => X.S().save("clients", r.c.id, { billing: { ...(r.c.billing || {}), ...patch } });
  const note = (type, r, extra = {}) => X.S().save("activity", null, { type, customer: r.name, clientId: r.c.id, by: X.me()?.email || null, at: new Date().toISOString(), ...extra }).catch(() => {});
  X.$$("[data-act]", view).forEach((b) => (b.onclick = () => {
    const r = find(b.dataset.k); if (!r?.c) return;
    const act = b.dataset.act;
    if (act === "pause") return X.guarded(b, async () => { await saveBilling(r, { paused: !r.b.paused }); note(r.b.paused ? "resume" : "pause", r); X.toast(r.b.paused ? "Reminders back on" : "Reminders paused"); });
    if (act === "handled") return X.guarded(b, async () => {
      if (!(await X.ask(`Mark ${r.name}'s ${r.invs.length} late invoice${r.invs.length === 1 ? "" : "s"} as handled? They leave this list and get no more reminders. New invoices still get reminders.`))) return;
      const handled = { ...(r.b.handled || {}) }; r.invs.forEach((i) => (handled[i.qbId] = true));
      await saveBilling(r, { handled }); note("handled", r, { invoices: r.invs.map((i) => i.num) }); X.toast("Marked handled");
    });
    if (act === "promise") return X.openSheet(`Promise to pay: ${r.name}`, `<form id="pf">
      <div class="field"><label>They said they'll pay by</label><input type="date" name="d" required value="${esc(r.b.promiseDate || iso(addDays(new Date(), 7)))}"></div>
      <p class="fine">No reminders until this date. If it's still unpaid after, reminders pick back up.</p>
      <div class="actions"><div class="right"><button type="button" class="btn ghost" data-close>Cancel</button>${r.b.promiseDate ? '<button type="button" class="btn ghost" id="pfClear">Clear</button>' : ""}<button class="btn" id="pfSave">Save</button></div></div></form>`, (body) => {
      const f = X.$("#pf", body);
      const clr = X.$("#pfClear", body); if (clr) clr.onclick = () => X.guarded(clr, async () => { await saveBilling(r, { promiseDate: null }); X.closeSheet(); });
      f.onsubmit = (e) => { e.preventDefault(); X.guarded(X.$("#pfSave", body), async () => { await saveBilling(r, { promiseDate: f.d.value }); note("promise", r, { date: f.d.value }); X.closeSheet(); X.toast("Saved"); }); };
    });
    if (act === "contacts") return X.openSheet(`Billing & chef: ${r.name}`, `<form id="cf">
      <div class="field"><label>Billing contact name</label><input name="name" value="${esc(r.b.name || "")}"></div>
      <div class="field"><label>Billing email <span class="hint">(reminders go here)</span></label><input name="email" type="email" value="${esc(r.b.email || "")}" placeholder="${esc(r.billEmail || "from QuickBooks")}"></div>
      <div class="field"><label>Second billing email <span class="hint">(cc'd on the firmer reminder)</span></label><input name="email2" type="email" value="${esc(r.b.email2 || "")}"></div>
      <div class="field"><label>Chef name</label><input name="chefName" value="${esc(r.b.chefName || "")}" placeholder="${esc(r.c.contactName || "")}"></div>
      <div class="field"><label>Chef phone</label><input name="chefPhone" type="tel" value="${esc(r.b.chefPhone || "")}" placeholder="${esc(r.c.mobile || "")}"></div>
      <div class="field"><label>Chef email</label><input name="chefEmail" type="email" value="${esc(r.b.chefEmail || "")}"></div>
      <p class="fine">Blank billing email uses the one on the QuickBooks invoice. Blank chef fields use the client's main contact.</p>
      <div class="actions"><div class="right"><button type="button" class="btn ghost" data-close>Cancel</button><button class="btn" id="cfSave">Save</button></div></div></form>`, (body) => {
      const f = X.$("#cf", body);
      f.onsubmit = (e) => { e.preventDefault(); X.guarded(X.$("#cfSave", body), async () => {
        const v = Object.fromEntries(["name", "email", "email2", "chefName", "chefPhone", "chefEmail"].map((k) => [k, f[k].value.trim() || null]));
        await saveBilling(r, v); note("contacts", r); X.closeSheet(); X.toast("Contacts saved");
      }); };
    });
  }));

  const busy = async (k, route, done) => {
    if (X.S().demo) return X.toast("Demo mode: reminders only run in the live app.");
    UI.busy = k; X.render();
    try { done(await colCall(route)); } catch (e) { X.toast("Couldn't reach the app server: " + e.message); }
    finally { UI.busy = ""; X.render(); }
  };
  X.$("#colPreview", view).onclick = () => busy("preview", "preview", (j) => {
    if (!j.ok) return X.toast("Preview failed: " + (j.error || "unknown"));
    X.openSheet("Next run would send", `${j.testMode ? '<p class="fine"><b>Test mode:</b> all of these go to you, not the customer.</p>' : ""}
      ${j.emails.length ? j.emails.map((e) => `<div style="margin:6px 0"><b>${esc(e.customer)}</b> · ${e.step === 1 ? "reminder" : "firmer reminder"} to ${esc(e.to || "?")}${e.cc ? `, cc ${esc(e.cc)}` : ""}<div class="fine">${esc(e.invoices.join(", "))}</div></div>`).join("") : '<p class="fine">No customer emails.</p>'}
      ${j.calls.length ? `<div class="section-title">Call alert to you</div>${j.calls.map((c) => `<div style="margin:6px 0"><b>${esc(c.customer)}</b> · ${money(c.total)}<div class="fine">${esc(c.invoices.join(", "))}${c.heldEmails?.length ? ` · newer, no email while calling: ${esc(c.heldEmails.join(", "))}` : ""}</div></div>`).join("")}` : ""}
      ${j.needContact.length ? `<p><b>No billing email:</b> ${esc(j.needContact.join(", "))}</p>` : ""}
      ${j.skipped.length ? `<p class="fine">Skipped: ${esc(j.skipped.map((x) => `${x.customer} #${x.num} (${x.why})`).join("; "))}</p>` : ""}
      <div class="actions"><div class="right"><button class="btn" data-close>Close</button></div></div>`);
  });
  X.$("#colRun", view).onclick = async () => {
    if (!cfg.testMode && !(await X.ask("Test mode is OFF. This emails real customers now. Send?"))) return;
    busy("run", "run", (j) => X.toast(j.ok ? (j.skipped === "weekend" ? "Reminders don't go out on weekends." : `Sent ${j.sent} email${j.sent === 1 ? "" : "s"}${j.calls ? `, ${j.calls} to call` : ""}${j.testMode ? " (test, to you)" : ""}.`) : "Run failed: " + (j.error || "unknown")));
  };
  X.$("#colSettings", view).onclick = () => X.openSheet("Collections settings", `<form id="sf">
    <div class="field"><label><input type="checkbox" name="testMode" ${cfg.testMode ? "checked" : ""}> Test mode (send every reminder to the test address instead of the customer)</label></div>
    <div class="field"><label>Test address</label><input name="testTo" type="email" value="${esc(cfg.testTo)}"></div>
    <div class="field"><label>Call alerts go to</label><input name="alertEmail" type="email" value="${esc(cfg.alertEmail)}"></div>
    <div class="grid2"><div class="field"><label>Firmer reminder at (days late)</label><input name="step2Days" type="number" min="1" value="${cfg.step2Days}"></div>
      <div class="field"><label>Call alert at (days late)</label><input name="step3Days" type="number" min="2" value="${cfg.step3Days}"></div></div>
    <div class="field"><label><input type="checkbox" name="cc2OnStep2" ${cfg.cc2OnStep2 ? "checked" : ""}> Cc the second billing email on the firmer reminder</label></div>
    <div class="field"><label><input type="checkbox" name="holdEmailsWhenCalling" ${cfg.holdEmailsWhenCalling ? "checked" : ""}> No reminder emails to a customer while you're calling them</label></div>
    <div class="field"><label>Signature</label><textarea name="signature" rows="2">${esc(cfg.signature)}</textarea></div>
    <div class="actions"><div class="right"><button type="button" class="btn ghost" data-close>Cancel</button><button class="btn" id="sfSave">Save</button></div></div></form>`, (body) => {
    const f = X.$("#sf", body);
    f.onsubmit = (e) => { e.preventDefault(); X.guarded(X.$("#sfSave", body), async () => {
      const next = { testMode: f.testMode.checked, testTo: f.testTo.value.trim(), alertEmail: f.alertEmail.value.trim(), step2Days: +f.step2Days.value, step3Days: +f.step3Days.value,
        cc2OnStep2: f.cc2OnStep2.checked, holdEmailsWhenCalling: f.holdEmailsWhenCalling.checked, signature: f.signature.value.trim() };
      if (!(next.step3Days > next.step2Days)) return X.toast("The call alert has to come after the firmer reminder.");
      if (cfg.testMode && !next.testMode && !(await X.ask("Turn off test mode? From the next run, reminders go to real customers."))) return;
      await X.S().save("businesses", "fungus-ranch", { collections: { ...(biz.collections || {}), ...next } });
      X.closeSheet(); X.toast("Saved");
    }); };
  });
  wireSub(view);
}
