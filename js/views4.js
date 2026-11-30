// Payroll: what the owner can draw each week after covering overhead.
// Weekly gross profit comes from the same numbers as the Dashboard (sales − COGS in effect on each sale date).
import { enrichedLines, summarize } from "./views2.js";

let X;
export function initViews4(ctx) { X = ctx; }
const UI = { range: "12w" };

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
  const weeks = [];
  for (let m = new Date(startMon); m <= thisMon; m = addDays(m, 7)) {
    const a = iso(m), b = iso(addDays(m, 6));
    const s = summarize(lines.filter((l) => l.date >= a && l.date <= b));
    const net = s.gp - ohWk;
    weeks.push({ id: a, a, b, s, net, canDraw: Math.max(0, net), taken: draws.get(a)?.amount ?? null, current: a === iso(thisMon) });
  }
  // running balance: every week's net (good weeks and bad) minus what was actually drawn
  let bank = 0;
  weeks.forEach((w) => { bank += w.net - (w.taken || 0); w.bank = bank; });

  const cur = weeks[weeks.length - 1];
  const daysIn = Math.round((today - thisMon) / 864e5) + 1;
  const mStart = iso(new Date(today.getFullYear(), today.getMonth(), 1, 12));
  const mtd = summarize(lines.filter((l) => l.date >= mStart && l.date <= iso(today)));
  const needMo = overheadMo + drawMo;
  const mPct = Math.max(0, Math.min(1, mtd.gp / needMo));
  const status = (w) => (w.net >= drawWk ? ["ok", "hit target"] : w.net > 0 ? ["warn", `${money(w.net)} of ${money(drawWk)}`] : ["bad", "didn't cover overhead"]);
  const lowCoverage = weeks.some((w) => w.s.revenue && w.s.coverage < 0.95);

  view.innerHTML = `
    <div class="pay-settings">
      <label>Overhead<span class="money-in">$<input type="number" id="ohAmt" step="1" min="0" inputmode="decimal" value="${oh.amt}">
        <select id="ohPer">${["week", "month"].map((p) => `<option value="${p}" ${oh.per === p ? "selected" : ""}>per ${p}</option>`).join("")}</select></span></label>
      <label>Your salary target<span class="money-in">$<input type="number" id="drAmt" step="1" min="0" inputmode="decimal" value="${dr.amt}">
        <select id="drPer">${["week", "month"].map((p) => `<option value="${p}" ${dr.per === p ? "selected" : ""}>per ${p}</option>`).join("")}</select></span></label>
      <div class="fine">Per week: ${money(ohWk)} overhead + ${money(drawWk)} salary = need <b>${money(needWk)}</b> gross profit a week (about ${money(needMo)} a month)</div>
    </div>

    <div class="kpis">
      <div class="kpi ${cur.net >= drawWk ? "" : "warn"}"><div class="kl">This week so far</div><div class="kv2">${money(cur.canDraw)}</div>
        <div class="ks">available to draw · day ${Math.min(daysIn, 7)} of 7</div><div class="ks">${money(cur.s.gp)} gross profit − ${money(ohWk)} overhead</div></div>
      <div class="kpi"><div class="kl">Last week</div><div class="kv2">${money(weeks[weeks.length - 2]?.canDraw ?? 0)}</div>
        <div class="ks">available to draw (${money(weeks[weeks.length - 2]?.s.gp ?? 0)} gross profit)</div></div>
      <div class="kpi ${bank < 0 ? "warn" : ""}"><div class="kl">Draw balance</div><div class="kv2">${money(bank)}</div>
        <div class="ks">all weeks shown, minus draws logged</div></div>
    </div>

    <div class="section-title">${today.toLocaleDateString(undefined, { month: "long" })} so far</div>
    <div class="goal"><div class="goal-bar"><div style="width:${mPct * 100}%"></div></div>
      <div class="kv"><b>${money(mtd.gp)}</b> gross profit of about <b>${money(needMo)}</b> needed this month (${money(overheadMo)} overhead + ${money(drawMo)} salary) · ${Math.round(mPct * 100)}%</div></div>

    <div class="section-title">Week by week
      <select id="payRange" style="width:auto;margin-left:8px">${[["12w", "Last 12 weeks"], ["26w", "Last 26 weeks"], ["ytd", "This year"]].map(([v, l]) => `<option value="${v}" ${v === UI.range ? "selected" : ""}>${l}</option>`).join("")}</select></div>
    <div class="tbl"><table>
      <tr><th>Week of</th><th class="n">Sales</th><th class="n">Gross profit</th><th class="n">Overhead</th><th class="n">Can draw</th><th>Target</th><th class="n">Drew</th><th class="n">Balance</th></tr>
      ${weeks.slice().reverse().map((w) => { const [cls, txt] = status(w); return `<tr class="${w.current ? "cur" : ""}">
        <td>${fmt(w.a)}${w.current ? ' <span class="pill">this week</span>' : ""}</td>
        <td class="n">${money(w.s.revenue)}</td><td class="n">${money(w.s.gp)}</td><td class="n">−${money(ohWk)}</td>
        <td class="n"><b>${money(w.canDraw)}</b>${w.net < 0 ? `<div class="fine" style="color:var(--bad)">short ${money(-w.net)}</div>` : ""}</td>
        <td><span class="pill ${cls}">${txt}</span></td>
        <td class="n"><span class="money-in">$<input type="number" class="drew" data-week="${w.id}" step="1" min="0" inputmode="decimal" value="${w.taken ?? ""}" placeholder="0"></span></td>
        <td class="n ${w.bank < 0 ? "neg" : ""}">${money(w.bank)}</td></tr>`; }).join("")}
    </table></div>
    <p class="fine">Weeks run Monday to Sunday by invoice date. "Can draw" = that week's gross profit minus a week's share of overhead. "Balance" adds up every week's surplus or shortfall minus what you logged as drawn, so a strong week can cover a slow one.${lowCoverage ? " Some weeks include products without a cost yet, so their profit is understated. Add costs on the Products tab." : ""} Card fees, shipping and Mycopop sales aren't counted.</p>`;

  const saveNum = (field, el) => { let t; el.oninput = () => { clearTimeout(t); t = setTimeout(() => X.S().save("businesses", "fungus-ranch", { [field]: Number(el.value) || 0 }), 600); }; el.onchange = () => setTimeout(() => X.render(), 700); };
  const savePer = (field, el) => { el.onchange = async () => { await X.S().save("businesses", "fungus-ranch", { [field]: el.value }); X.render(); }; };
  saveNum("overheadAmount", X.$("#ohAmt", view)); savePer("overheadPeriod", X.$("#ohPer", view));
  saveNum("drawAmount", X.$("#drAmt", view)); savePer("drawPeriod", X.$("#drPer", view));
  X.$("#payRange", view).onchange = (e) => { UI.range = e.target.value; X.render(); };
  X.$$(".drew", view).forEach((inp) => {
    let t;
    inp.oninput = () => { clearTimeout(t); t = setTimeout(() => {
      const v = inp.value === "" ? null : Number(inp.value);
      if (v == null) X.S().remove("ownerDraws", inp.dataset.week); else X.S().save("ownerDraws", inp.dataset.week, { weekStart: inp.dataset.week, amount: v });
    }, 700); };
    inp.onchange = () => X.render();
  });
}
