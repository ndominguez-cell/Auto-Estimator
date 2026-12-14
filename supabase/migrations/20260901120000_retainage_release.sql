-- Partial retainage release on pay applications (Sep 2026)
--
-- A GC often releases part of the retainage before final completion — a phase
-- closes out, or the owner drops the rate — and the final application releases
-- whatever is left. Until now column I could only ever be `pct x G`, so a
-- release had to be faked by editing the retainage rate, which silently
-- rewrites the retainage on every earlier line too.
--
-- The release is stored PER APPLICATION, not as a running balance, for the same
-- reason column E is: releases from earlier applications are carried forward by
-- the same rule that builds column D (see lib/sov-math.ts). Entering a release
-- once is therefore permanent — it cannot be forgotten on a later application
-- and silently re-held.

alter table public.pay_app_lines
  add column if not exists retainage_released numeric(14,2) not null default 0;

comment on column public.pay_app_lines.retainage_released is
  'Retainage released to the subcontractor on THIS application, for this line. '
  'Incremental like column E — releases to date are derived by summing this '
  'application and every earlier one, never stored as a balance.';
