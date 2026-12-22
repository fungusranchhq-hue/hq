// Fungus Ranch HQ: invoice intake.
// frGmail reads the orders@fungusranch.com inbox (formerly an Apps Script in fungusranchhq@gmail.com) and POSTs each new email with PDF/image
// attachments here. Claude reads the invoice; QuickBooks copies become sales (AR), supplier
// invoices become purchases waiting for review (AP), anything else lands in the inbox review queue.
//
// Data lives in the named Firestore database "fungus-ranch" (temporary home in mycopop-hq).
import functions from "@google-cloud/functions-framework";
import Anthropic from "@anthropic-ai/sdk";
import { initializeApp } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";
import { randomBytes } from "node:crypto";
import { registerQbo } from "./qbo.js";
import { createGmail } from "./gmail.js";
import { registerCollections } from "./collections.js";

const BID = "fungus-ranch";
const adminApp = initializeApp();
const db = getFirestore(adminApp, "fungus-ranch");
const ALLOWED_ORIGINS = ["https://fungusranchhq-hue.github.io", "http://localhost:5178"];

// The HQ app calls this with the signed-in staff member's Firebase ID token (photo / PDF scan).
async function staffFromToken(req) {
  const m = (req.get("authorization") || "").match(/^Bearer (.+)$/);
  if (!m) return null;
  const t = await getAuth(adminApp).verifyIdToken(m[1]);
  if (!t.email || !t.email_verified) return null;
  const email = t.email.toLowerCase();
  const s = await db.collection("staff").doc(email).get();
  return s.exists && s.get("businessId") === BID ? email : null;
}
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_KEY });

const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const emailOf = (from) => (String(from).match(/<([^>]+)>/)?.[1] || String(from)).trim().toLowerCase();

// QuickBooks sends invoice copies from Intuit addresses; the subject usually reads "Invoice 1851 from Fungus Ranch LLC".
const isQuickBooks = (from, subject) =>
  /@(notification\.)?intuit\.com$|quickbooks/i.test(emailOf(from)) || /invoice\s*#?\s*\d+\s+from\s+fungus ranch/i.test(subject || "");

const RECORD_TOOL = {
  name: "record_invoice",
  description: "Record the invoice found in the attached document. Call exactly once.",
  strict: true,
  input_schema: {
    type: "object",
    additionalProperties: false,
    required: ["isInvoice", "invoiceNumber", "date", "seller", "buyer", "total", "lines"],
    properties: {
      isInvoice: { type: "boolean", description: "false if the document is not an invoice or bill (e.g. a statement, receipt for something else, marketing)" },
      invoiceNumber: { type: "string", description: "Invoice/bill number as printed, or empty string" },
      date: { type: "string", description: "Invoice date as YYYY-MM-DD, or empty string" },
      seller: { type: "string", description: "Business that issued the invoice" },
      buyer: { type: "string", description: "Customer / bill-to business name" },
      total: { type: ["number", "null"], description: "Invoice total in dollars" },
      lines: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["itemName", "description", "quantity", "unit", "unitPrice", "amount"],
          properties: {
            itemName: { type: "string", description: "Product/service name exactly as printed (e.g. 'Fresh Mushrooms:Oyster Mushroom')" },
            description: { type: "string" },
            quantity: { type: ["number", "null"] },
            unit: { type: "string", description: "Unit if printed (lb, oz, case, each), else empty string" },
            unitPrice: { type: ["number", "null"] },
            amount: { type: ["number", "null"] },
          },
        },
      },
    },
  },
};

async function readInvoice(att, hint) {
  if (att.text) return readContent([{ type: "text", text: `Invoice email text:\n${att.text}` }], hint);
  const isPdf = /pdf/i.test(att.mimeType) || /\.pdf$/i.test(att.filename || "");
  const source = isPdf
    ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: att.data } }
    : { type: "image", source: { type: "base64", media_type: att.mimeType || "image/jpeg", data: att.data } };
  return readContent([source], hint);
}

