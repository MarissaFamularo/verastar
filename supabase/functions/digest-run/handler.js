import { observeDigest } from '../_shared/observeSignup.js'
import { guardedPubmedSearch } from '../_shared/pubmedCircuit.js'
// supabase/functions/digest-run/handler.js — the scheduled morning digest, minus the runtime.
//
// index.ts binds this to Deno.serve, Supabase, Anthropic and AsyncLocalStorage; vitest binds
// it to fakes (src/lib/digestRunHandler.test.js). Each call picks at most ONE due sponsored
// account and runs, or continues, its digest with the app's headless runner.
//
// Ownership: a run owns an account only while it holds the claim token returned by the
// atomic digest_claim RPC. Every storage write is fenced by that token in the database
// (scheduler_kv_write), and finishing is owner-guarded (digest_claim_finish), so a stale
// worker can neither overwrite a successor's results nor clear its claim.
//
// Isolation: the account's store, model client and cache writer live in a request scope
// (src/lib/serverScope.js) for the whole run, including all of its asynchronous work; no
// module global names the account.
//
// Spending: the model client's fetch is makeGuardedFetch (../_shared/spending.js): every
// SDK attempt is reserved, dispatched once, and settled, with the same database contract
// as the browser proxy. Each reservation carries the claim token, so a run that has lost
// the account cannot make another paid call (zero dispatches), and the run halts.
//
// Holds: a dispatched attempt that ended without a confirmed cost (ambiguous, or its outcome
// could not be recorded) is noted on the run's scope as it happens. The runner then stops
// without finishing the step or the day (phase 'held'), and the database refuses every later
// scheduler attempt and preflight for the account until an operator reconciles the attempt and
// runs scheduler_recover (supabase/migrations/20261010130000_scheduler_hold.sql). Nothing here
// retries, reconciles or recovers.
//
// Inactivity: older finished reading days count once, identified by stable ranAt and
// a service-owned checkpoint. Only an eligible new-run claim can count: retries,
// resumptions and today's just-built digest cannot inflate the streak. A persisted
// pause is authoritative until later reader engagement, a manual run, or an explicit
// repair. The update is fenced by the claim and the observed engagement/digest state.
// A seventh missed digest pauses atomically and releases the claim before notification.
// A reader who pressed the pause email's "No, don't pause me" (pause_exempt_at) is never
// paused again: 16 of the first 34 paused testers pressed it (email readers who never click).
//
// Delivery: the reader's hour is when the email lands, not when work starts. A scheduled
// build may start BUILD_LEAD_HOURS before her hour (the gate's leadHours), and every cron
// tick first delivers any digest that finished today for an account whose hour has passed
// and whose day is not yet delivered (digest_schedules.delivered_day, compare-and-set so two
// ticks cannot both send). A build that finishes after the hour is delivered on the tick
// that finishes it. The runtime provides the sender (deps.email; index.ts builds one from
// RESEND_API_KEY); the email carries what the stored digest already holds
// (../_shared/digestEmail.js) and a signed one-click unsubscribe link. An account with
// email_digest off has its day marked delivered and gets nothing. Sending is best effort:
// a failure is an event, never a failed run, and the day is not retried.
//
// Callable two ways: from cron with x-cron-secret, or by a signed-in user ("run mine now"),
// which ignores the hour and the pause but keeps the claim and the spending checks.
// A manual run needs a claimable schedule row. Enrollment does not create one, and
// digest_claim only updates an enabled row, so a sponsored account with no row is given
// the table default (on, 6:00, timezone from the request or America/New_York). Cron never
// creates a row, and a row the reader turned off stays off.
//
// Fairness (20261014121000_digest_attempts.sql): every finished run, error included, stamps
// digest_schedules.last_attempt_at, and a cron tick considers accounts in the order
// coalesce(last_attempt_at, 'epoch') ascending, so the account tried most recently waits
// behind everyone else and a never-tried account goes first. A cron tick also skips an
// account that has already finished ATTEMPTS_PER_DAY runs this local day. A saved,
// current-day reading/ranking handoff can use a bounded completion allowance; a failed
// continuation cannot keep retrying past the normal cap. A manual run is neither
// reordered (it names one account) nor capped.

import { accountActive, localClock, digestGate, requestedTimezone } from '../model/logic.js'
import { makeGuardedFetch } from '../_shared/spending.js'
import { CLAIM_STALE_SECONDS } from '../_shared/timeouts.js'
import { buildDigestEmail, buildPauseEmail, buildSurveyEmail, digestLinks, pauseLinks, prepareTracker, untracked, greetingFor, helloFor, surveyInvited, DEFAULT_APP_URL } from '../_shared/digestEmail.js'

// Reading budget per tick. The edge runtime's wall clock is 150 s (free) / 400 s (paid);
// reading stops here so persistence and the handoff still fit.
export const BUDGET_MS = 75_000
// A claim older than CLAIM_STALE_SECONDS belongs to a dead tick. Every fenced write AND
// every admitted paid attempt (spend_reserve with the claim token) renews it, and an
// admitted attempt cannot outlive the provider timeout, which is shorter (timeouts.js).
export { CLAIM_STALE_SECONDS }
// New work and error retries are capped here. Discovery deferrals/waits do not count.
export const ATTEMPTS_PER_DAY = 12
// A valid saved handoff may finish beyond the normal cap: at most 20 remaining
// paper reads plus two ranking passes (the runner's pilot limit and single fallback).
// Every tick still counts; the absolute ceiling is 34. Tests tie this allowance to
// PILOT_DIGEST_LIMIT, and all claim, spending and delivery guards still apply.
const MAX_FINISHING_PAPERS = 20
export const FINISHING_ATTEMPTS = MAX_FINISHING_PAPERS + 2
// Consecutive finished digests with papers that went unopened before the scheduler pauses
// the account. Seven: a reader who has not looked all week is told once and left alone.
export const PAUSE_AFTER_UNOPENED = 7
export const PAUSED_REASON = 'paused: digests unopened'
// A scheduled build may start this many hours before the reader's hour, so the morning
// queue is absorbed before anyone's delivery time. The monitor expects the digest by the
// hour itself (private.beta_expected_digest_due).
// The monitor's due model (private.beta_expected_digest_due) carries the same number.
export const BUILD_LEAD_HOURS = 1

