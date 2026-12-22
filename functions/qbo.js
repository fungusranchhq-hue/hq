// QuickBooks Online → cash flow (read-only).
// Pulls only what the Cash tab needs: invoices + customer payments (cash in), bills + bill payments (cash out).
// Never writes to QuickBooks.
//
// One HTTP function `frQbo`, routed by path:
//   POST /connect     staff → returns the Intuit sign-in URL
//   GET  /callback    Intuit redirects here after "Connect"; saves tokens, runs the first full sync
//   POST /sync        staff ("Sync now") or the hourly Cloud Scheduler job (X-HQ-Secret header)
//   POST /webhook     Intuit change notifications (signed); triggers a quick change-only sync
//   POST /disconnect  staff → revokes the connection
//
// Tokens live in qbAuth/<BID>, a collection the app's security rules never expose.
// Synced data: qbInvoices, qbPayments, qbBills, qbBillPayments (doc id = QB Id; read-only to staff), status on businesses/<BID>.qb.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const AUTH_URL = "https://appcenter.intuit.com/connect/oauth2";
const TOKEN_URL = "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer";
const REVOKE_URL = "https://developer.api.intuit.com/v2/oauth2/tokens/revoke";
const SCOPE = "com.intuit.quickbooks.accounting";
const FN_URL = "https://us-central1-mycopop-hq.cloudfunctions.net/frQbo";
const REDIRECT_URI = `${FN_URL}/callback`;
const APP_URL = "https://fungusranchhq-hue.github.io/hq/";
const HISTORY_FROM = "2025-01-01";
const MINOR = 75;

