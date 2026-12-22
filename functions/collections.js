// Collections: friendly reminder on the due date, firmer reminder at 7 days late, then an alert to
// Allen at 10 days late so he can call the chef. Never moves money and never changes QuickBooks.
//
// One HTTP function `frCollections`:
//   POST /run      Cloud Scheduler, weekdays 9am Central (X-HQ-Secret), or staff "Run now"
//   POST /preview  staff: what /run would send right now, nothing sent or logged
//
// Settings: businesses/<BID>.collections (defaults below). TEST MODE (default on): every customer
// reminder goes to the test address instead, marked with who it would have gone to.
// Customer contacts: clients/<id>.billing = { email, email2, name, chefName, chefPhone, chefEmail,
//   paused, promiseDate, handled: { <qbId>: true } }. Billing email falls back to the address on the
//   QuickBooks invoice, then the client's invoice emails.
// Log: collectionLog/<qbId>-s<step>[-test] (one per invoice per step, so nothing repeats) and
// activity/<auto> (every email and text).

export const COLLECTION_DEFAULTS = {
  testMode: true, testTo: "allen@fungusranch.com", alertEmail: "allen@fungusranch.com",
  alertSms: false, alertPhone: "+12398101839", step2Days: 7, step3Days: 10, uncollectableDays: 60,
  cc2OnStep2: true, holdEmailsWhenCalling: true, replyTo: "allen@fungusranch.com", signature: "Allen\nFungus Ranch",
};