// Pure: was the reader present for `record`? Opened in the app (openedAt), or engaged
// (a click in an email, the pause email's resume button, a Settings save: engagedAt, from
// digest_schedules.engaged_at) at or after the digest was built. A record with no build
// time counts any engagement: wrongly pausing a reader is the worse mistake.
export function readerEngaged(record, engagedAt) {
  if (record?.openedAt) return true
  const engaged = engagedAt ? new Date(engagedAt).getTime() : NaN
  if (!Number.isFinite(engaged)) return false
  const built = new Date(record?.ranAt ?? record?.savedAt ?? NaN).getTime()
  return !Number.isFinite(built) || engaged >= built
}

// The stable run identity and completion day, never savedAt (which moves on reads).
const atMillis = (value) => { const n = Date.parse(value); return Number.isFinite(n) ? n : null }
export function inactivityRecordVersion(record) {
  return { kind: record?.kind ?? null, runBy: record?.runBy ?? null, ranAt: record?.ranAt ?? null,
    savedAt: record?.ranAt ? null : record?.savedAt ?? null, phase: record?.server?.phase ?? null,
    finishedAt: record?.server?.finishedAt ?? null, openedAt: record?.openedAt ?? null,
    papers: Array.isArray(record?.results) ? record.results.length : 0 }
}
export function pauseMayResume(row, record, manual = false) {
  if (!row.paused_at || manual) return true
  const paused = atMillis(row.paused_at)
  return paused !== null && [record?.openedAt, row.engaged_at].some((value) => {
    const at = atMillis(value)
    return at !== null && at >= paused
  })
}

// One previous, finished reading day may count once. A retry of the same saved
// digest keeps its checkpoint; today's newly finished digest never counts yet.
// `exempt`: the reader pressed the pause email's "No, don't pause me" (pause_exempt_at). The
// streak still counts, capped one below the threshold, and never pauses.
export function inactivityState(record, current, { manual = false, engagedAt = null, countedAt = null, now = new Date(), timezone = 'UTC', resumed = false, exempt = false } = {}) {
  const cur = Math.max(0, Number(current) || 0)
  const previous = atMillis(countedAt)
  const identity = atMillis(record?.ranAt ?? record?.savedAt)
  const marker = (at) => at === null ? null : new Date(at).toISOString()
  const baseline = identity !== null && identity <= now.getTime() ? Math.max(previous ?? -Infinity, identity) : previous
  if (manual || resumed) return { streak: 0, countedAt: marker(baseline), pause: false }
  const unchanged = { streak: cur, countedAt: marker(previous), pause: false }
  if (record?.kind !== 'daily' || !Array.isArray(record.results) || !record.results.length) return unchanged
  if (record.runBy === 'scheduler' && record.server?.phase && record.server.phase !== 'done') return unchanged
  if (readerEngaged(record, engagedAt)) return { streak: 0, countedAt: marker(baseline), pause: false }
  const finished = atMillis(record.server?.finishedAt ?? record.ranAt ?? record.savedAt)
  if (identity === null || finished === null || identity > now.getTime() || finished > now.getTime()) return unchanged
  if (localClock(new Date(finished), timezone).day >= localClock(now, timezone).day || (previous !== null && identity <= previous)) return unchanged
  const streak = Math.min(exempt ? PAUSE_AFTER_UNOPENED - 1 : PAUSE_AFTER_UNOPENED, cur + 1)
  return { streak, countedAt: marker(identity), pause: !exempt && streak >= PAUSE_AFTER_UNOPENED }
}
export function nextUnopenedStreak(record, current, options = {}) {
  return inactivityState(record, current, options).streak
}

async function saveInactivity(admin, row, record, token, state, clearPause) {
  try {
    const { data, error } = await admin.rpc('digest_inactivity_update', {
      p_user_id: row.user_id, p_token: token,
      p_expected_streak: Number(row.unopened_streak) || 0,
      p_expected_counted_at: row.inactivity_counted_at ?? null,
      p_expected_paused_at: row.paused_at ?? null, p_expected_engaged_at: row.engaged_at ?? null,
      p_expected_record: inactivityRecordVersion(record),
      p_streak: state.streak, p_counted_at: state.countedAt, p_pause: state.pause, p_clear_pause: clearPause,
    })
    return !error && data === true
  } catch { return false }
}

const HELD_NOTE = 'A paid step ended without a confirmed outcome; the run is held for operator review.'

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-cron-secret',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } })
}

// The account's storage for this run: reads as usual, writes only through the claim fence.
export function fencedStore(inner, { admin, userId, token }) {
  const write = async (collection, key, value, del) => {
    if (collection === 'papers') throw new Error('The scheduler never writes library papers.')
    const { data, error } = await admin.rpc('scheduler_kv_write', {
      p_user_id: userId, p_token: token, p_collection: collection, p_key: key, p_value: del ? null : value, p_delete: del,
    })
    if (error) throw new Error(`Scheduler write failed: ${error.message || error}`)
    if (data !== true) throw new Error('Scheduler claim lost; this run stops without writing.')
  }
  return {
    get: (collection, key) => inner.get(collection, key),
    all: (collection) => inner.all(collection),
    put: (collection, key, value) => write(collection, key, value, false),
    delete: (collection, key) => write(collection, key, null, true),
    clear: async () => { throw new Error('The scheduler never clears a collection.') },
  }
}

