// Purchases (AP): scan an invoice photo/PDF, review what Claude read, confirm → lots + live costs.
let X; // same helper bag as views2 (+ idToken)
export function initViews3(ctx) { X = ctx; }

const INGEST_URL = "https://us-central1-mycopop-hq.cloudfunctions.net/frIngestInvoice";
const UI = { showDone: false };

const fmtDate = (s) => (s ? new Date(s + "T12:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) : "no date");

// ---------- scanning ----------
// Photos are shrunk on the phone first (faster upload, plenty sharp for reading); PDFs go as-is.
async function fileToPayload(file) {
  if (/pdf/i.test(file.type) || /\.pdf$/i.test(file.name)) {
    const b64 = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(",")[1]); r.onerror = rej; r.readAsDataURL(file); });
    return { filename: file.name, mimeType: "application/pdf", data: b64 };
  }
  const bmp = await createImageBitmap(file).catch(() => null);
  if (!bmp) throw new Error("Couldn't open that photo. Try a JPG/PNG or a PDF.");
  const scale = Math.min(1, 2200 / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas"); c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
  c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
  const b64 = c.toDataURL("image/jpeg", 0.85).split(",")[1];
  return { filename: file.name || "photo.jpg", mimeType: "image/jpeg", data: b64 };
}

export async function scanFiles(files, supplierId = null) {
  const token = await X.idToken();
  if (!token) throw new Error("Sign in again to scan.");
  if (!navigator.onLine) throw new Error("Scanning needs signal. Try again when you're back online.");
  const attachments = [];
  for (const f of files) attachments.push(await fileToPayload(f));
  const r = await fetch(INGEST_URL, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
                                      body: JSON.stringify({ attachments, supplierId, subject: `Scanned: ${[...files].map((f) => f.name).join(", ")}` }) });
  const out = await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }));
  if (!r.ok || !out.ok) throw new Error(out.error || `Scan failed (HTTP ${r.status})`);
  return out.results || [];
}

function scanSheet() {
  const { esc, get } = X;
  const sups = get("suppliers").slice().sort((a, b) => a.name.localeCompare(b.name));
  X.openSheet("Scan an invoice", `
    <p class="fine" style="margin-top:0">Take a photo of a supplier invoice (or pick a PDF). Claude reads it and you check it before anything is saved. A Fungus Ranch invoice is filed as a sale instead.</p>
    <div class="field"><label>Supplier <span class="hint">(optional: Claude can usually tell)</span></label>
      <select id="scanSup"><option value="">Let Claude figure it out</option>${sups.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join("")}</select></div>
    <div class="scan-btns">
      <label class="btn"><input type="file" id="scanCam" accept="image/*" capture="environment" hidden>📷 Take photo</label>
      <label class="btn ghost"><input type="file" id="scanFile" accept="image/*,application/pdf" multiple hidden>📄 Choose photo / PDF</label>
    </div>
    <p class="fine">Several photos of one long invoice? Choose them together.</p>
    <div id="scanStatus" class="fine"></div>`, (body) => {
    const go = async (files) => {
      if (!files?.length) return;
      const st = X.$("#scanStatus", body);
      st.innerHTML = `<span class="spinner"></span> Reading ${files.length > 1 ? files.length + " pages" : "the invoice"}… (about 15 seconds)`;
      X.$$("label.btn", body).forEach((b) => b.classList.add("disabled"));
      try {
        const results = await scanFiles(files, X.$("#scanSup", body).value || null);
        const p = results.find((r) => r.type === "purchase"), s = results.find((r) => r.type === "sale"), u = results.find((r) => r.type === "unknown-supplier");
        if (p) { X.closeSheet(); X.toast(`Read ${p.lines} lines. Check them, then confirm.`); setTimeout(() => reviewPurchase(p.id), 400); }
        else if (s) { X.closeSheet(); X.toast(`That's a Fungus Ranch invoice: filed as sale #${s.id.replace(/^(inv|qb)-/, "")}`, 5000); }
        else if (u) st.innerHTML = `Read an invoice from <b>${esc(u.seller || "an unknown seller")}</b>, but that's not on your Suppliers list. Pick the supplier above (or add it on the Suppliers tab) and scan again.`;
        else st.textContent = "That didn't look like an invoice. Try a clearer, flatter photo with the whole page in frame.";
      } catch (e) { st.textContent = e.message; }
      finally { X.$$("label.btn", body).forEach((b) => b.classList.remove("disabled")); }
    };
    X.$("#scanCam", body).onchange = (e) => go(e.target.files);
    X.$("#scanFile", body).onchange = (e) => go(e.target.files);
  });
}