const TZ = "America/Chicago";
const todayCT = (d = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(d);
const weekdayCT = (d = new Date()) => new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "short" }).format(d);
const daysBetween = (a, b) => Math.round((Date.parse(b + "T12:00:00Z") - Date.parse(a + "T12:00:00Z")) / 864e5);
const money = (n) => "$" + (Number(n) || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtDate = (s) => (s ? new Date(s + "T12:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }) : "");
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const firstName = (s) => String(s || "").trim().split(/\s+/)[0] || "";
const validEmail = (e) => /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(String(e || "").trim());
const emailsIn = (s) => String(s || "").split(/[,;\s]+/).map((x) => x.trim()).filter(validEmail);

// Which step an invoice should be in today (0 = not due yet).
export function stepFor(late, cfg) {
  if (late < 0) return 0;
  return late >= cfg.step3Days ? 3 : late >= cfg.step2Days ? 2 : 1;
}

export function registerCollections({ functions, db, BID, cors, staffFromToken, gmailSend, twilioSend, qbo, FieldValue }) {
  const bizRef = db.collection("businesses").doc(BID);
  const settings = async () => ({ ...COLLECTION_DEFAULTS, ...((await bizRef.get()).get("collections") || {}) });
  const logActivity = (a) => db.collection("activity").add({ businessId: BID, at: new Date().toISOString(), ...a });

  // Build the plan: which customers get which step today. Nothing is sent here.
  async function plan(cfg, today) {
    const [invSnap, cliSnap, logSnap] = await Promise.all([
      db.collection("qbInvoices").where("businessId", "==", BID).get(),
      db.collection("clients").where("businessId", "==", BID).get(),
      db.collection("collectionLog").where("businessId", "==", BID).get(),
    ]);
    const clients = new Map(cliSnap.docs.map((d) => [d.id, { id: d.id, ...d.data() }]));
    const done = new Map(); // qbId -> highest step already handled (live sends; test sends too while in test mode)
    logSnap.docs.forEach((d) => {
      const l = d.data();
      if (l.test && !cfg.testMode) return;
      done.set(l.qbId, Math.max(done.get(l.qbId) || 0, l.step));
    });
    const groups = new Map(); // `${customerKey}|${step}` -> group
    const skipped = [];
    const calling = new Set(); // customers already at the call stage (an open, unhandled invoice is 10+ days late)
    for (const d of invSnap.docs) {
      const inv = d.data();
      if (inv.deleted || inv.status === "void" || !(inv.balance > 0.004) || !inv.due) continue;
      if (stepFor(daysBetween(inv.due, today), cfg) === 3 && !clients.get(inv.clientId)?.billing?.handled?.[inv.qbId]) calling.add(inv.clientId || "n:" + inv.customer);
    }
    for (const d of invSnap.docs) {
      const inv = d.data();
      if (inv.deleted || inv.status === "void" || !(inv.balance > 0.004) || !inv.due) continue;
      const late = daysBetween(inv.due, today);
      const step = stepFor(late, cfg);
      if (!step) continue;
      const c = inv.clientId ? clients.get(inv.clientId) : null;
      const b = c?.billing || {};
      if (b.paused) { skipped.push({ num: inv.num, customer: inv.customer, why: "reminders paused" }); continue; }
      if (b.promiseDate && b.promiseDate >= today) { skipped.push({ num: inv.num, customer: inv.customer, why: `promised to pay by ${b.promiseDate}` }); continue; }
      if (b.handled?.[inv.qbId]) continue;
      if ((done.get(inv.qbId) || 0) >= step) continue;
      const key = (inv.clientId || "n:" + inv.customer) + "|" + step;
      const g = groups.get(key) || { step, client: c, customer: (c?.businessName || inv.customer), invoices: [] };
      g.invoices.push({ ...inv, late });
      groups.set(key, g);
    }
    // Allen is calling these customers, so they get no more reminder emails; their newer invoices ride along on the call alert.
    const out = [...groups.entries()].map(([k, g]) => ({ ...g, key: k.split("|")[0] }));
    const held = [];
    const keep = out.filter((g) => {
      if (g.step === 3 || !cfg.holdEmailsWhenCalling || !calling.has(g.key)) return true;
      held.push(g); return false;
    });
    return { groups: keep, held, skipped };
  }

  // Recipients for a customer reminder.
  function billingTo(g) {
    const b = g.client?.billing || {};
    const inv = g.invoices[0];
    const to = [b.email, inv.billEmail, ...(g.client?.invoiceEmails ? emailsIn(g.client.invoiceEmails) : [])].flatMap(emailsIn)[0] || null;
    const cc = g.step === 2 ? [b.email2, inv.billEmailCc].flatMap(emailsIn).find((e) => e !== to) || null : null;
    return { to, cc, name: b.name || g.client?.contactName || "" };
  }

  function reminderEmail(g, who, cfg) {
    const many = g.invoices.length > 1, total = g.invoices.reduce((t, i) => t + i.balance, 0);
    const hi = firstName(who.name) ? `Hi ${esc(firstName(who.name))},` : "Hi there,";
    const intro = g.step === 1
      ? `Just a friendly reminder that ${many ? "these Fungus Ranch invoices are" : "this Fungus Ranch invoice is"} now due. You can pay online with the link below. If payment is already on its way, thank you, and please ignore this.`
      : `${many ? "These invoices are" : "This invoice is"} now more than a week past due. Could you let me know when we can expect payment? You can pay online with the link below, or just reply to this email.`;
    const rows = g.invoices.map((i) => `<tr><td style="padding:6px 10px;border-bottom:1px solid #eee">#${esc(i.num)}</td><td style="padding:6px 10px;border-bottom:1px solid #eee">${fmtDate(i.date)}</td><td style="padding:6px 10px;border-bottom:1px solid #eee">${fmtDate(i.due)}</td><td style="padding:6px 10px;border-bottom:1px solid #eee;text-align:right">${money(i.balance)}</td><td style="padding:6px 10px;border-bottom:1px solid #eee">${i.payLink ? `<a href="${esc(i.payLink)}">Pay online</a>` : ""}</td></tr>`).join("");
    const sig = esc(cfg.signature).replace(/\n/g, "<br>");
    const html = `<div style="font:15px/1.5 -apple-system,Arial,sans-serif;color:#111;max-width:600px">
      <p>${hi}</p><p>${intro}</p>
      <table style="border-collapse:collapse;font-size:14px;margin:8px 0"><tr style="text-align:left;color:#666"><th style="padding:6px 10px">Invoice</th><th style="padding:6px 10px">Date</th><th style="padding:6px 10px">Due</th><th style="padding:6px 10px;text-align:right">Balance</th><th></th></tr>${rows}
      ${many ? `<tr><td colspan="3" style="padding:6px 10px"><b>Total</b></td><td style="padding:6px 10px;text-align:right"><b>${money(total)}</b></td><td></td></tr>` : ""}</table>
      <p>Thank you!</p><p>${sig}</p></div>`;
    const text = `${hi.replace(/&amp;/g, "&")}\n\n${intro}\n\n${g.invoices.map((i) => `Invoice #${i.num} (${fmtDate(i.date)}), due ${fmtDate(i.due)}: ${money(i.balance)}${i.payLink ? `\nPay online: ${i.payLink}` : ""}`).join("\n\n")}${many ? `\n\nTotal: ${money(total)}` : ""}\n\nThank you!\n\n${cfg.signature}`;
    const subject = g.step === 1
      ? (many ? `Reminder: ${g.invoices.length} Fungus Ranch invoices are due (${money(total)})` : `Reminder: Fungus Ranch invoice #${g.invoices[0].num} is due`)
      : (many ? `Past due: ${g.invoices.length} Fungus Ranch invoices (${money(total)})` : `Past due: Fungus Ranch invoice #${g.invoices[0].num}`);
    return { subject, html, text };
  }

  function alertEmail(calls, needContact, cfg, today) {
    const block = (g) => {
      const c = g.client || {}, b = c.billing || {};
      const total = g.invoices.reduce((t, i) => t + i.balance, 0);
      const chef = [b.chefName || c.contactName, b.chefPhone || c.mobile, b.chefEmail || c.email].filter(Boolean);
      const bill = [b.name, b.email || g.invoices[0].billEmail].filter(Boolean);
      return `<div style="border:1px solid #ddd;border-radius:8px;padding:10px 14px;margin:10px 0">
        <b>${esc(g.customer)}</b>: ${money(total)} late${g.invoices.some((i) => i.late > cfg.uncollectableDays) ? ` <span style="color:#c8102e">(some over ${cfg.uncollectableDays} days: may be uncollectable)</span>` : ""}<br>
        Chef: ${chef.length ? chef.map((x) => /^\+?[\d\s().-]{7,}$/.test(x) ? `<a href="tel:${esc(x)}">${esc(x)}</a>` : esc(x)).join(" · ") : "<i>no chef contact on file</i>"}<br>
        Billing: ${bill.length ? esc(bill.join(" · ")) : "<i>no billing contact</i>"}<br>
        ${g.invoices.map((i) => `#${esc(i.num)} due ${fmtDate(i.due)}, ${i.late} days late, ${money(i.balance)}`).join("<br>")}
        ${g.alsoOwed?.length ? `<br><span style="color:#666">Also coming due (no email sent while you're calling): ${g.alsoOwed.map((i) => `#${esc(i.num)} ${money(i.balance)}, ${i.late} days late`).join("; ")}</span>` : ""}</div>`;
    };
    const html = `<div style="font:15px/1.5 -apple-system,Arial,sans-serif;color:#111;max-width:640px">
      ${calls.length ? `<p><b>Call these chefs.</b> They're ${cfg.step3Days}+ days late; the app has stopped emailing them. Mark them handled or log a promise to pay on the Cash tab → Late payers.</p>${calls.map(block).join("")}` : ""}
      ${needContact.length ? `<p><b>No billing email on file</b>, so these reminders couldn't go out. Add a billing contact on Cash → Late payers:</p>${needContact.map(block).join("")}` : ""}
      <p><a href="https://fungusranchhq-hue.github.io/hq/#cash">Open Late payers</a></p></div>`;
    const subject = `Collections ${today}: ${calls.length ? `call ${calls.length} customer${calls.length === 1 ? "" : "s"}` : ""}${calls.length && needContact.length ? ", " : ""}${needContact.length ? `${needContact.length} missing a billing email` : ""}`;
    return { subject, html, text: html.replace(/<br>/g, "\n").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&") };
  }

  async function run({ dry, by }) {
    const cfg = await settings();
    const today = todayCT();
    if (!dry && /Sat|Sun/.test(weekdayCT())) return { ok: true, skipped: "weekend" };
    // Get QuickBooks current first; if that fails, send nothing (a paid invoice must never get a reminder).
    try { await qbo.sync("auto"); } catch (e) { if (!dry) throw new Error("QuickBooks sync failed, so no reminders were sent: " + e.message); }
    const { groups, held, skipped } = await plan(cfg, today);

    // Re-check every invoice live in QuickBooks right before sending; drop anything paid. Also picks up the pay-online link.
    for (const g of groups) {
      const keep = [];
      for (const i of g.invoices) {
        try {
          const x = (await qbo.qbGet(`invoice/${i.qbId}?include=invoiceLink`)).Invoice;
          if (!x || !(Number(x.Balance) > 0.004)) { skipped.push({ num: i.num, customer: g.customer, why: "paid in QuickBooks" }); continue; }
          keep.push({ ...i, balance: Math.round(Number(x.Balance) * 100) / 100, payLink: x.InvoiceLink || null, billEmail: x.BillEmail?.Address || i.billEmail });
        } catch (e) {
          if (!dry) { skipped.push({ num: i.num, customer: g.customer, why: "couldn't re-check QuickBooks: " + e.message }); continue; }
          keep.push(i);
        }
      }
      g.invoices = keep;
    }
    const live = groups.filter((g) => g.invoices.length);
    const emails = [], calls = [], needContact = [], logs = [];
    const alsoOwed = new Map(); // customer key -> newer invoices held because Allen is calling
    held.forEach((g) => alsoOwed.set(g.key, [...(alsoOwed.get(g.key) || []), ...g.invoices]));
    for (const g of live) {
      if (g.step === 3) { g.alsoOwed = alsoOwed.get(g.key) || []; calls.push(g); g.invoices.forEach((i) => logs.push({ i, step: 3, to: cfg.alertEmail })); continue; }
      const who = billingTo(g);
      if (!who.to) { needContact.push(g); continue; }
      const m = reminderEmail(g, who, cfg);
      const real = { to: who.to, cc: who.cc };
      const msg = cfg.testMode
        ? { ...m, to: cfg.testTo, subject: `[TEST → ${who.to}${who.cc ? ", cc " + who.cc : ""}] ${m.subject}`,
            html: `<div style="background:#fff3cd;border:1px solid #e0c36a;padding:8px 12px;border-radius:6px;font:13px Arial;margin-bottom:12px">TEST MODE: this would have gone to <b>${esc(who.to)}</b>${who.cc ? `, cc ${esc(who.cc)}` : ""}. Nothing was sent to the customer.</div>${m.html}` }
        : { ...m, ...real };
      emails.push({ g, msg: { ...msg, replyTo: cfg.replyTo, fromName: "Fungus Ranch" }, real });
    }
    if (dry) return { ok: true, dry: true, today, testMode: cfg.testMode,
      emails: emails.map((e) => ({ customer: e.g.customer, step: e.g.step, to: e.real.to, cc: e.real.cc, invoices: e.g.invoices.map((i) => `#${i.num} ${money(i.balance)} (${i.late}d)`), subject: e.msg.subject })),
      calls: calls.map((g) => ({ customer: g.customer, total: g.invoices.reduce((t, i) => t + i.balance, 0), invoices: g.invoices.map((i) => `#${i.num} (${i.late}d)`), heldEmails: (g.alsoOwed || []).map((i) => `#${i.num} (${i.late}d)`) })),
      needContact: needContact.map((g) => g.customer), skipped };

    // ---- send ----
    const runId = new Date().toISOString();
    const results = emails.length ? await gmailSend(emails.map((e) => e.msg)) : [];
    const batch = db.batch();
    emails.forEach((e, k) => {
      const r = results[k] || {};
      logActivity({ type: "reminder", step: e.g.step, customer: e.g.customer, to: e.msg.to, cc: e.msg.cc || null, realTo: e.real.to, subject: e.msg.subject, test: cfg.testMode, ok: !!r.ok, error: r.error || null, by: by || "scheduler", invoices: e.g.invoices.map((i) => i.num) });
      if (!r.ok) return;
      e.g.invoices.forEach((i) => batch.set(db.collection("collectionLog").doc(`${i.qbId}-s${e.g.step}${cfg.testMode ? "-test" : ""}`),
        { businessId: BID, qbId: i.qbId, num: i.num, customer: e.g.customer, clientId: i.clientId || null, step: e.g.step, sentAt: runId, to: e.msg.to, realTo: e.real.to, test: cfg.testMode, balance: i.balance }));
    });
    if (calls.length || needContact.length) {
      const a = alertEmail(calls, needContact, cfg, today);
      const [r] = await gmailSend([{ to: cfg.alertEmail, ...a, fromName: "Fungus Ranch HQ" }]);
      logActivity({ type: "call-alert", to: cfg.alertEmail, subject: a.subject, customers: calls.map((g) => g.customer), needContact: needContact.map((g) => g.customer), ok: !!r?.ok, error: r?.error || null, by: by || "scheduler" });
      if (r?.ok) logs.forEach(({ i, step, to }) => batch.set(db.collection("collectionLog").doc(`${i.qbId}-s${step}${cfg.testMode ? "-test" : ""}`),
        { businessId: BID, qbId: i.qbId, num: i.num, customer: i.customer, clientId: i.clientId || null, step, sentAt: runId, to, test: cfg.testMode, balance: i.balance }));
      if (r?.ok && cfg.alertSms && calls.length && cfg.alertPhone) {
        const body = `Fungus Ranch: call ${calls.map((g) => `${g.customer} (${money(g.invoices.reduce((t, i) => t + i.balance, 0))})`).join(", ")}. Details in your email.`;
        try { await twilioSend(cfg.alertPhone, body.slice(0, 600)); logActivity({ type: "call-alert-sms", to: cfg.alertPhone, ok: true }); }
        catch (e) { logActivity({ type: "call-alert-sms", to: cfg.alertPhone, ok: false, error: e.message }); }
      }
    }
    await batch.commit();
    await bizRef.set({ collectionsLastRun: { at: runId, by: by || "scheduler", emails: emails.length, sent: results.filter((r) => r.ok).length, calls: calls.length, needContact: needContact.length, testMode: cfg.testMode } }, { merge: true });
    return { ok: true, today, testMode: cfg.testMode, sent: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).map((r) => r.error), calls: calls.length, needContact: needContact.length, skipped };
  }

  functions.http("frCollections", async (req, res) => {
    if (cors(req, res)) return;
    if (req.method !== "POST") return res.status(405).send("POST only");
    const route = (req.path || "/").replace(/\/+$/, "").split("/").pop() || "";
    const scheduler = !!process.env.INGEST_SECRET && req.get("x-hq-secret") === process.env.INGEST_SECRET;
    const staff = scheduler ? null : await staffFromToken(req).catch(() => null);
    if (!scheduler && !staff) return res.status(403).json({ ok: false, error: "Sign in again." });
    try {
      if (route === "preview") return res.json(await run({ dry: true, by: staff }));
      if (route === "run") return res.json(await run({ dry: false, by: staff }));
      return res.status(404).json({ ok: false, error: "unknown route" });
    } catch (e) {
      console.error("frCollections", route, e);
      await logActivity({ type: "collections-error", error: String(e.message || e), by: staff || "scheduler" }).catch(() => {});
      return res.status(500).json({ ok: false, error: String(e.message || e) });
    }
  });
}