async function readLatest(admin, userId) {
  const { data, error } = await admin.from('kv').select('value').eq('user_id', userId).eq('collection', 'digests').eq('key', 'daily:latest').maybeSingle()
  if (error) throw new Error(error.message || String(error))
  return data?.value || null
}

// What the pre-claim check needs from each account's saved digest, in one small response:
// a Map of user_id to a record-shaped brief, or null when the read failed. Loading every
// whole digest each minute (about 12 MB on 2026-12-01) used worker CPU even with nothing
// due. A brief only decides who is worth claiming: the run itself is admitted, as before,
// by a full read after the claim. The fields are what gateFor and pauseMayResume read;
// `results` carries only whether there are papers. The database does it in one function
// (20261201190000_digest_briefs.sql) because a PostgREST select of the same JSON paths
// decompresses each digest once per path (703 ms against 56 ms in production).
async function readBriefs(admin, userIds) {
  if (!userIds.length) return new Map()
  try {
    const { data, error } = await admin.rpc('digest_briefs', { p_user_ids: userIds })
    if (error || !Array.isArray(data)) throw new Error(error?.message || 'unexpected response')
    return new Map(data.map((b) => [b.user_id, {
      runBy: b.run_by, ranAt: b.ran_at, savedAt: b.saved_at, openedAt: b.opened_at,
      server: { phase: b.phase }, results: b.has_papers ? [null] : [],
    }]))
  } catch (err) {
    // The caller reads whole digests instead: slower, never a missed morning. Logged so a
    // lasting failure is visible.
    console.error(`digest_briefs unavailable, reading full digests: ${String(err?.message || err).slice(0, 200)}`)
    return null
  }
}

// The opening line of an email to this account, or null when the profile turned the
// greeting off (greetingFor). A profile that cannot be read sends the plain digest; the
// papers never wait on a hello.
async function greetingOf(admin, userId, greet = greetingFor) {
  try {
    const { data, error } = await admin.from('kv').select('value').eq('user_id', userId).eq('collection', 'profile').eq('key', 'me').maybeSingle()
    return error ? null : greet(data?.value)
  } catch {
    return null
  }
}

// Does this account's digest carry the day-30 survey invitation (surveyInvited)? Reads its
// enrollment date and whether it already answered or skipped. Any read failure answers
// false: the papers never wait on, or fail because of, the survey line.
async function surveyInviteFor(admin, userId, now) {
  try {
    const { data: acct, error } = await admin.from('sponsored_accounts').select('created_at').eq('user_id', userId).maybeSingle()
    if (error || !acct?.created_at) return false
    if (!surveyInvited({ enrolledAt: acct.created_at, now })) return false
    const { data: row, error: rowError } = await admin.from('beta_survey_responses').select('status').eq('user_id', userId).eq('wave', 'day30').maybeSingle()
    if (rowError) return false
    return surveyInvited({ enrolledAt: acct.created_at, now, recorded: row?.status || null })
  } catch {
    return false
  }
}

// --- the day-30 survey for readers who get no digest ------------------------------------
// The digest line (surveyInviteFor) reaches only readers whose digest is being emailed. On
// 2026-11-18, 25 of the 50 testers reaching day 30 that week got no digest: 14 paused by
// the scheduler, 8 with no schedule row, 3 unsubscribed. So once per cron tick, an account
// gets ONE standalone survey email (buildSurveyEmail) when all of these hold:
//   - day 30 opened at least SURVEY_EMAIL_GRACE_DAYS ago and no day-30 response is recorded;
//   - it is not being emailed digests: no schedule row, schedule switched off, or paused
//     with no engagement since the pause (pauseMayResume's rule without the record);
//   - no digest email has gone to it since day 30 opened (so it never saw the line);
//   - it has not turned the email off (email_digest false: unsubscribe is respected);
//   - it is at or past its digest hour (default 6) and before SURVEY_EMAIL_LAST_HOUR, local.
// "Once" is a compare-and-set on sponsored_accounts.day30_survey_emailed_at, taken before
// sending: overlapping ticks cannot both send, and a failed send is not retried. Without
// the column (migration not applied) the select fails and nothing is sent. Any read
// failure sends nothing. Cron only; a manual run never sends it.
export const SURVEY_EMAIL_GRACE_DAYS = 2
export const SURVEY_EMAIL_LAST_HOUR = 21
export const SURVEY_EMAILS_PER_TICK = 10
export function surveyEmailDue({ account, schedule = null, recorded = null, digestSinceOpen = false, now = new Date() } = {}) {
  if (!account?.created_at || account.day30_survey_emailed_at) return false
  if (!surveyInvited({ enrolledAt: account.created_at, now, recorded })) return false
  const opened = Date.parse(account.created_at) + 30 * 86400 * 1000
  if (now.getTime() - opened < SURVEY_EMAIL_GRACE_DAYS * 86400 * 1000) return false
  if (digestSinceOpen) return false
  if (schedule?.email_digest === false) return false
  const paused = schedule?.paused_at ? atMillis(schedule.paused_at) : null
  const engaged = schedule?.engaged_at ? atMillis(schedule.engaged_at) : null
  const stillPaused = paused !== null && !(engaged !== null && engaged >= paused)
  const getsDigest = !!schedule && schedule.enabled !== false && !stillPaused
  if (getsDigest) return false
  const { hour } = localClock(now, schedule?.timezone || DEFAULT_TIMEZONE)
  const from = Number.isInteger(Number(schedule?.hour_local)) ? Number(schedule.hour_local) : DEFAULT_HOUR_LOCAL
  return hour >= from && hour < SURVEY_EMAIL_LAST_HOUR
}