// ---- Bank deposits (checks deposited at the bank, emailed or forwarded to the HQ inbox) ----
const DEPOSIT_TOOL = {
  name: "record_deposit",
  description: "Record the bank deposit described in this email / attachment. Call exactly once.",
  strict: true,
  input_schema: {
    type: "object", additionalProperties: false,
    required: ["isDeposit", "status", "reference", "date", "total", "account", "items"],
    properties: {
      isDeposit: { type: "boolean", description: "true only if this is money deposited INTO a Fungus Ranch bank account (deposit receipt, deposit alert, mobile check deposit confirmation, check image). false for withdrawals, bills, statements, marketing." },
      status: { type: "string", enum: ["pending", "approved", "rejected", "unknown"], description: "pending = received/under review/on hold; approved = accepted/approved/completed/posted/available; rejected = rejected/returned/declined" },
      reference: { type: "string", description: "Deposit confirmation / reference / transaction number if shown, else empty string" },
      date: { type: "string", description: "Deposit date YYYY-MM-DD, or empty string" },
      total: { type: ["number", "null"], description: "Total deposited in dollars" },
      account: { type: "string", description: "Bank and/or last 4 digits of the account if shown, else empty string" },
      items: { type: "array", description: "Each check or item in the deposit, if listed. Empty array if not itemized.",
        items: { type: "object", additionalProperties: false, required: ["payer", "checkNumber", "amount"],
          properties: { payer: { type: "string", description: "Who the check is from, or empty string" }, checkNumber: { type: "string" }, amount: { type: ["number", "null"] } } } },
    },
  },
};
// Pinnacle Bank (pnfp.com) deposit alerts, usually forwarded from a company address: "Your deposit is pending / approved".
const looksLikeDeposit = (msg) => /deposit/i.test(`${msg.subject || ""} ${(msg.bodyText || "").slice(0, 3000)}`) || /@(\w+\.)?(pnfp|pnp)\.com/i.test(`${msg.from || ""} ${(msg.bodyText || "").slice(0, 3000)}`);
function blocksFor(att) {
  const isPdf = /pdf/i.test(att.mimeType) || /\.pdf$/i.test(att.filename || "");
  return isPdf ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: att.data } }
               : { type: "image", source: { type: "base64", media_type: att.mimeType || "image/jpeg", data: att.data } };
}
async function readDeposit(msg) {
  const atts = (msg.attachments || []).filter((a) => /pdf|image\//i.test(a.mimeType || "") && !(/image\//i.test(a.mimeType || "") && (a.data || "").length * 0.75 < 20000));
  const res = await anthropic.beta.messages.create({
    model: "claude-opus-5-5", max_tokens: 4000, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default", output_config: { effort: "low" },
    system: "You log bank deposits for Fungus Ranch LLC (bank: Pinnacle Bank). The email may be forwarded; read the original bank message inside it. Copy amounts, dates, payers, check numbers and reference numbers exactly as shown; never invent items. Use the record_deposit tool.",
    tools: [DEPOSIT_TOOL], tool_choice: { type: "auto" },
    messages: [{ role: "user", content: [...atts.map(blocksFor), { type: "text", text: `From ${msg.from}; subject "${msg.subject}"\nEmail text:\n${(msg.bodyText || "").slice(0, 4000)}\n\nRecord this deposit with record_deposit.` }] }],
  });
  if (res.stop_reason === "refusal") throw new Error("Claude declined to read this deposit");
  const call = res.content.find((b) => b.type === "tool_use" && b.name === "record_deposit");
  if (!call) throw new Error("No deposit data returned");
  return call.input;
}
// The bank sends "pending" then "approved" for the same deposit: update one record instead of adding two.
async function recordDeposit(dep, msg) {
  const status = dep.status || "unknown";
  const date = dep.date || msg.date?.slice(0, 10) || null;
  const items = (dep.items || []).map((i) => ({ payer: i.payer || "", checkNumber: i.checkNumber || "", amount: i.amount ?? null }));
  const all = await db.collection("deposits").where("businessId", "==", BID).get();
  const near = (a, b) => a && b && Math.abs(new Date(a) - new Date(b)) <= 10 * 864e5;
  const same = all.docs.find((d) => (dep.reference && d.get("reference") === dep.reference))
    || all.docs.find((d) => Math.abs((d.get("total") || 0) - (dep.total || 0)) < 0.01 && near(d.get("date"), date) && d.get("status") !== status && !["approved", "rejected"].includes(d.get("status")));
  const event = { status, at: msg.date || new Date().toISOString(), subject: msg.subject || "", messageId: msg.messageId };
  if (same) {
    const prev = same.data();
    await same.ref.update({
      status, statusHistory: [...(prev.statusHistory || []), event], updatedAt: FieldValue.serverTimestamp(),
      ...(status === "approved" ? { approvedAt: event.at } : {}),
      ...(!prev.items?.length && items.length ? { items } : {}), ...(!prev.reference && dep.reference ? { reference: dep.reference } : {}),
    });
    return { type: "deposit", id: same.id, total: dep.total, status, updated: true };
  }
  const id = `dep-${String(msg.messageId).replace(/[^\w-]/g, "_")}`;
  await db.collection("deposits").doc(id).set({
    businessId: BID, date, total: dep.total ?? null, account: dep.account || "", reference: dep.reference || "", status, statusHistory: [event],
    ...(status === "approved" ? { approvedAt: event.at } : {}), items,
    source: msg.via === "app" ? "scan" : "email", from: msg.from || "", subject: msg.subject || "", gmailThreadId: msg.threadId || null, mailbox: msg.mailbox || null,
    loggedAt: new Date().toISOString(), updatedAt: FieldValue.serverTimestamp(),
  }, { merge: true });
  return { type: "deposit", id, total: dep.total, status, items: items.length };
}

async function readContent(blocks, hint) {
  const res = await anthropic.beta.messages.create({
    model: "claude-opus-5-5",
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "low" },
    system: "You extract invoices for Fungus Ranch LLC, a Nashville-area wholesale distributor of truffles, mushrooms and specialty foods. Copy item names, quantities and prices exactly as printed; never invent lines. Use the record_invoice tool.",
    tools: [RECORD_TOOL],
    tool_choice: { type: "auto" },
    messages: [{ role: "user", content: [...blocks, { type: "text", text: `Email context: ${hint}\nRead this invoice and call record_invoice once.` }] }],
  });
  if (res.stop_reason === "refusal") throw new Error("Claude declined to read this document");
  const call = res.content.find((b) => b.type === "tool_use" && b.name === "record_invoice");
  if (!call) throw new Error("No invoice data returned");
  return call.input;
}

