# Deploying Auto Estimator

Placeholder setup guide. This product has its OWN Supabase project, Cloudflare
Worker and keys; nothing is shared with any other deployment.

## 1. Supabase
Create a new project. Apply `supabase/migrations/` in filename order (Supabase
CLI: `supabase link --project-ref <ref>` then `supabase db push`). Run the RLS
audit in `supabase/verification/` afterwards; a passing result is zero rows.

## 2. Secrets (Cloudflare Worker settings and `.env.local`)
See `.env.local.example` for the full list. Set secrets with wrangler:

```
wrangler secret put SUPABASE_SERVICE_ROLE_KEY
wrangler secret put OPENROUTER_API_KEY
wrangler secret put CRON_SECRET
```

Optional text-role providers:

```
wrangler secret put GEMINI_API_KEY   # Google AI Studio key, model ids stored as gemini:<id>
wrangler secret put NOUS_API_KEY     # Nous Portal key, model ids stored as nous:<id>
```

`NEXT_PUBLIC_*` values are baked at build time; redeploy without build cache
after changing them.

## 3. Deploy
Build `npx opennextjs-cloudflare build`, deploy `npx opennextjs-cloudflare deploy`.

TODO: Stripe keys and webhook, custom domain, terms of service (see `docs/ROADMAP.md`).
