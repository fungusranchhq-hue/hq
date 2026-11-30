// Minimal RFC-4180 CSV parser (quoted fields, escaped quotes, CRLF, BOM).
export function parseCSV(text) {
  text = String(text).replace(/^﻿/, "");
  const rows = []; let row = []; let field = ""; let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); rows.push(row); row = []; field = "";
    } else field += c;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows;
}

// QuickBooks exports often start with report-title rows. The header row is the
// first row (in the first 15) that matches the most expected column patterns.
export function findHeaderRow(rows, patterns) {
  let best = 0, bestScore = -1;
  rows.slice(0, 15).forEach((r, i) => {
    const score = r.filter((c) => patterns.some((re) => re.test(String(c).trim()))).length;
    if (score > bestScore) { best = i; bestScore = score; }
  });
  return best;
}

export function guessColumn(header, re, taken = []) {
  const i = header.findIndex((h, idx) => !taken.includes(idx) && re.test(String(h).trim()));
  return i;
}