async function loadMaps() {
  const [aliases, clients, suppliers, staff] = await Promise.all(["productAliases", "clients", "suppliers", "staff"].map((c) => db.collection(c).where("businessId", "==", BID).get()));
  const alias = new Map(aliases.docs.map((d) => [d.get("aliasKey"), d.get("productId")]));
  // QuickBooks sub-items ("Fresh Mushrooms:Chestnut Mushrooms") print on invoices as just "Chestnut Mushrooms".
  aliases.docs.forEach((d) => { const t = d.get("aliasText") || ""; if (t.includes(":")) { const k = norm(t.split(":").pop()); if (k && !alias.has(k)) alias.set(k, d.get("productId")); } });
  const clientByName = new Map();
  const clientList = [];
  clients.docs.forEach((d) => {
    for (const n of [d.get("quickbooksName"), d.get("businessName"), ...(d.get("otherQuickbooksNames") || [])]) if (n) clientByName.set(norm(n), d.id);
    if (d.get("active") !== false) clientList.push({ id: d.id, name: d.get("businessName") || d.get("quickbooksName") || "" });
  });
  const supplierByEmail = new Map();
  suppliers.docs.forEach((d) => (d.get("invoiceEmails") || []).forEach((e) => supplierByEmail.set(String(e).toLowerCase(), { id: d.id, name: d.get("name") })));
  // For invoices forwarded by staff: match the printed seller name against supplier names and "also known as" names.
  const supplierNames = suppliers.docs.map((d) => ({ id: d.id, name: d.get("name"),
    keys: [d.get("name"), ...(d.get("aka") || [])].map(norm).filter((k) => k.length >= 4) }));
  const staffEmails = new Set(staff.docs.map((d) => d.id.toLowerCase()));
  return { alias, clientByName, clientList, supplierByEmail, supplierNames, staffEmails };
}
function supplierForSeller(seller, maps) {
  const s = norm(seller);
  if (!s) return null;
  return maps.supplierNames.find((x) => x.keys.some((k) => s.includes(k) || k.includes(s))) || null;
}
const kindOf = (item) => { const n = item.toLowerCase(); return /cc fee|late fee/.test(n) ? "fee" : /shipping/.test(n) ? "shipping" : /mycopop/.test(n) ? "mycopop" : "product"; };

// "The Catbird Seat, LLC" ≈ "Catbird Seat": compare names without filler words.
const coreName = (s) => norm(s).replace(/\b(the|llc|inc|co|restaurant|restaurants|bar|kitchen|nashville|hospitality|group)\b/g, " ").replace(/\s+/g, " ").trim();
function lookAlike(name, maps) {
  const a = coreName(name); if (a.length < 4) return null;
  return maps.clientList.find((c) => { const b = coreName(c.name); return b.length >= 4 && (a.includes(b) || b.includes(a)); }) || null;
}
// A customer QuickBooks knows but the app doesn't: make a profile flagged for setup (never with consent).
async function newClientFromInvoice(inv, num, maps) {
  const ref = db.collection("clients").doc();
  const maybe = lookAlike(inv.buyer, maps);
  await ref.set({ businessId: BID, businessName: inv.buyer, quickbooksName: inv.buyer, contactName: "", email: null, mobile: null,
    channel: "none", optIn: {}, contacts: [], active: true, standingOrder: false, orderGuideToken: randomBytes(18).toString("base64url"),
    source: "quickbooks-invoice", needsReview: true, needsReviewReason: `New customer on QuickBooks invoice #${num || "?"}`,
    possibleMatch: maybe ? { id: maybe.id, name: maybe.name } : null, createdAt: FieldValue.serverTimestamp() });
  maps.clientByName.set(norm(inv.buyer), ref.id);
  maps.clientList.push({ id: ref.id, name: inv.buyer });
  return ref.id;
}

// QuickBooks payment reminders ("Payment overdue", "Reminder: invoice …") are about an invoice we already have.
const isReminder = (subject) => /overdue|reminder|past due|payment due|friendly reminder/i.test(subject || "");

async function recordSale(inv, msg, maps) {
  const num = String(inv.invoiceNumber || "").trim();
  const existing = num ? await db.collection("sales").where("businessId", "==", BID).where("invoiceNumber", "==", num).limit(1).get() : null;
  // A reminder (or an email we couldn't read lines from) never rewrites an existing sale: just flag it overdue.
  if (existing && !existing.empty && (isReminder(msg.subject) || !inv.lines.length)) {
    const ref = existing.docs[0].ref, prev = existing.docs[0].data();
    const upd = { lastReminderAt: new Date().toISOString(), reminderCount: (prev.reminderCount || 0) + 1, updatedAt: FieldValue.serverTimestamp() };
    if (isReminder(msg.subject) && prev.status !== "paid" && prev.status !== "void") upd.status = "overdue";
    await ref.update(upd);
    return { type: "reminder", id: ref.id, invoiceNumber: num, note: "existing sale left unchanged; marked overdue" };
  }
  const saleId = existing?.docs[0]?.id || (num ? `inv-${num}` : `msg-${msg.messageId}`);
  let clientId = maps.clientByName.get(norm(inv.buyer)) || null, newClient = false;
  if (!clientId && inv.buyer && !/fungus ranch/i.test(inv.buyer)) { clientId = await newClientFromInvoice(inv, num, maps); newClient = true; }
  const batch = db.batch();
  const old = await db.collection("saleLines").where("saleId", "==", saleId).get();
  old.docs.forEach((d) => batch.delete(d.ref)); // a re-sent / edited invoice replaces its lines
  batch.set(db.collection("sales").doc(saleId), {
    businessId: BID, source: msg.via === "app" ? "scan" : "email", invoiceNumber: num, date: inv.date || msg.date?.slice(0, 10) || null,
    customerName: inv.buyer, clientId, total: inv.total ?? null, status: existing?.docs[0]?.get("status") || "open",
    gmailThreadId: msg.threadId || null, mailbox: msg.mailbox || null, importedAt: new Date().toISOString(), updatedAt: FieldValue.serverTimestamp(),
  }, { merge: true });
  let unmatched = 0;
  inv.lines.forEach((l, i) => {
    const kind = kindOf(l.itemName);
    const productId = kind === "product" ? maps.alias.get(norm(l.itemName)) || null : null;
    if (kind === "product" && !productId) unmatched++;
    batch.set(db.collection("saleLines").doc(`${saleId}-${i + 1}`), {
      businessId: BID, saleId, date: inv.date || null, clientId, customerName: inv.buyer, kind, itemName: l.itemName,
      description: l.description || "", productId, quantity: l.quantity, unitPrice: l.unitPrice, lineTotal: l.amount ?? 0,
      void: false, invoiceNumber: num, source: "email",
    });
  });
  await batch.commit();
  return { type: "sale", id: saleId, clientMatched: !!clientId && !newClient, newClient, lines: inv.lines.length, unmatched };
}

