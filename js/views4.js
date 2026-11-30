// Payroll: what the owner can draw each week after covering overhead.
// Weekly gross profit comes from the same numbers as the Dashboard (sales − COGS in effect on each sale date).
import { enrichedLines, summarize } from "./views2.js";

let X;
export function initViews4(ctx) { X = ctx; }
const UI = { range: "12w", month: null };

const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const monday = (d) => { const x = new Date(d); x.setHours(12, 0, 0, 0); x.setDate(x.getDate() - ((x.getDay() + 6) % 7)); return x; };
const fmt = (s) => new Date(s + "T12:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric" });
const WEEKS_PER_MONTH = 52 / 12;

export function renderPayroll(view) {
  const { esc, money, get } = X;
  const biz = get("businesses")[0] || {};
  // Each amount can be entered per week or per month; everything is worked out per week.
  const oh = { amt: biz.overheadAmount ?? biz.overheadMonthly ?? 368, per: biz.overheadPeriod ?? (biz.overheadAmount == null && biz.overheadMonthly != null ? "month" : "week") };
  const dr = { amt: biz.drawAmount ?? biz.drawTargetMonthly ?? 500, per: biz.drawPeriod ?? (biz.drawAmount == null && biz.drawTargetMonthly != null ? "month" : "week") };
  const weekly = (x) => (x.per === "month" ? x.amt / WEEKS_PER_MONTH : x.amt);
  const ohWk = weekly(oh), drawWk = weekly(dr), needWk = ohWk + drawWk;
  const overheadMo = ohWk * WEEKS_PER_MONTH, drawMo = drawWk * WEEKS_PER_MONTH;
  const draws = new Map(get("ownerDraws").map((d) => [d.id, d]));
  const lines = enrichedLines();

  const today = new Date(); today.setHours(12, 0, 0, 0);
  const thisMon = monday(today);
  const startMon = UI.range === "ytd" ? monday(new Date(today.getFullYear(), 0, 1, 12)) : UI.range === "26w" ? addDays(thisMon, -7 * 25) : addDays(thisMon, -7 * 11);
  const weekOf = (m) => {
    const a = iso(m), b = iso(addDays(m, 6));
    const s = summarize(lines.filter((l) => l.date >= a && l.date <= b));
    const net = s.gp - ohWk;
    return { id: a, a, b, s, net, excess: Math.max(0, net), toSalary: Math.min(Math.max(0, net), drawWk), taken: draws.get(a)?.amount ?? null, current: a === iso(thisMon) };
  };
  const weeks = [];
  for (let m = new Date(startMon); m <= thisMon; m = addDays(m, 7)) {
    const a = iso(m), b = iso(addDays(m, 6));
    const s = summarize(lines.filter((l) => l.date >= a && l.date <= b));
    // Waterfall: gross profit pays overhead first; what's left (the excess) pays salary; anything beyond is left over.
    const toOverhead = Math.max(0, Math.min(s.gp, ohWk));
    const excess = Math.max(0, s.gp - ohWk);
    const toSalary = Math.min(excess, drawWk);
    const leftover = Math.max(0, excess - drawWk);
    const short = Math.max(0, ohWk - s.gp);
    const net = s.gp - ohWk;
    weeks.push({ id: a, a, b, s, net, toOverhead, excess, toSalary, leftover, short, taken: draws.get(a)?.amount ?? null, current: a === iso(thisMon) });
  }
  // running balance: every week's excess (or shortfall) minus what was actually drawn
  let bank = 0;
  weeks.forEach((w) => { bank += w.net - (w.taken || 0); w.bank = bank; });

  const cur = weeks[weeks.length - 1], last = weeks[weeks.length - 2];
  const daysIn = Math.round((today - thisMon) / 864e5) + 1;
  const mStart = iso(new Date(today.getFullYear(), today.getMonth(), 1, 12));
  const mtd = summarize(lines.filter((l) => l.date >= mStart && l.date <= iso(today)));
  const needMo = overheadMo + drawMo;
  const mPct = Math.max(0, Math.min(1, mtd.gp / needMo));
  const lowCoverage = weeks.some((w) => w.s.revenue && w.s.coverage < 0.95);

  // ---- month: pay weeks (Mon–Sun) that START in the month, pooled together ----
  const monthKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  const months = []; for (let i = 0; i < 12; i++) { const d = new Date(today.getFullYear(), today.getMonth() - i, 1, 12); months.push({ key: monthKey(d), d }); }
  if (!UI.month) UI.month = monthKey(today);
  const mSel = months.find((m) => m.key === UI.month) || months[0];
  const mWeeks = [];
  for (let m = monday(mSel.d); m <= thisMon; m = addDays(m, 7)) { if (monthKey(m) === mSel.key) mWeeks.push(weekOf(m)); else if (m > mSel.d) break; }
  let cNet = 0, cDrawn = 0, cTarget = 0;
  mWeeks.forEach((w) => { cNet += w.net; cDrawn += w.taken || 0; cTarget += drawWk; w.cNet = cNet; w.cDrawn = cDrawn; w.cTarget = cTarget;
    w.canPull = Math.max(0, cNet - cDrawn); w.behind = Math.max(0, cTarget - cDrawn); });
  const mGp = mWeeks.reduce((t, w) => t + w.s.gp, 0), mOh = ohWk * mWeeks.length;
  const mEnd = mWeeks.length ? mWeeks[mWeeks.length - 1] : null;
  const canPullNow = mEnd ? mEnd.canPull : 0, behind = mEnd ? mEnd.behind : 0;
  const monthName = mSel.d.toLocaleDateString(undefined, { month: "long", year: mSel.d.getFullYear() === today.getFullYear() ? undefined : "numeric" });

  // one stacked bar: overhead (dark) → salary (red) → left over (green), scaled to the week's target + extra
  const bar = (w) => {
    const scale = Math.max(needWk, w.s.gp, 1);
    const pctOf = (v) => `${(v / scale) * 100}%`;
    return `<div class="wf" title="Overhead ${money(w.toOverhead)} · Salary ${money(w.toSalary)} · Left over ${money(w.leftover)}">
      <div class="wf-o" style="width:${pctOf(w.toOverhead)}"></div><div class="wf-s" style="width:${pctOf(w.toSalary)}"></div><div class="wf-l" style="width:${pctOf(w.leftover)}"></div>
      <div class="wf-mark" style="left:${pctOf(ohWk)}"></div><div class="wf-mark t" style="left:${pctOf(needWk)}"></div></div>`;
  };
  const drewInput = (w, cls = "") => `<span class="money-in ${cls}">$<input type="number" class="drew" data-week="${w.id}" step="1" min="0" inputmode="decimal" value="${w.taken ?? ""}" placeholder="0" aria-label="Amount you took out the week of ${fmt(w.a)}"></span>`;
  const drewRow = (w) => `<div class="drew-row"><label>I took out <span class="fine">this pay week</span></label>${drewInput(w, "big")}</div>`;
  const breakdown = (w) => `
    <div class="wf-rows">
      <div><span>Gross profit</span><b>${money(w.s.gp)}</b></div>
      <div><span><i class="sw o"></i>Covers overhead</span><b>${w.short ? `${money(w.toOverhead)} <span class="neg">(${money(w.short)} short)</span>` : `${money(ohWk)} ✓`}</b></div>
      <div><span>Excess after overhead</span><b>${money(w.excess)}</b></div>
      <div><span><i class="sw s"></i>Toward your salary</span><b>${money(w.toSalary)} <span class="fine">of ${money(drawWk)}</span></b></div>
      <div><span><i class="sw l"></i>Left over (reinvest / save)</span><b>${money(w.leftover)}</b></div>
    </div>`;

  view.innerHTML = `
    <div class="pay-settings">
      <label>Overhead<span class="money-in">$<input type="number" id="ohAmt" step="1" min="0" inputmode="decimal" value="${oh.amt}">
        <select id="ohPer">${["week", "month"].map((p) => `<option value="${p}" ${oh.per === p ? "selected" : ""}>per ${p}</option>`).join("")}</select></span></label>
      <label>Your salary<span class="money-in">$<input type="number" id="drAmt" step="1" min="0" inputmode="decimal" value="${dr.amt}">
        <select id="drPer">${["week", "month"].map((p) => `<option value="${p}" ${dr.per === p ? "selected" : ""}>per ${p}</option>`).join("")}</select></span></label>
      <div class="fine">Each week needs <b>${money(needWk)}</b> gross profit: ${money(ohWk)} for overhead, then ${money(drawWk)} for your salary.</div>
    </div>

    <div class="pay-cards">
      <div class="pay-card ${cur.toSalary >= drawWk ? "ok" : ""}"><div class="kl">This week so far <span class="fine">· day ${Math.min(daysIn, 7)} of 7</span></div>${bar(cur)}${breakdown(cur)}${drewRow(cur)}</div>
      ${last ? `<div class="pay-card ${last.toSalary >= drawWk ? "ok" : ""}"><div class="kl">Last week <span class="fine">· ${fmt(last.a)}</span></div>${bar(last)}${breakdown(last)}${drewRow(last)}</div>` : ""}
      <div class="pay-card month ${behind > 0 ? "" : "ok"}"><div class="kl">${esc(monthName)} <span class="fine">· ${mWeeks.length} pay week${mWeeks.length === 1 ? "" : "s"} so far</span></div>
        <div class="big-pull"><span>Can pull now</span><b>${money(canPullNow)}</b></div>
        <div class="wf-rows">
          <div><span>Gross profit</span><b>${money(mGp)}</b></div>
          <div><span><i class="sw o"></i>Overhead (${mWeeks.length} × ${money(ohWk)})</span><b>−${money(mOh)}</b></div>
          <div><span>Available for salary</span><b class="${mGp - mOh < 0 ? "neg" : ""}">${money(mGp - mOh)}</b></div>
          <div><span>Already drawn</span><b>−${money(mEnd?.cDrawn || 0)}</b></div>
          <div><span><i class="sw s"></i>Salary so far (${mWeeks.length} × ${money(drawWk)})</span><b>${money(mEnd?.cTarget || 0)}</b></div>
          <div><span>Behind on salary (catch-up)</span><b class="${behind > 0 ? "neg" : ""}">${money(behind)}</b></div>
          ${mEnd && mEnd.cDrawn > 0 && mEnd.cNet - mEnd.cDrawn < 0 ? `<div><span>Drawn ahead of profit</span><b class="neg">${money(mEnd.cDrawn - mEnd.cNet)}</b></div>` : ""}
        </div>
        <p class="fine" style="margin:8px 0 0">${behind <= 0 ? "You're caught up on salary this month." : canPullNow >= behind ? `This month has earned enough to catch up the full ${money(behind)}.` : canPullNow > 0 ? `You can pull ${money(canPullNow)} now; ${money(behind - canPullNow)} more catches up once sales come in.` : `Nothing to pull yet. A good week will make up the ${money(behind)}.`}</p></div>
    </div>
    <div class="legend"><span><i class="sw o"></i>Overhead</span><span><i class="sw s"></i>Salary</span><span><i class="sw l"></i>Left over</span><span>│ marks: overhead covered, full salary</span></div>

    <div class="section-title">Month running total
      <select id="payMonth" style="width:auto;margin-left:8px">${months.map((m) => `<option value="${m.key}" ${m.key === mSel.key ? "selected" : ""}>${m.d.toLocaleDateString(undefined, { month: "long", year: "numeric" })}</option>`).join("")}</select></div>
    <div class="tbl"><table>
      <tr><th>Pay week</th><th class="n">Gross profit</th><th class="n">After overhead</th><th class="n">Drew</th><th class="n">Can pull (running)</th><th class="n">Behind on salary</th></tr>
      ${mWeeks.map((w) => `<tr class="${w.current ? "cur" : ""}"><td>${fmt(w.a)}–${fmt(w.b)}</td><td class="n">${money(w.s.gp)}</td>
        <td class="n ${w.net < 0 ? "neg" : ""}">${w.net < 0 ? "−" + money(-w.net) : money(w.net)}</td><td class="n">${drewInput(w)}</td>
        <td class="n"><b>${money(w.canPull)}</b></td><td class="n ${w.behind > 0 ? "neg" : ""}">${money(w.behind)}</td></tr>`).join("") || `<tr><td colspan="6" class="fine">No pay weeks in this month yet.</td></tr>`}
      ${mWeeks.length ? `<tr class="tot"><td>Month</td><td class="n">${money(mGp)}</td><td class="n">${money(mGp - mOh)}</td><td class="n">${money(mEnd.cDrawn)}</td><td class="n">${money(canPullNow)}</td><td class="n">${money(behind)}</td></tr>` : ""}
    </table></div>
    <p class="fine">Pay weeks run Monday–Sunday and count toward the month they start in. Within a month, slow weeks and strong weeks are pooled: "Can pull" is everything earned after overhead minus what you've drawn, and "Behind on salary" is how far you are from ${money(drawWk)} a week. Enter what you take in any "Drew" or "I took out" box: they're all the same entry for that week, so the month totals update wherever you change it.</p>

    <div class="section-title">Week by week
      <select id="payRange" style="width:auto;margin-left:8px">${[["12w", "Last 12 weeks"], ["26w", "Last 26 weeks"], ["ytd", "This year"]].map(([v, l]) => `<option value="${v}" ${v === UI.range ? "selected" : ""}>${l}</option>`).join("")}</select></div>
    <div class="tbl"><table>
      <tr><th>Week of</th><th class="n">Sales</th><th class="n">Gross profit</th><th class="n">Overhead</th><th class="n">Salary</th><th class="n">Left over</th><th style="min-width:120px"></th><th class="n">Drew</th><th class="n">Balance</th></tr>
      ${weeks.slice().reverse().map((w) => `<tr class="${w.current ? "cur" : ""}">
        <td>${fmt(w.a)}${w.current ? ' <span class="pill">this week</span>' : ""}</td>
        <td class="n">${money(w.s.revenue)}</td><td class="n">${money(w.s.gp)}</td>
        <td class="n">${w.short ? `<span class="neg">${money(w.toOverhead)}<div class="fine">${money(w.short)} short</div></span>` : `${money(ohWk)} ✓`}</td>
        <td class="n"><b>${money(w.toSalary)}</b>${w.toSalary < drawWk && !w.short ? `<div class="fine">of ${money(drawWk)}</div>` : ""}</td>
        <td class="n">${w.leftover ? money(w.leftover) : "—"}</td>
        <td>${bar(w)}</td>
        <td class="n"><span class="money-in">$<input type="number" class="drew" data-week="${w.id}" step="1" min="0" inputmode="decimal" value="${w.taken ?? ""}" placeholder="0"></span></td>
        <td class="n ${w.bank < 0 ? "neg" : ""}">${money(w.bank)}</td></tr>`).join("")}
    </table></div>
    <p class="fine">Weeks run Monday to Sunday by invoice date. Each week's gross profit covers overhead first; the excess goes toward your salary, and anything past a full salary is left over. "Balance" carries every week's excess (or shortfall) forward minus what you log as drawn, so a strong week can cover a slow one.${lowCoverage ? " Some weeks include products without a cost yet, so their profit is understated. Add costs on the Products tab." : ""} Card fees, shipping and Mycopop sales aren't counted.</p>`;

  const saveNum = (field, el) => { let t; el.oninput = () => { clearTimeout(t); t = setTimeout(() => X.S().save("businesses", "fungus-ranch", { [field]: Number(el.value) || 0 }), 600); }; el.onchange = () => setTimeout(() => X.render(), 700); };
  const savePer = (field, el) => { el.onchange = async () => { await X.S().save("businesses", "fungus-ranch", { [field]: el.value }); X.render(); }; };
  saveNum("overheadAmount", X.$("#ohAmt", view)); savePer("overheadPeriod", X.$("#ohPer", view));
  saveNum("drawAmount", X.$("#drAmt", view)); savePer("drawPeriod", X.$("#drPer", view));
  X.$("#payRange", view).onchange = (e) => { UI.range = e.target.value; X.render(); };
  X.$("#payMonth", view).onchange = (e) => { UI.month = e.target.value; X.render(); };
  X.$$(".drew", view).forEach((inp) => {
    let t;
    inp.addEventListener("input", () => X.$$(`.drew[data-week="${inp.dataset.week}"]`, view).forEach((o) => { if (o !== inp) o.value = inp.value; }));
    inp.oninput = () => { clearTimeout(t); t = setTimeout(() => {
      const v = inp.value === "" ? null : Number(inp.value);
      if (v == null) X.S().remove("ownerDraws", inp.dataset.week); else X.S().save("ownerDraws", inp.dataset.week, { weekStart: inp.dataset.week, amount: v });
    }, 700); };
    inp.onchange = () => X.render();
  });
}
