// Sending pick lists as the owner's Workspace address (GMAIL_SENDER) through the Gmail API.
// Send-only permission: it can't read that mailbox. Replies go straight to that address.
//
// READER: the orders@fungusranch.com inbox (GMAIL_READER), which replaced fungusranchhq@gmail.com and its
// Apps Script watcher on 2026-12-16. Every 5 minutes Cloud Scheduler calls /poll: new invoice /
// QuickBooks / bank-deposit emails go to frIngestInvoice exactly as the old watcher sent them, then the
// thread is labelled HQ/processed (or HQ/error; remove that label in Gmail to retry).
//
// One HTTP function `frGmail`:
//   GET  /connect[?as=reader]   opens Google's permission screen (sender by default)
//   GET  /callback              Google redirects here; saves the refresh token in gAuth/<sender|reader>
//   POST /poll                  Cloud Scheduler (X-HQ-Secret): read the orders@ inbox, hand emails to frIngestInvoice
// (gAuth is never exposed by the app's security rules.)
import { randomBytes } from "node:crypto";

const FN_URL = "https://us-central1-mycopop-hq.cloudfunctions.net/frGmail";
const REDIRECT_URI = `${FN_URL}/callback`;
const API = "https://gmail.googleapis.com/gmail/v1/users/me";
const INGEST_URL = "https://us-central1-mycopop-hq.cloudfunctions.net/frIngestInvoice";
const SCOPES = {
  sender: "openid email https://www.googleapis.com/auth/gmail.send",
  reader: "openid email https://www.googleapis.com/auth/gmail.modify",
};
const SEARCH = "(has:attachment OR from:intuit.com OR subject:(invoice from fungus ranch) OR subject:deposit OR pnfp.com) -label:HQ-processed -label:HQ-error -in:sent newer_than:30d";
const LABEL = "HQ/processed", ERROR_LABEL = "HQ/error";

const env = () => ({
  id: (process.env.GOOGLE_CLIENT_ID || "").trim(), secret: (process.env.GOOGLE_CLIENT_SECRET || "").trim(),
  sender: (process.env.GMAIL_SENDER || "").trim().toLowerCase(), reader: (process.env.GMAIL_READER || "").trim().toLowerCase(),
});
const page = (title, body) => `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<body style="font:17px/1.5 -apple-system,Arial,sans-serif;max-width:520px;margin:60px auto;padding:0 20px;color:#111"><h2>${title}</h2><p>${body}</p></body>`;
const b64url = (s) => Buffer.from(s).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (s) => Buffer.from(String(s || "").replace(/-/g, "+").replace(/_/g, "/"), "base64");

