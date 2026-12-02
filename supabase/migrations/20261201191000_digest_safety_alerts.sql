-- Two alerts the monitor did not have: a digest worker that died mid-run, and a paid attempt
-- that is holding an account's digests.
--
-- Worker deaths. A worker stopped by the platform (HTTP 546, CPU, memory or wall clock)
-- cannot report itself, and two of the six CPU stops on 2026-11-26..29 had no matching 546 in
-- the edge logs. What it always leaves is its claim. So a death is recorded when a
-- later run replaces a claim that was never finished or released, or when a claim is older
-- than any worker can live (10 minutes, as in ops/spending_health.sql). This proves a run
-- stopped, not why: look for "CPU Time exceeded" in the digest-run function logs. A worker
-- stopped while it held no claim (an idle check) leaves nothing here.
--
-- Held accounts. One alert per scheduler attempt that holds an account: 'reserved' or
-- 'ambiguous' for more than 15 minutes, or reconciled for more than 15 minutes and not
-- recovered (the scheduler_hold_reason rule). Each attempt gets its own alert. A shared
-- pass/fail incident would stay failed on one old hold and hide every later one.
--
-- Volume. Worker deaths: at most one email per UTC day. Held accounts: at most one email per
-- attempt, ever, and at most 5 in 24 hours (the rest wait, then go). Both queue in
-- beta_alert_outbox, whose unique key makes them once-only. No recovery emails.
--
-- Trust. Nothing here reads public.events, which readers can write. The log is written by a
-- trigger on digest_schedules; a failure there never blocks a claim.
--
-- Nothing here changes a claim, reservation, hold, schedule or delivery. beta_monitor_tick
-- keeps its body and gains one line.
--
-- Release order: deploy beta-monitor FIRST. The older function cannot format these alerts,
-- and an alert it claims is spent. On release, each account already held is alerted once.
-- Rollback: re-run beta_monitor_tick from 20261105103716_pubmed_outage_resilience.sql, then
--   drop trigger if exists digest_schedules_interrupted on public.digest_schedules;
--   drop function if exists private.digest_record_interruption();
--   drop function if exists private.digest_safety_alerts();
--   drop table if exists private.digest_interruptions;
begin;

create table private.digest_interruptions (
  user_id uuid not null references auth.users(id) on delete cascade,
  claimed_at timestamptz not null, -- the dead run's last sign of life (writes renew a claim)
  detected_at timestamptz not null default now(),
  primary key (user_id, claimed_at)
);
alter table private.digest_interruptions enable row level security;
revoke all on private.digest_interruptions from public, anon, authenticated;
grant all on private.digest_interruptions to service_role;

-- A finished or released run clears its token first, so one token replacing another is
-- only ever digest_claim taking over a stale claim.
create function private.digest_record_interruption()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  begin
    insert into private.digest_interruptions(user_id, claimed_at)
    values (old.user_id, old.claimed_at) on conflict do nothing;
  exception when others then
    raise warning 'digest interruption not recorded: %', sqlstate;
  end;
  return null;
end $$;
revoke all on function private.digest_record_interruption() from public, anon, authenticated;
create trigger digest_schedules_interrupted
  after update on public.digest_schedules for each row
  when (old.claim_token is not null and new.claim_token is not null and old.claim_token <> new.claim_token)
  execute function private.digest_record_interruption();

create function private.digest_safety_alerts()
returns void language plpgsql security definer set search_path = '' as $$
begin
  -- A dead claim nobody has taken over (a held or switched-off account, for example).
  insert into private.digest_interruptions(user_id, claimed_at)
  select user_id, claimed_at from public.digest_schedules
   where claim_token is not null and claimed_at < now() - interval '10 minutes'
  on conflict do nothing;

  insert into private.beta_alert_outbox(check_name, incident_at, kind)
  select distinct 'worker', date_trunc('day', detected_at, 'UTC'), 'incident'
    from private.digest_interruptions where detected_at > now() - interval '1 day'
  on conflict do nothing;

  -- incident_at is the attempt's own creation time: the key that makes this once per attempt.
  insert into private.beta_alert_outbox(check_name, incident_at, kind)
  select 'hold', r.created_at, 'incident'
    from public.spend_reservations r
   where r.source = 'scheduler'
     and ((r.state in ('reserved', 'ambiguous') and r.created_at < now() - interval '15 minutes')
       or (r.state = 'reconciled' and r.recovered_at is null and r.resolved_at < now() - interval '15 minutes'))
     and not exists (select 1 from private.beta_alert_outbox o
                      where o.check_name = 'hold' and o.kind = 'incident' and o.incident_at = r.created_at)
   order by r.created_at
   limit greatest(0, 5 - (select count(*) from private.beta_alert_outbox o
                           where o.check_name = 'hold' and o.created_at > now() - interval '24 hours'))
  on conflict do nothing;
end $$;
revoke all on function private.digest_safety_alerts() from public, anon, authenticated;
grant execute on function private.digest_safety_alerts() to service_role;

-- The definition from 20261105103716_pubmed_outage_resilience.sql plus the marked line.
create or replace function public.beta_monitor_tick()
returns void language plpgsql security definer set search_path='' as $$
declare overdue boolean; invalid_timezone boolean;
begin
 -- A single due slot beyond two hours is already sustained evidence. No retry
 -- counter is needed; a monitor invocation is not a new digest attempt.
 select exists(select 1 from private.beta_expected_digest_due(now()) where due_at<now()-interval '2 hours') into overdue;
 select exists(select 1 from public.digest_schedules d join public.sponsored_accounts a using(user_id) where d.enabled and a.active and (a.ends_at is null or a.ends_at>now()) and not exists(select 1 from pg_catalog.pg_timezone_names z where z.name=d.timezone)) into invalid_timezone;
 perform public.beta_monitor_record('schedule',not overdue and not invalid_timezone,case when overdue then 'overdue' when invalid_timezone then 'unavailable' else 'ok' end);
 if exists(select 1 from private.pubmed_circuit where failures>0) then
   perform public.beta_monitor_record('digest',false,'unavailable');
 elsif exists(select 1 from private.digest_health h join public.digest_schedules d using(user_id) join public.sponsored_accounts a using(user_id)
   where h.failed and d.enabled and d.paused_at is null and a.active and (a.ends_at is null or a.ends_at>now())) then
   perform public.beta_monitor_record('digest',false,'failed');
 else
   perform public.beta_monitor_record('digest',true,'ok'); -- guarded by real evidence and quiet period
 end if;
 perform private.digest_safety_alerts(); -- worker deaths and held accounts
 perform public.beta_monitor_record('heartbeat',true,'ok');
end $$;
revoke all on function public.beta_monitor_tick() from public, anon, authenticated;
grant execute on function public.beta_monitor_tick() to service_role;

commit;
