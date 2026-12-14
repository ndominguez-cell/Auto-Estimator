# Auto Estimator

Pay-per-project construction estimating product. A contractor signs in, uploads
plans for ONE project, pays a one-time fee (scaled to project size), and gets an
AI takeoff/estimate plus a proposal carrying THEIR company's information.

Seeded from the NGU Bid Platform engine (a separate private product — never
copy its data, keys, or Supabase project here). This repo has its own Supabase
project, Worker, and keys.

## Status: seed only
Working engine, neutral branding, NO payments, NO self-serve signup yet.
See `docs/ROADMAP.md`. Stack and conventions below are inherited and still apply.

## Stack
Next.js app router + Supabase (auth, Postgres with workspace-scoped RLS,
`documents` bucket) + Cloudflare Workers via OpenNext. AI via OpenRouter
(`lib/ai/openrouter.ts`); the model per role is a workspace setting
(`lib/ai-models.ts`). Estimate math lives only in `lib/estimate-math.ts`.

## Branding
All customer-facing company strings come from `lib/branding.ts` (env-driven,
neutral defaults). Goal: per-customer branding stored per workspace, not env.

## Conventions
- API routes using the service-role client MUST call `requireUser()` and scope
  every query by `auth.workspaceId`.
- Colors: CSS custom properties, never hex/Tailwind color classes.
- Verify with `npx tsc --noEmit` and `node --test tests/*.test.mjs`.
- Never skip or weaken a test to get green.

## Env vars
See `.env.local.example`. Never commit secrets.