// ---------- list ----------
export function renderPurchases(view) {
  const { esc, money, get } = X;
  const purchases = get("purchases").slice().sort((a, b) => (b.date || "").localeCompare(a.date || "") || (b.importedAt || "").localeCompare(a.importedAt || ""));
  const open = purchases.filter((p) => p.status !== "logged");
  const done = purchases.filter((p) => p.status === "logged");
  const inbox = get("inbox").filter((m) => ["review", "error"].includes(m.status));
  const lines = get("purchaseLines");
  const row = (p) => {
    const ls = lines.filter((l) => l.purchaseId === p.id), un = ls.filter((l) => !l.productId && !l.notProduct).length;
    return `<div class="row" data-pid="${esc(p.id)}"><div class="grow"><div class="t">${esc(p.supplierName || "Supplier?")} · #${esc(p.invoiceNumber || "—")}</div>
      <div class="s">${fmtDate(p.date)} · ${ls.length} lines${un ? ` · <span class="pill warn">${un} to match</span>` : ""} · ${p.source === "inbox" ? "from email" : "scanned"}</div></div>
      <div class="r"><b>${money(p.total)}</b><div><span class="pill ${p.status === "logged" ? "ok" : "warn"}">${p.status}</span></div></div></div>`;
  };
  view.innerHTML = `
    <div class="toolbar"><button class="btn" id="scanBtn">📷 Scan invoice</button><span class="count">or forward supplier invoices to orders@fungusranch.com</span></div>
    ${inbox.length ? `<div class="section-title">Inbox needs a look · ${inbox.length}</div><div class="list">${inbox.map((m) => `<div class="row" style="cursor:default"><div class="grow">
      <div class="t">${esc(m.subject || "(no subject)")}</div><div class="s">${esc(m.fromEmail || "")} · ${esc(m.note || m.error || "")}</div></div>
      <div class="r">${m.gmailThreadId && m.gmailThreadId !== "test" ? `<a class="btn small ghost" target="_blank" href="https://mail.google.com/mail/u/?authuser=${esc(m.mailbox || "fungusranchhq@gmail.com")}#all/${esc(m.gmailThreadId)}">Open</a> ` : ""}<button class="btn small ghost" data-dismiss="${esc(m.id)}">Dismiss</button></div></div>`).join("")}</div>` : ""}
    <div class="section-title">To review · ${open.length}</div>
    <div class="list">${open.map(row).join("") || `<div class="empty">Nothing waiting. Scan an invoice or forward one to the HQ inbox.</div>`}</div>
    <div class="section-title"><label><input type="checkbox" id="showDone" ${UI.showDone ? "checked" : ""}> Logged · ${done.length}</label></div>
    ${UI.showDone ? `<div class="list">${done.slice(0, 60).map(row).join("")}</div>` : ""}`;
  X.$("#scanBtn", view).onclick = scanSheet;
  X.$("#showDone", view).onchange = (e) => { UI.showDone = e.target.checked; X.render(); };
  X.$$(".row[data-pid]", view).forEach((r) => (r.onclick = () => reviewPurchase(r.dataset.pid)));
  X.$$("[data-dismiss]", view).forEach((b) => (b.onclick = () => X.S().save("inbox", b.dataset.dismiss, { status: "dismissed" })));
}

// ---------- review + confirm ----------
const UNITS = ["lb", "oz", "kg", "g", "case", "each", "jar", "bunch", "flat"];
function sellQty(line, p) {
  if (line.quantity == null) return null;
  const u = (line.unit || "").toLowerCase();
  if (u && u === (p.sellUnit || "").toLowerCase()) return line.quantity;
  // Weight on the invoice in a different unit than the product sells in (e.g. 0.12 lb of a truffle sold by the oz): convert.
  const OZ = { oz: 1, ounce: 1, ounces: 1, lb: 16, lbs: 16, pound: 16, pounds: 16, g: 1 / 28.3495, gram: 1 / 28.3495, grams: 1 / 28.3495, kg: 35.274 };
  const su = (p.sellUnit || "").toLowerCase();
  if (OZ[u] && OZ[su]) return line.quantity * OZ[u] / OZ[su];
  return line.quantity * (p.conversionFactor || 1); // invoice quantities are in the product's buy unit
}

