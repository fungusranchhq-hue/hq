// Fungus Ranch HQ: inbox watcher + email sender. Runs inside fungusranchhq@gmail.com (script.google.com).
// 1) Every 5 minutes it sends new emails that have PDF or photo attachments to the HQ invoice reader,
//    then labels them "HQ/processed" so they're only sent once.
// 2) As a web app (doPost), it sends the weekly pick list emails from fungusranchhq@gmail.com when
//    you press Send in the HQ app. Gmail allows about 100 recipients a day from a script.
//
// Setup (one time):
//   1. Project Settings → Script properties → add HQ_URL and HQ_SECRET (Claude gives you both).
//   2. Run `setup` once and approve the Gmail permission prompt.
//   3. Deploy → New deployment → Web app → Execute as: Me, Who has access: Anyone → Deploy.
//      Send Claude the Web app URL.

function doPost(e) {
  const out = (o) => ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
  let body;
  try { body = JSON.parse(e.postData.contents); } catch (err) { return out({ ok: false, error: "bad json" }); }
  if (!body.secret || body.secret !== PropertiesService.getScriptProperties().getProperty("HQ_SECRET")) return out({ ok: false, error: "forbidden" });
  if (body.action === "quota") return out({ ok: true, remaining: MailApp.getRemainingDailyQuota() });
  if (body.action !== "send") return out({ ok: false, error: "unknown action" });
  const results = [];
  (body.messages || []).forEach((m) => {
    if (MailApp.getRemainingDailyQuota() < 1) { results.push({ to: m.to, ok: false, error: "Gmail daily limit reached" }); return; }
    try {
      GmailApp.sendEmail(m.to, m.subject, m.text || "", { htmlBody: m.html, name: m.fromName || "Fungus Ranch", replyTo: m.replyTo || undefined, cc: m.cc || undefined });
      results.push({ to: m.to, ok: true });
    } catch (err) { results.push({ to: m.to, ok: false, error: String(err && err.message || err) }); }
  });
  return out({ ok: true, results, remaining: MailApp.getRemainingDailyQuota() });
}

const LABEL = "HQ/processed";
const ERROR_LABEL = "HQ/error";

function setup() {
  ScriptApp.getProjectTriggers().forEach((t) => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger("poll").timeBased().everyMinutes(5).create();
  label_(LABEL); label_(ERROR_LABEL);
  poll();
}

function label_(name) { return GmailApp.getUserLabelByName(name) || GmailApp.createLabel(name); }

function poll() {
  const props = PropertiesService.getScriptProperties();
  const url = props.getProperty("HQ_URL"), secret = props.getProperty("HQ_SECRET");
  if (!url || !secret) throw new Error("Set HQ_URL and HQ_SECRET in Script properties first");
  const done = label_(LABEL), failed = label_(ERROR_LABEL);
  // Threads that failed get HQ/error and are skipped; remove that label in Gmail to retry one.
  const threads = GmailApp.search(`(has:attachment OR from:intuit.com OR subject:(invoice from fungus ranch) OR subject:deposit OR pnfp.com) -label:HQ-processed -label:HQ-error newer_than:30d`, 0, 25);
  threads.forEach((thread) => {
    let ok = true;
    thread.getMessages().forEach((m) => {
      const atts = m.getAttachments({ includeInlineImages: false })
        .filter((a) => /pdf|image\//i.test(a.getContentType()) && a.getSize() < 15 * 1024 * 1024);
      const qb = /intuit\.com|quickbooks/i.test(m.getFrom()) || /invoice\s*#?\s*\d+\s+from fungus ranch/i.test(m.getSubject());
      const deposit = /deposit/i.test(m.getSubject()) || /pnfp\.com|pinnacle/i.test(m.getFrom() + " " + m.getPlainBody().slice(0, 3000));
      if (!atts.length && !qb && !deposit) return; // QuickBooks copies and bank deposit alerts are read from the email text
      const payload = {
        messageId: m.getId(), threadId: thread.getId(), from: m.getFrom(), subject: m.getSubject(),
        date: m.getDate().toISOString(), bodyText: m.getPlainBody().slice(0, 4000),
        attachments: atts.map((a) => ({ filename: a.getName(), mimeType: a.getContentType(), data: Utilities.base64Encode(a.getBytes()) })),
      };
      const res = UrlFetchApp.fetch(url, { method: "post", contentType: "application/json", headers: { "X-HQ-Secret": secret },
                                            payload: JSON.stringify(payload), muteHttpExceptions: true });
      if (res.getResponseCode() !== 200) { ok = false; console.warn(m.getSubject(), res.getResponseCode(), res.getContentText().slice(0, 300)); }
    });
    thread.addLabel(ok ? done : failed);
  });
}