async function inviteSurveyOutsideDigest(admin, email, now) {
  if (!email?.send) return
  try {
    const { data: accounts, error } = await admin.from('sponsored_accounts').select('user_id, created_at, day30_survey_emailed_at')
    if (error || !accounts?.length) return
    const graceMs = (30 + SURVEY_EMAIL_GRACE_DAYS) * 86400 * 1000
    const candidates = accounts.filter((a) => !a.day30_survey_emailed_at && now.getTime() - Date.parse(a.created_at) >= graceMs)
    if (!candidates.length) return
    // One read each for every candidate (both tables hold at most one row per account here),
    // not one per account per tick. Either failing sends nothing: a missing schedule or
    // response would look like a reader to invite.
    const ids = candidates.map((a) => a.user_id)
    const { data: responses, error: responsesError } = await admin.from('beta_survey_responses').select('user_id, status').in('user_id', ids).eq('wave', 'day30')
    if (responsesError || !responses) return
    const { data: schedules, error: schedulesError } = await admin.from('digest_schedules').select('user_id, enabled, email_digest, paused_at, engaged_at, hour_local, timezone').in('user_id', ids)
    if (schedulesError || !schedules) return
    const recordedBy = new Map(responses.map((r) => [r.user_id, r.status]))
    const scheduleBy = new Map(schedules.map((r) => [r.user_id, r]))
    let sent = 0
    for (const account of candidates) {
      if (sent >= SURVEY_EMAILS_PER_TICK) break
      const userId = account.user_id
      const schedule = scheduleBy.get(userId) ?? null
      const recorded = recordedBy.get(userId) ?? null
      // Everything but the digest history first. That stays one read per remaining account:
      // a batch of event rows could hit the API's row cap and miss a digest that was sent.
      if (!surveyEmailDue({ account, schedule, recorded, now })) continue
      const opened = new Date(Date.parse(account.created_at) + 30 * 86400 * 1000).toISOString()
      const { data: digests, error: digestsError } = await admin.from('events').select('ts').eq('user_id', userId).eq('type', 'digest_emailed').gte('ts', opened).limit(1)
      if (digestsError) continue
      if (!surveyEmailDue({ account, schedule, recorded, digestSinceOpen: (digests?.length ?? 0) > 0, now })) continue
      const { data: won, error: claimError } = await admin.from('sponsored_accounts').update({ day30_survey_emailed_at: now.toISOString() }).eq('user_id', userId).is('day30_survey_emailed_at', null).select('user_id')
      if (claimError || !won?.length) continue
      sent += 1
      await deliver(admin, email, { user_id: userId, email_digest: schedule?.email_digest ?? true }, {
        build: async ({ unsubscribeUrl }) => {
          let surveyUrl = null
          if (email.surveyUrl) { try { surveyUrl = await email.surveyUrl(userId) } catch { surveyUrl = null } }
          return buildSurveyEmail({
            appUrl: email.appUrl || DEFAULT_APP_URL, surveyUrl, unsubscribeUrl,
            replyTo: email.replyTo || null, greeting: await greetingOf(admin, userId, helloFor),
          })
        },
        sentType: 'day30_survey_emailed',
        failedType: 'day30_survey_email_failed',
        payload: { paused: !!schedule?.paused_at, schedule: !!schedule },
      })
    }
  } catch { /* best effort: the survey never holds up a digest */ }
}

function gateFor({ row, record, now, manual, mayRun }) {
  const { hour, day } = localClock(now, row.timezone)
  const ranToday = !!row.last_run_at && localClock(new Date(row.last_run_at), row.timezone).day === day
  const midFlight = record?.runBy === 'scheduler' && record?.server?.phase && record.server.phase !== 'done'
  // A digest from today, whoever ran it, is never replaced (see dailyDigest.js).
  const hasPapers = Array.isArray(record?.results) && record.results.length > 0
  const ranAt = record?.ranAt ?? record?.savedAt
  const savedToday = hasPapers && ranAt && localClock(new Date(ranAt), row.timezone).day === day
  return digestGate({ manual, hour, hourLocal: row.hour_local, leadHours: BUILD_LEAD_HOURS, ranToday, midFlight: !!midFlight, savedToday: !!savedToday, mayRun })
}

// Today's finished digest, if the stored record is one: finished, with papers, run today
// in the account's local day.
function finishedToday(record, timezone, day) {
  if (!record || record.kind !== 'daily') return false
  if (!Array.isArray(record.results) || !record.results.length) return false
  if (record.runBy === 'scheduler' && record.server?.phase && record.server.phase !== 'done') return false
  const ranAt = record.ranAt ?? record.savedAt
  return !!ranAt && localClock(new Date(ranAt), timezone).day === day
}

