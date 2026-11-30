# Fungus Ranch HQ

Inventory, margin and weekly pick list app for Fungus Ranch LLC (buys and resells truffles, mushrooms, specialty goods to chefs). Full brief: `~/Desktop/Fungus Ranch/App Info/FUNGUS_RANCH_HQ_HANDOFF.md`.

## Accounts

This repo is public (GitHub Pages). Account names, staff emails, tokens and client data never go in it.
Account and deploy details live in `CLAUDE.local.md` (gitignored). Client/product seed data lives in `private/` (gitignored).

## Layout

Static site, no build step, served by GitHub Pages from `main` (root).

- Public pages: `join.html` (SMS/email opt-in form), `privacy.html`, `sms-terms.html`. **Twilio 10DLC registration points at these. Don't change the consent wording, message-frequency line or the "no mobile information will be shared" clause without telling Allen; they must stay consistent with the Twilio campaign.**
- Staff app: `index.html` + `js/app.js` (views), `js/store.js` (Firebase / demo backends), `js/csv.js`, `assets/app.css` on top of `assets/site.css`.
- `js/firebase-config.js`: public web config + `BUSINESS_ID = "fungus-ranch"`. Until it's filled in, the app runs in demo mode (localStorage). `?demo=1` forces demo mode.
- `firestore.rules`, `storage.rules`, `firebase.json`; Cloud Functions go in `functions/` (Phase 2+).
- Bump the build stamp in `index.html` (`build YYYY-MM-DD #N`) every deploy.

## Data rules

- Every doc has `businessId`. Rules only allow staff to touch docs of their own business.
- Staff = `/staff/{lowercased email}` `{businessId, role, name}`; created from the CLI only. Staff sign in with Google, so each staff email must be a Google account (Workspace or a Google account on that address).
- Clients: per-channel consent in `optIn.email` / `optIn.sms` = `{status: opted-in|opted-out|none, at, method, by, text}`. Never send to anyone without `opted-in` on that channel. Imports never set consent.
- `welcome.{email,sms} = "pending"` marks welcome messages for the sender functions (Phase 4/5).
- Aliases: `productAliases.aliasKey` = lowercase, non-alphanumerics collapsed to spaces; one alias maps to one product.
- Units: quantities in the product's sell unit; `conversionFactor` = sell units per buy unit. Truffles priced per oz, mushrooms per lb.
- Brand: black, white and red (`--gold*` CSS variables are the red accent; names kept for history).
- **Texting stays disabled until Allen confirms 10DLC approval.**

## Status

- Phase 0: public pages + rules done; Firebase config and first deploy pending account access.
- Phase 1: products, aliases, suppliers, clients (quick add, web sign-up queue, QuickBooks CSV import) built; tested in demo mode only.
