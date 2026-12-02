-- digest_briefs, worker-death records and hold alerts. DISPOSABLE local DB only; run by
-- run_beta_admin_tests.sh. One transaction, rolled back.
\set ON_ERROR_STOP on
begin;
create function pg_temp.ok(v boolean, label text) returns void language plpgsql as $$
begin if v is distinct from true then raise exception 'FAIL: %', label; end if; raise notice 'ok: %', label; end $$;
create function pg_temp.alerts(c text) returns bigint language sql as $$
  select count(*) from private.beta_alert_outbox where check_name = c $$;
-- A scheduler reservation in a given state and age.
create function pg_temp.charge(n integer, u uuid, st text, age interval, src text default 'scheduler') returns void language sql as $$
  insert into public.spend_reservations(user_id, request_id, fingerprint, model, purpose, source, reserved_micro, max_input_tokens, max_output_tokens, state, created_at, resolved_at)
  values (u, 'req-safety-' || n, repeat('a', 64), 'claude-sonnet-5-5', 'test', src, 1000, 10, 10, st, now() - age - n * interval '1 millisecond',
          case when st in ('settled', 'reconciled') then now() - age end) $$;

insert into auth.users(id) select ('f0000000-0000-0000-0000-00000000000' || i)::uuid from generate_series(1, 9) i;
insert into public.digest_schedules(user_id, timezone) select ('f0000000-0000-0000-0000-00000000000' || i)::uuid, 'UTC' from generate_series(1, 9) i;
delete from private.beta_alert_outbox;
\set A '''f0000000-0000-0000-0000-000000000001'''
\set B '''f0000000-0000-0000-0000-000000000002'''
\set C '''f0000000-0000-0000-0000-000000000003'''
\set D '''f0000000-0000-0000-0000-000000000004'''
\set E '''f0000000-0000-0000-0000-000000000005'''

-- ------------------------------------------------------------------------- digest_briefs
insert into public.kv(user_id, collection, key, value) values
  (:A, 'digests', 'daily:latest', '{"kind":"daily","runBy":"scheduler","ranAt":"2026-12-01T10:00:00Z","savedAt":1764583200000,"openedAt":null,"server":{"phase":"reading"},"results":[{"paper":{"id":"1"}}],"candidates":[1,2]}'),
  (:A, 'profile', 'me', '{"runBy":"wrong row"}'),
  (:B, 'digests', 'daily:latest', '[1, 2]'),
  (:C, 'digests', 'daily:latest', '"text"'),
  (:D, 'digests', 'daily:latest', '{"runBy":{"x":1},"server":"odd","results":{"0":1}}'),
  (:E, 'digests', 'daily:latest', '{"results":[]}');
create temp table b as select * from public.digest_briefs(array[:A, :B, :C, :D, 'f0000000-0000-0000-0000-000000000006']::uuid[]);
select pg_temp.ok((select count(*) = 4 from b), 'one row per requested saved digest; no row without one; others not returned');
select pg_temp.ok((select run_by = '"scheduler"' and ran_at = '"2026-12-01T10:00:00Z"' and phase = '"reading"' and has_papers from b where user_id = :A), 'the gate fields of a real record');
select pg_temp.ok((select saved_at = '1764583200000' and coalesce(opened_at, 'null') = 'null' from b where user_id = :A), 'JSON types are kept');
select pg_temp.ok((select bool_and(run_by is null and phase is null and not has_papers) from b where user_id in (:B, :C)), 'a non-object value reads as an empty record and does not fail the call');
select pg_temp.ok((select phase is null and not has_papers from b where user_id = :D), 'unexpected nested types are tolerated');
select pg_temp.ok((select not has_papers from public.digest_briefs(array[:E]::uuid[])), 'an empty digest has no papers');
select pg_temp.ok((select count(*) = 0 from public.digest_briefs('{}')), 'no accounts, no rows');
select pg_temp.ok(not has_function_privilege('anon', 'public.digest_briefs(uuid[])', 'execute')
  and not has_function_privilege('authenticated', 'public.digest_briefs(uuid[])', 'execute')
  and has_function_privilege('service_role', 'public.digest_briefs(uuid[])', 'execute'), 'digest_briefs is service-role only');
set local role service_role;
select pg_temp.ok((select count(*) = 1 from public.digest_briefs(array['f0000000-0000-0000-0000-000000000001']::uuid[])), 'the service role can read briefs');
reset role;

