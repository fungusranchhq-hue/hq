// Fungus Ranch HQ: inbox watcher. Runs inside fungusranchhq@gmail.com (script.google.com).
// Every 5 minutes it sends new emails that have PDF or photo attachments to the HQ invoice reader,
// then labels them "HQ/processed" so they're only sent once.
//
// Setup (one time):
//   1. Project Settings → Script properties → add HQ_URL and HQ_SECRET (Claude gives you both).
//   2. Run `setup` once and approve the Gmail permission prompt.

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
  const threads = GmailApp.search(`(has:attachment OR from:intuit.com OR subject:(invoice from fungus ranch)) -label:HQ-processed -label:HQ-error newer_than:30d`, 0, 25);
  threads.forEach((thread) => {
    let ok = true;
    thread.getMessages().forEach((m) => {
      const atts = m.getAttachments({ includeInlineImages: false })
        .filter((a) => /pdf|image\//i.test(a.getContentType()) && a.getSize() < 15 * 1024 * 1024);
      const qb = /intuit\.com|quickbooks/i.test(m.getFrom()) || /invoice\s*#?\s*\d+\s+from fungus ranch/i.test(m.getSubject());
      if (!atts.length && !qb) return; // QuickBooks copies are read from the email text if no PDF is attached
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