async function recordPurchase(inv, msg, supplier, maps) {
  const num = String(inv.invoiceNumber || "").trim();
  const pid = `${supplier.id}-${num || msg.messageId}`.replace(/[^\w-]/g, "_");
  const batch = db.batch();
  const old = await db.collection("purchaseLines").where("purchaseId", "==", pid).get();
  old.docs.forEach((d) => batch.delete(d.ref));
  batch.set(db.collection("purchases").doc(pid), {
    businessId: BID, supplierId: supplier.id, supplierName: supplier.name, invoiceNumber: num, date: inv.date || null,
    total: inv.total ?? null, source: msg.via === "app" ? "scan" : "inbox", status: "needs review", gmailThreadId: msg.threadId || null, mailbox: msg.mailbox || null,
    importedAt: new Date().toISOString(), updatedAt: FieldValue.serverTimestamp(),
  }, { merge: true });
  let unmatched = 0;
  inv.lines.forEach((l, i) => {
    const productId = maps.alias.get(norm(l.itemName)) || null;
    if (!productId) unmatched++;
    batch.set(db.collection("purchaseLines").doc(`${pid}-${i + 1}`), {
      businessId: BID, purchaseId: pid, supplierId: supplier.id, itemName: l.itemName, description: l.description || "",
      productId, quantity: l.quantity, unit: l.unit || "", unitCost: l.unitPrice, lineTotal: l.amount ?? null,
    });
  });
  await batch.commit();
  return { type: "purchase", id: pid, lines: inv.lines.length, unmatched };
}

