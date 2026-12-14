# Tenant-isolation tests

Run the local suite with:

```powershell
npm test
```

The suite uses Node's built-in test runner and requires no secrets, network
access, Supabase project, or additional packages. It combines executable mock
checks for invitation role/workspace decisions with source-contract checks for
the migration and API boundaries that enforce tenancy.

Coverage includes:

- workspace-member RLS for `bids`, `estimates`, `proposals`, and `documents`;
- removal of every known legacy policy that could bypass workspace RLS;
- invite creation pinned to the authenticated caller's workspace;
- invite acceptance ignoring request-supplied roles and rejecting `owner`;
- private-schema placement and policy usability of security-definer helpers;
- initplan-safe profile policies and explicit service-role-only markers; and
- all 17 foreign-key indexes requested by the Supabase advisor.

The M2 foundation tests additionally cover deterministic trade/unit/item
normalization, exact workspace/unit filtering, source-kind separation,
recency-weighted robust suggestions, explicit insufficient-evidence responses,
the Approved-estimate publication gate, and the service-write-only
`cost_observations` schema contract.

The plan-search job tests cover the navigation-safe AI execution contract:

- one active queued/running job per workspace and bid;
- reuse before rate-limit accounting, including concurrent insert races;
- an atomic queued-to-running claim before paid model work;
- workspace-private job receipts and service-only writes;
- stale-job recovery; and
- client reconnection and polling instead of a second POST after navigation.

The bid-import tests cover the paste/URL drop-in import:

- the SSRF guard that decides which URLs the server will fetch (loopback,
  RFC1918, CGNAT, link-local/cloud-metadata, IPv6 and IPv4-mapped forms), which
  fails closed on anything it cannot parse;
- HTML flattening that strips scripts, styles and nav chrome before the text
  reaches the model, and plan-link collection resolved against the page;
- date coercion for the formats GCs actually write (`3/5/26`,
  `March 5, 2026`), with impossible dates rejected instead of stored;
- normalisation of untrusted model output — `javascript:` links, malformed
  emails and unreadable dates are dropped *and reported* to the estimator;
- duplicate detection against existing bids before a second copy is created;
  and
- the route contract: authenticated, workspace-scoped, rate-limited, and with
  no bid write of its own (creation goes through `POST /api/bids`).

Emit the deterministic M2 evaluation receipt with:

```powershell
npm run eval:m2
```

The checked-in evaluation cases are synthetic. They prove that the loop has a
measurable stop condition (`V = 0`) and detects regressions; they do not claim
production bid accuracy. Replace or supplement them with de-identified,
partner-approved labeled outcomes before making accuracy claims.

These fast tests protect the repository contract and are safe for CI. They do
not connect to or mutate the live Supabase project. A disposable local Supabase
integration test can be added later when the project adopts the Supabase CLI;
it must remain opt-in and must never use production credentials.