export function createGmail({ db }) {
  const tokens = {}; // per-instance access-token cache: { as: { token, exp } }

  async function access(as) {
    const c = tokens[as];
    if (c && c.exp > Date.now() + 60e3) return c.token;
    const doc = await db.collection("gAuth").doc(as).get();
    if (!doc.exists || !doc.get("refreshToken")) throw new Error(`Google ${as} account isn't connected yet.`);
    const e = env();
    const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: e.id, client_secret: e.secret, refresh_token: doc.get("refreshToken"), grant_type: "refresh_token" }) });
    const j = await r.json();
    if (!r.ok) {
      if (j.error === "invalid_grant") await doc.ref.set({ connected: false, error: "Permission was removed or expired. Connect again." }, { merge: true });
      throw new Error(`Google ${as} token: ${j.error_description || j.error || r.status}`);
    }
    tokens[as] = { token: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
    return j.access_token;
  }
  async function api(as, path, opts = {}) {
    const r = await fetch(`${API}${path}`, { ...opts, headers: { Authorization: `Bearer ${await access(as)}`, "Content-Type": "application/json", ...(opts.headers || {}) } });
    const t = await r.text();
    let j; try { j = t ? JSON.parse(t) : {}; } catch { j = { raw: t }; }
    if (!r.ok) throw new Error(`Gmail ${r.status}: ${j.error?.message || t.slice(0, 200)}`);
    return j;
  }
  const connected = async (as) => { const d = await db.collection("gAuth").doc(as).get(); return d.exists && !!d.get("refreshToken") && d.get("connected") !== false; };

  // ---------- sending (same message shape the Apps Script sender took) ----------
  const encWord = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s).toString("base64")}?=`);
  const wrap64 = (s) => Buffer.from(s || "").toString("base64").replace(/.{76}/g, "$&\r\n");
  function mime(m, from) {
    const boundary = "fr_" + randomBytes(12).toString("hex");
    const head = [
      `From: ${encWord(m.fromName || "Fungus Ranch")} <${from}>`, `To: ${m.to}`, m.cc ? `Cc: ${m.cc}` : null,
      m.replyTo ? `Reply-To: ${m.replyTo}` : null, `Subject: ${encWord(m.subject || "")}`, "MIME-Version: 1.0",
      m.unsubscribe ? `List-Unsubscribe: <${m.unsubscribe}>` : null,
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
    ].filter(Boolean);
    const part = (type, body) => [`--${boundary}`, `Content-Type: ${type}; charset=UTF-8`, "Content-Transfer-Encoding: base64", "", wrap64(body)].join("\r\n");
    return [...head, "", part("text/plain", m.text || ""), part("text/html", m.html || `<pre>${(m.text || "").replace(/</g, "&lt;")}</pre>`), `--${boundary}--`, ""].join("\r\n");
  }
  async function send(messages) {
    const from = env().sender, out = [];
    for (const m of messages) {
      try { await api("sender", "/messages/send", { method: "POST", body: JSON.stringify({ raw: b64url(mime(m, from)) }) }); out.push({ to: m.to, ok: true }); }
      catch (e) { out.push({ to: m.to, ok: false, error: String(e.message || e) }); }
    }
    out.remaining = null; // Workspace allows ~2,000 a day
    return out;
  }

  // ---------- reader (same payload and rules as the old HQ Apps Script watcher) ----------
  const header = (msg, name) => (msg.payload?.headers || []).find((h) => h.name.toLowerCase() === name.toLowerCase())?.value || "";
  function walk(p, acc = []) { if (!p) return acc; acc.push(p); (p.parts || []).forEach((c) => walk(c, acc)); return acc; }
  function bodyText(msg) {
    const parts = walk(msg.payload);
    const plain = parts.find((p) => p.mimeType === "text/plain" && p.body?.data && !p.filename);
    if (plain) return fromB64url(plain.body.data).toString("utf8");
    const html = parts.find((p) => p.mimeType === "text/html" && p.body?.data && !p.filename);
    return html ? fromB64url(html.body.data).toString("utf8").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<br\s*\/?>|<\/p>|<\/div>|<\/tr>/gi, "\n").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n\n").trim() : "";
  }
  async function attachments(msgId, msg) {
    const out = [];
    for (const p of walk(msg.payload)) {
      if (!p.filename || !/pdf|image\//i.test(p.mimeType || "")) continue;
      const hs = p.headers || [], disp = hs.find((h) => h.name.toLowerCase() === "content-disposition")?.value || "";
      if (/^\s*inline/i.test(disp) && hs.some((h) => h.name.toLowerCase() === "content-id")) continue; // inline logos, not invoices
      if ((p.body?.size || 0) >= 15 * 1024 * 1024) continue;
      const data = p.body?.data || (p.body?.attachmentId ? (await api("reader", `/messages/${msgId}/attachments/${p.body.attachmentId}`)).data : null);
      if (data) out.push({ filename: p.filename, mimeType: p.mimeType, data: fromB64url(data).toString("base64") });
    }
    return out;
  }
  async function labelIds() {
    const { labels = [] } = await api("reader", "/labels");
    const get = async (name) => labels.find((l) => l.name === name)?.id || (await api("reader", "/labels", { method: "POST", body: JSON.stringify({ name, labelListVisibility: "labelShow", messageListVisibility: "show" }) })).id;
    return { done: await get(LABEL), failed: await get(ERROR_LABEL) };
  }
  async function poll() {
    const { threads = [] } = await api("reader", `/threads?maxResults=25&q=${encodeURIComponent(SEARCH)}`);
    if (!threads.length) return { threads: 0 };
    const labels = await labelIds(), summary = [];
    for (const t of threads) {
      const thread = await api("reader", `/threads/${t.id}?format=full`);
      let ok = true, sent = 0;
      for (const m of thread.messages || []) {
        const from = header(m, "From"), subject = header(m, "Subject"), text = bodyText(m);
        const atts = await attachments(m.id, m);
        const qb = /intuit\.com|quickbooks/i.test(from) || /invoice\s*#?\s*\d+\s+from fungus ranch/i.test(subject);
        const deposit = /deposit/i.test(subject) || /pnfp\.com|pinnacle/i.test(`${from} ${text.slice(0, 3000)}`);
        if (!atts.length && !qb && !deposit) continue;
        const payload = { messageId: m.id, threadId: t.id, mailbox: env().reader, from, subject, date: new Date(Number(m.internalDate)).toISOString(), bodyText: text.slice(0, 4000), attachments: atts };
        const r = await fetch(INGEST_URL, { method: "POST", headers: { "Content-Type": "application/json", "X-HQ-Secret": process.env.INGEST_SECRET }, body: JSON.stringify(payload) });
        sent++;
        if (r.status !== 200) { ok = false; console.warn("ingest", subject, r.status, (await r.text()).slice(0, 300)); }
      }
      await api("reader", `/threads/${t.id}/modify`, { method: "POST", body: JSON.stringify({ addLabelIds: [ok ? labels.done : labels.failed] }) });
      summary.push({ thread: t.id, messages: sent, ok });
    }
    return { threads: threads.length, summary };
  }

  // ---------- connect flow ----------
  async function route(req, res) {
    const path = (req.path || "/").replace(/\/+$/, "") || "/";
    const e = env();
    try {
      if (path === "/connect" && req.method === "GET") {
        const as = req.query.as === "reader" ? "reader" : "sender";
        if (!e[as] || !e.id) return res.status(400).send(page("Not set up", "Unknown account type, or Google sign-in isn't configured."));
        const state = randomBytes(18).toString("hex");
        await db.collection("gAuth").doc(`state-${state}`).set({ as, exp: Date.now() + 15 * 60e3 });
        const u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
        Object.entries({ client_id: e.id, redirect_uri: REDIRECT_URI, response_type: "code", scope: SCOPES[as], access_type: "offline", prompt: "consent", include_granted_scopes: "false", login_hint: e[as], state })
          .forEach(([k, v]) => u.searchParams.set(k, v));
        return res.redirect(u.toString());
      }
      if (path === "/callback" && req.method === "GET") {
        const st = req.query.state && (await db.collection("gAuth").doc(`state-${String(req.query.state).replace(/\W/g, "")}`).get());
        if (!st?.exists || st.get("exp") < Date.now()) return res.status(400).send(page("Link expired", "Go back to Claude and ask for a fresh link."));
        await st.ref.delete();
        if (req.query.error) return res.status(400).send(page("Not connected", `Google said: ${String(req.query.error).replace(/</g, "")}`));
        const as = st.get("as");
        const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ code: String(req.query.code || ""), client_id: e.id, client_secret: e.secret, redirect_uri: REDIRECT_URI, grant_type: "authorization_code" }) });
        const j = await r.json();
        if (!r.ok || !j.refresh_token) return res.status(400).send(page("Not connected", `Google didn't return a lasting permission (${j.error_description || j.error || "no refresh token"}).`));
        const claims = JSON.parse(fromB64url((j.id_token || "").split(".")[1] || "").toString("utf8") || "{}"); // straight from Google's token endpoint over TLS
        const email = String(claims.email || "").toLowerCase();
        if (email !== e[as]) return res.status(400).send(page("Wrong account", `You signed in as ${email || "an unknown account"}, but this link is for ${e[as]}. Try again and pick that account.`));
        const granted = String(j.scope || "");
        if (!SCOPES[as].split(" ").filter((s) => s.startsWith("https")).every((s) => granted.includes(s)))
          return res.status(400).send(page("Permission box unticked", "Google's screen has a checkbox for the Gmail permission. Try again and tick it."));
        await db.collection("gAuth").doc(as).set({ refreshToken: j.refresh_token, email, scope: granted, connected: true, error: null, connectedAt: new Date().toISOString() });
        delete tokens[as];
        return res.send(page("Connected ✓", as === "reader" ? `Fungus Ranch HQ can now read invoices and bank deposits from ${email}. You can close this tab.` : `Fungus Ranch HQ can now send pick lists as ${email}. It can't read that mailbox. You can close this tab.`));
      }
      if (path === "/poll" && req.method === "POST") {
        if (!process.env.INGEST_SECRET || req.get("x-hq-secret") !== process.env.INGEST_SECRET) return res.status(403).send("forbidden");
        if (!(await connected("reader"))) return res.json({ ok: true, skipped: "reader not connected" });
        return res.json({ ok: true, ...(await poll()) });
      }
      res.status(404).send("not found");
    } catch (err) { console.error(err); res.status(500).json({ ok: false, error: String(err.message || err) }); }
  }

  return { route, send, connected };
}
