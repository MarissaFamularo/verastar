#!/usr/bin/env bash
# Build a DISPOSABLE database and run the beta admin dashboard / signup survey SQL tests.
# Refuses anything but a local server. Usage:
#   PGHOST=127.0.0.1 PGPORT=54329 PGUSER=postgres PGBIN=/usr/lib/postgresql/16/bin supabase/tests/run_beta_admin_tests.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
BIN=${PGBIN:-/opt/homebrew/opt/postgresql@16/bin}
PSQL=${PSQL:-$BIN/psql}
case "${PGHOST:-}" in
  127.0.0.1|localhost|::1|/*) ;;
  *) echo "Refusing: PGHOST must be a local server (got '${PGHOST:-unset}')" >&2; exit 2 ;;
esac
DB=${BETA_ADMIN_TEST_DB:-verastar_beta_admin_test}
export LC_ALL=C PGDATABASE=$DB PSQL
"$BIN/dropdb" --if-exists "$DB"
"$BIN/createdb" "$DB"
for f in supabase/tests/spending_fixture.sql \
         supabase/migrations/20260721000000_kv_events_with_rls.sql \
         supabase/migrations/20260911201707_harden_library_writes.sql \
         supabase/migrations/20260917180000_sponsored_access.sql \
         supabase/migrations/20260917190000_digest_schedules.sql \
         supabase/migrations/20260917200000_sponsor_invites.sql \
         supabase/migrations/20261009120000_beta_spending_safeguards.sql \
         supabase/migrations/20261010120000_digest_write_guard.sql \
         supabase/migrations/20261010130000_scheduler_hold.sql \
         supabase/migrations/20261012180000_spend_release.sql \
         supabase/migrations/20261013040000_private_default_privileges.sql \
         supabase/migrations/20261014120000_invite_ends_at.sql \
         supabase/migrations/20261014121000_digest_attempts.sql \
         supabase/migrations/20261014123000_evidence_cache_column_grants.sql \
         supabase/migrations/20261015120000_beta_admin_dashboard_survey.sql \
         supabase/migrations/20261015180000_beta_release.sql \
         supabase/migrations/20261015181000_beta_monitor.sql \
         supabase/migrations/20261015182000_beta_release_review.sql \
         supabase/migrations/20261015183000_beta_expected_work.sql \
         supabase/migrations/20261015223424_beta_alert_observed_time.sql \
  supabase/migrations/20261015223808_beta_alert_dispatch_test.sql \
         supabase/migrations/20261015233845_share_click_metrics.sql \
         supabase/migrations/20261025120000_digest_unopened_pause.sql \
         supabase/migrations/20261025121000_beta_monitor_due_pause.sql \
         supabase/migrations/20261026110000_digest_schedules_email_column_grants.sql \
         supabase/migrations/20261026150000_digest_engagement.sql \
         supabase/migrations/20261026151000_beta_email_engagement_metrics.sql \
         supabase/migrations/20261026233000_beta_monitor_build_lead.sql \
         supabase/migrations/20261105103716_pubmed_outage_resilience.sql \
         supabase/migrations/20261106112838_inactivity_once_per_digest.sql \
         supabase/migrations/20261111120000_beta_survey_day30.sql \
         supabase/migrations/20261114120000_resume_exempt_and_email_survey.sql \
         supabase/migrations/20261118120000_day30_survey_outreach.sql \
         supabase/migrations/20261201190000_digest_briefs.sql \
         supabase/migrations/20261201191000_digest_safety_alerts.sql; do
  "$PSQL" -X -q -v ON_ERROR_STOP=1 -f "$f" >/dev/null 2>&1 || { echo "migration failed: $f" >&2; "$PSQL" -X -q -v ON_ERROR_STOP=1 -f "$f"; exit 1; }
done
"$PSQL" -X -q -v ON_ERROR_STOP=1 -f supabase/tests/beta_admin_dashboard.sql 2>&1 | grep -E "^psql.*(ERROR|FAIL)|ok:" || true
"$PSQL" -X -q -v ON_ERROR_STOP=1 -f supabase/tests/beta_admin_dashboard.sql >/dev/null 2>&1
"$PSQL" -X -q -v ON_ERROR_STOP=1 -f supabase/tests/beta_release.sql
"$PSQL" -X -q -v ON_ERROR_STOP=1 -f supabase/tests/share_click_metrics.sql
"$PSQL" -X -q -v ON_ERROR_STOP=1 -f supabase/tests/email_engagement.sql
"$PSQL" -X -q -v ON_ERROR_STOP=1 -f supabase/tests/pubmed_outage.sql
"$PSQL" -X -q -v ON_ERROR_STOP=1 -f supabase/tests/inactivity.sql
"$PSQL" -X -q -v ON_ERROR_STOP=1 -f supabase/tests/beta_survey_day30.sql
"$PSQL" -X -q -v ON_ERROR_STOP=1 -f supabase/tests/email_readers.sql
"$PSQL" -X -q -v ON_ERROR_STOP=1 -f supabase/tests/digest_safety.sql
python3 supabase/tests/inactivity_repair.py
echo "beta admin dashboard and release SQL tests passed"
[ -n "${KEEP_DB:-}" ] || "$BIN/dropdb" "$DB"