// Email every account in `rows` whose hour has passed, whose last finished run was today,
// and whose day is not yet delivered. The day is claimed first with a compare-and-set on
// delivered_day, so overlapping ticks cannot both send and a failed send is not retried.
// An empty digest, or an account that turned the email off, claims the day and sends nothing.
async function deliverDue(admin, email, rows, now) {
  if (!email?.send) return
  for (const row of rows || []) {
    const { hour, day } = localClock(now, row.timezone)
    if (row.delivered_day === day) continue
    if (hour < Number(row.hour_local)) continue
    if (!row.last_run_at || localClock(new Date(row.last_run_at), row.timezone).day !== day) continue
    let record
    try { record = await readLatest(admin, row.user_id) } catch { continue }
    const ready = finishedToday(record, row.timezone, day)
    let claim = admin.from('digest_schedules').update({ delivered_day: day, updated_at: now.toISOString() }).eq('user_id', row.user_id)
    claim = row.delivered_day == null ? claim.is('delivered_day', null) : claim.eq('delivered_day', row.delivered_day)
    const { data: won, error } = await claim.select('user_id')
    if (error || !won?.length) continue
    row.delivered_day = day
    if (!ready || row.email_digest === false) continue
    await deliver(admin, email, row, {
      build: async ({ unsubscribeUrl }) => {
        const survey = await surveyInviteFor(admin, row.user_id, now)
        let surveyUrl = null
        if (survey && email.surveyUrl) { try { surveyUrl = await email.surveyUrl(row.user_id) } catch { surveyUrl = null } }
        const message = buildDigestEmail({
          record, unsubscribeUrl, survey, surveyUrl,
          greeting: await greetingOf(admin, row.user_id),
          track: await trackerFor(email, row.user_id, digestLinks(record, email.appUrl || DEFAULT_APP_URL, { survey, surveyUrl })),
          appUrl: email.appUrl || DEFAULT_APP_URL,
          replyTo: email.replyTo || null,
          hourLabel: hourText(row.hour_local),
          timezone: row.timezone || '',
          day,
        })
        // Record whether this digest carried the day-30 survey line, so a check can count
        // digest invites (day30_survey_emailed_at only covers the standalone email).
        return { ...message, event: { survey: !!survey } }
      },
      sentType: 'digest_emailed',
      failedType: 'digest_email_failed',
      payload: { papers: record.results.length },
    })
  }
}

const DEFAULT_HOUR_LOCAL = 6

// "6:00 am" for the email footer; mirrors hourLabel in src/lib/digestSchedule.js.
function hourText(h) {
  const n = Number(h)
  if (!Number.isInteger(n) || n < 0 || n > 23) return ''
  const twelve = n % 12 === 0 ? 12 : n % 12
  return `${twelve}:00 ${n < 12 ? 'am' : 'pm'}`
}
const DEFAULT_TIMEZONE = 'America/New_York'
const SCHEDULE_COLUMNS = 'user_id, enabled, hour_local, timezone, claimed_at, claim_token, last_run_at, last_attempt_at, attempt_day, attempts_today, unopened_streak, paused_at, email_digest, delivered_day, engaged_at, next_attempt_at, last_result, inactivity_counted_at, pause_exempt_at'

async function recordEvent(admin, userId, type, payload) {
  await admin.from('events').insert({ user_id: userId, type, payload }).then(() => {}, () => {})
}

// Deliver one email through deps.email and record the outcome as an event. Never throws.
// An account that turned the email off (Settings, or the unsubscribe link) gets nothing,
// silently: that is its choice, not a failure.
async function deliver(admin, email, row, { build, sentType, failedType, payload = {} }) {
  if (!email?.send) return
  if (row.email_digest === false) return
  const userId = row.user_id
  try {
    const to = await email.getAddress(userId)
    if (!to) {
      await recordEvent(admin, userId, failedType, { ...payload, error: 'no address' })
      return
    }
    const unsubscribeUrl = email.unsubscribeUrl ? await email.unsubscribeUrl(userId) : null
    const message = await build({ to, unsubscribeUrl })
    if (!message) return
    const out = await email.send({ to, subject: message.subject, text: message.text, html: message.html, headers: message.headers || null })
    await recordEvent(admin, userId, sentType, { ...payload, ...(message.event || {}), provider_id: out?.id ?? null })
  } catch (err) {
    await recordEvent(admin, userId, failedType, { ...payload, error: String(err?.message || err).slice(0, 200) })
  }
}

// The href lookup for one email's links: each signed through digest-click when the runtime
// can (email.clickUrl), printed as-is otherwise.
async function trackerFor(email, userId, links) {
  if (!email?.clickUrl) return untracked
  return prepareTracker(links, (link) => email.clickUrl(userId, link))
}

// Hard cap on pause emails, independent of the pause write above: at most one per reader per
// PAUSE_EMAIL_WINDOW_DAYS, read from the events log. A real second pause cannot come sooner,
// because the streak needs that many unopened mornings to trip again. Fails closed: if the
// log cannot be read, no email goes (one missed pause email beats a flood).
export const PAUSE_EMAIL_WINDOW_DAYS = 7
async function pauseEmailedRecently(admin, userId, now) {
  const since = new Date(now.getTime() - PAUSE_EMAIL_WINDOW_DAYS * 86400 * 1000).toISOString()
  try {
    const { data, error } = await admin.from('events').select('ts').eq('user_id', userId).eq('type', 'digest_pause_emailed').gte('ts', since).limit(1)
    if (error) return true
    return (data?.length ?? 0) > 0
  } catch {
    return true
  }
}

// Called only after the atomic, claim-fenced pause transition won. The outbox cap
// remains independent: no duplicate notifications from stale workers or repeated ticks.
async function notifyPause(admin, email, row, streak, now) {
  await recordEvent(admin, row.user_id, 'digest_paused', { streak })
  if (await pauseEmailedRecently(admin, row.user_id, now)) {
    await recordEvent(admin, row.user_id, 'digest_pause_email_capped', { streak })
    return
  }
  await deliver(admin, email, row, {
    build: async ({ unsubscribeUrl }) => {
      const appUrl = email.appUrl || DEFAULT_APP_URL
      let resumeUrl = null
      try { resumeUrl = email.resumeUrl ? await email.resumeUrl(row.user_id) : null } catch { resumeUrl = null }
      const track = await trackerFor(email, row.user_id, pauseLinks(appUrl))
      return buildPauseEmail({ appUrl, streak, replyTo: email.replyTo || null, unsubscribeUrl, resumeUrl, track, greeting: await greetingOf(admin, row.user_id) })
    },
    sentType: 'digest_pause_emailed',
    failedType: 'digest_pause_email_failed',
    payload: { streak },
  })
}

