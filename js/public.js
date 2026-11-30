// Shared loader for public (no-login) pages.
import { firebaseConfig, FIREBASE_VERSION, DATABASE_ID } from "./firebase-config.js";
export async function publicDb() {
  const base = `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}`;
  const [{ initializeApp }, F] = await Promise.all([import(`${base}/firebase-app.js`), import(`${base}/firebase-firestore.js`)]);
  return { F, db: F.getFirestore(initializeApp(firebaseConfig), DATABASE_ID) };
}
export const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
export const money = (n) => (n == null ? "Ask" : "$" + Number(n).toFixed(2));
export const fmt = (s) => new Date(s + "T12:00:00").toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
export const ORDER_SMS = "+12398101839";
