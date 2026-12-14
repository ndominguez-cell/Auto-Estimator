# Roadmap

Goal: self-serve, pay-per-project estimate + proposal with the customer's own branding.

## Done (seed)
- Engine copied from the NGU app; identity renamed (package, Worker, queue); neutral branding defaults.

## 1. Strip NGU-only features
- Gmail bid detection / CRM sync (`app/api/gmail`, `lib/gmail*`, `app/api/auth/google`).
- Texas/San Antonio items: `lib/regional-risk.mjs`, `lib/vacuum/*` (TxDOT), seed data.
- Bid-pipeline UI that assumes GC invitations (win-loss, discovered, contracts) if not needed.
- Re-add the Claude Code takeoff skills only if wanted (not copied).

## 2. Self-serve tenancy
- Signup creates a workspace for the new customer (today signups get none by design).
- Per-workspace branding: name, logo, license, contact, terms, email from-name.

## 3. Pay per project
- Stripe Checkout per project; tiers by plan size (pages / MB). Takeoff gated until paid.
- Price must cover OpenRouter cost per run with margin; refund/re-run policy for failed runs.
- Paid API takeoff only (no subscription-import path).

## 4. Launch
- Own Supabase project + RLS audit, Cloudflare Worker, domain, terms and AI-estimate disclaimer.

## Cleanup owed before first deploy
- `tests/gmail-import.test.mjs` and `lib/vacuum/html.ts` still hold the original owner's contact details inherited from the seed. Both go away with step 1 (Gmail and TxDOT vacuum removal); remove them before this repo is shared.
- Write a fresh deploy/setup guide (the NGU one was not copied).