// Finished runs this account has made today, local time. attempt_day is the date the
// database stamped in the row's timezone on the last finish; another day means zero.
export function attemptsToday(row, now) {
  if (!row?.attempt_day) return 0
  const today = localClock(now, row.timezone).day
  return String(row.attempt_day).slice(0, 10) === today ? Number(row.attempts_today) || 0 : 0
}

// Only continue work already admitted and saved today. The last server-written
// result must be a successful handoff in the same phase: error/held/capped/waiting
// results do not earn more retries. A hard ceiling also bounds non-progressing ticks.
export function mayFinishAtAttemptCap(row, record, now) {
  if (attemptsToday(row, now) >= ATTEMPTS_PER_DAY + FINISHING_ATTEMPTS) return false
  const phase = record?.server?.phase
  if (record?.kind !== 'daily' || record.runBy !== 'scheduler' || !['reading', 'rank'].includes(phase)) return false
  if (!row?.last_result?.startsWith(`${phase}:`) || record.server.held || record.server.capped || record.server.finishedAt) return false
  const day = localClock(now, row.timezone).day
  const sameDay = (value) => {
    const ms = Date.parse(value)
    return Number.isFinite(ms) && ms <= now.getTime() && localClock(new Date(ms), row.timezone).day === day
  }
  if (!sameDay(record.ranAt) || !sameDay(record.server.startedAt) || !sameDay(row.last_attempt_at)) return false
  if (Date.parse(row.last_attempt_at) < Date.parse(record.server.startedAt)) return false
  if (sameDay(row.last_run_at) || row.delivered_day === day) return false
  const selected = record.selectedIds
  const processed = record.processedResults
  if (!Array.isArray(selected) || !selected.length || selected.length > MAX_FINISHING_PAPERS || !Array.isArray(processed) || processed.length > MAX_FINISHING_PAPERS || !Array.isArray(record.candidates)) return false
  const ids = selected.map((id) => String(id ?? ''))
  const done = processed.map((r) => String(r?.paper?.id ?? ''))
  const candidates = new Set(record.candidates.map((p) => String(p?.id ?? '')))
  if (new Set(ids).size !== ids.length || ids.some((id) => !id || !candidates.has(id))) return false
  if (new Set(done).size !== done.length || done.some((id) => !id || !ids.includes(id))) return false
  return phase !== 'rank' || ids.every((id) => done.includes(id))
}

// Cron's queue: least recently attempted first, never attempted before everyone. Stable, so
// ties keep the database order. Pure; exported for tests.
export function orderByAttempt(rows) {
  const at = (r) => (r.last_attempt_at ? new Date(r.last_attempt_at).getTime() || 0 : 0)
  return [...(rows || [])].map((r, i) => [r, i]).sort((a, b) => at(a[0]) - at(b[0]) || a[1] - b[1]).map(([r]) => r)
}

// A manual "run now" from a sponsored account that has never saved a schedule. Returns
// { created: true } when a row was inserted, { skipped: true } when there is nothing to
// add (not sponsored, or a row already exists — including one that is turned off), or
// { error } when a read or the insert failed.
export async function ensureManualSchedule(admin, userId, now, timezone) {
  const { data: account, error: accountError } = await admin.from('sponsored_accounts').select('user_id, active, ends_at').eq('user_id', userId).maybeSingle()
  if (accountError) return { error: 'accounts unavailable' }
  if (!accountActive(account, now)) return { skipped: true }
  const { data: row, error: rowError } = await admin.from('digest_schedules').select('user_id, enabled').eq('user_id', userId).maybeSingle()
  if (rowError) return { error: 'schedules unavailable' }
  if (row) return { skipped: true }
  const { error: insertError } = await admin.from('digest_schedules').insert({
    user_id: userId,
    enabled: true,
    hour_local: DEFAULT_HOUR_LOCAL,
    timezone: requestedTimezone(timezone) || DEFAULT_TIMEZONE,
  })
  if (insertError) return { error: 'schedule unavailable' }
  return { created: true }
}

