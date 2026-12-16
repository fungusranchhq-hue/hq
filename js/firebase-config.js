// Firebase web config for Fungus Ranch HQ.
// These values are public identifiers, not secrets: access is enforced by firestore.rules.
// Secrets (Anthropic, Twilio, Gmail) live in Secret Manager and are only read by Cloud Functions.
//
// TEMPORARY HOME (2026-11-30): while the Fungus Ranch Google Cloud account is under appeal, the app
// runs in a separate named Firestore database ("fungus-ranch") inside the Mycopop project. Mycopop's
// own (default) database is untouched. To move out: copy the fungus-ranch database to the new
// project, then change these values and DATABASE_ID.
export const firebaseConfig = {
  apiKey: "AIzaSyBbE2RNoMd9qWMP36WPsaLarWQhNZz0Suo",
  authDomain: "mycopop-hq.firebaseapp.com",
  projectId: "mycopop-hq",
  storageBucket: "mycopop-hq.firebasestorage.app",
  messagingSenderId: "116010213493",
  appId: "1:116010213493:web:63275156b48dae364ad83c",
};
export const DATABASE_ID = "fungus-ranch";
export const STORAGE_ENABLED = true; // photos: bucket mycopop-hq.firebasestorage.app, folder fungus-ranch/ (see storage.rules)

// Every document carries this. Other distributors get their own id later.
export const BUSINESS_ID = "fungus-ranch";

export const FIREBASE_VERSION = "11.0.2";
export const isConfigured = () => !firebaseConfig.apiKey.startsWith("REPLACE");
