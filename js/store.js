// Data layer. One interface, two backends:
//  - Firebase (real): Firestore + Storage + Google sign-in
//  - Demo (?demo=1 or no config yet): in-memory + localStorage, for previewing the UI offline
import { firebaseConfig, BUSINESS_ID, FIREBASE_VERSION, DATABASE_ID, STORAGE_ENABLED, isConfigured } from "./firebase-config.js";

export const BID = BUSINESS_ID;
export const COLLS = ["products", "productAliases", "suppliers", "clients", "optInRequests"];

const listeners = {}; // coll -> Set(cb)
const cache = {};     // coll -> array
function emit(coll) { (listeners[coll] || new Set()).forEach((cb) => cb(cache[coll] || [])); }

export function randomToken(n = 24) {
  const a = new Uint8Array(n); crypto.getRandomValues(a);
  const abc = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return Array.from(a, (x) => abc[x % abc.length]).join("");
}

// ---------------- Firebase backend ----------------
async function firebaseBackend() {
  const v = FIREBASE_VERSION, base = `https://www.gstatic.com/firebasejs/${v}`;
  const [{ initializeApp }, A, F, S] = await Promise.all([
    import(`${base}/firebase-app.js`), import(`${base}/firebase-auth.js`),
    import(`${base}/firebase-firestore.js`), import(`${base}/firebase-storage.js`),
  ]);
  const app = initializeApp(firebaseConfig);
  const auth = A.getAuth(app);
  const db = F.getFirestore(app, DATABASE_ID);
  const storage = STORAGE_ENABLED ? S.getStorage(app) : null;
  let me = null;
  const unsubs = [];
  A.getRedirectResult(auth).catch((e) => console.warn("redirect sign-in:", e.code));

  return {
    demo: false,
    onAuth(cb) {
      A.onAuthStateChanged(auth, async (user) => {
        if (!user) { me = null; return cb(null, null); }
        const email = (user.email || "").toLowerCase();
        let staff = null;
        try {
          const snap = await F.getDoc(F.doc(db, "staff", email));
          staff = snap.exists() ? snap.data() : null;
        } catch (e) { console.warn(e); }
        me = { email, name: user.displayName || email, staff };
        cb(me, staff);
      });
    },
    async signIn() {
      const provider = new A.GoogleAuthProvider();
      provider.setCustomParameters({ prompt: "select_account" });
      try { return await A.signInWithPopup(auth, provider); }
      catch (e) {
        // Phones and embedded browsers often block pop-ups: fall back to a full-page redirect.
        if (["auth/popup-blocked", "auth/operation-not-supported-in-this-environment", "auth/cancelled-popup-request"].includes(e.code)) {
          return A.signInWithRedirect(auth, provider);
        }
        const friendly = {
          "auth/operation-not-allowed": "Google sign-in isn't turned on in Firebase yet.",
          "auth/unauthorized-domain": "This web address isn't allowed to sign in yet.",
          "auth/popup-closed-by-user": "Sign-in window was closed.",
          "auth/network-request-failed": "No connection. Try again.",
        }[e.code];
        throw new Error(friendly || e.message);
      }
    },
    signOut() { unsubs.splice(0).forEach((u) => u()); return A.signOut(auth); },
    watch(coll, extra = []) {
      const q = F.query(F.collection(db, coll), F.where("businessId", "==", BID), ...extra.map(([f, op, val]) => F.where(f, op, val)));
      unsubs.push(F.onSnapshot(q, (snap) => {
        cache[coll] = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
        emit(coll);
      }, (err) => console.error(coll, err)));
    },
    async save(coll, id, data) {
      const ref = id ? F.doc(db, coll, id) : F.doc(F.collection(db, coll));
      const payload = { ...data, businessId: BID, updatedAt: F.serverTimestamp(), updatedBy: me?.email || null };
      if (!id) payload.createdAt = F.serverTimestamp();
      await F.setDoc(ref, payload, { merge: true });
      F.addDoc(F.collection(db, "auditLog"), {
        businessId: BID, coll, docId: ref.id, action: id ? "update" : "create",
        by: me?.email || null, at: F.serverTimestamp(), fields: Object.keys(data),
      }).catch(() => {});
      return ref.id;
    },
    async saveMany(coll, rows) {
      // rows: [{id?, data}] — chunked batches of 400
      const ids = [];
      for (let i = 0; i < rows.length; i += 400) {
        const batch = F.writeBatch(db);
        for (const r of rows.slice(i, i + 400)) {
          const ref = r.id ? F.doc(db, coll, r.id) : F.doc(F.collection(db, coll));
          batch.set(ref, { ...r.data, businessId: BID, createdAt: F.serverTimestamp(), updatedAt: F.serverTimestamp(), updatedBy: me?.email || null }, { merge: true });
          ids.push(ref.id);
        }
        await batch.commit();
      }
      F.addDoc(F.collection(db, "auditLog"), { businessId: BID, coll, action: "bulk-import", count: rows.length, by: me?.email || null, at: F.serverTimestamp() }).catch(() => {});
      return ids;
    },
    async remove(coll, id) {
      await F.deleteDoc(F.doc(db, coll, id));
      F.addDoc(F.collection(db, "auditLog"), { businessId: BID, coll, docId: id, action: "delete", by: me?.email || null, at: F.serverTimestamp() }).catch(() => {});
    },
    async upload(path, file) {
      if (!storage) throw new Error("Photo uploads are turned on after the move to the Fungus Ranch Firebase project. The product was saved without the photo.");
      const r = S.ref(storage, `${BID}/${path}`);
      await S.uploadBytes(r, file, { contentType: file.type, cacheControl: "public,max-age=31536000" });
      return { url: await S.getDownloadURL(r), path: r.fullPath };
    },
    now() { return new Date().toISOString(); },
  };
}