// deps: { cronSecret, getUser(authHeader), admin, ledger, dispatch, now(),
//         app: { makeSupabaseStore, schedulerMayRun, runDailyDigest },
//         makeClient(fetch) -> Anthropic client, runInScope(scope, fn),
//         provenance: server-owned cache provenance ({ writer, bundle_source_sha256, ... }) }
export async function handleDigestRun(req, deps) {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS })
  if (req.method !== 'POST') return json(405, { error: 'POST only' })
  const { admin, app } = deps
  const now = deps.now ? deps.now() : new Date()

  let targetUserId = null
  let manual = false
  if (deps.cronSecret && req.headers.get('x-cron-secret') === deps.cronSecret) {
    manual = false
  } else {
    let user = null
    try { user = await deps.getUser(req.headers.get('authorization') || '') } catch { user = null }
    if (!user?.id) return json(401, { error: 'unauthorized' })
    targetUserId = user.id
    manual = true
  }
  let days
  let timezone = null
  if (manual) {
    const body = await req.json().catch(() => ({}))
    const n = Number(body?.days)
    if (Number.isFinite(n) && n > 0 && n <= 30) days = n
    timezone = body?.timezone
  }

  let q = admin.from('digest_schedules').select(SCHEDULE_COLUMNS).eq('enabled', true).order('last_attempt_at', { ascending: true, nullsFirst: true })
  if (targetUserId) q = q.eq('user_id', targetUserId)
  let { data: rows, error: rowsError } = await q
  if (rowsError) return json(503, { ran: false, reason: 'schedules unavailable' })
  if (manual && targetUserId && !(rows || []).length) {
    const ensured = await ensureManualSchedule(admin, targetUserId, now, timezone)
    if (ensured.error) return json(503, { ran: false, reason: ensured.error })
    if (ensured.created) {
      const again = await admin.from('digest_schedules').select(SCHEDULE_COLUMNS).eq('enabled', true).eq('user_id', targetUserId)
      if (again.error) return json(503, { ran: false, reason: 'schedules unavailable' })
      rows = again.data
    }
  }
  rows = manual ? rows || [] : orderByAttempt(rows)
  // Deliveries first: they are cheap, and a digest built early must not wait behind a build.
  if (!manual) await deliverDue(admin, deps.email, rows, now)
  if (!manual) await inviteSurveyOutsideDigest(admin, deps.email, now)
  const ids = rows.map((r) => r.user_id)
  if (!ids.length) return json(200, { ran: false, reason: 'nothing due' })
  const { data: accounts, error: accountsError } = await admin.from('sponsored_accounts').select('user_id, active, ends_at').in('user_id', ids)
  if (accountsError) return json(503, { ran: false, reason: 'accounts unavailable' })
  const accountById = new Map((accounts || []).map((a) => [a.user_id, a]))

  // Skips the schedule row alone decides, before anything is read from storage.
  const atCap = (row) => !manual && attemptsToday(row, now) >= ATTEMPTS_PER_DAY
  const rowSkip = (row) => {
    if (row.claimed_at && now.getTime() - new Date(row.claimed_at).getTime() < CLAIM_STALE_SECONDS * 1000) return 'already running'
    if (!manual && row.next_attempt_at && new Date(row.next_attempt_at) > now) return 'retry pending'
    // Failed/new work remains a cheap skip; only a reported handoff needs its record read.
    if (atCap(row) && !/^(reading|rank):/.test(row.last_result || '')) return 'attempt cap reached'
    return null
  }
  const active = rows.filter((row) => accountActive(accountById.get(row.user_id), now))
  // A manual run names one account, so it reads that account's digest whole. So does an
  // account at its attempt cap: mayFinishAtAttemptCap checks the saved papers.
  const briefs = manual ? null : await readBriefs(admin, active.filter((row) => !rowSkip(row) && !atCap(row)).map((row) => row.user_id))

  let picked = null
  let reason = 'nothing due'
  for (const row of active) {
    const skip = rowSkip(row)
    if (skip) { reason = skip; continue }
    let record
    if (briefs && !atCap(row)) record = briefs.get(row.user_id) ?? null
    else {
      try { record = await readLatest(admin, row.user_id) } catch { reason = 'storage unavailable'; continue }
    }
    if (atCap(row) && !mayFinishAtAttemptCap(row, record, now)) { reason = 'attempt cap reached'; continue }
    if (!pauseMayResume(row, record, manual)) { reason = PAUSED_REASON; continue }
    const gate = gateFor({ row, record, now, manual, mayRun: true })
    if (!gate.run) { reason = gate.reason; continue }

    // Preflight only (no reservation): skip an account whose spending is stopped.
    const { data: status, error: statusError } = await admin.rpc('spend_status', { p_user_id: row.user_id })
    if (statusError || !status) return json(503, { ran: false, reason: 'accounting unavailable' })
    if (!status.allowed) {
      reason = `spending stopped: ${status.reason}`
      await admin.from('digest_schedules').update({ last_result: `skipped: ${status.reason}`.slice(0, 200), updated_at: now.toISOString() }).eq('user_id', row.user_id).is('claim_token', null).then(() => {}, () => {})
      continue
    }

    const { data: token, error: claimError } = await admin.rpc('digest_claim', { p_user_id: row.user_id, p_stale_seconds: CLAIM_STALE_SECONDS })
    if (claimError) return json(503, { ran: false, reason: 'claim unavailable' })
    if (!token) { reason = 'already running'; continue }

    // Re-check with fresh state now that this run owns the account: another tick may have
    // finished between the first read and the claim.
    let fresh
    try {
      const { data: again, error } = await admin.from('digest_schedules').select('user_id, enabled, hour_local, timezone, last_run_at, last_attempt_at, attempt_day, attempts_today, unopened_streak, paused_at, email_digest, delivered_day, engaged_at, next_attempt_at, last_result, inactivity_counted_at, pause_exempt_at').eq('user_id', row.user_id).maybeSingle()
      if (error || !again) throw new Error('schedule unavailable')
      fresh = { row: again, record: await readLatest(admin, row.user_id) }
    } catch {
      // Nothing ran: release the claim without stamping an attempt.
      await admin.rpc('digest_claim_release', { p_user_id: row.user_id, p_token: token }).then(() => {}, () => {})
      reason = 'storage unavailable'
      continue
    }
    const regate = gateFor({ row: fresh.row, record: fresh.record, now, manual, mayRun: true })
    if (!pauseMayResume(fresh.row, fresh.record, manual)) { regate.run = false; regate.reason = PAUSED_REASON }
    if (!manual && fresh.row.next_attempt_at && new Date(fresh.row.next_attempt_at) > now) { regate.run = false; regate.reason = 'retry pending' }
    if (!manual && attemptsToday(fresh.row, now) >= ATTEMPTS_PER_DAY && !mayFinishAtAttemptCap(fresh.row, fresh.record, now)) { regate.run = false; regate.reason = 'attempt cap reached' }
    if (!regate.run) {
      await admin.rpc('digest_claim_release', { p_user_id: row.user_id, p_token: token }).then(() => {}, () => {})
      reason = regate.reason
      continue
    }
    const state = inactivityState(fresh.record, fresh.row.unopened_streak, {
      manual, engagedAt: fresh.row.engaged_at, countedAt: fresh.row.inactivity_counted_at,
      now, timezone: fresh.row.timezone, resumed: !!fresh.row.paused_at, exempt: !!fresh.row.pause_exempt_at,
    })
    const markerChanged = atMillis(state.countedAt) !== atMillis(fresh.row.inactivity_counted_at)
    if (state.streak !== (Number(fresh.row.unopened_streak) || 0) || markerChanged || fresh.row.paused_at || state.pause) {
      const saved = await saveInactivity(admin, fresh.row, fresh.record, token, state, !!fresh.row.paused_at)
      if (!saved) {
        await admin.rpc('digest_claim_release', { p_user_id: row.user_id, p_token: token }).then(() => {}, () => {})
        reason = 'inactivity state changed; will retry'
        continue
      }
    }
    if (state.pause) {
      await notifyPause(admin, deps.email, fresh.row, state.streak, now)
      reason = PAUSED_REASON
      continue // the atomic inactivity update released this claim; no digest ran
    }
    picked = { row: fresh.row, token }
    break
  }
  if (!picked) return json(200, { ran: false, reason })

  const userId = picked.row.user_id
  const outcomes = []
  // What the digest runner reads through serverRunUnresolved(): set when a DISPATCHED attempt
  // has no confirmed cost (ambiguous, or settled/marked on the provider side but not recorded).
  const run = { unresolved: null }
  const guarded = makeGuardedFetch({ ledger: deps.ledger, dispatch: deps.dispatch, countTokens: deps.countTokens, userId, claimToken: picked.token, onOutcome: (r) => {
    outcomes.push(r.reason === 'claim_lost' ? 'claim_lost' : r.outcome)
    if (r.dispatched && (r.outcome === 'ambiguous' || r.accountingFailed)) run.unresolved ??= r.outcome
  } })
  const scope = {
    userId,
    run,
    runSearch: guardedPubmedSearch(admin),
    store: fencedStore(app.makeSupabaseStore({ client: admin, userId }), { admin, userId, token: picked.token }),
    client: deps.makeClient(guarded.fetch),
    cache: { client: admin, userId, provenance: deps.provenance || null },
  }

  const log = []
  let result
  try {
    result = await deps.runInScope(scope, () => app.runDailyDigest({ budgetMs: BUDGET_MS, days, log: (line) => log.push(line) }))
  } catch (err) {
    result = { phase: err?.code === 'PUBMED_UNAVAILABLE' ? 'deferred' : err?.code === 'PUBMED_WAITING' ? 'waiting' : 'error', note: err?.message || String(err) }
  }
  // An unresolved attempt always reports as held unless the digest genuinely finished: a run that
  // threw after it (a failed save, an unexpected error) is still stopped by the database, and
  // "error: it will try again" would be false.
  if (run.unresolved && result.phase !== 'done' && result.phase !== 'empty' && result.phase !== 'held') {
    result = { ...result, phase: 'held', note: `${HELD_NOTE}${result.note ? ` (${result.note})` : ''}` }
  }

  // Rotate fairness even when admission is blocked: other accounts may have saved
  // reading/ranking work that can progress without a new discovery scan.
  if (result.phase === 'waiting') {
    const released = await admin.rpc('digest_claim_defer', { p_user_id: userId, p_token: picked.token, p_result: 'waiting: PubMed retry pending' })
    return json(released.error ? 503 : 200, { ran: false, reason: 'PubMed retry pending', claimLost: released.error != null || released.data !== true })
  }
  const finished = result.phase === 'done' || result.phase === 'empty'
  const summary = `${result.phase}: ${result.papers ?? 0} papers, read ${result.read ?? 0}${result.note ? `; ${result.note}` : ''}`
  const { data: stillOwner, error: finishError } = await admin.rpc(result.phase === 'deferred' ? 'digest_claim_defer' : 'digest_claim_finish', { p_user_id: userId, p_token: picked.token, ...(result.phase === 'deferred' ? {} : { p_finished: finished }), p_result: summary })
  const claimLost = !!finishError || stillOwner !== true || guarded.state.halted === 'claim_lost'
  const spend = { attempts: guarded.state.attempts, dispatched: guarded.state.dispatched, halted: guarded.state.halted, unresolved: run.unresolved, outcomes }
  await admin.from('events').insert({ user_id: userId, type: 'digest_scheduled_run', payload: { phase: result.phase, papers: result.papers ?? 0, read: result.read ?? 0, manual, claimLost, spend } }).then(() => {}, () => {})

  await observeDigest(admin, { userId, phase: result.phase, searchComplete: result.searchComplete === true, recoveryEvidence: result.recoveryEvidence === true, failed: (result.phase === 'done' && result.papers > 0 && result.recoveryEvidence !== true) || result.phase === 'error' || result.phase === 'held' || result.phase === 'deferred' || claimLost })

  // A build that finished at or after the reader's hour is delivered now rather than on the
  // next tick. One that finished early waits for the hour. A run that lost its claim may
  // not own what is stored, so it delivers nothing.
  if (finished && !claimLost) await deliverDue(admin, deps.email, [{ ...picked.row, last_run_at: now.toISOString() }], now)
  return json(200, { ran: true, user_id: userId, ...result, claimLost, spend, log })
}
