const SAFETY_ALERTS = {
  worker: {
    subject: 'a digest worker stopped mid-run',
    text: 'A digest run stopped without finishing. A later run usually picks it up.\nCheck the digest-run function logs for "CPU Time exceeded". At most one of these is sent per day, so there may be more than one.',
  },
  hold: {
    subject: "an unresolved charge is blocking a reader's digests",
    text: "A paid digest step has no confirmed, released outcome. That reader's scheduled digests and Run now stay blocked until it is resolved.\nRun supabase/ops/spending_health.sql (finding scheduler_held), then follow docs/SPENDING_CONTRACT.md.",
  },
}
// No raw error text, account identifier, email, NPI, paper, or event payload enters mail.
export function incidentEmail(event) {
  // A new-feedback notice: only that feedback arrived and when. The text, sender and
  // account stay behind the admin sign-in (Settings > Beta admin).
  if (event?.check === 'feedback' && event?.kind === 'feedback') {
    const at = typeof event.observed_at === 'string' ? new Date(event.observed_at) : null
    if (!at || !Number.isFinite(at.getTime())) throw new Error('Invalid observation time')
    return { subject: 'Verastar: new beta feedback', text: `New beta feedback arrived.\nTime: ${at.toISOString()}\nRead it in Settings > Beta admin: https://verastar.papertrellis.com/` }
  }
  // Two alerts with no recovery (20261201191000_digest_safety_alerts.sql): what happened and
  // where to look, with no account, amount or reservation.
  if (Object.hasOwn(SAFETY_ALERTS, event?.check ?? '') && event.kind === 'incident') {
    const at = typeof event.observed_at === 'string' ? new Date(event.observed_at) : null
    if (!at || !Number.isFinite(at.getTime())) throw new Error('Invalid observation time')
    const { subject, text } = SAFETY_ALERTS[event.check]
    return { subject: `Verastar: ${subject}`, text: `${text}\nAlert time: ${at.toISOString()}` }
  }
  if (!['signup', 'digest', 'heartbeat', 'schedule'].includes(event?.check) || !['incident', 'recovery'].includes(event?.kind)) throw new Error('Invalid alert')
  const observed = typeof event.observed_at === 'string' ? new Date(event.observed_at) : null
  if (!observed || !Number.isFinite(observed.getTime())) throw new Error('Invalid observation time')
  const label = event.kind === 'incident' ? 'Needs attention' : 'Recovered'
  return { subject: `Verastar: ${event.check} — ${label}`, text: `Status: ${event.check} — ${label}\nTime: ${observed.toISOString()}\nDashboard: https://verastar.papertrellis.com/` }
}
export async function runMonitor({ rpc, sendMail, enabled = false }) {
  const tick = await rpc('beta_monitor_tick')
  if (tick.error) return { ok: false, stage: 'checks' }
  if (!enabled || !sendMail) return { ok: true, delivery: 'disabled' }
  const { data: event, error } = await rpc('beta_alert_claim')
  if (error) return { ok: false, stage: 'claim' }
  if (!event) return { ok: true, delivery: 'idle' }
  let sent = false
  try { await sendMail({ ...incidentEmail(event), id: event.id }); sent = true } catch { /* content intentionally discarded */ }
  const saved = await rpc('beta_alert_finish', { p_id: event.id, p_sent: sent })
  return { ok: sent && !saved.error, delivery: saved.error ? 'uncertain' : sent ? 'sent' : 'failed' }
}

export function monitorAuthorized(headers, serviceKey, cronSecret) {
  return Boolean((serviceKey && headers.get('authorization') === `Bearer ${serviceKey}`) ||
    (cronSecret && headers.get('x-cron-secret') === cronSecret))
}
export async function runDeliveryTest({ rpc, sendMail }) {
  const {data: observedAt,error} = await rpc('beta_alert_test_claim')
  if (error) return {ok:false,stage:'test-claim'}
  if (!observedAt) return {ok:true,delivery:'test-already-attempted'}
  const subject='Verastar: alert delivery test'
  const text=`Status: Alert delivery test\nTime: ${new Date(observedAt).toISOString()}\nDashboard: https://verastar.papertrellis.com/`
  let sent=false
  try { await sendMail({subject,text,id:'beta-alert-setup-test-20261015'}); sent=true } catch { /* never expose SMTP errors */ }
  const saved=await rpc('beta_alert_test_finish',{p_sent:sent})
  return {ok:sent&&!saved.error,delivery:saved.error?'uncertain':sent?'sent':'failed',subject,observed_at:observedAt}
}
