// Data layer. One interface, two backends:
//  - Firebase (real): Firestore + Storage + Google sign-in
//  - Demo (?demo=1 or no config yet): in-memory + localStorage, for previewing the UI offline
import { firebaseConfig, BUSINESS_ID, FIREBASE_VERSION, DATABASE_ID, STORAGE_ENABLED, isConfigured } from "./firebase-config.js";

export const BID = BUSINESS_ID;
export const COLLS = ["products", "productAliases", "suppliers", "clients", "optInRequests"];

const listeners = {}; // coll -> Set(cb)
const cache = {};     // coll -> array
const pending = {}, fromCache = {};
export const syncState = () => ({ pending: Object.values(pending).some(Boolean), fromCache: Object.values(fromCache).some(Boolean) });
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
  // Save the sign-in in IndexedDB, with localStorage as a backup (iPhone home-screen apps sometimes lose IndexedDB).
  let auth;
  try {
    auth = A.initializeAuth(app, { persistence: [A.indexedDBLocalPersistence, A.browserLocalPersistence], popupRedirectResolver: A.browserPopupRedirectResolver });
  } catch (e) { console.warn("auth init", e); auth = A.getAuth(app); }
  // Offline: keep a copy of the data on the device (IndexedDB) so lists open with no signal,
  // and queue edits until the phone is back online.
  let db;
  try {
    db = F.initializeFirestore(app, { localCache: F.persistentLocalCache({ tabManager: F.persistentMultipleTabManager() }) }, DATABASE_ID);
  } catch (e) {
    console.warn("offline cache unavailable", e);
    db = F.getFirestore(app, DATABASE_ID);
  }
  const KEEP = "frhq-keep-signed-in", STAFF = "frhq-staff-cache";
  const keep = () => { try { return localStorage.getItem(KEEP) !== "0"; } catch { return true; } };
  const applyPersistence = () => A.setPersistence(auth, keep() ? A.indexedDBLocalPersistence : A.browserSessionPersistence).catch(() => A.setPersistence(auth, A.browserLocalPersistence));
  // Don't block the UI on the server: offline writes resolve locally and sync later.
  const settle = (p) => Promise.race([p, new Promise((r) => setTimeout(r, 4000))]);
  const friendly = (e) => new Error({
    "auth/operation-not-allowed": "That sign-in method isn't turned on yet.",
    "auth/unauthorized-domain": "This web address isn't allowed to sign in yet.",
    "auth/popup-closed-by-user": "Sign-in window was closed.",
    "auth/popup-blocked": "This browser blocked the Google window. Use email sign-in below.",
    "auth/operation-not-supported-in-this-environment": "Google sign-in doesn't work in this app view. Use email sign-in below.",
    "auth/cancelled-popup-request": "Sign-in was interrupted. Try again.",
    "auth/network-request-failed": "No connection. Signing in needs signal the first time.",
    "auth/invalid-credential": "Email or password is wrong.",
    "auth/wrong-password": "Email or password is wrong.",
    "auth/user-not-found": "No login for that email yet. Tap \"First time? Create a password\".",
    "auth/email-already-in-use": "That email already has a login. Sign in, or tap \"Forgot password\".",
    "auth/weak-password": "Use at least 8 characters.",
    "auth/invalid-email": "That email doesn't look right.",
    "auth/too-many-requests": "Too many tries. Wait a minute and try again.",
  }[e.code] || e.message);
  const storage = STORAGE_ENABLED ? S.getStorage(app) : null;
  let me = null;
  const unsubs = [];

  return {
    demo: false,
    onAuth(cb) {
      A.onAuthStateChanged(auth, async (user) => {
        if (!user) { me = null; return cb(null, null); }
        const email = (user.email || "").toLowerCase();
        if (!user.emailVerified) { me = { email, unverified: true }; return cb(me, null); }
        let cached = null;
        try { cached = JSON.parse(localStorage.getItem(STAFF) || "null"); } catch {}
        // Known staff on this device: open the app right away (works with no signal), then re-check quietly.
        if (cached?.email === email && cached.staff) { me = { email, name: user.displayName || email, staff: cached.staff }; cb(me, cached.staff); }
        try {
          const snap = await Promise.race([F.getDoc(F.doc(db, "staff", email)), new Promise((_, rej) => setTimeout(() => rej(new Error("slow")), 8000))]);
          const staff = snap.exists() ? snap.data() : null;
          try { localStorage.setItem(STAFF, JSON.stringify({ email, staff })); } catch {}
          const changed = !cached?.staff !== !staff || cached?.email !== email;
          me = { email, name: user.displayName || email, staff };
          if (changed || !cached?.staff) cb(me, staff);
        } catch (e) {
          console.warn("staff check (using saved copy):", e.message);
          if (!(cached?.email === email && cached.staff)) { me = { email, name: user.displayName || email, staff: null }; cb(me, null, "offline"); }
        }
      });
    },
    idToken() { return auth.currentUser ? auth.currentUser.getIdToken() : Promise.resolve(null); },
    keepSignedIn(v) { if (v === undefined) return keep(); try { localStorage.setItem(KEEP, v ? "1" : "0"); } catch {} },
    async signIn() {
      // Pop-up only. Redirect sign-in loops on iPhones because the auth page is on a different domain.
      const provider = new A.GoogleAuthProvider();
      provider.setCustomParameters({ prompt: "select_account" });
      const p = A.signInWithPopup(auth, provider); // must start synchronously inside the tap
      applyPersistence().catch(() => {});
      try { return await p; } catch (e) { throw friendly(e); }
    },
    async signInEmail(email, password) {
      try { localStorage.setItem("frhq-last-email", email.trim()); } catch {}
      try { await applyPersistence(); return await A.signInWithEmailAndPassword(auth, email.trim(), password); } catch (e) { throw friendly(e); }
    },
    async createLogin(email, password) {
      try {
        await applyPersistence();
        const cred = await A.createUserWithEmailAndPassword(auth, email.trim(), password);
        await A.sendEmailVerification(cred.user, { url: location.href.split("#")[0] });
        return cred;
      } catch (e) { throw friendly(e); }
    },
    async resetPassword(email) {
      try { await A.sendPasswordResetEmail(auth, email.trim(), { url: location.href.split("#")[0] }); } catch (e) { throw friendly(e); }
    },
    async resendVerification() { if (auth.currentUser) await A.sendEmailVerification(auth.currentUser, { url: location.href.split("#")[0] }); },
    async reloadUser() { if (auth.currentUser) { await A.reload(auth.currentUser); await auth.currentUser.getIdToken(true); location.reload(); } },
    signOut() { unsubs.splice(0).forEach((u) => u()); try { localStorage.removeItem(STAFF); } catch {} return A.signOut(auth); },
    watch(coll, extra = []) {
      const q = F.query(F.collection(db, coll), F.where("businessId", "==", BID), ...extra.map(([f, op, val]) => F.where(f, op, val)));
      unsubs.push(F.onSnapshot(q, { includeMetadataChanges: true }, (snap) => {
        pending[coll] = snap.metadata.hasPendingWrites; fromCache[coll] = snap.metadata.fromCache;
        cache[coll] = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
        emit(coll);
      }, (err) => console.error(coll, err)));
    },
    async save(coll, id, data) {
      const ref = id ? F.doc(db, coll, id) : F.doc(F.collection(db, coll));
      const isPublic = ["guides", "publicPickLists"].includes(coll); // readable without login: no staff emails
      const payload = { ...data, businessId: BID, updatedAt: F.serverTimestamp(), ...(isPublic ? {} : { updatedBy: me?.email || null }) };
      if (!id) payload.createdAt = F.serverTimestamp();
      await settle(F.setDoc(ref, payload, { merge: true }));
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
        await settle(batch.commit());
      }
      F.addDoc(F.collection(db, "auditLog"), { businessId: BID, coll, action: "bulk-import", count: rows.length, by: me?.email || null, at: F.serverTimestamp() }).catch(() => {});
      return ids;
    },
    async remove(coll, id) {
      await settle(F.deleteDoc(F.doc(db, coll, id)));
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