functions.http("frIngestInvoice", async (req, res) => {
  const origin = req.get("origin");
  if (ALLOWED_ORIGINS.includes(origin)) { res.set("Access-Control-Allow-Origin", origin); res.set("Vary", "Origin"); }
  if (req.method === "OPTIONS") { res.set("Access-Control-Allow-Methods", "POST"); res.set("Access-Control-Allow-Headers", "Authorization, Content-Type"); res.set("Access-Control-Max-Age", "3600"); return res.status(204).send(""); }
  if (req.method !== "POST") return res.status(405).send("POST only");
  const staffEmail = await staffFromToken(req).catch(() => null);
  const viaSecret = !!process.env.INGEST_SECRET && req.get("x-hq-secret") === process.env.INGEST_SECRET;
  if (!staffEmail && !viaSecret) return res.status(403).send("forbidden");
  const msg = req.body || {};
  if (staffEmail) { // scanned in the app: treat like a staff forward
    msg.from = staffEmail; msg.subject = msg.subject || "Scanned in HQ app"; msg.via = "app";
    msg.messageId = msg.messageId || `app-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    msg.date = msg.date || new Date().toISOString();
  }
  if (!msg.messageId) return res.status(400).send("messageId required");
  const logRef = db.collection("inbox").doc(String(msg.messageId).replace(/[^\w-]/g, "_"));
  const prior = await logRef.get();
  if (prior.exists && prior.get("status") === "done") return res.json({ ok: true, duplicate: true, results: prior.get("results") });

  const fromEmail = emailOf(msg.from);
  const maps = await loadMaps();
  // In the app, staff can pick the supplier when the reader couldn't tell who it was from.
  const picked = staffEmail && msg.supplierId ? maps.supplierNames.find((x) => x.id === msg.supplierId) : null;
  const supplier = picked || maps.supplierByEmail.get(fromEmail) || null;
  // Staff (or anyone @fungusranch.com) forwarding an invoice: read it and decide from who issued it.
  const isStaff = maps.staffEmails.has(fromEmail) || /@fungusranch\.com$/.test(fromEmail) || fromEmail === "fungusranchhq@gmail.com" || fromEmail === "orders@fungusranch.com";
  const route = isQuickBooks(msg.from, msg.subject) ? "sale" : supplier ? "purchase" : isStaff ? "forward" : "review";
  const base = { businessId: BID, from: msg.from || "", fromEmail, subject: msg.subject || "", date: msg.date || null,
                 gmailThreadId: msg.threadId || null, mailbox: msg.mailbox || null, route, receivedAt: FieldValue.serverTimestamp() };
  // Bank deposit (forwarded or straight from the bank): log it instead of reading it as an invoice.
  if (route !== "sale" && !supplier && looksLikeDeposit(msg)) {
    try {
      const dep = await readDeposit(msg);
      if (dep.isDeposit && dep.total) {
        const r = await recordDeposit(dep, msg);
        await logRef.set({ ...base, route: "deposit", status: "done", results: [r] }, { merge: true });
        return res.json({ ok: true, route: "deposit", results: [r] });
      }
    } catch (e) { console.warn("deposit read", e.message); }
  }
  if (route === "review") {
    await logRef.set({ ...base, status: "review", note: "Sender is not QuickBooks or a known supplier. Add their address to a supplier to file it automatically.",
                       attachments: (msg.attachments || []).map((a) => a.filename) }, { merge: true });
    return res.json({ ok: true, route });
  }
  try {
    const results = [];
    const atts = (msg.attachments || []).length ? msg.attachments
      : route === "sale" && msg.bodyText ? [{ filename: "(email text)", mimeType: "text/plain", text: msg.bodyText }] : [];
    for (const att of atts) {
      if (!att.text && !/pdf|image\//i.test(att.mimeType || "") && !/\.(pdf|jpe?g|png|heic)$/i.test(att.filename || "")) continue;
      // Skip tiny images (email signature logos, icons): a photographed invoice is far bigger than 40 KB.
      if (/image\//i.test(att.mimeType || "") && (att.data || "").length * 0.75 < 40000) continue;
      const inv = await readInvoice(att, `From ${msg.from}; subject "${msg.subject}"`);
      if (!inv.isInvoice) { results.push({ type: "skipped", file: att.filename, reason: "not an invoice" }); continue; }
      if (route === "sale") { results.push(await recordSale(inv, msg, maps)); continue; }
      if (route === "purchase") { results.push(await recordPurchase(inv, msg, supplier, maps)); continue; }
      // forward: our own invoice → sale; a known supplier's → purchase; otherwise hold for review with what was read
      if (/fungus ranch/i.test(inv.seller)) { results.push(await recordSale(inv, msg, maps)); continue; }
      const sup = supplierForSeller(inv.seller, maps);
      if (sup) { results.push(await recordPurchase(inv, msg, sup, maps)); continue; }
      results.push({ type: "unknown-supplier", file: att.filename, seller: inv.seller, invoiceNumber: inv.invoiceNumber, total: inv.total, lines: inv.lines.length });
    }
    const needsReview = !results.length || results.some((r) => r.type === "unknown-supplier");
    await logRef.set({ ...base, status: needsReview ? "review" : "done", results,
      note: !results.length ? "No readable PDF or photo attached." : needsReview ? "Invoice from a seller that isn't on the Suppliers tab yet. Add the supplier (or its name under 'Also known as') and resend." : "" }, { merge: true });
    res.json({ ok: true, route, results });
  } catch (e) {
    console.error(e);
    await logRef.set({ ...base, status: "error", error: String(e.message || e) }, { merge: true }).catch(() => {});
    res.status(500).json({ ok: false, error: String(e.message || e) });
  }
});

// =====================================================================
// Pick list sending (staff only). Emails go out through the Apps Script web app in
// fungusranchhq@gmail.com, so they come from that address. Consent is re-checked here on the
// server: nobody gets anything unless their own contact record says opted-in for that channel.
// =====================================================================
const PUBLIC_BASE = "https://fungusranchhq-hue.github.io/hq/";
function cors(req, res) {
  const origin = req.get("origin");
  if (ALLOWED_ORIGINS.includes(origin)) { res.set("Access-Control-Allow-Origin", origin); res.set("Vary", "Origin"); }
  if (req.method === "OPTIONS") { res.set("Access-Control-Allow-Methods", "POST"); res.set("Access-Control-Allow-Headers", "Authorization, Content-Type"); res.set("Access-Control-Max-Age", "3600"); res.status(204).send(""); return true; }
  return false;
}
const contactsOf = (c) => [{ id: "main", name: c.contactName || "", email: c.email || null, mobile: c.mobile || null, channel: c.channel, optIn: c.optIn || {} }, ...(c.contacts || [])];
const canGet = (k, ch) => ch === "email" ? ["email", "both"].includes(k.channel) && k.email && k.optIn?.email?.status === "opted-in"
                                         : ["text", "both"].includes(k.channel) && k.mobile && k.optIn?.sms?.status === "opted-in";

// Sending: the owner's Workspace Gmail (via frGmail's saved permission) once it's connected;
// until then the old Apps Script web app in the HQ Gmail.
const gmail = createGmail({ db });
const senderUrl = () => (/^https:\/\/script\.google\.com\//.test(process.env.GMAIL_SENDER_URL || "") ? process.env.GMAIL_SENDER_URL.trim() : null);
async function gmailSend(messages) {
  if (await gmail.connected("sender").catch(() => false)) return gmail.send(messages);
  const url = senderUrl();
  if (!url) throw new Error("Email sending isn't connected yet (Gmail web app URL missing).");
  const out = [];
  for (let i = 0; i < messages.length; i += 40) {
    const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, redirect: "follow",
      body: JSON.stringify({ secret: process.env.INGEST_SECRET, action: "send", messages: messages.slice(i, i + 40) }) });
    const txt = await r.text();
    let j; try { j = JSON.parse(txt); } catch { throw new Error(`Gmail sender answered with something unexpected (HTTP ${r.status}). Is the web app deployed with access "Anyone"?`); }
    if (!j.ok) throw new Error(`Gmail sender: ${j.error}`);
    out.push(...j.results); out.remaining = j.remaining;
  }
  return out;
}

functions.http("frSendPickList", async (req, res) => {
  if (cors(req, res)) return;
  if (req.method !== "POST") return res.status(405).send("POST only");
  const staffEmail = await staffFromToken(req).catch(() => null);
  if (!staffEmail) return res.status(403).json({ ok: false, error: "Sign in again." });
  const { pickListId, subject, html, text, recipients = [], test = false, quotaOnly = false } = req.body || {};
  try {
    if (quotaOnly) {
      if (await gmail.connected("sender").catch(() => false)) return res.json({ ok: true, connected: true, remaining: null, from: (process.env.GMAIL_SENDER || "").trim() });
      if (!senderUrl()) return res.json({ ok: true, connected: false });
      const r = await fetch(senderUrl(), { method: "POST", headers: { "Content-Type": "application/json" }, redirect: "follow", body: JSON.stringify({ secret: process.env.INGEST_SECRET, action: "quota" }) });
      const j = await r.json().catch(() => ({}));
      return res.json({ ok: true, connected: !!j.ok, remaining: j.remaining ?? null });
    }
    if (!pickListId || !html || !subject) return res.status(400).json({ ok: false, error: "Missing pick list content." });
    if (test) {
      const r = await gmailSend([{ to: staffEmail, subject: `[TEST] ${subject}`, html: html.replaceAll("{{UNSUB}}", PUBLIC_BASE + "unsubscribe.html?test=1"), text }]);
      return res.json({ ok: r[0]?.ok, error: r[0]?.error, to: staffEmail, remaining: r.remaining });
    }
    const biz = (await db.collection("businesses").doc(BID).get()).data() || {};
    const ids = [...new Set(recipients.map((r) => r.clientId))];
    const clients = new Map();
    if (ids.length) (await db.getAll(...ids.map((id) => db.collection("clients").doc(String(id)))))
      .forEach((d) => d.exists && d.get("businessId") === BID && clients.set(d.id, { id: d.id, ...d.data() }));
    const emails = [], texts = [], log = [], seen = new Set(), seenTx = new Set();
    for (const r of recipients) {
      const c = clients.get(r.clientId), k = c && contactsOf(c).find((x) => x.id === r.contactId);
      const base = { pickListId, clientId: r.clientId, contactId: r.contactId, channel: r.channel, client: c?.businessName || "", name: k?.name || "" };
      if (!c || !k || c.active === false) { log.push({ ...base, status: "skipped", error: "contact not found" }); continue; }
      if (r.channel === "text") {
        if (!canGet(k, "text")) { log.push({ ...base, to: k.mobile, status: "skipped", error: "no text consent" }); continue; }
        if (!biz.textingEnabled) { log.push({ ...base, to: k.mobile, status: "skipped", error: "Texting turns on after Twilio approval" }); continue; }
        if (seenTx.has(k.mobile)) continue; seenTx.add(k.mobile);
        texts.push({ to: k.mobile, _log: { ...base, to: k.mobile } });
        continue;
      }
      if (!canGet(k, "email")) { log.push({ ...base, to: k.email, status: "skipped", error: "no email consent" }); continue; }
      const to = k.email.toLowerCase();
      if (seen.has(to)) continue; seen.add(to);
      const unsub = `${PUBLIC_BASE}unsubscribe.html?t=${encodeURIComponent(c.orderGuideToken || "")}&c=${encodeURIComponent(k.id)}`;
      emails.push({ to, subject, html: html.replaceAll("{{UNSUB}}", unsub), text: `${text || ""}\n\nUnsubscribe: ${unsub}`, unsubscribe: unsub, _log: { ...base, to } });
    }
    const results = emails.length ? await gmailSend(emails.map(({ _log, ...m }) => m)) : [];
    emails.forEach((m, i) => log.push({ ...m._log, status: results[i]?.ok ? "sent" : "failed", error: results[i]?.error || null }));
    // texts: one private message each, from the Fungus Ranch number
    for (const t of texts) {
      try { const sid = await twilioSend(t.to, req.body.smsText || text, req.body.mediaUrl || null); log.push({ ...t._log, status: "sent", sid }); }
      catch (e) { log.push({ ...t._log, status: "failed", error: String(e.message || e) }); }
    }
    const at = new Date().toISOString();
    const batch = db.batch();
    log.forEach((l) => batch.set(db.collection("pickListSends").doc(), { businessId: BID, ...l, at, by: staffEmail }));
    const sent = log.filter((l) => l.status === "sent").length, failed = log.filter((l) => l.status === "failed").length;
    batch.set(db.collection("pickLists").doc(pickListId), { status: sent ? "sent" : "published", lastSentAt: at,
      sendLog: FieldValue.arrayUnion({ at, by: staffEmail, how: texts.length && emails.length ? "email+text" : texts.length ? "text" : "email", sent, failed, skipped: log.length - sent - failed }) }, { merge: true });
    await batch.commit();
    res.json({ ok: true, sent, failed, skipped: log.length - sent - failed, log: log.map(({ pickListId, ...l }) => l), remaining: results.remaining ?? null });
  } catch (e) { console.error(e); res.status(500).json({ ok: false, error: String(e.message || e) }); }
});

// One-tap unsubscribe from the link in every pick list email (public; the token is the client's private one).
functions.http("frUnsubscribe", async (req, res) => {
  if (cors(req, res)) return;
  if (req.method !== "POST") return res.status(405).send("POST only");
  const { t, c: contactId = "main", ch = "email" } = req.body || {};
  if (!t || String(t).length < 20) return res.status(400).json({ ok: false, error: "This link isn't complete." });
  const snap = await db.collection("clients").where("orderGuideToken", "==", String(t)).limit(1).get();
  if (snap.empty) return res.status(404).json({ ok: false, error: "We couldn't find that subscription." });
  const doc = snap.docs[0], c = doc.data(), key = ch === "sms" ? "sms" : "email";
  const stamp = { status: "opted-out", at: new Date().toISOString(), method: "email-unsubscribe-link", by: null };
  if (contactId === "main") await doc.ref.update({ [`optIn.${key}`]: { ...(c.optIn?.[key] || {}), ...stamp } });
  else await doc.ref.update({ contacts: (c.contacts || []).map((k) => k.id === contactId ? { ...k, optIn: { ...(k.optIn || {}), [key]: { ...(k.optIn?.[key] || {}), ...stamp } } } : k) });
  res.json({ ok: true, business: c.businessName || "" });
});


// =====================================================================
// Texting (Twilio). Uses an API key; nothing sends unless businesses/fungus-ranch.textingEnabled is true
// (switched on only after 10DLC approval). Every send re-checks the contact's own SMS consent.
// =====================================================================
const FROM_NUMBER = "+15513864870";
const OWNER_ALERT_SMS = "+12398101839"; // Allen's phone: order replies are forwarded here
const WELCOME_SMS = "Fungus Ranch: You're signed up for our weekly pick list. Up to 4 msgs/wk. Msg & data rates may apply. Reply HELP for help, STOP to opt out.";
const HELP_SMS = "Fungus Ranch pick list: email orders@fungusranch.com or text (551) 386-4870. Up to 4 msgs/wk. Msg & data rates may apply. Reply STOP to opt out.";
async function twilioSend(to, body, mediaUrl = null) {
  const { TWILIO_ACCOUNT_SID: ac, TWILIO_API_KEY: key, TWILIO_API_SECRET: sec } = process.env;
  if (!/^AC/.test(ac || "") || !/^SK/.test(key || "") || !sec) throw new Error("Twilio isn't connected yet.");
  const form = new URLSearchParams({ To: to, From: FROM_NUMBER, Body: body });
  if (mediaUrl) form.append("MediaUrl", mediaUrl);
  const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${ac}/Messages.json`, {
    method: "POST", headers: { Authorization: "Basic " + Buffer.from(`${key}:${sec}`).toString("base64"), "Content-Type": "application/x-www-form-urlencoded" }, body: form });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Twilio ${j.code || r.status}: ${j.message || "send failed"}`);
  return j.sid;
}
async function twilioStatus() {
  const { TWILIO_ACCOUNT_SID: ac, TWILIO_API_KEY: key, TWILIO_API_SECRET: sec } = process.env;
  if (!/^AC/.test(ac || "") || !/^SK/.test(key || "") || !sec) return { connected: false };
  const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${ac}/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(FROM_NUMBER)}`, {
    headers: { Authorization: "Basic " + Buffer.from(`${key}:${sec}`).toString("base64") } });
  const j = await r.json().catch(() => ({}));
  return { connected: r.ok, numberFound: !!j.incoming_phone_numbers?.length, smsUrl: j.incoming_phone_numbers?.[0]?.sms_url || null, error: r.ok ? null : j.message };
}