// ---------------- Demo backend ----------------
function demoBackend() {
  const KEY = "frhq-demo-v1";
  let data = {};
  try { data = JSON.parse(localStorage.getItem(KEY) || "{}"); } catch {}
  const persist = () => { try { localStorage.setItem(KEY, JSON.stringify(data)); } catch {} };
  const me = { email: "demo@fungusranch.local", name: "Demo", staff: { businessId: BID, role: "owner", name: "Demo" } };
  const refresh = (coll) => { cache[coll] = Object.entries(data[coll] || {}).map(([id, d]) => ({ id, ...d })); emit(coll); };
  return {
    demo: true,
    onAuth(cb) { setTimeout(() => cb(me, me.staff), 0); },
    signIn() {}, signOut() { location.reload(); },
    watch(coll) { refresh(coll); },
    async save(coll, id, d) {
      id = id || randomToken(20);
      data[coll] = data[coll] || {};
      data[coll][id] = { ...(data[coll][id] || {}), ...d, businessId: BID, updatedAt: new Date().toISOString() };
      persist(); refresh(coll); return id;
    },
    async saveMany(coll, rows) { const ids = []; for (const r of rows) ids.push(await this.save(coll, r.id, r.data)); return ids; },
    async remove(coll, id) { delete (data[coll] || {})[id]; persist(); refresh(coll); },
    async upload(path, file) {
      const url = await new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.readAsDataURL(file); });
      return { url, path };
    },
    now() { return new Date().toISOString(); },
  };
}

export async function connect() {
  const wantDemo = new URLSearchParams(location.search).has("demo");
  if (wantDemo || !isConfigured()) return { ...demoBackend(), unconfigured: !isConfigured() };
  return firebaseBackend();
}

export function subscribe(coll, cb) {
  (listeners[coll] = listeners[coll] || new Set()).add(cb);
  if (cache[coll]) cb(cache[coll]);
  return () => listeners[coll].delete(cb);
}
export const get = (coll) => cache[coll] || [];