export function reviewPurchase(pid) {
  const { esc, money, get } = X;
  const p = get("purchases").find((x) => x.id === pid);
  if (!p) return X.toast("Still loading. Try again in a second.");
  const lines = get("purchaseLines").filter((l) => l.purchaseId === pid).sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
  const products = get("products").slice().sort((a, b) => a.name.localeCompare(b.name));
  const sups = get("suppliers").slice().sort((a, b) => a.name.localeCompare(b.name));
  const logged = p.status === "logged";
  const opt = (sel, notProd) => `<option value="">— pick product —</option><option value="__none" ${notProd ? "selected" : ""}>Not a product (freight, fee, deposit)</option>` +
    products.map((x) => `<option value="${esc(x.id)}" ${x.id === sel ? "selected" : ""}>${esc(x.name)}</option>`).join("");
  X.openSheet(logged ? "Logged purchase" : "Check this invoice", `
    <form id="pr">
      <div class="grid2">
        <div class="field"><label>Supplier</label><select name="supplierId">${sups.map((s) => `<option value="${esc(s.id)}" ${s.id === p.supplierId ? "selected" : ""}>${esc(s.name)}</option>`).join("")}</select></div>
        <div class="field"><label>Invoice #</label><input name="invoiceNumber" type="text" value="${esc(p.invoiceNumber || "")}"></div>
        <div class="field"><label>Date</label><input name="date" type="date" value="${esc(p.date || "")}"></div>
        <div class="field"><label>Invoice total</label><input name="total" type="number" step="0.01" inputmode="decimal" value="${p.total ?? ""}"></div>
      </div>
      <div class="pr-lines">${lines.map((l) => `
        <div class="pr-line" data-lid="${esc(l.id)}">
          <div class="pr-read">On invoice: <b>${esc(l.itemName)}</b>${l.description ? ` · ${esc(l.description)}` : ""}</div>
          <select class="pr-prod">${opt(l.productId, l.notProduct)}</select>
          <div class="pr-nums">
            <label>Qty<input class="pr-q" type="number" step="any" inputmode="decimal" value="${l.quantity ?? ""}"></label>
            <label>Unit<select class="pr-u">${["", ...UNITS].map((u) => `<option ${u === (l.unit || "") ? "selected" : ""}>${u}</option>`).join("")}</select></label>
            <label>Unit cost<input class="pr-c" type="number" step="0.0001" inputmode="decimal" value="${l.unitCost ?? ""}"></label>
            <label>Line total<input class="pr-t" type="number" step="0.01" inputmode="decimal" value="${l.lineTotal ?? ""}"></label>
          </div>
          <div class="fine pr-hint"></div>
        </div>`).join("")}</div>
      <div id="prSum" class="callout fine"></div>
      ${p.gmailThreadId ? `<p class="fine"><a target="_blank" href="https://mail.google.com/mail/u/?authuser=${esc(p.mailbox || "fungusranchhq@gmail.com")}#all/${esc(p.gmailThreadId)}">Open the original email</a></p>` : ""}
      <div class="actions">
        <button type="button" class="btn danger small" id="prDel">Delete</button>
        <div class="right"><button type="button" class="btn ghost" id="prSave">Save for later</button><button class="btn" id="prOk">${logged ? "Update" : "Confirm & add to inventory"}</button></div>
      </div>
    </form>`, (body) => {
    const f = X.$("#pr", body);
    const read = () => X.$$(".pr-line", body).map((el) => {
      const pidSel = X.$(".pr-prod", el).value;
      const num = (c) => { const v = X.$(c, el).value; return v === "" ? null : Number(v); };
      return { id: el.dataset.lid, el, productId: pidSel && pidSel !== "__none" ? pidSel : null, notProduct: pidSel === "__none",
               quantity: num(".pr-q"), unit: X.$(".pr-u", el).value, unitCost: num(".pr-c"), lineTotal: num(".pr-t") };
    });
    const upd = () => {
      let sum = 0, missing = 0;
      for (const l of read()) {
        const prod = products.find((x) => x.id === l.productId);
        const total = l.lineTotal ?? (l.quantity != null && l.unitCost != null ? l.quantity * l.unitCost : null);
        sum += total || 0;
        if (!l.productId && !l.notProduct) missing++;
        const hint = X.$(".pr-hint", l.el);
        if (prod && total != null) {
          const sq = sellQty(l, prod);
          hint.innerHTML = sq ? `→ ${+sq.toFixed(3)} ${esc(prod.sellUnit)} into inventory at <b>${money(total / sq)}</b>/${esc(prod.sellUnit)}${prod.currentCost != null ? ` (was ${money(prod.currentCost)})` : ""}` : "";
        } else hint.textContent = "";
      }
      const tot = f.total.value === "" ? null : Number(f.total.value);
      X.$("#prSum", body).innerHTML = `Lines add up to <b>${money(sum)}</b>${tot != null ? ` · invoice says ${money(tot)}${Math.abs(sum - tot) > 0.05 ? ` <span class="pill warn">off by ${money(Math.abs(sum - tot))}</span>` : ' <span class="pill ok">matches</span>'}` : ""}${missing ? ` · ${missing} line${missing > 1 ? "s" : ""} still need a product` : ""}`;
    };
    body.addEventListener("input", upd); body.addEventListener("change", upd); upd();

    const saveDraft = async () => {
      const ls = read();
      await X.S().save("purchases", pid, { supplierId: f.supplierId.value, supplierName: sups.find((s) => s.id === f.supplierId.value)?.name || "",
        invoiceNumber: f.invoiceNumber.value.trim(), date: f.date.value || null, total: f.total.value === "" ? null : Number(f.total.value) });
      await X.S().saveMany("purchaseLines", ls.map((l) => ({ id: l.id, data: { productId: l.productId, notProduct: l.notProduct, quantity: l.quantity, unit: l.unit, unitCost: l.unitCost, lineTotal: l.lineTotal } })));
      return ls;
    };
    X.$("#prSave", body).onclick = () => X.guarded(X.$("#prSave", body), async () => { await saveDraft(); X.closeSheet(); X.toast("Saved"); });
    X.$("#prDel", body).onclick = async () => {
      if (!(await X.ask(`Delete this invoice${logged ? " and the inventory it added" : ""}?`))) return;
      for (const l of lines) { await X.S().remove("purchaseLines", l.id); if (logged) await X.S().remove("lots", `lot-${l.id}`); }
      await X.S().remove("purchases", pid); X.closeSheet(); X.toast("Deleted");
    };
    f.onsubmit = (e) => { e.preventDefault(); X.guarded(X.$("#prOk", body), async () => {
      const ls = await saveDraft();
      const todo = ls.filter((l) => !l.productId && !l.notProduct);
      if (todo.length && !(await X.ask(`${todo.length} line${todo.length > 1 ? "s don't" : " doesn't"} have a product yet and won't go into inventory. Confirm anyway?`))) return;
      const supplierId = f.supplierId.value, date = f.date.value || new Date().toISOString().slice(0, 10);
      const lotRows = [], costUpdates = new Map();
      for (const l of ls) {
        const prod = products.find((x) => x.id === l.productId); if (!prod) continue;
        const total = l.lineTotal ?? (l.quantity != null && l.unitCost != null ? l.quantity * l.unitCost : null);
        const sq = sellQty(l, prod);
        if (!sq || total == null) continue;
        const cps = total / sq;
        lotRows.push({ id: `lot-${l.id}`, data: { productId: prod.id, purchaseId: pid, purchaseLineId: l.id, supplierId, receivedDate: date,
          quantityIn: +sq.toFixed(4), quantityLeft: +sq.toFixed(4), unit: prod.sellUnit, costPerSellUnit: +cps.toFixed(4) } });
        // newest invoice sets the product's cost (the dashboard's COGS updates live)
        const prev = costUpdates.get(prod.id);
        if (!prev || date >= prev.date) costUpdates.set(prod.id, { date, cps, buyCost: (l.unit || "").toLowerCase() === (prod.sellUnit || "").toLowerCase() || (l.unit && sq !== l.quantity * (prod.conversionFactor || 1)) ? cps * (prod.conversionFactor || 1) : l.unitCost });
        // remember the supplier's wording so next time it matches automatically
        const item = lines.find((x) => x.id === l.id)?.itemName;
        if (item) await X.addAlias(item, "supplier", prod.id, true);
      }
      if (lotRows.length) await X.S().saveMany("lots", lotRows);
      for (const [prodId, c] of costUpdates) {
        const prod = products.find((x) => x.id === prodId);
        await X.recordChange(prodId, prod.name, "cost", c.cps, c.date, "invoice", { buyCost: c.buyCost != null ? +Number(c.buyCost).toFixed(4) : null, purchaseId: pid, supplierId });
        await X.syncCurrent(prodId);
      }
      await X.S().save("purchases", pid, { status: "logged", confirmedAt: new Date().toISOString(), confirmedBy: X.me()?.email || null });
      X.closeSheet(); X.toast(`Logged: ${lotRows.length} lot${lotRows.length === 1 ? "" : "s"} added, ${costUpdates.size} cost${costUpdates.size === 1 ? "" : "s"} updated`, 5000);
    }); };
  });
}