// Welcome message right after someone opts in (staff presses Save / Add). Email goes now; text once texting is on.
functions.http("frSendWelcome", async (req, res) => {
  if (cors(req, res)) return;
  if (req.method !== "POST") return res.status(405).send("POST only");
  const staffEmail = await staffFromToken(req).catch(() => null);
  if (!staffEmail) return res.status(403).json({ ok: false, error: "Sign in again." });
  const { clientId, statusOnly } = req.body || {};
  try {
    const biz = (await db.collection("businesses").doc(BID).get()).data() || {};
    if (statusOnly) return res.json({ ok: true, textingEnabled: !!biz.textingEnabled, twilio: await twilioStatus().catch((e) => ({ connected: false, error: e.message })) });
    const ref = db.collection("clients").doc(String(clientId)); const snap = await ref.get();
    if (!snap.exists || snap.get("businessId") !== BID) return res.status(404).json({ ok: false, error: "Client not found" });
    const c = snap.data(), out = [];
    const people = contactsOf(c);
    for (const k of people) {
      const w = k.id === "main" ? (c.welcome || {}) : (k.welcome || {});
      for (const ch of ["email", "sms"]) {
        if (w[ch] !== "pending" || !canGet(k, ch === "sms" ? "text" : "email")) continue;
        try {
          if (ch === "email") {
            const html = `<div style="font:16px/1.5 Arial,sans-serif;color:#111;max-width:560px"><p>Hi${k.name ? " " + k.name.split(" ")[0] : ""},</p><p>You're signed up for the <b>Fungus Ranch weekly pick list</b>. Every Tuesday you'll get what's fresh this week (truffles, wild and cultivated mushrooms and specialty items) with prices and an easy way to order.</p><p>Order by Thursday for the following Wednesday's delivery.</p><p style="color:#666;font-size:13px">Fungus Ranch LLC · ${biz.mailingAddress || ""}<br><a href="${PUBLIC_BASE}unsubscribe.html?t=${encodeURIComponent(c.orderGuideToken || "")}&c=${encodeURIComponent(k.id)}">Unsubscribe</a> · <a href="${PUBLIC_BASE}privacy.html">Privacy</a></p></div>`;
            const r = await gmailSend([{ to: k.email, subject: "You're on the Fungus Ranch pick list", html, text: "You're signed up for the Fungus Ranch weekly pick list. It arrives every Tuesday." }]);
            if (!r[0]?.ok) throw new Error(r[0]?.error || "email failed");
          } else {
            if (!biz.textingEnabled) { out.push({ who: k.name || k.mobile, ch, status: "waiting for Twilio approval" }); continue; }
            await twilioSend(k.mobile, WELCOME_SMS);
          }
          if (k.id === "main") await ref.update({ [`welcome.${ch}`]: "sent" });
          else { const fresh = (await ref.get()).data(); await ref.update({ contacts: (fresh.contacts || []).map((x) => x.id === k.id ? { ...x, welcome: { ...(x.welcome || {}), [ch]: "sent" } } : x) }); }
          out.push({ who: k.name || k.email || k.mobile, ch, status: "sent" });
        } catch (e) { out.push({ who: k.name || k.email || k.mobile, ch, status: "failed", error: String(e.message || e) }); }
      }
    }
    res.json({ ok: true, results: out });
  } catch (e) { console.error(e); res.status(500).json({ ok: false, error: String(e.message || e) }); }
});