export function registerQbo({ functions, db, BID, cors, staffFromToken, loadMaps, norm, FieldValue }) {
  const env = () => ({
    id: (process.env.QBO_CLIENT_ID || "").trim(), secret: (process.env.QBO_CLIENT_SECRET || "").trim(),
    verifier: (process.env.QBO_WEBHOOK_TOKEN || "").trim(), sandbox: /sandbox/i.test(process.env.QBO_ENV || ""),
  });
  const configured = () => { const e = env(); return e.id.length > 10 && e.secret.length > 10; };
  const apiBase = () => (env().sandbox ? "https://sandbox-quickbooks.api.intuit.com" : "https://quickbooks.api.intuit.com");
  // OAuth endpoints come from Intuit's discovery document (cached for a day); the constants are only a fallback.
  let disc = null, discAt = 0;
  async function endpoints() {
    if (disc && Date.now() - discAt < 864e5) return disc;
    try {
      const r = await fetch(`https://developer.api.intuit.com/.well-known/${env().sandbox ? "openid_sandbox_configuration" : "openid_configuration"}`);
      const j = await r.json();
      if (j.authorization_endpoint && j.token_endpoint) { disc = { auth: j.authorization_endpoint, token: j.token_endpoint, revoke: j.revocation_endpoint || REVOKE_URL }; discAt = Date.now(); return disc; }
    } catch (e) { console.warn("discovery document", e.message); }
    return { auth: AUTH_URL, token: TOKEN_URL, revoke: REVOKE_URL };
  }
  const authRef = db.collection("qbAuth").doc(BID);
  const bizRef = db.collection("businesses").doc(BID);
  const setStatus = (patch) => bizRef.set({ qb: patch }, { merge: true });

  async function tokenCall(params) {
    const e = env();
    const r = await fetch((await endpoints()).token, { method: "POST", headers: {
      Authorization: "Basic " + Buffer.from(`${e.id}:${e.secret}`).toString("base64"),
      "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" }, body: new URLSearchParams(params) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`QuickBooks sign-in: ${j.error_description || j.error || r.status}`);
    return j;
  }
  const saveTokens = (j, extra = {}) => authRef.set({
    accessToken: j.access_token, accessExpires: Date.now() + (j.expires_in || 3600) * 1000,
    refreshToken: j.refresh_token, refreshExpires: Date.now() + (j.x_refresh_token_expires_in || 0) * 1000,
    updatedAt: FieldValue.serverTimestamp(), ...extra }, { merge: true });

  // One refresh at a time per instance (the function runs with max-instances=1).
  let refreshing = null;
  async function access() {
    const a = (await authRef.get()).data();
    if (!a?.refreshToken || !a.realmId) throw new Error("QuickBooks isn't connected.");
    if (a.accessToken && a.accessExpires > Date.now() + 120e3) return a;
    refreshing ||= (async () => {
      try { const j = await tokenCall({ grant_type: "refresh_token", refresh_token: a.refreshToken }); await saveTokens(j); }
      catch (e) {
        // Refresh token expired or the connection was removed in QuickBooks: show "Connect QuickBooks" again.
        if (/invalid_grant|invalid_client|revoked|expired/i.test(e.message)) await setStatus({ connected: false, lastError: "QuickBooks connection expired or was removed. Press Connect QuickBooks to reconnect." });
        throw e;
      }
      finally { setTimeout(() => (refreshing = null), 0); }
    })();
    await refreshing;
    return (await authRef.get()).data();
  }
  async function qbGet(path) {
    const a = await access();
    const r = await fetch(`${apiBase()}/v3/company/${a.realmId}/${path}${path.includes("?") ? "&" : "?"}minorversion=${MINOR}`,
      { headers: { Authorization: `Bearer ${a.accessToken}`, Accept: "application/json" } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      // Intuit support traces problems by intuit_tid; log it with every failed call.
      console.error("QBO error", r.status, "intuit_tid", r.headers.get("intuit_tid"), JSON.stringify(j.Fault || j).slice(0, 500));
      if (r.status === 429) throw new Error("QuickBooks is busy (rate limit). The next sync will catch up.");
      throw new Error(`QuickBooks ${r.status}: ${j.Fault?.Error?.[0]?.Detail || j.Fault?.Error?.[0]?.Message || "request failed"} (intuit_tid ${r.headers.get("intuit_tid") || "n/a"})`);
    }
    return j;
  }
  async function queryAll(entity, where) {
    const out = [];
    for (let start = 1; ; start += 1000) {
      const j = await qbGet(`query?query=${encodeURIComponent(`SELECT * FROM ${entity} WHERE ${where} STARTPOSITION ${start} MAXRESULTS 1000`)}`);
      const rows = j.QueryResponse?.[entity] || [];
      out.push(...rows);
      if (rows.length < 1000) return out;
    }
  }

  // ---- shape QuickBooks records into the few fields the app uses ----
  const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  function invoiceDoc(x, clientByName) {
    const total = r2(x.TotalAmt), balance = r2(x.Balance);
    const voided = total === 0 && /^void/i.test(x.PrivateNote || "");
    return {
      businessId: BID, qbId: String(x.Id), num: x.DocNumber || "", date: x.TxnDate || null, due: x.DueDate || x.TxnDate || null,
      customer: x.CustomerRef?.name || "", customerQbId: x.CustomerRef?.value || null, clientId: clientByName.get(norm(x.CustomerRef?.name)) || null,
      total, balance, status: voided ? "void" : balance <= 0.004 ? "paid" : balance < total ? "partial" : "open",
      billEmail: x.BillEmail?.Address || null, billEmailCc: x.BillEmailCc?.Address || null,
      qbUpdated: x.MetaData?.LastUpdatedTime || null,
    };
  }
  function paymentDoc(x, clientByName) {
    const applied = [];
    (x.Line || []).forEach((l) => (l.LinkedTxn || []).forEach((t) => { if (t.TxnType === "Invoice") applied.push({ invoiceId: String(t.TxnId), amount: r2(l.Amount) }); }));
    return {
      businessId: BID, qbId: String(x.Id), date: x.TxnDate || null, amount: r2(x.TotalAmt), unapplied: r2(x.UnappliedAmt),
      customer: x.CustomerRef?.name || "", clientId: clientByName.get(norm(x.CustomerRef?.name)) || null,
      method: x.PaymentMethodRef?.name || null, applied, qbUpdated: x.MetaData?.LastUpdatedTime || null,
    };
  }

  function billDoc(x) {
    const total = r2(x.TotalAmt), balance = r2(x.Balance);
    return {
      businessId: BID, qbId: String(x.Id), num: x.DocNumber || "", date: x.TxnDate || null, due: x.DueDate || x.TxnDate || null,
      vendor: x.VendorRef?.name || "", total, balance, status: balance <= 0.004 ? "paid" : balance < total ? "partial" : "open",
      qbUpdated: x.MetaData?.LastUpdatedTime || null,
    };
  }
  function billPaymentDoc(x) {
    const applied = [];
    (x.Line || []).forEach((l) => (l.LinkedTxn || []).forEach((t) => { if (t.TxnType === "Bill") applied.push({ billId: String(t.TxnId), amount: r2(l.Amount) }); }));
    return {
      businessId: BID, qbId: String(x.Id), date: x.TxnDate || null, amount: r2(x.TotalAmt), vendor: x.VendorRef?.name || "",
      payType: x.PayType || null, checkNum: x.DocNumber || "", applied, qbUpdated: x.MetaData?.LastUpdatedTime || null,
    };
  }
  // doc: true = keep a tombstone when deleted (documents with balances); false = just remove.
  const ENTITIES = [
    { qb: "Invoice", coll: "qbInvoices", shape: invoiceDoc, doc: true },
    { qb: "Payment", coll: "qbPayments", shape: paymentDoc, doc: false },
    { qb: "Bill", coll: "qbBills", shape: billDoc, doc: true },
    { qb: "BillPayment", coll: "qbBillPayments", shape: billPaymentDoc, doc: false },
  ];

  async function commitAll(ops) {
    for (let i = 0; i < ops.length; i += 400) {
      const b = db.batch();
      ops.slice(i, i + 400).forEach(([kind, ref, data]) => (kind === "del" ? b.delete(ref) : kind === "upd" ? b.update(ref, data) : b.set(ref, data, { merge: true })));
      await b.commit();
    }
  }

  // Keep the existing sale's payment status in step (lines, prices and totals are never touched).
  function saleStatus(inv, today) {
    if (inv.status === "void" || inv.deleted) return "void";
    if (inv.status === "paid") return "paid";
    return inv.due && inv.due < today ? "overdue" : "open";
  }

  let syncing = null;
  async function sync(mode = "auto") {
    if (syncing) return syncing; // a webhook burst or double-click joins the run already going
    syncing = (async () => {
      const started = new Date();
      const biz = (await bizRef.get()).data() || {};
      const last = biz.qb?.lastSyncAt ? new Date(biz.qb.lastSyncAt) : null;
      // Change Data Capture only looks back 30 days; anything older (or a first run) gets a full pull.
      const full = mode === "full" || !last || started - last > 25 * 864e5;
      const { clientByName } = await loadMaps();
      // Cash in: invoices + customer payments. Cash out: supplier bills + bill payments.
      const got = Object.fromEntries(ENTITIES.map((e) => [e.qb, { live: [], deleted: [] }]));
      if (full) {
        const rows = await Promise.all(ENTITIES.map((e) => queryAll(e.qb, `TxnDate >= '${HISTORY_FROM}'`)));
        ENTITIES.forEach((e, i) => (got[e.qb].live = rows[i]));
        // Unpaid invoices from before HISTORY_FROM still matter for collections.
        const ids = new Set(got.Invoice.live.map((x) => String(x.Id)));
        (await queryAll("Invoice", "Balance > '0'")).forEach((x) => { if (!ids.has(String(x.Id))) got.Invoice.live.push(x); });
      } else {
        const since = new Date(last.getTime() - 5 * 60e3).toISOString();
        const j = await qbGet(`cdc?entities=${ENTITIES.map((e) => e.qb).join(",")}&changedSince=${encodeURIComponent(since)}`);
        for (const qr of j.CDCResponse?.[0]?.QueryResponse || [])
          for (const e of ENTITIES) for (const x of qr[e.qb] || []) got[e.qb][x.status === "Deleted" ? "deleted" : "live"].push(x);
      }
      const ops = [];
      const docsOf = {};
      for (const e of ENTITIES) {
        const coll = db.collection(e.coll);
        docsOf[e.qb] = got[e.qb].live.map((x) => e.shape(x, clientByName));
        docsOf[e.qb].forEach((d) => ops.push(["set", coll.doc(d.qbId), e.doc ? { ...d, deleted: false } : d]));
        got[e.qb].deleted.forEach((x) => ops.push(e.doc ? ["set", coll.doc(String(x.Id)), { businessId: BID, qbId: String(x.Id), deleted: true, status: "void", balance: 0 }] : ["del", coll.doc(String(x.Id))]));
        if (full) { // anything QuickBooks no longer has was deleted there
          const seen = new Set(docsOf[e.qb].map((d) => d.qbId));
          (await coll.where("businessId", "==", BID).get()).docs.forEach((d) => {
            if (seen.has(d.id)) return;
            if (e.doc) { if (!d.get("deleted")) ops.push(["set", d.ref, { deleted: true, status: "void", balance: 0 }]); }
            else ops.push(["del", d.ref]);
          });
        }
      }
      const invoices = got.Invoice.live, invDocs = docsOf.Invoice, deletedInv = got.Invoice.deleted;
      const counts = Object.fromEntries(ENTITIES.map((e) => [e.coll, got[e.qb].live.length + got[e.qb].deleted.length]));

      // Sale status: changed invoices, plus open sales that have passed their due date since the last run.
      const today = started.toISOString().slice(0, 10);
      const sales = await db.collection("sales").where("businessId", "==", BID).get();
      const byId = new Map(sales.docs.map((d) => [d.id, d])), byNum = new Map();
      sales.docs.forEach((d) => { const n = d.get("invoiceNumber"); if (n) byNum.set(String(n), d); });
      const touched = new Set();
      const changedInv = [...invDocs, ...deletedInv.map((x) => ({ qbId: String(x.Id), deleted: true }))];
      for (const inv of changedInv) {
        const s = byId.get(`qb-${inv.qbId}`) || (inv.num ? byNum.get(inv.num) : null);
        if (!s) continue;
        const status = saleStatus(inv, today);
        const patch = { qbId: inv.qbId, ...(inv.deleted ? {} : { balance: inv.balance, dueDate: inv.due }) };
        if (s.get("status") !== status) patch.status = status;
        if (s.get("status") !== status || s.get("balance") !== patch.balance || s.get("dueDate") !== patch.dueDate || s.get("qbId") !== inv.qbId) ops.push(["upd", s.ref, patch]);
        touched.add(s.id);
      }
      sales.docs.forEach((d) => { if (!touched.has(d.id) && d.get("status") === "open" && d.get("dueDate") && d.get("dueDate") < today) ops.push(["upd", d.ref, { status: "overdue" }]); });

      await commitAll(ops);
      await setStatus({ connected: true, lastSyncAt: started.toISOString(), lastSyncKind: full ? "full" : "changes", lastSyncCounts: counts, lastError: null });
      return { full, ...counts };
    })();
    try { return await syncing; }
    catch (e) { await setStatus({ lastError: String(e.message || e), lastErrorAt: new Date().toISOString() }).catch(() => {}); throw e; }
    finally { syncing = null; }
  }

  const page = (res, ok, msg) => res.status(ok ? 200 : 400).type("html").send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>QuickBooks</title>
    <body style="font:17px/1.5 -apple-system,Arial,sans-serif;max-width:520px;margin:48px auto;padding:0 16px;color:#111">
    <h2 style="color:${ok ? "#111" : "#c8102e"}">${ok ? "QuickBooks is connected" : "QuickBooks didn't connect"}</h2><p>${msg}</p>
    <p><a href="${APP_URL}#cash" style="display:inline-block;background:#c8102e;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none">Back to Fungus Ranch HQ</a></p>
    ${ok ? `<script>setTimeout(()=>location.href=${JSON.stringify(APP_URL + "#cash")},2500)</script>` : ""}</body>`);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  functions.http("frQbo", async (req, res) => {
    const route = (req.path || "/").replace(/\/+$/, "").split("/").pop() || "";
    try {
      // ---------- Intuit redirect after the owner approves ----------
      if (route === "callback") {
        const { code, state, realmId, error } = req.query;
        if (error) return page(res, false, `QuickBooks said: ${esc(error)}. Nothing was changed.`);
        const st = state ? await db.collection("qbAuth").doc(`state-${String(state).replace(/\W/g, "")}`).get() : null;
        if (!st?.exists || st.get("expires") < Date.now()) return page(res, false, "This connect link expired. Go back to the app and press Connect QuickBooks again.");
        await st.ref.delete();
        const j = await tokenCall({ grant_type: "authorization_code", code: String(code), redirect_uri: REDIRECT_URI });
        await saveTokens(j, { realmId: String(realmId), connectedBy: st.get("by"), connectedAt: new Date().toISOString() });
        let company = "";
        try { company = (await qbGet(`companyinfo/${realmId}`)).CompanyInfo?.CompanyName || ""; } catch {}
        await setStatus({ connected: true, company, connectedAt: new Date().toISOString(), connectedBy: st.get("by"), lastSyncAt: null, lastError: null });
        let note = "";
        try { const r = await sync("full"); note = `Pulled ${r.qbInvoices} invoices, ${r.qbPayments} payments, ${r.qbBills} bills and ${r.qbBillPayments} bill payments.`; }
        catch (e) { note = `The first sync hit a problem (${esc(e.message)}). Press Sync now on the Cash tab to retry.`; }
        return page(res, true, `${company ? `Connected to <b>${esc(company)}</b>. ` : ""}${note} The app only reads from QuickBooks; it never changes anything there.`);
      }

      // ---------- Intuit change notifications ----------
      if (route === "webhook") {
        const sig = req.get("intuit-signature") || "", key = env().verifier;
        const mac = key ? createHmac("sha256", key).update(req.rawBody || Buffer.from(JSON.stringify(req.body || {}))).digest("base64") : "";
        const ok = key && sig && sig.length === mac.length && timingSafeEqual(Buffer.from(sig), Buffer.from(mac));
        if (!ok) return res.status(401).send("bad signature");
        const a = (await authRef.get()).data();
        if (!a?.refreshToken) return res.status(200).send("not connected");
        try { await sync("changes"); } catch (e) { console.error("webhook sync", e); }
        return res.status(200).send("ok");
      }

      if (cors(req, res)) return;
      if (req.method !== "POST") return res.status(405).send("POST only");
      const scheduler = !!process.env.INGEST_SECRET && req.get("x-hq-secret") === process.env.INGEST_SECRET;
      const staff = scheduler ? null : await staffFromToken(req).catch(() => null);
      if (!scheduler && !staff) return res.status(403).json({ ok: false, error: "Sign in again." });

      if (route === "connect") {
        if (!staff) return res.status(403).json({ ok: false, error: "Staff only." });
        if (!configured()) return res.json({ ok: false, notSetUp: true, error: "The QuickBooks app keys aren't added yet." });
        const state = randomBytes(18).toString("hex");
        await db.collection("qbAuth").doc(`state-${state}`).set({ by: staff, expires: Date.now() + 15 * 60e3 });
        const url = `${(await endpoints()).auth}?${new URLSearchParams({ client_id: env().id, response_type: "code", scope: SCOPE, redirect_uri: REDIRECT_URI, state })}`;
        return res.json({ ok: true, url });
      }
      if (route === "sync") {
        const a = (await authRef.get()).data();
        if (!a?.refreshToken) return res.json({ ok: false, notConnected: true, error: "QuickBooks isn't connected." });
        const r = await sync(req.body?.full ? "full" : "auto");
        return res.json({ ok: true, ...r });
      }
      if (route === "disconnect") {
        if (!staff) return res.status(403).json({ ok: false, error: "Staff only." });
        const a = (await authRef.get()).data();
        if (a?.refreshToken && configured()) {
          await fetch((await endpoints()).revoke, { method: "POST", headers: { Authorization: "Basic " + Buffer.from(`${env().id}:${env().secret}`).toString("base64"),
            "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify({ token: a.refreshToken }) }).catch(() => {});
        }
        await authRef.delete();
        await setStatus({ connected: false, disconnectedAt: new Date().toISOString(), disconnectedBy: staff });
        return res.json({ ok: true });
      }
      return res.status(404).json({ ok: false, error: "unknown route" });
    } catch (e) {
      console.error("frQbo", route, e);
      if (route === "callback") return page(res, false, esc(e.message || e));
      return res.status(500).json({ ok: false, error: String(e.message || e) });
    }
  });
  return { sync, qbGet };
}
