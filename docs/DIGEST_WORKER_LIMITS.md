# Digest worker limits

Supabase stops an edge worker that passes 2 s of CPU. Six `digest-run` workers were stopped
this way on 2026-11-26..29. The function logs show a Shutdown event with reason `CPUTime`.
Two had no matching 546 in the edge logs, so a count of 546s is not a count of stops. The
platform documents the limit per request; the logs suggest CPU adds up across the requests
one worker serves. That is an inference.

A stopped run is normally picked up by a later tick once its claim is 240 s old. The
exception is a stop between reserving and settling a paid call: the reservation stays
`reserved`, and the account is held until an operator resolves it (docs/SPENDING_CONTRACT.md).

## What changed

- **The every-minute check** makes one `digest_briefs` call instead of reading every
  account's saved digest. The run is still admitted by a full read after the claim. Manual
  runs and accounts at their attempt cap still read the whole digest first. If
  `digest_briefs` fails, the check logs it and reads whole digests as before.
- **The standalone survey check** reads responses and schedules once for all candidates.
  Digest history is read only for an account that is otherwise due. The rules are unchanged.

Local benchmark (Node on a Mac, real supabase-js, 46 synthetic 255 KB digests, 31 survey
candidates, nothing due), median of 20 ticks after warm-up, two runs of each:

| | Before | After |
|---|---|---|
| CPU per tick | 45 ms | 12-13 ms |
| Requests per tick | 142 | 6 |
| Response data per tick | 11.8 MB | 0.06 MB |

Database time for the digest read (one production sample each, 2026-12-01): 143 ms for
whole digests as text, 56 ms for this query. It was measured as plain SQL, before the
function existed. Separate JSON paths took 703 ms, which is why this is a function and not
a PostgREST select.

**Not shown:** that this stops every CPU stop. Edge CPU differs from a Mac's, the benchmark
leaves out cold start, and the build is unchanged. On synthetic XML, parsing and reading 200
PubMed records took about 80-140 ms of CPU, the costliest build step tried. A build may reach
the limit on its own. If stops continue, split the build into smaller ticks.

## Alerts

Both go through `beta_alert_outbox` (`20261201191000_digest_safety_alerts.sql`).

- **`worker`**: a run's claim was taken over, or left for 10 minutes. At most one email per
  UTC day. This shows that a run stopped, not why. The database cannot see platform logs, so
  a worker stopped while it held no claim is not alerted.
- **`hold`**: a scheduler charge is holding an account. One email per charge, at most five in
  24 hours; the rest wait. Each charge is separate, so an old hold cannot hide a new one.

## Release order

1. Deploy `beta-monitor`. The older version cannot format these alerts, and an alert it
   claims is spent.
2. Apply `20261201190000_digest_briefs.sql`, then `20261201191000_digest_safety_alerts.sql`.
   If alert emails are on, each account already held sends one email, within the limit above.
3. Deploy `digest-run`.

Then check that:
- the `digest-run` logs have no `digest_briefs unavailable`;
- idle ticks make one `rpc/digest_briefs` request and no `kv` reads;
- Shutdown events over several mornings show lower `cpu_time_used` and no `CPUTime`.

Rollback: redeploy the previous `digest-run`; the function it stops calling can stay. Each
migration's header has its own rollback. Roll back the alerts migration before `beta-monitor`.
