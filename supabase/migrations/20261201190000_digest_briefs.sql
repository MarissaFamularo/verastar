-- The few saved-digest fields the scheduler's every-minute check needs, without the digest.
--
-- digest-run read every enabled account's whole daily:latest each minute (46 accounts, about
-- 12 MB of JSON on 2026-12-01), due or not, which used the edge worker's 2 s CPU allowance.
-- This returns the fields gateFor and pauseMayResume read (digest-run/handler.js). It only
-- chooses whom to claim; the run is still admitted by a full read after the claim.
--
-- jsonb_to_record decompresses the stored value once for all columns. Selecting the same
-- fields as separate JSON paths (what a PostgREST select does) decompresses it once per
-- path: 703 ms against 56 ms for this form, production data, 2026-12-01 (reading the
-- digests whole: 143 ms).
--
-- Values keep their JSON types. kv is written by readers' own apps, so a value that is not
-- an object reads as an empty record; jsonb_to_record would otherwise raise, and one bad
-- row would fail the read for every account.
--
-- Additive, read-only, service-role only, SECURITY INVOKER. Release order: before digest-run
-- (without it, digest-run logs the failure and reads whole digests, as before).
-- Rollback: drop function if exists public.digest_briefs(uuid[]);
begin;

create function public.digest_briefs(p_user_ids uuid[])
returns table(user_id uuid, run_by jsonb, ran_at jsonb, saved_at jsonb, opened_at jsonb, phase jsonb, has_papers boolean)
language sql stable security invoker set search_path = '' as $$
  select k.user_id, r."runBy", r."ranAt", r."savedAt", r."openedAt", r.server -> 'phase',
         case when jsonb_typeof(r.results) = 'array' then jsonb_array_length(r.results) > 0 else false end
    from public.kv k
   cross join lateral jsonb_to_record(case when jsonb_typeof(k.value) = 'object' then k.value else '{}'::jsonb end)
      as r("runBy" jsonb, "ranAt" jsonb, "savedAt" jsonb, "openedAt" jsonb, server jsonb, results jsonb)
   where k.user_id = any (p_user_ids) and k.collection = 'digests' and k.key = 'daily:latest'
$$;
revoke all on function public.digest_briefs(uuid[]) from public, anon, authenticated;
grant execute on function public.digest_briefs(uuid[]) to service_role;

commit;
