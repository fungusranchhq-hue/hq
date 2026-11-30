// Firebase web config for the Fungus Ranch HQ project.
// These values are public identifiers, not secrets: access is enforced by
// firestore.rules / storage.rules. Secrets (Anthropic, Twilio, Gmail) live in
// Firebase Secret Manager and are only read by Cloud Functions.
//
// TODO(setup): replace with the real values from
// Firebase console → Project settings → Your apps → Web app.
export const firebaseConfig = {
  apiKey: "REPLACE_ME",
  authDomain: "REPLACE_ME.firebaseapp.com",
  projectId: "REPLACE_ME",
  storageBucket: "REPLACE_ME.firebasestorage.app",
  messagingSenderId: "REPLACE_ME",
  appId: "REPLACE_ME",
};

// Every document carries this. Other distributors get their own id later.
export const BUSINESS_ID = "fungus-ranch";

export const FIREBASE_VERSION = "11.0.2";
export const isConfigured = () => !firebaseConfig.apiKey.startsWith("REPLACE");