-- ------------------------------------------------------------------------- worker deaths
create temp table tok(t uuid);
grant all on tok to service_role;
set local role service_role;
insert into tok select public.digest_claim(:A, 240);
select public.digest_claim_finish(:A, (select t from tok), true, 'done: 1 papers');
select public.digest_claim_release(:A, public.digest_claim(:A, 240));
select public.digest_claim_defer(:A, public.digest_claim(:A, 240), 'deferred: PubMed');
reset role;
select pg_temp.ok((select count(*) = 0 from private.digest_interruptions), 'finish, release and defer are not deaths');
set local role service_role;
truncate tok; insert into tok select public.digest_claim(:A, 240);
select public.digest_claim_renew(:A, (select t from tok));
select pg_temp.ok(public.digest_claim(:A, 240) is null, 'a live claim cannot be taken');
reset role;
select pg_temp.ok((select count(*) = 0 from private.digest_interruptions), 'a renewal or a refused claim is not a death');
update public.digest_schedules set claimed_at = now() - interval '5 minutes' where user_id = :A;
set local role service_role;
select pg_temp.ok(public.digest_claim(:A, 240) is not null, 'a stale claim is taken over by the service role');
reset role;
select pg_temp.ok((select count(*) = 1 and bool_and(user_id = :A and claimed_at = now() - interval '5 minutes') from private.digest_interruptions), 'the takeover records the dead run once');
update public.digest_schedules set claim_token = gen_random_uuid(), claimed_at = now() - interval '9 minutes' where user_id = :B;
select private.digest_safety_alerts();
select pg_temp.ok((select count(*) = 1 from private.digest_interruptions), 'a claim under 10 minutes old is left alone');
update public.digest_schedules set claimed_at = now() - interval '11 minutes' where user_id = :B;
select private.digest_safety_alerts();
select private.digest_safety_alerts();
select pg_temp.ok((select count(*) = 2 from private.digest_interruptions), 'an abandoned claim is recorded once');
set local role service_role;
select public.digest_claim(:B, 240);
reset role;
select pg_temp.ok((select count(*) = 2 from private.digest_interruptions), 'its later takeover is the same death');
select pg_temp.ok(pg_temp.alerts('worker') = 1, 'two deaths on one day, one alert');
insert into private.digest_interruptions(user_id, claimed_at, detected_at) values (:C, now() - interval '3 days', now() - interval '3 days');
select private.digest_safety_alerts();
select pg_temp.ok(pg_temp.alerts('worker') = 1, 'an old death is not alerted late');
-- A broken log must not stop a claim.
alter table private.digest_interruptions add constraint test_refuse check (false) not valid;
update public.digest_schedules set claimed_at = now() - interval '6 minutes' where user_id = :A;
set local role service_role;
select pg_temp.ok(public.digest_claim(:A, 240) is not null, 'the claim succeeds when the log write fails');
reset role;
alter table private.digest_interruptions drop constraint test_refuse;

-- -------------------------------------------------------------------------- held accounts
select pg_temp.charge(1, :A, 'reserved', interval '14 minutes');
select pg_temp.charge(2, :A, 'settled', interval '2 hours');
select pg_temp.charge(3, :A, 'reserved', interval '2 hours', 'proxy');
select private.digest_safety_alerts();
select pg_temp.ok(pg_temp.alerts('hold') = 0, 'a live, settled or browser attempt is not a hold');
select pg_temp.charge(4, :B, 'reserved', interval '32 days');
select private.digest_safety_alerts();
select private.digest_safety_alerts();
select pg_temp.ok(pg_temp.alerts('hold') = 1, 'an old hold is alerted once, not every tick');
select pg_temp.charge(5, :C, 'ambiguous', interval '20 minutes');
select private.digest_safety_alerts();
select pg_temp.ok(pg_temp.alerts('hold') = 2, 'a standing hold does not hide a new one');
select pg_temp.charge(6, :D, 'reconciled', interval '20 minutes');
select private.digest_safety_alerts();
select pg_temp.ok(pg_temp.alerts('hold') = 3, 'reconciled but not recovered is still a hold');
select pg_temp.charge(7, :E, 'reconciled', interval '20 minutes');
update public.spend_reservations set recovered_at = now() where request_id = 'req-safety-7';
select private.digest_safety_alerts();
select pg_temp.ok(pg_temp.alerts('hold') = 3, 'a recovered account is not a hold');
select pg_temp.charge(n, ('f0000000-0000-0000-0000-00000000000' || (n - 4))::uuid, 'ambiguous', interval '1 hour') from generate_series(10, 13) n;
select private.digest_safety_alerts();
select private.digest_safety_alerts();
select pg_temp.ok(pg_temp.alerts('hold') = 5, 'at most five hold alerts in 24 hours');
update private.beta_alert_outbox set created_at = now() - interval '25 hours' where check_name = 'hold';
select private.digest_safety_alerts();
select pg_temp.ok(pg_temp.alerts('hold') = 7, 'the rest are sent later, none lost and none repeated');

-- The real entry point queues them, and the dispatcher can claim them.
delete from private.beta_alert_outbox;
set local role service_role;
select public.beta_monitor_tick();
reset role;
select pg_temp.ok(pg_temp.alerts('worker') = 1 and pg_temp.alerts('hold') = 5, 'beta_monitor_tick queues both alerts');
select pg_temp.ok((select state = 'ok' from private.beta_incidents where check_name = 'heartbeat'), 'the heartbeat still records');
update private.beta_alert_config set enabled = true;
select pg_temp.ok((select x->>'kind' = 'incident' and x->>'check' in ('worker', 'hold', 'schedule', 'digest') and not x ? 'user_id' from public.beta_alert_claim() x), 'a queued alert carries no account');
select pg_temp.ok(not has_table_privilege('authenticated', 'private.digest_interruptions', 'select')
  and not has_function_privilege('authenticated', 'private.digest_safety_alerts()', 'execute')
  and not has_function_privilege('authenticated', 'public.beta_monitor_tick()', 'execute')
  and not has_function_privilege('anon', 'public.beta_monitor_tick()', 'execute'), 'clients can reach none of it');
rollback;