// Twilio calls this when someone texts the Fungus Ranch number (URL carries a secret key).
// STOP/START update that contact's consent; HELP gets the help text; anything else is treated as an
// order or question: logged in `orders` and forwarded to Allen by text and email.
functions.http("frTwilioInbound", async (req, res) => {
  const twiml = (msg) => res.type("text/xml").send(`<?xml version="1.0" encoding="UTF-8"?><Response>${msg ? `<Message>${msg.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</Message>` : ""}</Response>`);
  if (!process.env.INGEST_SECRET || req.query.k !== process.env.INGEST_SECRET) return res.status(403).send("forbidden");
  const from = String(req.body?.From || ""), body = String(req.body?.Body || "").trim();
  const word = body.toUpperCase().replace(/[^A-Z]/g, "");
  const STOP = ["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT"], START = ["START", "UNSTOP", "YES", "JOIN"], HELP = ["HELP", "INFO"];
  const all = await db.collection("clients").where("businessId", "==", BID).get();
  let hit = null;
  for (const d of all.docs) { const k = contactsOf(d.data()).find((x) => x.mobile === from); if (k) { hit = { doc: d, k }; break; } }
  const setSms = async (status, method) => {
    if (!hit) return;
    const c = hit.doc.data(), stamp = { status, at: new Date().toISOString(), method, by: null, ...(status === "opted-in" ? { text: `Texted ${word} to ${FROM_NUMBER}` } : {}) };
    if (hit.k.id === "main") await hit.doc.ref.update({ "optIn.sms": { ...(c.optIn?.sms || {}), ...stamp } });
    else await hit.doc.ref.update({ contacts: (c.contacts || []).map((x) => x.id === hit.k.id ? { ...x, optIn: { ...(x.optIn || {}), sms: { ...(x.optIn?.sms || {}), ...stamp } } } : x) });
  };
  try {
    if (STOP.includes(word)) { await setSms("opted-out", `replied ${word}`); return twiml(""); } // Twilio sends the standard opt-out confirmation
    if (START.includes(word)) { await setSms("opted-in", `replied ${word}`); return twiml(""); }
    if (HELP.includes(word)) return twiml(HELP_SMS);
    const who = hit ? `${hit.doc.get("businessName") || ""}${hit.k.name ? " (" + hit.k.name + ")" : ""}` : `unknown number ${from}`;
    await db.collection("orders").add({ businessId: BID, source: "sms", from, body, clientId: hit?.doc.id || null, contactId: hit?.k.id || null, who, status: "new", receivedAt: FieldValue.serverTimestamp() });
    if (req.query.test !== "1") {
      const biz = (await db.collection("businesses").doc(BID).get()).data() || {};
      const owner = (await db.collection("staff").where("businessId", "==", BID).where("role", "==", "owner").limit(1).get()).docs[0]?.id;
      if (biz.textingEnabled) await twilioSend(OWNER_ALERT_SMS, `Text from ${who}: ${body}`.slice(0, 1500)).catch((e) => console.warn("forward sms", e.message));
      if (owner) await gmailSend([{ to: owner, subject: `Text order/reply from ${who}`, html: `<p><b>${who}</b> (${from}) texted the Fungus Ranch number:</p><blockquote style="font-size:18px">${body.replace(/</g, "&lt;")}</blockquote>`, text: `${who} (${from}): ${body}` }]).catch((e) => console.warn("forward email", e.message));
    }
    return twiml("");
  } catch (e) { console.error(e); return twiml(""); }
});

// QuickBooks cash-flow sync (read-only): see qbo.js.
const qbo = registerQbo({ functions, db, BID, cors, staffFromToken, loadMaps, norm, FieldValue });
registerCollections({ functions, db, BID, cors, staffFromToken, gmailSend, twilioSend, qbo, FieldValue });
functions.http("frGmail", (req, res) => gmail.route(req, res));
