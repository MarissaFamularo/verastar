// The scheduled digest's handler (supabase/functions/digest-run/handler.js) against an
// in-memory database that mirrors the claim/fence RPC contract, with the REAL app facades
// (store.js, anthropic.js, evidenceCache.js) bound per request through AsyncLocalStorage —
// the same mechanism index.ts uses on Deno. The SQL behavior itself is proven against
// PostgreSQL in supabase/tests/; this file proves the handler and the isolation.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { AsyncLocalStorage } from 'node:async_hooks'
import Anthropic from '@anthropic-ai/sdk'
import { handleDigestRun, fencedStore, orderByAttempt, attemptsToday, ATTEMPTS_PER_DAY, FINISHING_ATTEMPTS, mayFinishAtAttemptCap, PAUSE_EMAIL_WINDOW_DAYS } from '../../supabase/functions/digest-run/handler.js'
import { checkPaidRequest, requestFingerprint } from '../../supabase/functions/_shared/requestPolicy.js'
import { currentServerScope, installServerScope, serverRunUnresolved } from './serverScope.js'
import { store, getProfile } from './store.js'
import { getClient, MODELS, accessMode } from './anthropic.js'
import { storeCachedExtraction } from '../pipeline/evidenceCache.js'
import { makeSupabaseStore } from './storeSupabase.js'
import { PILOT_DIGEST_LIMIT } from '../pipeline/digestLimit.js'
import { fakeProvider } from './spendingFakes.js'
import { makeRpcLedger } from '../../supabase/functions/_shared/spending.js'
import { digestSubject } from '../../supabase/functions/_shared/digestEmail.js'
import { localClock } from '../../supabase/functions/model/logic.js'

const HASH = 'e'.repeat(64)
// A timezone in which the wall clock reads LOCAL_HOUR right now. Etc/GMT+N is UTC-N.
const LOCAL_HOUR = 11
const TZ = (() => { const d = new Date().getUTCHours() - LOCAL_HOUR; return d === 0 ? 'Etc/GMT' : d > 0 ? `Etc/GMT+${d}` : `Etc/GMT-${-d}` })()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const als = new AsyncLocalStorage()

beforeAll(() => installServerScope(() => als.getStore() ?? null))
afterAll(() => installServerScope(null))

// --- an in-memory database with the claim/fence semantics of the migration --------------
function memoryDb({ users = ['A', 'B'], failRpc = {} } = {}) {
  const t = {
    // Every schedule's local hour is 11 right now (a fixed-offset zone chosen for the real
    // clock), so the gate's hour, lead and catch-up checks are deterministic.
    digest_schedules: users.map((u) => ({ user_id: u, enabled: true, hour_local: LOCAL_HOUR, timezone: TZ, claimed_at: null, claim_token: null, last_run_at: null, last_result: null, last_attempt_at: null, attempt_day: null, attempts_today: 0, unopened_streak: 0, paused_at: null, email_digest: true, delivered_day: null })),
    sponsored_accounts: users.map((u) => ({ user_id: u, active: true, ends_at: null })),
    kv: users.map((u) => ({ user_id: u, collection: 'profile', key: 'me', value: { onboarded: true, name: u } })),
    evidence_cache_trusted: [],
    events: [],
    reservations: [],
    beta_survey_responses: [],
  }
  let tokens = 0
  const rpcCalls = []
  let pubmedBlocked = false
  const rpcs = {
    digest_inactivity_update: (a) => {
      const row = t.digest_schedules.find((r) => r.user_id === a.p_user_id && r.claim_token === a.p_token)
      const record = t.kv.find((r) => r.user_id === a.p_user_id && r.collection === 'digests' && r.key === 'daily:latest')?.value
      if (!row || !row.enabled || row.unopened_streak !== a.p_expected_streak ||
          (row.inactivity_counted_at ?? null) !== a.p_expected_counted_at || (row.paused_at ?? null) !== a.p_expected_paused_at ||
          (row.engaged_at ?? null) !== a.p_expected_engaged_at || JSON.stringify(inactivityRecordVersion(record)) !== JSON.stringify(a.p_expected_record)) return false
      Object.assign(row, { unopened_streak: a.p_streak, inactivity_counted_at: a.p_counted_at,
        ...(a.p_pause ? { paused_at: new Date().toISOString(), claim_token: null, claimed_at: null } : a.p_clear_pause ? { paused_at: null } : {}) })
      return true
    },
    // 20261201190000_digest_briefs.sql: the gate's fields only, one row per saved digest.
    digest_briefs: ({ p_user_ids }) => t.kv
      .filter((r) => p_user_ids.includes(r.user_id) && r.collection === 'digests' && r.key === 'daily:latest')
      .map(({ user_id, value }) => {
        const v = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
        return { user_id, run_by: v.runBy ?? null, ran_at: v.ranAt ?? null, saved_at: v.savedAt ?? null,
          opened_at: v.openedAt ?? null, phase: v.server?.phase ?? null, has_papers: Array.isArray(v.results) && v.results.length > 0 }
      }),
    pubmed_search_claim: () => pubmedBlocked ? null : 'pubmed-token',
    pubmed_search_finish: ({ p_outcome }) => { pubmedBlocked = p_outcome === 'unavailable'; return true },
    beta_digest_observe: () => null,
    digest_claim_defer: ({ p_user_id, p_token, p_result }) => {
      const row = t.digest_schedules.find((r) => r.user_id === p_user_id && r.claim_token === p_token)
      if (!row) return false
      Object.assign(row, { claim_token: null, claimed_at: null, last_result: p_result, last_attempt_at: new Date().toISOString() })
      return true
    },
    spend_status: () => ({ allowed: true, reason: null }),
    // spend_reserve's claim contract: a scheduler attempt must present the current token,
    // and admission renews the lease (same transaction in SQL).
    spend_reserve: (a) => {
      const dup = t.reservations.find((r) => r.user_id === a.p_user_id && r.request_id === a.p_request_id)
      if (dup) return { status: dup.fingerprint === a.p_fingerprint ? 'duplicate' : 'mismatch' }
      if (a.p_source === 'scheduler') {
        const row = t.digest_schedules.find((r) => r.user_id === a.p_user_id && r.claim_token && r.claim_token === a.p_claim_token)
        if (!row) return { status: 'denied', reason: 'claim_lost' }
        row.claimed_at = new Date().toISOString()
      }
      const id = `res-${t.reservations.length + 1}`
      t.reservations.push({ id, user_id: a.p_user_id, request_id: a.p_request_id, fingerprint: a.p_fingerprint, source: a.p_source, purpose: a.p_purpose, claim_token: a.p_claim_token, state: 'reserved' })
      return { status: 'reserved', reservation_id: id }
    },
    spend_settle: (a) => { const r = t.reservations.find((x) => x.id === a.p_reservation_id); r.state = 'settled'; r.actual = a.p_actual_micro; return { status: 'settled' } },
    spend_mark_ambiguous: (a) => { const r = t.reservations.find((x) => x.id === a.p_reservation_id); r.state = 'ambiguous'; return { status: 'ambiguous' } },
    spend_release: (a) => {
      const r = t.reservations.find((x) => x.id === a.p_reservation_id)
      if (!r) return { status: 'not_found' }
      if (r.state === 'released') return { status: 'already_released' }
      if (r.state !== 'reserved') return { status: 'unchanged', state: r.state }
      r.state = 'released'
      r.actual = 0
      return { status: 'released' }
    },
    digest_claim: ({ p_user_id, p_stale_seconds }) => {
      const row = t.digest_schedules.find((r) => r.user_id === p_user_id && r.enabled)
      if (!row) return null
      if (row.claimed_at && Date.now() - Date.parse(row.claimed_at) < p_stale_seconds * 1000) return null
      row.claimed_at = new Date().toISOString()
      row.claim_token = `tok-${++tokens}`
      return row.claim_token
    },
    // Every finish stamps the attempt (20261014121000_digest_attempts.sql): last_attempt_at,
    // and attempts_today reset on the first finish of a new local day.
    digest_claim_finish: ({ p_user_id, p_token, p_finished, p_result }) => {
      const row = t.digest_schedules.find((r) => r.user_id === p_user_id && r.claim_token === p_token)
      if (!row) return false
      const now = new Date()
      const day = now.toISOString().slice(0, 10)
      Object.assign(row, {
        claimed_at: null, claim_token: null,
        ...(p_finished ? { last_run_at: now.toISOString() } : {}), ...(p_result ? { last_result: p_result } : {}),
        last_attempt_at: now.toISOString(), attempts_today: row.attempt_day === day ? (row.attempts_today || 0) + 1 : 1, attempt_day: day,
      })
      return true
    },
    // A claim taken but not used: cleared, nothing stamped.
    digest_claim_release: ({ p_user_id, p_token }) => {
      const row = t.digest_schedules.find((r) => r.user_id === p_user_id && r.claim_token === p_token)
      if (!row) return false
      Object.assign(row, { claimed_at: null, claim_token: null })
      return true
    },
    scheduler_kv_write: ({ p_user_id, p_token, p_collection, p_key, p_value, p_delete }) => {
      if (p_collection === 'papers') throw new Error('the scheduler never writes library papers')
      const row = t.digest_schedules.find((r) => r.user_id === p_user_id && r.claim_token === p_token)
      if (!row) return false
      const i = t.kv.findIndex((r) => r.user_id === p_user_id && r.collection === p_collection && r.key === p_key)
      if (p_delete) { if (i >= 0) t.kv.splice(i, 1) } else if (i >= 0) t.kv[i].value = p_value
      else t.kv.push({ user_id: p_user_id, collection: p_collection, key: p_key, value: p_value })
      row.claimed_at = new Date().toISOString()
      return true
    },
  }
  const from = (table) => {
    const filters = []
    let op = 'select'
    let payload = null
    let selected = '*'
    const rows = () => t[table].filter((r) => filters.every((f) => f(r)))
    const chain = {
      select: (columns = '*') => { selected = columns; return chain },
      eq: (k, v) => { filters.push((r) => r[k] === v); return chain },
      in: (k, vs) => { filters.push((r) => vs.includes(r[k])); return chain },
      is: (k, v) => { filters.push((r) => (r[k] ?? null) === v); return chain },
      // Rows inserted here carry no ts; the real column defaults to now().
      gte: (k, v) => { filters.push((r) => (r[k] ?? new Date().toISOString()) >= v); return chain },
      limit: () => chain,
      order: () => chain,
      range: async () => ({ data: rows().map((r) => ({ value: r.value, key: r.key })), error: null }),
      maybeSingle: async () => { await sleep(1); return { data: rows()[0] ?? null, error: null } },
      update: (p) => { op = 'update'; payload = p; return chain },
      insert: (row) => { t[table].push(row); return Promise.resolve({ error: null }) },
      upsert: (row) => { t[table].push(row); return Promise.resolve({ error: null }) },
      then: (res, rej) => {
        if (op === 'update') {
          const hit = rows(); for (const r of hit) Object.assign(r, payload)
          const data = hit.map((r) => selected === '*' ? { ...r } : Object.fromEntries(selected.split(',').map((key) => [key.trim(), r[key.trim()]])))
          return Promise.resolve({ data, error: null }).then(res, rej)
        }
        return sleep(1).then(() => ({ data: rows(), error: null })).then(res, rej)
      },
    }
    return chain
  }
  const admin = {
    from,
    rpc: async (name, args) => {
      rpcCalls.push(name)
      await sleep(1)
      if (failRpc[name]) return { data: null, error: new Error(`${name} unavailable`) }
      return { data: rpcs[name](args), error: null }
    },
  }
  return { admin, t, rpcCalls }
}

// A run that drives the real facades with awaits between every step.
async function facadeRun() {
  const profile = await getProfile()
  await sleep(Math.random() * 10)
  const res = await getClient().messages.create({ model: MODELS.fast, max_tokens: 16, messages: [{ role: 'user', content: `paper for ${profile.name}` }] })
  await sleep(Math.random() * 10)
  await store.put('digests', 'daily:latest', { owner: profile.name, mode: accessMode(), msg: res.id, runBy: 'scheduler', server: { phase: 'done' }, results: [] })
  await storeCachedExtraction({ pmid: `pmid-${profile.name}`, hash: HASH, tier: 'full_text', extraction: { for: profile.name }, model: MODELS.extraction })
  return { phase: 'done', papers: 0, read: 1 }
}

const PROV = { writer: 'digest-run', bundle_source_sha256: 'b'.repeat(64) }

function deps(db, { ledger = makeRpcLedger(db.admin), provider = fakeProvider((n) => ({ body: { id: `msg_${n}`, type: 'message', role: 'assistant', model: MODELS.fast, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 2 } } })), run = facadeRun, user = null } = {}) {
  return {
    ledger,
    provider,
    deps: {
      cronSecret: 'cron',
      getUser: async () => user,
      admin: db.admin,
      ledger,
      dispatch: provider.dispatch,
      app: { makeSupabaseStore, schedulerMayRun: () => true, runDailyDigest: run },
      makeClient: (fetch) => new Anthropic({ apiKey: 'sponsor-guarded', fetch, maxRetries: 0 }),
      runInScope: (scope, fn) => als.run(scope, fn),
      provenance: PROV,
    },
  }
}
const cron = () => new Request('https://fn/digest-run', { method: 'POST', headers: { 'x-cron-secret': 'cron' } })
const manual = () => new Request('https://fn/digest-run', { method: 'POST', headers: { authorization: 'Bearer u' }, body: '{}' })

describe('account isolation', () => {
  it('two accounts interleaved at every await keep their own storage, spend and cache attribution', async () => {
    const db = memoryDb()
    const h = deps(db)
    const [r1, r2] = await Promise.all([handleDigestRun(cron(), h.deps), handleDigestRun(cron(), h.deps)])
    const bodies = [await r1.json(), await r2.json()]
    expect(bodies.map((b) => b.user_id).sort()).toEqual(['A', 'B'])
    for (const u of ['A', 'B']) {
      const latest = db.t.kv.find((r) => r.user_id === u && r.key === 'daily:latest').value
      expect(latest).toMatchObject({ owner: u, mode: 'server' })
      expect(db.t.evidence_cache_trusted.find((r) => r.pmid === `pmid-${u}`)).toMatchObject({ created_by: u, extraction: { for: u }, provenance: { writer: 'digest-run' } })
    }
    // Each provider attempt was reserved against the account whose prompt it carried.
    expect(h.provider.sent).toHaveLength(2)
    for (const sent of h.provider.sent) {
      const owner = sent.messages[0].content.split(' ').pop()
      const fp = await requestFingerprint(checkPaidRequest(sent).forwardText, 'scheduled-digest')
      expect(db.t.reservations.find((r) => r.fingerprint === fp).user_id).toBe(owner)
    }
    expect(db.t.reservations.every((r) => r.state === 'settled' && r.source === 'scheduler' && r.claim_token)).toBe(true)
    expect(db.t.digest_schedules.every((r) => r.claim_token === null && r.last_run_at)).toBe(true)
  })

  it('positive control: the old module-global binding leaks across interleaved accounts', async () => {
    let current = null
    installServerScope(() => current)
    try {
      const db = memoryDb()
      const h = deps(db)
      h.deps.runInScope = (scope, fn) => { current = scope; return fn() }
      await Promise.all([handleDigestRun(cron(), h.deps), handleDigestRun(cron(), h.deps)])
      const owners = ['A', 'B'].map((u) => db.t.kv.find((r) => r.user_id === u && r.key === 'daily:latest')?.value?.owner)
      expect(owners).not.toEqual(['A', 'B'])
    } finally {
      installServerScope(() => als.getStore() ?? null)
    }
  })

  it('outside a scope, the facades refuse instead of using any account', async () => {
    await expect(Promise.resolve().then(() => store.get('profile', 'me'))).rejects.toThrow(/outside an account scope/)
    expect(() => getClient()).toThrow(/outside an account scope/)
    expect(() => accessMode()).toThrow(/outside an account scope/)
  })
})

describe('claims', () => {
  it('two overlapping runs for one account: exactly one runs', async () => {
    const db = memoryDb({ users: ['A'] })
    let runs = 0
    const h = deps(db, { user: { id: 'A' }, run: async () => { runs++; await sleep(30); return { phase: 'done', papers: 0, read: 0 } } })
    const [r1, r2] = await Promise.all([handleDigestRun(manual(), h.deps), handleDigestRun(manual(), h.deps)])
    const out = [await r1.json(), await r2.json()]
    expect(runs).toBe(1)
    expect(out.filter((o) => o.ran)).toHaveLength(1)
    expect(out.find((o) => !o.ran).reason).toBe('already running')
  })
  it('cron and a manual run race for one account: exactly one runs and exactly one paid request goes out', async () => {
    const db = memoryDb({ users: ['A'] })
    let runs = 0
    const h = deps(db, { user: { id: 'A' }, run: async () => { runs++; await sleep(30); return facadeRun() } })
    await Promise.all([handleDigestRun(cron(), h.deps), handleDigestRun(manual(), h.deps)])
    expect(runs).toBe(1)
    expect(h.provider.sent).toHaveLength(1)
    expect(db.t.reservations).toHaveLength(1)
  })

  // Codex review reproduction (2026-10-09), inverted: the claim is replaced just before the
  // stale worker's next paid call. It must make ZERO provider requests.
  it('a stale claim cannot dispatch a paid request', async () => {
    const db = memoryDb({ users: ['A'] })
    const h = deps(db, { run: async () => {
      db.t.digest_schedules[0].claim_token = 'successor-token'
      await getClient().messages.create({ model: MODELS.fast, max_tokens: 16, messages: [{ role: 'user', content: 'stale worker' }] })
      return { phase: 'done', papers: 0, read: 0 }
    } })
    const out = await (await handleDigestRun(cron(), h.deps)).json()
    expect(h.provider.sent).toHaveLength(0)
    expect(db.t.reservations).toHaveLength(0)
    expect(out.claimLost).toBe(true)
    expect(out.spend).toMatchObject({ dispatched: 0, halted: 'claim_lost', outcomes: ['claim_lost'] })
    expect(db.t.digest_schedules[0].claim_token).toBe('successor-token')
  })

  it('an admitted slow attempt renews the lease, so a takeover during it is refused', async () => {
    const db = memoryDb({ users: ['A'] })
    let release
    const gate = new Promise((r) => { release = r })
    const provider = fakeProvider(() => ({ body: { id: 'msg_slow', type: 'message', role: 'assistant', model: MODELS.fast, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } } }))
    const slowDispatch = async (...a) => { await gate; return provider.dispatch(...a) }
    let second
    const h = deps(db, { run: async () => {
      // The worker has been quiet long enough for its claim to look stale...
      db.t.digest_schedules[0].claimed_at = new Date(Date.now() - 10 * 60_000).toISOString()
      const call = getClient().messages.create({ model: MODELS.fast, max_tokens: 16, messages: [{ role: 'user', content: 'slow' }] })
      // ...but admitting this attempt renewed it, so a tick arriving mid-call cannot take over.
      await sleep(20)
      second = await (await handleDigestRun(cron(), { ...h.deps, dispatch: provider.dispatch })).json()
      release()
      await call
      return { phase: 'done', papers: 0, read: 1 }
    } })
    h.deps.dispatch = slowDispatch
    const first = await (await handleDigestRun(cron(), h.deps)).json()
    expect(second).toMatchObject({ ran: false, reason: 'already running' })
    expect(first).toMatchObject({ ran: true, claimLost: false })
    expect(provider.sent).toHaveLength(1)
  })

  it('after a takeover, the old worker\'s retry is refused without dispatch', async () => {
    const db = memoryDb({ users: ['A'] })
    const h = deps(db, { run: async () => {
      await getClient().messages.create({ model: MODELS.fast, max_tokens: 16, messages: [{ role: 'user', content: 'first' }] })
      db.t.digest_schedules[0].claim_token = 'successor-token'
      for (let i = 0; i < 3; i++) await getClient().messages.create({ model: MODELS.fast, max_tokens: 16, messages: [{ role: 'user', content: `retry ${i}` }] }).catch(() => {})
      return { phase: 'done', papers: 0, read: 1 }
    } })
    const out = await (await handleDigestRun(cron(), h.deps)).json()
    expect(h.provider.sent.map((b) => b.messages[0].content)).toEqual(['first'])
    expect(db.t.reservations).toHaveLength(1)
    expect(out.spend.halted).toBe('claim_lost')
    expect(out.claimLost).toBe(true)
  })
  it('a stale owner cannot overwrite its successor or clear its claim', async () => {
    const db = memoryDb({ users: ['A'] })
    const h = deps(db, {
      run: async () => {
        await store.put('digests', 'daily:latest', { v: 'first write', runBy: 'scheduler', server: { phase: 'reading' } })
        // This worker stalls; the claim goes stale and a successor takes over and writes.
        const row = db.t.digest_schedules[0]
        row.claim_token = 'successor'
        db.t.kv.find((r) => r.key === 'daily:latest').value = { v: 'successor' }
        await store.put('digests', 'daily:latest', { v: 'stale overwrite' })
        return { phase: 'done', papers: 0, read: 0 }
      },
    })
    const out = await (await handleDigestRun(cron(), h.deps)).json()
    expect(out.phase).toBe('error')
    expect(out.note).toMatch(/claim lost/)
    expect(out.claimLost).toBe(true)
    expect(db.t.kv.find((r) => r.key === 'daily:latest').value).toEqual({ v: 'successor' })
    expect(db.t.digest_schedules[0].claim_token).toBe('successor')
  })
  it('a failed claim RPC stops before any work', async () => {
    const db = memoryDb({ users: ['A'], failRpc: { digest_claim: true } })
    let runs = 0
    const res = await handleDigestRun(cron(), deps(db, { run: async () => { runs++ } }).deps)
    expect(res.status).toBe(503)
    expect(runs).toBe(0)
  })
  it('a failed spending preflight stops before claiming', async () => {
    const db = memoryDb({ users: ['A'], failRpc: { spend_status: true } })
    const res = await handleDigestRun(cron(), deps(db, { run: async () => { throw new Error('must not run') } }).deps)
    expect(res.status).toBe(503)
    expect(db.rpcCalls).not.toContain('digest_claim')
  })
  it('an account whose spending is stopped is skipped without a claim', async () => {
    const db = memoryDb({ users: ['A'] })
    db.admin.rpc = ((orig) => async (name, args) => (name === 'spend_status' ? { data: { allowed: false, reason: 'spending_paused' }, error: null } : orig(name, args)))(db.admin.rpc)
    const out = await (await handleDigestRun(cron(), deps(db).deps)).json()
    expect(out).toMatchObject({ ran: false, reason: 'spending stopped: spending_paused' })
    expect(db.t.digest_schedules[0]).toMatchObject({ claim_token: null, last_result: 'skipped: spending_paused' })
  })
  it('re-checks the gate after claiming and releases the claim if another tick already finished', async () => {
    const db = memoryDb({ users: ['A'] })
    let runs = 0
    // Between the gate read and the claim, another tick saved today's digest.
    db.admin.rpc = ((orig) => async (name, args) => {
      if (name === 'digest_claim') db.t.kv.push({ user_id: 'A', collection: 'digests', key: 'daily:latest', value: { results: [{}], ranAt: new Date().toISOString(), runBy: 'scheduler', server: { phase: 'done' } } })
      return orig(name, args)
    })(db.admin.rpc)
    const out = await (await handleDigestRun(cron(), deps(db, { run: async () => { runs++ } }).deps)).json()
    expect(runs).toBe(0)
    expect(out.ran).toBe(false)
    expect(db.t.digest_schedules[0].claim_token).toBeNull()
  })
  it('unauthenticated manual calls are refused', async () => {
    expect((await handleDigestRun(manual(), deps(memoryDb()).deps)).status).toBe(401)
  })

  it('a manual run provisions an enabled schedule when a sponsored account has none', async () => {
    const db = memoryDb({ users: ['A'] })
    db.t.digest_schedules.length = 0
    const req = new Request('https://fn/digest-run', { method: 'POST', headers: { authorization: 'Bearer u' }, body: JSON.stringify({ timezone: 'America/Los_Angeles' }) })
    const out = await (await handleDigestRun(req, deps(db, { user: { id: 'A' }, run: async () => ({ phase: 'done', papers: 1, read: 1 }) }).deps)).json()
    expect(out).toMatchObject({ ran: true, phase: 'done', user_id: 'A' })
    expect(db.t.digest_schedules).toEqual([expect.objectContaining({ user_id: 'A', enabled: true, hour_local: 6, timezone: 'America/Los_Angeles' })])
  })

  it('a manual run falls back to New York when the timezone is not real', async () => {
    const db = memoryDb({ users: ['A'] })
    db.t.digest_schedules.length = 0
    const req = new Request('https://fn/digest-run', { method: 'POST', headers: { authorization: 'Bearer u' }, body: JSON.stringify({ timezone: 'Not/AZone' }) })
    const out = await (await handleDigestRun(req, deps(db, { user: { id: 'A' }, run: async () => ({ phase: 'empty', papers: 0, read: 0 }) }).deps)).json()
    expect(out.ran).toBe(true)
    expect(db.t.digest_schedules[0].timezone).toBe('America/New_York')
  })

  it('cron does not invent a schedule, and a manual run does not sponsor someone or turn a schedule back on', async () => {
    const bare = memoryDb({ users: ['A'] })
    bare.t.digest_schedules.length = 0
    expect(await (await handleDigestRun(cron(), deps(bare).deps)).json()).toMatchObject({ ran: false, reason: 'nothing due' })
    expect(bare.t.digest_schedules).toHaveLength(0)

    const outsider = memoryDb({ users: ['A'] })
    outsider.t.digest_schedules.length = 0
    outsider.t.sponsored_accounts.length = 0
    expect(await (await handleDigestRun(manual(), deps(outsider, { user: { id: 'A' } }).deps)).json()).toMatchObject({ ran: false, reason: 'nothing due' })
    expect(outsider.t.digest_schedules).toHaveLength(0)

    const off = memoryDb({ users: ['A'] })
    off.t.digest_schedules[0].enabled = false
    expect(await (await handleDigestRun(manual(), deps(off, { user: { id: 'A' }, run: async () => { throw new Error('must not run') } }).deps)).json()).toMatchObject({ ran: false, reason: 'nothing due' })
    expect(off.t.digest_schedules).toEqual([expect.objectContaining({ user_id: 'A', enabled: false })])
  })
})

describe('holds', () => {
  // A 2xx we cannot price is still a hold. A provider error releases the dollar hold
  // and is covered separately below.
  const failing = () => fakeProvider({
    status: 200,
    body: { id: 'msg_x', type: 'message', role: 'assistant', model: MODELS.fast, content: [{ type: 'text', text: '{}' }], stop_reason: 'end_turn' },
  })
  const attempt = () => getClient().messages.create({ model: MODELS.fast, max_tokens: 16, messages: [{ role: 'user', content: 'x' }] })

  it('an ambiguous attempt is visible to the runner, and a held tick neither finishes the day nor reports an error', async () => {
    const db = memoryDb({ users: ['A'] })
    let seen = 'unset'
    const run = async () => {
      await attempt().catch(() => {})
      seen = serverRunUnresolved()
      return { phase: 'held', papers: 0, read: 0, note: 'held' }
    }
    const out = await (await handleDigestRun(cron(), deps(db, { run, provider: failing() }).deps)).json()
    expect(seen).toBe('ambiguous')
    expect(out).toMatchObject({ ran: true, phase: 'held', spend: { dispatched: 1, halted: 'ambiguous', unresolved: 'ambiguous' } })
    expect(db.t.digest_schedules[0]).toMatchObject({ claim_token: null, last_run_at: null })
    expect(db.t.digest_schedules[0].last_result).toMatch(/^held:/)
    expect(db.t.events.at(-1).payload).toMatchObject({ phase: 'held', spend: { unresolved: 'ambiguous' } })
  })

  it('a run that throws after an unresolved attempt is reported as held, never as an error that will retry', async () => {
    const db = memoryDb({ users: ['A'] })
    const run = async () => { await attempt().catch(() => {}); throw new Error('save failed') }
    const out = await (await handleDigestRun(cron(), deps(db, { run, provider: failing() }).deps)).json()
    expect(out.phase).toBe('held')
    expect(out.note).toMatch(/held for operator review\. \(save failed\)/)
    expect(db.t.digest_schedules[0].last_run_at).toBeNull()
  })

  it('a digest that genuinely finished stays finished; the unresolved attempt is still reported', async () => {
    const db = memoryDb({ users: ['A'] })
    const run = async () => { await attempt().catch(() => {}); return { phase: 'done', papers: 2, read: 2 } }
    const out = await (await handleDigestRun(cron(), deps(db, { run, provider: failing() }).deps)).json()
    expect(out).toMatchObject({ phase: 'done', spend: { unresolved: 'ambiguous' } })
    expect(db.t.digest_schedules[0].last_run_at).not.toBeNull()
  })

  it('a release that comes back unchanged stops the run and keeps the hold', async () => {
    const db = memoryDb({ users: ['A'] })
    const orig = db.admin.rpc
    db.admin.rpc = async (name, args) => (name === 'spend_release' ? { data: { status: 'unchanged', state: 'reserved' }, error: null } : orig(name, args))
    const provider = fakeProvider({ status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'no' } } })
    let seen = 'unset'
    const run = async () => {
      await attempt().catch(() => {})
      seen = serverRunUnresolved()
      return { phase: 'reading', papers: 0, read: 0 }
    }
    const out = await (await handleDigestRun(cron(), deps(db, { run, provider }).deps)).json()
    expect(seen).toBe('release_failed')
    expect(out.phase).toBe('held')
    expect(out.spend).toMatchObject({ dispatched: 1, halted: 'release_failed', unresolved: 'release_failed' })
    expect(db.t.reservations.map((r) => r.state)).toEqual(['reserved'])
    expect(db.t.digest_schedules[0].last_run_at).toBeNull()
    expect(provider.sent).toHaveLength(1)
  })

  it('a provider error releases the hold and does not freeze the run', async () => {
    const db = memoryDb({ users: ['A'] })
    const provider = fakeProvider({ status: 500, body: { type: 'error', error: { type: 'api_error', message: 'fake provider failure' } } })
    let seen = 'unset'
    const run = async () => {
      await attempt().catch(() => {})
      seen = serverRunUnresolved()
      return { phase: 'reading', papers: 1, read: 1 }
    }
    const out = await (await handleDigestRun(cron(), deps(db, { run, provider }).deps)).json()
    expect(seen).toBeNull()
    expect(out).toMatchObject({ phase: 'reading', spend: { dispatched: 1, halted: null, unresolved: null } })
    expect(db.t.reservations.map((r) => r.state)).toEqual(['released'])
    expect(provider.sent).toHaveLength(1)
  })

  it('a refusal before dispatch (cap) is not an unresolved attempt', async () => {
    const db = memoryDb({ users: ['A'] })
    db.admin.rpc = ((orig) => async (name, args) => (name === 'spend_reserve' ? { data: { status: 'denied', reason: 'cap_day' }, error: null } : orig(name, args)))(db.admin.rpc)
    let seen = 'unset'
    const run = async () => { await attempt().catch(() => {}); seen = serverRunUnresolved(); return { phase: 'capped', papers: 0, read: 0 } }
    const out = await (await handleDigestRun(cron(), deps(db, { run }).deps)).json()
    expect(seen).toBeNull()
    expect(out).toMatchObject({ phase: 'capped', spend: { dispatched: 0, unresolved: null } })
  })

  it('a held account is skipped by cron and by a manual run before any claim or work', async () => {
    for (const request of [cron, manual]) {
      const db = memoryDb({ users: ['A'] })
      db.admin.rpc = ((orig) => async (name, args) => (name === 'spend_status' ? { data: { allowed: false, reason: 'unresolved_liability' }, error: null } : orig(name, args)))(db.admin.rpc)
      const d = deps(db, { run: async () => { throw new Error('must not run') }, user: { id: 'A' } })
      const out = await (await handleDigestRun(request(), d.deps)).json()
      expect(out).toMatchObject({ ran: false, reason: 'spending stopped: unresolved_liability' })
      expect(db.rpcCalls).not.toContain('digest_claim')
      expect(d.provider.sent).toHaveLength(0)
    }
  })
})

describe('fairness across the cohort', () => {
  const today = new Date().toISOString().slice(0, 10)
  const ago = (min) => new Date(Date.now() - min * 60_000).toISOString()

  it('orders never-attempted accounts first, then least recently attempted, keeping database order on ties', () => {
    const rows = [{ user_id: 'C', last_attempt_at: ago(5) }, { user_id: 'A', last_attempt_at: ago(60) }, { user_id: 'N1', last_attempt_at: null }, { user_id: 'N2' }, { user_id: 'B', last_attempt_at: ago(60) }]
    expect(orderByAttempt(rows).map((r) => r.user_id)).toEqual(['N1', 'N2', 'A', 'B', 'C'])
    expect(orderByAttempt(undefined)).toEqual([])
  })

  it('counts today\'s attempts only in the account\'s own day', () => {
    const now = new Date('2026-10-14T12:00:00Z')
    expect(attemptsToday({ timezone: 'UTC', attempt_day: '2026-10-14', attempts_today: 4 }, now)).toBe(4)
    expect(attemptsToday({ timezone: 'UTC', attempt_day: '2026-10-13', attempts_today: 4 }, now)).toBe(0)
    // 12:00 UTC is still 13 October in Honolulu? No: it is 02:00 on the 14th. In Auckland it is 01:00 on the 15th.
    expect(attemptsToday({ timezone: 'Pacific/Auckland', attempt_day: '2026-10-14', attempts_today: 4 }, now)).toBe(0)
    expect(attemptsToday({ timezone: 'Pacific/Auckland', attempt_day: '2026-10-15', attempts_today: 4 }, now)).toBe(4)
    expect(attemptsToday({ timezone: 'UTC', attempt_day: null, attempts_today: 9 }, now)).toBe(0)
    expect(attemptsToday(null, now)).toBe(0)
  })

  it('a cron tick stamps every finish, errors included, and the failing account goes to the back of the queue', async () => {
    const db = memoryDb({ users: ['A', 'B'] })
    const h = deps(db, { run: async () => { throw new Error('boom') } })
    const first = await (await handleDigestRun(cron(), h.deps)).json()
    expect(first).toMatchObject({ ran: true, user_id: 'A', phase: 'error' })
    const a = db.t.digest_schedules.find((r) => r.user_id === 'A')
    expect(a.last_attempt_at).toBeTruthy()
    expect(a).toMatchObject({ attempts_today: 1, attempt_day: today, last_run_at: null })
    const second = await (await handleDigestRun(cron(), h.deps)).json()
    expect(second).toMatchObject({ ran: true, user_id: 'B', phase: 'error' })
    const third = await (await handleDigestRun(cron(), h.deps)).json()
    expect(third.user_id).toBe('A')
    expect(db.t.digest_schedules.find((r) => r.user_id === 'A').attempts_today).toBe(2)
  })

  it('a claim released after the post-claim re-check is not an attempt', async () => {
    const db = memoryDb({ users: ['A'] })
    db.admin.rpc = ((orig) => async (name, args) => {
      if (name === 'digest_claim') db.t.kv.push({ user_id: 'A', collection: 'digests', key: 'daily:latest', value: { results: [{}], ranAt: new Date().toISOString(), runBy: 'scheduler', server: { phase: 'done' } } })
      return orig(name, args)
    })(db.admin.rpc)
    const out = await (await handleDigestRun(cron(), deps(db, { run: async () => { throw new Error('must not run') } }).deps)).json()
    expect(out.ran).toBe(false)
    expect(db.rpcCalls).toContain('digest_claim_release')
    expect(db.rpcCalls).not.toContain('digest_claim_finish')
    expect(db.t.digest_schedules[0]).toMatchObject({ claim_token: null, last_attempt_at: null, attempts_today: 0 })
  })

  it('an account at the day\'s attempt cap is skipped by cron so the cohort still runs, and reached again on a manual press', async () => {
    const db = memoryDb({ users: ['A', 'B'] })
    Object.assign(db.t.digest_schedules[0], { last_attempt_at: ago(3), attempt_day: today, attempts_today: ATTEMPTS_PER_DAY })
    let ranFor = []
    const h = deps(db, { user: { id: 'A' }, run: async () => { ranFor.push(await getProfile().then((p) => p.name)); return { phase: 'done', papers: 1, read: 1 } } })
    const out = await (await handleDigestRun(cron(), h.deps)).json()
    expect(out).toMatchObject({ ran: true, user_id: 'B' })
    expect(ranFor).toEqual(['B'])
    // With the cohort done for the day, the capped account is the reason, not 'nothing due'.
    db.t.digest_schedules[1].enabled = false
    const again = await (await handleDigestRun(cron(), h.deps)).json()
    expect(again).toMatchObject({ ran: false, reason: 'attempt cap reached' })
    expect(db.rpcCalls.filter((n) => n === 'digest_claim')).toHaveLength(1)
    // The reader's own press is not capped.
    const mine = await (await handleDigestRun(manual(), h.deps)).json()
    expect(mine).toMatchObject({ ran: true, user_id: 'A' })
    expect(db.t.digest_schedules[0].attempts_today).toBe(ATTEMPTS_PER_DAY + 1)
  })

  it('one short of the cap still runs', async () => {
    const db = memoryDb({ users: ['A'] })
    Object.assign(db.t.digest_schedules[0], { attempt_day: today, attempts_today: ATTEMPTS_PER_DAY - 1 })
    const out = await (await handleDigestRun(cron(), deps(db, { run: async () => ({ phase: 'reading', papers: 0, read: 1 }) }).deps)).json()
    expect(out).toMatchObject({ ran: true, user_id: 'A' })
  })

  it('yesterday\'s attempts do not count', async () => {
    const db = memoryDb({ users: ['A'] })
    Object.assign(db.t.digest_schedules[0], { attempt_day: '2000-01-01', attempts_today: 99 })
    const out = await (await handleDigestRun(cron(), deps(db, { run: async () => ({ phase: 'done', papers: 0, read: 0 }) }).deps)).json()
    expect(out).toMatchObject({ ran: true, user_id: 'A' })
    expect(db.t.digest_schedules[0]).toMatchObject({ attempts_today: 1, attempt_day: today })
  })
})

describe('the fenced store', () => {
  it('never writes library papers and never clears', async () => {
    const db = memoryDb({ users: ['A'] })
    const s = fencedStore(makeSupabaseStore({ client: db.admin, userId: 'A' }), { admin: db.admin, userId: 'A', token: 'x' })
    await expect(s.put('papers', '1', {})).rejects.toThrow(/never writes library papers/)
    await expect(s.clear('digests')).rejects.toThrow()
  })
})

// --- unopened digests: counted and paused, never a silent freeze --------------------------
import { nextUnopenedStreak, inactivityState, inactivityRecordVersion, pauseMayResume, PAUSE_AFTER_UNOPENED, PAUSED_REASON } from '../../supabase/functions/digest-run/handler.js'

const YESTERDAY = new Date(Date.now() - 36 * 3600 * 1000).toISOString()
function seedDigest(db, u, { opened = false, papers = 2, phase = 'done', runBy = 'scheduler', streak = 0, pausedAt = null } = {}) {
  db.t.kv.push({ user_id: u, collection: 'digests', key: 'daily:latest', value: { kind: 'daily', runBy, server: { phase }, ranAt: YESTERDAY, savedAt: YESTERDAY, openedAt: opened ? YESTERDAY : null, results: Array.from({ length: papers }, (_, i) => ({ paper: { id: `old${i}`, title: `Old ${i}` } })), triaged: {} } })
  Object.assign(db.t.digest_schedules.find((r) => r.user_id === u), { last_run_at: YESTERDAY, unopened_streak: streak, paused_at: pausedAt })
}
// A run that stores a finished digest with `papers` results, like the real runner does.
const doneRun = (papers) => async () => {
  const profile = await getProfile()
  const results = Array.from({ length: papers }, (_, i) => ({ paper: { id: `p${i}`, pmid: `p${i}`, title: `Paper ${i} for ${profile.name}`, author: 'A et al.', journal: 'J', year: '2026' }, citation: { url: `https://pubmed.ncbi.nlm.nih.gov/p${i}/` } }))
  await store.put('digests', 'daily:latest', { kind: 'daily', runBy: 'scheduler', server: { phase: 'done' }, ranAt: new Date().toISOString(), openedAt: null, results, triaged: { p0: { finding: 'Finding one.', check: { verdict: 'supported' }, relevance: 'Your first north star.' } }, searchContext: { days: 3 } })
  return { phase: 'done', papers, read: papers }
}
function fakeEmail({ address = 'a@example.test', fail = false } = {}) {
  const sent = []
  return {
    sent,
    email: {
      appUrl: 'https://app.test',
      replyTo: 'marissa@example.test',
      getAddress: async () => address,
      send: async (m) => { if (fail) throw new Error('Resend 500: down'); sent.push(m); return { id: `em_${sent.length}` } },
    },
  }
}
const row = (db, u = 'A') => db.t.digest_schedules.find((r) => r.user_id === u)
const events = (db, type) => db.t.events.filter((e) => e.type === type)

describe('nextUnopenedStreak', () => {
  const finished = (openedAt, papers = 1) => ({ kind: 'daily', runBy: 'scheduler', server: { phase: 'done' }, ranAt: YESTERDAY, openedAt, results: Array.from({ length: papers }, () => ({})) })
  it('counts an unopened finished digest, resets on an opened one, ignores empty days and resumes', () => {
    expect(nextUnopenedStreak(finished(null), 2)).toBe(3)
    expect(nextUnopenedStreak(finished('2026-10-24T00:00:00Z'), 6)).toBe(0)
    expect(nextUnopenedStreak(finished(null, 0), 3)).toBe(3)
    expect(nextUnopenedStreak({ kind: 'daily', runBy: 'scheduler', server: { phase: 'reading' }, openedAt: null, results: [{}] }, 3)).toBe(3)
    expect(nextUnopenedStreak(null, 4)).toBe(4)
    expect(nextUnopenedStreak({ kind: 'weekend' }, 4)).toBe(4)
    expect(nextUnopenedStreak(finished(null), 'junk')).toBe(1)
  })
  it('a manual run means the reader is present', () => {
    expect(nextUnopenedStreak(finished(null), 6, { manual: true })).toBe(0)
  })
  it('engagement after the digest was built (an email click, a Settings save) resets it; before does not', () => {
    const built = { ...finished(null), ranAt: '2026-10-25T10:00:00Z' }
    expect(nextUnopenedStreak(built, 6, { engagedAt: '2026-10-25T11:30:00Z' })).toBe(0)
    expect(nextUnopenedStreak(built, 6, { engagedAt: '2026-10-25T10:00:00Z' })).toBe(0)
    expect(nextUnopenedStreak(built, 6, { engagedAt: '2026-10-24T11:30:00Z' })).toBe(7)
    expect(nextUnopenedStreak(built, 6, { engagedAt: null })).toBe(7)
    expect(nextUnopenedStreak(built, 6, { engagedAt: 'junk' })).toBe(7)
    // savedAt stands in for ranAt; a record with neither counts any engagement.
    expect(nextUnopenedStreak({ ...finished(null), ranAt: null, savedAt: '2026-10-25T10:00:00Z' }, 2, { engagedAt: '2026-10-24T00:00:00Z' })).toBe(3)
    expect(nextUnopenedStreak({ ...finished(null), ranAt: null }, 2, { engagedAt: '2020-01-01T00:00:00Z' })).toBe(0)
    // Engagement never touches an empty day or a run being resumed.
    expect(nextUnopenedStreak({ ...finished(null, 0), ranAt: '2026-10-25T10:00:00Z' }, 3, { engagedAt: '2026-10-25T11:00:00Z' })).toBe(3)
  })
  it('readerEngaged: opened in the app is enough on its own', () => {
    expect(readerEngaged({ openedAt: '2026-10-25T00:00:00Z', ranAt: '2026-10-26T00:00:00Z' }, null)).toBe(true)
    expect(readerEngaged({ ranAt: '2026-10-26T00:00:00Z' }, '2026-10-25T00:00:00Z')).toBe(false)
  })
})

// --- engagement outside the app: email clicks, the resume button, Settings --------------
import { readerEngaged } from '../../supabase/functions/digest-run/handler.js'
import { handleClick } from '../../supabase/functions/digest-click/handler.js'
import { handleResume } from '../../supabase/functions/digest-resume/handler.js'
import { clickUrl as signedClickUrl } from '../../supabase/functions/_shared/digestClick.js'
import { resumeUrl as signedResumeUrl } from '../../supabase/functions/_shared/unsubscribe.js'

describe('engagement outside the app', () => {
  const SECRET = 'a-long-enough-test-secret-value'
  const UID = '41fd38b0-c67e-4ce1-a647-3612fbc6010e'
  const FN = 'https://fn.test/functions/v1'
  it('a reader who only clicks links in the email is never counted as unopened', async () => {
    const db = memoryDb({ users: ['A'] })
    seedDigest(db, 'A', { streak: PAUSE_AFTER_UNOPENED - 1 })
    row(db).engaged_at = new Date(Date.parse(YESTERDAY) + 3600 * 1000).toISOString()
    const out = await (await handleDigestRun(cron(), deps(db, { run: doneRun(1) }).deps)).json()
    expect(out).toMatchObject({ ran: true, phase: 'done' })
    expect(row(db)).toMatchObject({ unopened_streak: 0, paused_at: null })
  })
  it('a click from before the digest was built does not count for it', async () => {
    const db = memoryDb({ users: ['A'] })
    seedDigest(db, 'A', { streak: 2 })
    row(db).engaged_at = new Date(Date.parse(YESTERDAY) - 3600 * 1000).toISOString()
    await handleDigestRun(cron(), deps(db, { run: doneRun(1) }).deps)
    expect(row(db).unopened_streak).toBe(3)
  })
  it('a click on a tracked link resumes a paused account on the next tick', async () => {
    const db = memoryDb({ users: [UID] })
    seedDigest(db, UID, { streak: PAUSE_AFTER_UNOPENED, pausedAt: YESTERDAY })
    expect(await (await handleDigestRun(cron(), deps(db, { run: doneRun(1) }).deps)).json()).toEqual({ ran: false, reason: PAUSED_REASON })
    const link = await signedClickUrl(FN, { userId: UID, kind: 'paper', paperId: 'old0', to: 'https://pubmed.ncbi.nlm.nih.gov/1/' }, SECRET)
    const res = await handleClick(new Request(link), { admin: db.admin, secret: SECRET })
    expect(res.status).toBe(302)
    expect(res.headers.get('Location')).toBe('https://pubmed.ncbi.nlm.nih.gov/1/')
    expect(events(db, 'digest_link_clicked')).toEqual([expect.objectContaining({ user_id: UID, payload: { paper_id: 'old0', kind: 'paper' } })])
    expect(row(db, UID).engaged_at).toBeTruthy()
    const out = await (await handleDigestRun(cron(), deps(db, { run: doneRun(1) }).deps)).json()
    expect(out).toMatchObject({ ran: true, phase: 'done' })
    expect(row(db, UID)).toMatchObject({ unopened_streak: 0, paused_at: null })
  })
  it('the pause email’s button resumes: pause cleared, streak 0, event logged, next tick runs', async () => {
    const db = memoryDb({ users: [UID] })
    seedDigest(db, UID, { streak: PAUSE_AFTER_UNOPENED, pausedAt: YESTERDAY })
    const res = await handleResume(new Request(await signedResumeUrl(FN, UID, SECRET)), { admin: db.admin, secret: SECRET })
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('Your digest is back on')
    expect(row(db, UID)).toMatchObject({ unopened_streak: 0, paused_at: null })
    expect(events(db, 'digest_resume_clicked')).toHaveLength(1)
    expect(await (await handleDigestRun(cron(), deps(db, { run: doneRun(1) }).deps)).json()).toMatchObject({ ran: true, phase: 'done' })
    expect(row(db, UID).unopened_streak).toBe(0)
  })
  it('doing nothing leaves a paused account paused', async () => {
    const db = memoryDb({ users: ['A'] })
    seedDigest(db, 'A', { streak: PAUSE_AFTER_UNOPENED, pausedAt: YESTERDAY })
    for (let i = 0; i < 3; i++) expect(await (await handleDigestRun(cron(), deps(db, { run: doneRun(1) }).deps)).json()).toEqual({ ran: false, reason: PAUSED_REASON })
    expect(row(db).paused_at).toBe(YESTERDAY)
  })
  it('emails carry tracked links and the pause email carries the signed resume button', async () => {
    const db = memoryDb({ users: ['A'] })
    const { email, sent } = fakeEmail()
    email.clickUrl = async (userId, l) => `${FN}/digest-click?u=${userId}&k=${l.kind}&p=${l.paperId}`
    email.resumeUrl = async (userId) => `${FN}/digest-resume?u=${userId}&t=r`
    const h = deps(db, { run: doneRun(2) }).deps
    h.email = email
    await handleDigestRun(cron(), h)
    expect(sent[0].text).toContain(`${FN}/digest-click?u=A&k=paper&p=p0`)
    expect(sent[0].text).toContain(`${FN}/digest-click?u=A&k=open&p=`)
    expect(sent[0].text).not.toContain('https://pubmed.ncbi.nlm.nih.gov/')

    const db2 = memoryDb({ users: ['A'] })
    seedDigest(db2, 'A', { streak: PAUSE_AFTER_UNOPENED - 1 })
    const h2 = deps(db2).deps
    h2.email = email
    await handleDigestRun(cron(), h2)
    const pause = sent[1]
    expect(pause.subject).toBe('Your Verastar digest is paused')
    expect(pause.text).toContain(`I like these digests! ${FN}/digest-resume?u=A&t=r`)
    expect(pause.text).toContain(`${FN}/digest-click?u=A&k=pause-open&p=`)
  })
  it('a link that fails to sign is sent untracked; the email still goes', async () => {
    const db = memoryDb({ users: ['A'] })
    const { email, sent } = fakeEmail()
    email.clickUrl = async () => { throw new Error('no secret') }
    const h = deps(db, { run: doneRun(1) }).deps
    h.email = email
    await handleDigestRun(cron(), h)
    expect(sent).toHaveLength(1)
    expect(sent[0].text).toContain('https://pubmed.ncbi.nlm.nih.gov/p0/')
  })
})

describe('unopened digests', () => {
  it('an unopened digest is replaced the next morning and counted, not frozen', async () => {
    const db = memoryDb({ users: ['A'] })
    seedDigest(db, 'A', { streak: 2 })
    const out = await (await handleDigestRun(cron(), deps(db, { run: doneRun(2) }).deps)).json()
    expect(out).toMatchObject({ ran: true, user_id: 'A', phase: 'done' })
    expect(row(db)).toMatchObject({ unopened_streak: 3, paused_at: null, claim_token: null })
    expect(db.t.kv.find((r) => r.key === 'daily:latest').value.results[0].paper.title).toBe('Paper 0 for A')
  })
  it('pauses at the threshold: no run, paused_at stamped once, one event, one email', async () => {
    const db = memoryDb({ users: ['A'] })
    seedDigest(db, 'A', { streak: PAUSE_AFTER_UNOPENED - 1 })
    const { email, sent } = fakeEmail()
    let runs = 0
    const h = deps(db, { run: async () => { runs++; return { phase: 'done', papers: 0, read: 0 } } }).deps
    h.email = email
    const first = await (await handleDigestRun(cron(), h)).json()
    expect(first).toEqual({ ran: false, reason: PAUSED_REASON })
    expect(runs).toBe(0)
    expect(row(db).paused_at).toBeTruthy()
    expect(row(db).unopened_streak).toBe(PAUSE_AFTER_UNOPENED)
    expect(events(db, 'digest_paused')).toEqual([expect.objectContaining({ user_id: 'A', payload: { streak: PAUSE_AFTER_UNOPENED } })])
    expect(sent).toEqual([expect.objectContaining({ to: 'a@example.test', subject: 'Your Verastar digest is paused' })])
    expect(sent[0].text).toContain('haven’t seen a click on your Verastar digest in a week')
    expect(sent[0].text).not.toContain('Hello, doctor')
    expect(events(db, 'digest_pause_emailed')).toHaveLength(1)
    // Later ticks stay quiet.
    const second = await (await handleDigestRun(cron(), h)).json()
    expect(second).toEqual({ ran: false, reason: PAUSED_REASON })
    expect(sent).toHaveLength(1)
    expect(events(db, 'digest_paused')).toHaveLength(1)
  })
  it('a dead claim cannot block the pause: cleared, paused once, one event, one email (2026-10-31 incident)', async () => {
    const db = memoryDb({ users: ['A'] })
    seedDigest(db, 'A', { streak: PAUSE_AFTER_UNOPENED - 1 })
    // A run took the account three days ago and died without finishing.
    Object.assign(row(db), { claimed_at: new Date(Date.now() - 3 * 86400 * 1000).toISOString(), claim_token: 'tok-dead' })
    const { email, sent } = fakeEmail()
    let runs = 0
    const h = deps(db, { run: async () => { runs++; return { phase: 'done', papers: 0, read: 0 } } }).deps
    h.email = email
    for (let i = 0; i < 5; i++) expect(await (await handleDigestRun(cron(), h)).json()).toEqual({ ran: false, reason: PAUSED_REASON })
    expect(runs).toBe(0)
    expect(row(db)).toMatchObject({ claim_token: null, claimed_at: null })
    expect(row(db).paused_at).toBeTruthy()
    expect(events(db, 'digest_paused')).toHaveLength(1)
    expect(events(db, 'digest_pause_emailed')).toHaveLength(1)
    expect(sent).toHaveLength(1)
    // The dead worker, if it ever wakes, has lost the account.
    expect((await db.admin.rpc('scheduler_kv_write', { p_user_id: 'A', p_token: 'tok-dead', p_collection: 'digests', p_key: 'x', p_value: {}, p_delete: false })).data).toBe(false)
  })
  describe('pause email hard cap', () => {
    const DAY = 86400 * 1000
    const pauseHandler = (db) => {
      const { email, sent } = fakeEmail()
      const h = deps(db, { run: async () => ({ phase: 'done', papers: 0, read: 0 }) }).deps
      h.email = email
      return { h, sent }
    }
    it('clearing a pause cannot repeatedly count the same old digest or resend its notice', async () => {
      const db = memoryDb({ users: ['A'] })
      seedDigest(db, 'A', { streak: PAUSE_AFTER_UNOPENED - 1 })
      const { h, sent } = pauseHandler(db)
      for (let i = 0; i < 5; i++) {
        await handleDigestRun(cron(), h)
        row(db).paused_at = null // whatever un-pauses the row, the email must not repeat
      }
      expect(events(db, 'digest_paused')).toHaveLength(1)
      expect(sent).toHaveLength(1)
      expect(events(db, 'digest_pause_emailed')).toHaveLength(1)
      expect(events(db, 'digest_pause_email_capped')).toHaveLength(0)
    })
    it('a pause email inside the window blocks the next one', async () => {
      const db = memoryDb({ users: ['A'] })
      seedDigest(db, 'A', { streak: PAUSE_AFTER_UNOPENED - 1 })
      db.t.events.push({ user_id: 'A', type: 'digest_pause_emailed', payload: {}, ts: new Date(Date.now() - (PAUSE_EMAIL_WINDOW_DAYS - 1) * DAY).toISOString() })
      const { h, sent } = pauseHandler(db)
      await handleDigestRun(cron(), h)
      expect(row(db).paused_at).toBeTruthy()
      expect(sent).toHaveLength(0)
      expect(events(db, 'digest_pause_email_capped')).toHaveLength(1)
    })
    it('a pause email older than the window does not block a new pause email', async () => {
      const db = memoryDb({ users: ['A'] })
      seedDigest(db, 'A', { streak: PAUSE_AFTER_UNOPENED - 1 })
      db.t.events.push({ user_id: 'A', type: 'digest_pause_emailed', payload: {}, ts: new Date(Date.now() - (PAUSE_EMAIL_WINDOW_DAYS + 1) * DAY).toISOString() })
      const { h, sent } = pauseHandler(db)
      await handleDigestRun(cron(), h)
      expect(sent).toHaveLength(1)
    })
    it("another reader's pause email does not block this one", async () => {
      const db = memoryDb({ users: ['A'] })
      seedDigest(db, 'A', { streak: PAUSE_AFTER_UNOPENED - 1 })
      db.t.events.push({ user_id: 'B', type: 'digest_pause_emailed', payload: {}, ts: new Date().toISOString() })
      const { h, sent } = pauseHandler(db)
      await handleDigestRun(cron(), h)
      expect(sent).toHaveLength(1)
    })
    it('fails closed: if the events log cannot be read, the account pauses but no email goes', async () => {
      const db = memoryDb({ users: ['A'] })
      seedDigest(db, 'A', { streak: PAUSE_AFTER_UNOPENED - 1 })
      const from = db.admin.from
      db.admin.from = (table) => {
        const chain = from(table)
        if (table !== 'events') return chain
        chain.gte = () => ({ limit: async () => ({ data: null, error: new Error('events unavailable') }) })
        return chain
      }
      const { h, sent } = pauseHandler(db)
      expect(await (await handleDigestRun(cron(), h)).json()).toEqual({ ran: false, reason: PAUSED_REASON })
      expect(row(db).paused_at).toBeTruthy()
      expect(sent).toHaveLength(0)
    })
  })
  it('a pause that loses the row to a new claim records and emails nothing', async () => {
    const db = memoryDb({ users: ['A'] })
    seedDigest(db, 'A', { streak: PAUSE_AFTER_UNOPENED - 1 })
    Object.assign(row(db), { claimed_at: new Date(Date.now() - 3 * 86400 * 1000).toISOString(), claim_token: 'tok-dead' })
    const rpc = db.admin.rpc
    db.admin.rpc = async (name, args) => {
      if (name === 'digest_inactivity_update') db.t.digest_schedules[0] = { ...row(db), claim_token: 'tok-new', claimed_at: new Date().toISOString() }
      return rpc(name, args)
    }
    const { email, sent } = fakeEmail()
    const h = deps(db).deps
    h.email = email
    expect(await (await handleDigestRun(cron(), h)).json()).toEqual({ ran: false, reason: 'inactivity state changed; will retry' })
    expect(row(db)).toMatchObject({ claim_token: 'tok-new', paused_at: null })
    expect(events(db, 'digest_paused')).toHaveLength(0)
    expect(sent).toHaveLength(0)
  })
  it('opening the digest resumes a paused account on the next tick and clears the pause', async () => {
    const db = memoryDb({ users: ['A'] })
    seedDigest(db, 'A', { streak: PAUSE_AFTER_UNOPENED - 1, pausedAt: YESTERDAY, opened: true })
    const out = await (await handleDigestRun(cron(), deps(db, { run: doneRun(1) }).deps)).json()
    expect(out).toMatchObject({ ran: true, phase: 'done' })
    expect(row(db)).toMatchObject({ unopened_streak: 0, paused_at: null })
  })
  it('"run now" resumes a paused account and resets the count', async () => {
    const db = memoryDb({ users: ['A'] })
    seedDigest(db, 'A', { streak: PAUSE_AFTER_UNOPENED, pausedAt: YESTERDAY })
    const out = await (await handleDigestRun(manual(), deps(db, { user: { id: 'A' }, run: doneRun(1) }).deps)).json()
    expect(out).toMatchObject({ ran: true, phase: 'done' })
    expect(row(db)).toMatchObject({ unopened_streak: 0, paused_at: null })
  })
  it('an empty day neither counts nor resets', async () => {
    const db = memoryDb({ users: ['A'] })
    seedDigest(db, 'A', { streak: 3, papers: 0 })
    const out = await (await handleDigestRun(cron(), deps(db, { run: doneRun(1) }).deps)).json()
    expect(out).toMatchObject({ ran: true })
    expect(row(db).unopened_streak).toBe(3)
  })
})

describe('delivery', () => {
  it('a digest finished at or after the hour is emailed on that tick, from the stored record, once', async () => {
    const db = memoryDb({ users: ['A'] })
    const { email, sent } = fakeEmail()
    const h = deps(db, { run: doneRun(2) }).deps
    h.email = email
    const out = await (await handleDigestRun(cron(), h)).json()
    expect(out).toMatchObject({ ran: true, phase: 'done', papers: 2 })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ to: 'a@example.test' })
    // The subject is the reader's local delivery day, not the top paper.
    expect(sent[0].subject).toBe(digestSubject(localClock(new Date(), TZ).day))
    expect(sent[0].text).toContain('Finding one.')
    expect(sent[0].text).toContain('Checked against the source text.')
    expect(sent[0].text).toContain('https://app.test/?src=digest-email')
    expect(sent[0].text).toContain(`for 11:00 am ${TZ}`)
    expect(sent[0].html).toContain('Paper 1 for A')
    expect(events(db, 'digest_emailed')).toEqual([expect.objectContaining({ user_id: 'A', payload: { papers: 2, survey: false, provider_id: 'em_1' } })])
    expect(row(db).delivered_day).toBeTruthy()
    // Later ticks: nothing to build (ran today), nothing to send (day delivered).
    expect((await (await handleDigestRun(cron(), h)).json()).ran).toBe(false)
    expect(sent).toHaveLength(1)
  })
  it('carries the day-30 survey line from day 30 after enrollment until a response is recorded', async () => {
    const DAY = 24 * 60 * 60 * 1000
    const send = async (enrolledDaysAgo, recorded = null) => {
      const db = memoryDb({ users: ['A'] })
      db.t.sponsored_accounts[0].created_at = new Date(Date.now() - enrolledDaysAgo * DAY).toISOString()
      if (recorded) db.t.beta_survey_responses.push({ user_id: 'A', wave: 'day30', status: recorded })
      const { email, sent } = fakeEmail()
      const h = deps(db, { run: doneRun(1) }).deps
      h.email = email
      await handleDigestRun(cron(), h)
      expect(sent).toHaveLength(1)
      // The digest_emailed event says whether the survey line went out with it.
      expect(events(db, 'digest_emailed')[0].payload.survey).toBe(sent[0].text.includes('survey=day30'))
      return sent[0]
    }
    const due = await send(31)
    expect(due.text).toContain('Five quick questions on how it’s going: https://app.test/?src=digest-email&survey=day30')
    expect(due.html).toContain('Answer the one-month survey')
    expect((await send(60)).text).toContain('survey=day30')
    for (const m of [await send(29), await send(31, 'completed'), await send(31, 'skipped')]) {
      expect(m.text).not.toContain('survey=day30')
      expect(m.text).toContain('Paper 0 for A')
    }
  })
  it('links the survey to the signed no-sign-in page when the runtime can sign one', async () => {
    const db = memoryDb({ users: ['A'] })
    db.t.sponsored_accounts[0].created_at = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString()
    const { email, sent } = fakeEmail()
    email.surveyUrl = async (userId) => `https://app.test/email-survey.html?u=${userId}&t=s`
    const h = deps(db, { run: doneRun(1) }).deps
    h.email = email
    await handleDigestRun(cron(), h)
    expect(sent[0].text).toContain('Five quick questions on how it’s going: https://app.test/email-survey.html?u=A&t=s')
    expect(sent[0].text).not.toContain('survey=day30')
  })
  it('a survey link that fails to sign falls back to the app link; the email still goes', async () => {
    const db = memoryDb({ users: ['A'] })
    db.t.sponsored_accounts[0].created_at = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString()
    const { email, sent } = fakeEmail()
    email.surveyUrl = async () => { throw new Error('no secret') }
    const h = deps(db, { run: doneRun(1) }).deps
    h.email = email
    await handleDigestRun(cron(), h)
    expect(sent[0].text).toContain('https://app.test/?src=digest-email&survey=day30')
  })
  it('opens "Good morning, {name}." from the stored profile, and with the papers when the profile turned the greeting off', async () => {
    const db = memoryDb({ users: ['A'] })
    const { email, sent } = fakeEmail()
    const h = deps(db, { run: doneRun(1) }).deps
    h.email = email
    await handleDigestRun(cron(), h)
    expect(sent).toHaveLength(1)
    expect(sent[0].text.startsWith('Good morning, A.\n\n1 paper from the last 3 days')).toBe(true)
    expect(sent[0].html).toContain('Good morning, A.')
    expect(sent[0].text).not.toContain('Hello, doctor')

    const off = memoryDb({ users: ['B'] })
    Object.assign(off.t.kv.find((r) => r.user_id === 'B' && r.collection === 'profile').value, { name: 'Dr. B', greeting: false })
    const two = fakeEmail()
    const g = deps(off, { run: doneRun(1) }).deps
    g.email = two.email
    await handleDigestRun(cron(), g)
    expect(two.sent).toHaveLength(1)
    expect(two.sent[0].text.startsWith('1 paper from the last 3 days')).toBe(true)
    expect(two.sent[0].text).not.toContain('Good morning')
  })
  it('a digest built in the hour before is held and emailed at the hour', async () => {
    const db = memoryDb({ users: ['A'] })
    row(db).hour_local = LOCAL_HOUR + 1
    const { email, sent } = fakeEmail()
    const h = deps(db, { run: doneRun(1) }).deps
    h.email = email
    expect(await (await handleDigestRun(cron(), h)).json()).toMatchObject({ ran: true, phase: 'done' })
    expect(sent).toHaveLength(0)
    expect(row(db).delivered_day).toBeNull()
    // The clock reaches her hour (the row's hour now equals the local hour).
    row(db).hour_local = LOCAL_HOUR
    expect((await (await handleDigestRun(cron(), h)).json()).ran).toBe(false)
    expect(sent).toHaveLength(1)
    expect(events(db, 'digest_emailed')).toHaveLength(1)
    expect(row(db).delivered_day).toBeTruthy()
  })
  it('two hours before the hour nothing is built yet', async () => {
    const db = memoryDb({ users: ['A'] })
    row(db).hour_local = LOCAL_HOUR + 2
    const out = await (await handleDigestRun(cron(), deps(db, { run: doneRun(1) }).deps)).json()
    expect(out).toEqual({ ran: false, reason: 'not yet' })
  })
  it('a "run now" digest is delivered at the hour like any other', async () => {
    const db = memoryDb({ users: ['A'] })
    row(db).hour_local = LOCAL_HOUR + 1
    const { email, sent } = fakeEmail()
    const h = deps(db, { user: { id: 'A' }, run: doneRun(2) }).deps
    h.email = email
    expect((await (await handleDigestRun(manual(), h)).json()).ran).toBe(true)
    expect(sent).toHaveLength(0)
    row(db).hour_local = LOCAL_HOUR
    await handleDigestRun(cron(), h)
    expect(sent).toHaveLength(1)
  })
  it('an empty digest sends nothing and the day is marked handled', async () => {
    const db = memoryDb({ users: ['A'] })
    const { email, sent } = fakeEmail()
    const h = deps(db, { run: doneRun(0) }).deps
    h.email = email
    expect((await (await handleDigestRun(cron(), h)).json()).ran).toBe(true)
    expect(sent).toHaveLength(0)
    expect(row(db).delivered_day).toBeTruthy()
    expect(db.t.events.filter((e) => /digest_email/.test(e.type))).toHaveLength(0)
  })
  it('a send failure is an event, the day is not retried, and the run is still a success', async () => {
    const db = memoryDb({ users: ['A'] })
    const { email } = fakeEmail({ fail: true })
    const h = deps(db, { run: doneRun(1) }).deps
    h.email = email
    const out = await (await handleDigestRun(cron(), h)).json()
    expect(out).toMatchObject({ ran: true, phase: 'done', claimLost: false })
    expect(events(db, 'digest_email_failed')).toEqual([expect.objectContaining({ payload: { papers: 1, error: 'Resend 500: down' } })])
    expect(row(db).last_run_at).toBeTruthy()
    await handleDigestRun(cron(), h)
    expect(events(db, 'digest_email_failed')).toHaveLength(1)
  })
  it('an account without an address is recorded, not retried', async () => {
    const db = memoryDb({ users: ['A'] })
    const { email, sent } = fakeEmail({ address: null })
    const h = deps(db, { run: doneRun(1) }).deps
    h.email = email
    await handleDigestRun(cron(), h)
    expect(sent).toHaveLength(0)
    expect(events(db, 'digest_email_failed')).toEqual([expect.objectContaining({ payload: { papers: 1, error: 'no address' } })])
  })
  it('a day already claimed by another tick is not sent again', async () => {
    const db = memoryDb({ users: ['A'] })
    const { email, sent } = fakeEmail()
    const h = deps(db, { run: doneRun(1) }).deps
    h.email = email
    // Another tick claimed the day between this tick's read and its compare-and-set.
    const orig = db.admin.from
    let armed = false
    db.admin.from = (table) => {
      const chain = orig(table)
      if (table === 'kv' && !armed) { armed = true; row(db).delivered_day = new Date().toISOString().slice(0, 10) }
      return chain
    }
    const out = await (await handleDigestRun(cron(), h)).json()
    expect(out.ran).toBe(true)
    expect(sent).toHaveLength(0)
    db.admin.from = orig
  })
})

describe('opting out', () => {
  it('an account with the email off is not emailed, nothing is recorded, and the day is marked handled', async () => {
    const db = memoryDb({ users: ['A'] })
    row(db).email_digest = false
    const { email, sent } = fakeEmail()
    const h = deps(db, { run: doneRun(2) }).deps
    h.email = email
    expect((await (await handleDigestRun(cron(), h)).json()).ran).toBe(true)
    expect(sent).toHaveLength(0)
    expect(db.t.events.filter((e) => /digest_email/.test(e.type))).toHaveLength(0)
    expect(row(db).delivered_day).toBeTruthy()
  })
  it('the pause notice honours the email switch too', async () => {
    const db = memoryDb({ users: ['A'] })
    seedDigest(db, 'A', { streak: PAUSE_AFTER_UNOPENED - 1 })
    row(db).email_digest = false
    const { email, sent } = fakeEmail()
    const h = deps(db).deps
    h.email = email
    expect(await (await handleDigestRun(cron(), h)).json()).toEqual({ ran: false, reason: PAUSED_REASON })
    expect(row(db).paused_at).toBeTruthy()
    expect(events(db, 'digest_paused')).toHaveLength(1)
    expect(sent).toHaveLength(0)
  })
  it('every email carries the signed unsubscribe link and the one-click headers', async () => {
    const db = memoryDb({ users: ['A'] })
    const { email, sent } = fakeEmail()
    email.unsubscribeUrl = async (userId) => `https://fn.test/functions/v1/digest-unsubscribe?u=${userId}&t=abc`
    const h = deps(db, { run: doneRun(1) }).deps
    h.email = email
    await handleDigestRun(cron(), h)
    expect(sent).toHaveLength(1)
    expect(sent[0].text).toContain('Unsubscribe: https://fn.test/functions/v1/digest-unsubscribe?u=A&t=abc')
    expect(sent[0].html).toContain('href="https://fn.test/functions/v1/digest-unsubscribe?u=A&amp;t=abc"')
    expect(sent[0].headers).toEqual({ 'List-Unsubscribe': '<https://fn.test/functions/v1/digest-unsubscribe?u=A&t=abc>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' })
  })
})


describe('outage scheduling', () => {
  it('defers an upstream failure without spending attempts or retiring the digest; later ticks send no requests', async () => {
    const db = memoryDb({ users: ['A'] })
    let searches = 0
    const run = async () => currentServerScope().runSearch(async () => {
      searches++
      throw Object.assign(new Error('PubMed unavailable'), { code: 'PUBMED_UNAVAILABLE' })
    })
    const { deps: d, provider } = deps(db, { run })
    const first = await (await handleDigestRun(cron(), d)).json()
    expect(first).toMatchObject({ phase: 'deferred', claimLost: false })
    expect(db.t.digest_schedules[0]).toMatchObject({ attempts_today: 0, last_run_at: null, delivered_day: null, claim_token: null })
    for (let i = 0; i < 15; i++) {
      expect(await (await handleDigestRun(cron(), d)).json()).toMatchObject({ ran: false, reason: 'PubMed retry pending' })
    }
    expect(searches).toBe(1)
    expect(db.t.events).toHaveLength(1)
    expect(provider.sent).toHaveLength(0)
    expect(db.t.digest_schedules[0].attempts_today).toBe(0)
  })
  it('skips an ordinary failure during cooldown and continues to another account', async () => {
    const db = memoryDb()
    db.t.digest_schedules[0].next_attempt_at = new Date(Date.now() + 900000).toISOString()
    const { deps: d } = deps(db, { run: async () => ({ phase: 'reading' }) })
    expect(await (await handleDigestRun(cron(), d)).json()).toMatchObject({ user_id: 'B' })
  })
})

it('resumes after PubMed returns and delivers exactly once across later ticks', async () => {
  const db = memoryDb({ users: ['A'] })
  const { email, sent } = fakeEmail()
  let healthy = false, requests = 0
  const run = async () => {
    await currentServerScope().runSearch(async () => {
      requests++
      if (!healthy) throw Object.assign(new Error('outage'), { code: 'PUBMED_UNAVAILABLE' })
      return { failed: [], counts: [{}] }
    })
    return { ...await doneRun(1)(), searchComplete: true, recoveryEvidence: true }
  }
  const h = deps(db, { run }).deps
  h.email = email
  await handleDigestRun(cron(), h)
  expect(sent).toHaveLength(0)
  expect(row(db).attempts_today).toBe(0)
  // Advance the fake circuit to its next admitted probe (SQL tests exercise the clock).
  await db.admin.rpc('pubmed_search_finish', { p_outcome: 'ok' })
  healthy = true
  expect(await (await handleDigestRun(cron(), h)).json()).toMatchObject({ phase: 'done' })
  await handleDigestRun(cron(), h)
  await handleDigestRun(cron(), h)
  expect(requests).toBe(2)
  expect(sent).toHaveLength(1)
  expect(row(db).attempts_today).toBe(1)
  expect(events(db, 'digest_emailed')).toHaveLength(1)
})


// Production shape: paid reading succeeded on tick 12 after eleven earlier errors,
// persisted a rank handoff, but the next tick was rejected before loading that record.
function seedCappedHandoff(db, { phase = 'rank', attempts = ATTEMPTS_PER_DAY, count = 3 } = {}) {
  const today = new Date().toISOString().slice(0, 10)
  const at = new Date(Date.now() - 1000).toISOString()
  const candidates = Array.from({ length: count }, (_, i) => ({ id: `p${i}`, pmid: `p${i}`, title: `Paper ${i}` }))
  const processedResults = candidates.map((paper) => ({ paper }))
  const record = { kind: 'daily', runBy: 'scheduler', ranAt: at, server: { phase, startedAt: at }, candidates, selectedIds: candidates.map((p) => p.id), processedResults, results: processedResults, triaged: {}, searchContext: { counts: [{}], failed: [], days: 3 } }
  db.t.kv.push({ user_id: 'A', collection: 'digests', key: 'daily:latest', value: record })
  Object.assign(row(db), { attempt_day: today, attempts_today: attempts, last_attempt_at: at, last_result: `${phase}: ${count} papers, read ${count}; will resume.` })
  return record
}

describe('bounded completion after the daily attempt cap', () => {
  it('keeps the completion ceiling aligned with the pilot paper limit and two rank passes', () => {
    expect(FINISHING_ATTEMPTS).toBe(PILOT_DIGEST_LIMIT + 2)
  })
  it.each([3, 6])('completes an already-read %i-paper digest and emails it once without searching again', async (count) => {
    const db = memoryDb({ users: ['A'] })
    seedCappedHandoff(db, { count })
    const { email, sent } = fakeEmail()
    const h = deps(db, { run: async () => {
      await getClient().messages.create({ model: MODELS.fast, max_tokens: 16, messages: [{ role: 'user', content: 'rank saved papers' }] })
      return { ...await doneRun(count)(), searchComplete: true, recoveryEvidence: true }
    } })
    h.deps.email = email
    expect(await (await handleDigestRun(cron(), h.deps)).json()).toMatchObject({ phase: 'done', claimLost: false, papers: count })
    expect(row(db).attempts_today).toBe(ATTEMPTS_PER_DAY + 1)
    for (let i = 0; i < 3; i++) expect((await (await handleDigestRun(cron(), h.deps)).json()).ran).toBe(false)
    expect(sent).toHaveLength(1)
    expect(events(db, 'digest_emailed')).toHaveLength(1)
    expect(h.provider.sent).toHaveLength(1)
    expect(db.rpcCalls).not.toContain('pubmed_search_claim')
  })
  it('still admits a valid handoff on attempt 11, then finishes it on attempt 13', async () => {
    const db = memoryDb({ users: ['A'] })
    seedCappedHandoff(db, { attempts: ATTEMPTS_PER_DAY - 1, phase: 'reading' })
    const h = deps(db, { run: async () => {
      const record = await store.get('digests', 'daily:latest')
      if (record.server.phase === 'reading') {
        await store.put('digests', 'daily:latest', { ...record, server: { ...record.server, phase: 'rank' } })
        return { phase: 'rank', papers: 3, read: 3 }
      }
      return doneRun(3)()
    } }).deps
    expect(await (await handleDigestRun(cron(), h)).json()).toMatchObject({ phase: 'rank' })
    expect(row(db).attempts_today).toBe(12)
    expect(await (await handleDigestRun(cron(), h)).json()).toMatchObject({ phase: 'done' })
    expect(row(db).attempts_today).toBe(13)
  })
  it('stops after one failed continuation instead of retrying ranking indefinitely', async () => {
    const db = memoryDb({ users: ['A'] })
    seedCappedHandoff(db)
    let runs = 0
    const h = deps(db, { run: async () => { runs++; throw new Error('definitive ranking failure') } }).deps
    expect(await (await handleDigestRun(cron(), h)).json()).toMatchObject({ phase: 'error' })
    for (let i = 0; i < 3; i++) expect(await (await handleDigestRun(cron(), h)).json()).toMatchObject({ ran: false, reason: 'attempt cap reached' })
    expect(runs).toBe(1)
    expect(row(db).attempts_today).toBe(13)
  })
  it('retains the spending hold before any continuation dispatch', async () => {
    const db = memoryDb({ users: ['A'] })
    seedCappedHandoff(db)
    const original = db.admin.rpc
    db.admin.rpc = (name, args) => name === 'spend_status' ? Promise.resolve({ data: { allowed: false, reason: 'unresolved_liability' } }) : original(name, args)
    const h = deps(db, { run: async () => { throw new Error('must not run') } })
    expect(await (await handleDigestRun(cron(), h.deps)).json()).toMatchObject({ ran: false, reason: 'spending stopped: unresolved_liability' })
    expect(row(db).attempts_today).toBe(12)
    expect(h.provider.sent).toHaveLength(0)
  })
  it('allows saved fallback reading then ranking within the completion allowance', async () => {
    const db = memoryDb({ users: ['A'] })
    const record = seedCappedHandoff(db, { phase: 'reading' })
    record.server.fallbackDone = true
    record.processedResults.pop()
    const h = deps(db, { run: async () => {
      const saved = await store.get('digests', 'daily:latest')
      if (saved.server.phase === 'reading') {
        saved.processedResults = saved.candidates.map((paper) => ({ paper }))
        await store.put('digests', 'daily:latest', { ...saved, server: { ...saved.server, phase: 'rank' } })
        return { phase: 'rank', papers: 3, read: 1 }
      }
      return doneRun(3)()
    } }).deps
    expect(await (await handleDigestRun(cron(), h)).json()).toMatchObject({ phase: 'rank' })
    expect(await (await handleDigestRun(cron(), h)).json()).toMatchObject({ phase: 'done' })
    expect(row(db).attempts_today).toBe(14)
  })
  it('enforces an absolute ceiling even for a runner repeatedly reporting the same phase', async () => {
    const db = memoryDb({ users: ['A'] })
    seedCappedHandoff(db)
    let calls = 0
    const h = deps(db, { run: async () => { calls++; return { phase: 'rank', papers: 3 } } }).deps
    for (let i = 0; i < FINISHING_ATTEMPTS; i++) expect((await (await handleDigestRun(cron(), h)).json()).ran).toBe(true)
    for (let i = 0; i < 3; i++) expect(await (await handleDigestRun(cron(), h)).json()).toMatchObject({ ran: false, reason: 'attempt cap reached' })
    expect(calls).toBe(FINISHING_ATTEMPTS)
    expect(row(db).attempts_today).toBe(ATTEMPTS_PER_DAY + FINISHING_ATTEMPTS)
  })
  it('checks the cap and handoff again after claiming so a stale queue read cannot admit work', async () => {
    const db = memoryDb({ users: ['A'] })
    seedCappedHandoff(db)
    const original = db.admin.rpc
    db.admin.rpc = async (name, args) => {
      const result = await original(name, args)
      if (name === 'digest_claim') row(db).attempts_today = ATTEMPTS_PER_DAY + FINISHING_ATTEMPTS
      return result
    }
    expect(await (await handleDigestRun(cron(), deps(db, { run: async () => { throw new Error('must not run') } }).deps)).json()).toMatchObject({ ran: false, reason: 'attempt cap reached' })
    expect(db.rpcCalls).toContain('digest_claim_release')
    expect(db.rpcCalls).not.toContain('digest_claim_finish')
    expect(row(db).claim_token).toBeNull()
  })
  it('overlapping ticks cannot both spend the last continuation slot', async () => {
    const db = memoryDb({ users: ['A'] })
    seedCappedHandoff(db, { attempts: ATTEMPTS_PER_DAY + FINISHING_ATTEMPTS - 1 })
    let calls = 0
    const h = deps(db, { run: async () => { calls++; await sleep(15); return { phase: 'rank', papers: 3 } } }).deps
    const results = await Promise.all([handleDigestRun(cron(), h), handleDigestRun(cron(), h)])
    expect((await Promise.all(results.map((r) => r.json()))).filter((r) => r.ran)).toHaveLength(1)
    expect(calls).toBe(1)
    expect(row(db).attempts_today).toBe(ATTEMPTS_PER_DAY + FINISHING_ATTEMPTS)
  })
  it.each([
    ['old record', (r) => { r.ranAt = YESTERDAY }],
    ['old start', (r) => { r.server.startedAt = YESTERDAY }],
    ['missing timestamp', (r) => { delete r.ranAt }],
    ['future record', (r) => { r.ranAt = new Date(Date.now() + 3600000).toISOString() }],
    ['new search', (r) => { r.server.phase = 'search' }],
    ['finished record', (r) => { r.server.phase = 'done' }],
    ['held record', (r) => { r.server.held = { reason: 'unresolved_liability' } }],
    ['spending capped', (r) => { r.server.capped = true }],
    ['user run', (r) => { r.runBy = 'user' }],
    ['missing selected IDs', (r) => { delete r.selectedIds }],
    ['unknown selected ID', (r) => { r.selectedIds.push('unknown') }],
    ['unread rank selection', (r) => { r.processedResults.pop() }],
    ['duplicate processed ID', (r) => { r.processedResults.push(r.processedResults[0]) }],
    ['oversized record', (r) => { r.selectedIds = Array.from({ length: 21 }, (_, i) => `p${i}`) }],
  ])('does not bypass the cap for %s', async (_label, change) => {
    const db = memoryDb({ users: ['A'] })
    change(seedCappedHandoff(db))
    expect(await (await handleDigestRun(cron(), deps(db, { run: async () => { throw new Error('must not run') } }).deps)).json()).toMatchObject({ ran: false, reason: 'attempt cap reached' })
    expect(row(db).attempts_today).toBe(12)
    expect(db.rpcCalls).not.toContain('digest_claim')
  })
  it.each(['error:', 'held:', 'capped:', 'waiting:', 'done:'])('requires a successful handoff instead of %s', (last_result) => {
    const db = memoryDb({ users: ['A'] })
    const record = seedCappedHandoff(db)
    row(db).last_result = last_result
    expect(mayFinishAtAttemptCap(row(db), record, new Date())).toBe(false)
  })
  it('uses the account local day and refuses an already-delivered day', () => {
    const db = memoryDb({ users: ['A'] })
    const record = seedCappedHandoff(db)
    const at = '2026-11-05T00:30:00Z'
    Object.assign(row(db), { timezone: 'America/New_York', attempt_day: '2026-11-04', last_attempt_at: at })
    record.ranAt = at; record.server.startedAt = at
    const now = new Date('2026-11-05T01:00:00Z')
    expect(mayFinishAtAttemptCap(row(db), record, now)).toBe(true)
    row(db).delivered_day = '2026-11-04'
    expect(mayFinishAtAttemptCap(row(db), record, now)).toBe(false)
    row(db).delivered_day = null
    row(db).last_run_at = at
    expect(mayFinishAtAttemptCap(row(db), record, now)).toBe(false)
  })
})

describe('inactivity counts reading days once', () => {
  it.each(['error', 'upstream wait'])('does not recount the same old digest on repeated %s ticks', async (kind) => {
    const db = memoryDb({ users: ['A'] })
    seedDigest(db, 'A', { streak: 2 })
    let searches = 0
    const h = deps(db, { run: async () => {
      if (kind === 'error') throw new Error('definitive search failure')
      return currentServerScope().runSearch(async () => { searches++; throw Object.assign(new Error('PubMed down'), { code: 'PUBMED_UNAVAILABLE' }) })
    } }).deps
    for (let i = 0; i < 8; i++) await handleDigestRun(cron(), h)
    expect(row(db).unopened_streak).toBe(3)
    expect(row(db).inactivity_counted_at).toBe(YESTERDAY)
    expect(row(db).paused_at).toBeNull()
    expect(events(db, 'digest_paused')).toHaveLength(0)
    if (kind === 'upstream wait') expect(searches).toBe(1)
  })
  it('never pauses or recounts a just-built digest before or after its delivery hour', async () => {
    const db = memoryDb({ users: ['A'] })
    seedDigest(db, 'A', { streak: 6 })
    const record = db.t.kv.find((r) => r.key === 'daily:latest').value
    record.ranAt = new Date().toISOString()
    record.server.finishedAt = record.ranAt
    row(db).last_run_at = record.ranAt
    row(db).hour_local = LOCAL_HOUR + 1
    const { email, sent } = fakeEmail()
    const h = deps(db, { run: async () => { throw new Error('already built') } }).deps
    h.email = email
    await handleDigestRun(cron(), h)
    expect(sent).toHaveLength(0)
    expect(row(db)).toMatchObject({ unopened_streak: 6, paused_at: null })
    row(db).hour_local = LOCAL_HOUR
    await handleDigestRun(cron(), h)
    expect(sent).toHaveLength(1)
    expect(row(db)).toMatchObject({ unopened_streak: 6, paused_at: null })
    expect(events(db, 'digest_paused')).toHaveLength(0)
  })
  it('a zero counter cannot silently resume a persisted pause', async () => {
    const db = memoryDb({ users: ['A'] })
    seedDigest(db, 'A', { streak: 0, pausedAt: YESTERDAY })
    for (let i = 0; i < 3; i++) expect(await (await handleDigestRun(cron(), deps(db, { run: doneRun(1) }).deps)).json()).toEqual({ ran: false, reason: PAUSED_REASON })
    expect(row(db)).toMatchObject({ unopened_streak: 0, paused_at: YESTERDAY })
    expect(db.rpcCalls).not.toContain('digest_claim')
  })
  it('requires reader activity after the pause, rather than an old open or click', () => {
    const record = { openedAt: '2026-11-02T12:00:00Z' }
    expect(pauseMayResume({ paused_at: '2026-11-04T12:00:00Z', engaged_at: '2026-11-03T12:00:00Z' }, record)).toBe(false)
    expect(pauseMayResume({ paused_at: '2026-11-04T12:00:00Z', engaged_at: '2026-11-05T12:00:00Z' }, record)).toBe(true)
    expect(pauseMayResume({ paused_at: 'bad' }, record)).toBe(false)
    expect(pauseMayResume({ paused_at: 'bad' }, record, true)).toBe(true)
  })
  it('counts seven distinct older finished digests and not repeated evaluations', () => {
    let streak = 0, countedAt = null
    for (let day = 1; day <= 7; day++) {
      const ranAt = `2026-11-${String(day).padStart(2, '0')}T10:00:00Z`
      const now = new Date(`2026-11-${String(day + 1).padStart(2, '0')}T10:00:00Z`)
      const record = { kind: 'daily', runBy: 'scheduler', ranAt, server: { phase: 'done' }, results: [{}] }
      const state = inactivityState(record, streak, { countedAt, now, timezone: 'America/New_York' })
      expect(state.streak).toBe(day)
      expect(state.pause).toBe(day === 7)
      streak = state.streak; countedAt = state.countedAt
      expect(inactivityState(record, streak, { countedAt, now, timezone: 'America/New_York' })).toEqual({ streak, countedAt, pause: false })
    }
  })
  it('uses completion and account local day rather than the scan start or UTC midnight', () => {
    const record = { kind: 'daily', runBy: 'scheduler', ranAt: '2026-11-04T23:59:00Z', server: { phase: 'done', finishedAt: '2026-11-05T05:05:00Z' }, results: [{}] }
    const now = new Date('2026-11-05T10:00:00Z')
    expect(inactivityState(record, 6, { now, timezone: 'America/New_York' }).streak).toBe(6)
    record.server.finishedAt = '2026-11-05T04:59:00Z'
    expect(inactivityState(record, 6, { now, timezone: 'America/New_York' }).streak).toBe(7)
    record.ranAt = 'invalid'
    expect(inactivityState(record, 6, { now }).streak).toBe(6)
  })
  it.each(['engagement', 'browser open'])('rejects an inactivity write when %s changes after the read', async (change) => {
    const db = memoryDb({ users: ['A'] })
    seedDigest(db, 'A', { streak: 6 })
    const rpc = db.admin.rpc
    db.admin.rpc = async (name, args) => {
      if (name === 'digest_inactivity_update') {
        if (change === 'engagement') row(db).engaged_at = new Date().toISOString()
        else db.t.kv.find((r) => r.key === 'daily:latest').value.openedAt = new Date().toISOString()
      }
      return rpc(name, args)
    }
    const h = deps(db, { run: async () => { throw new Error('must not dispatch') } })
    expect(await (await handleDigestRun(cron(), h.deps)).json()).toEqual({ ran: false, reason: 'inactivity state changed; will retry' })
    expect(row(db)).toMatchObject({ unopened_streak: 6, paused_at: null, claim_token: null })
    expect(events(db, 'digest_paused')).toHaveLength(0)
    expect(h.provider.sent).toHaveLength(0)
  })
  it.each(['error response', 'thrown transport failure'])('does not dispatch on checkpoint %s', async (failure) => {
    const db = memoryDb({ users: ['A'], failRpc: { digest_inactivity_update: true } })
    seedDigest(db, 'A', { streak: 2 })
    if (failure === 'thrown transport failure') {
      const rpc = db.admin.rpc
      db.admin.rpc = (name, args) => {
        if (name === 'digest_inactivity_update') throw new Error('connection interrupted')
        return rpc(name, args)
      }
    }
    const h = deps(db, { run: async () => { throw new Error('must not dispatch') } })
    expect(await (await handleDigestRun(cron(), h.deps)).json()).toEqual({ ran: false, reason: 'inactivity state changed; will retry' })
    expect(row(db)).toMatchObject({ unopened_streak: 2, claim_token: null })
    expect(h.provider.sent).toHaveLength(0)
  })
})

// --- "No, don't pause me" is a lasting answer (2026-11-14) ---------------------------------
describe('a resume press exempts the reader from auto-pause', () => {
  const SECRET = 'a-long-enough-test-secret-value'
  const UID = '41fd38b0-c67e-4ce1-a647-3612fbc6010e'
  const FN = 'https://fn.test/functions/v1'
  it('the button stamps pause_exempt_at', async () => {
    const db = memoryDb({ users: [UID] })
    seedDigest(db, UID, { streak: PAUSE_AFTER_UNOPENED, pausedAt: YESTERDAY })
    await handleResume(new Request(await signedResumeUrl(FN, UID, SECRET)), { admin: db.admin, secret: SECRET })
    expect(row(db, UID).pause_exempt_at).toBeTruthy()
  })
  it('an exempt reader with a seventh unopened digest is not paused: no event, no email, the digest runs', async () => {
    const db = memoryDb({ users: ['A'] })
    seedDigest(db, 'A', { streak: PAUSE_AFTER_UNOPENED - 1 })
    row(db).pause_exempt_at = YESTERDAY
    const { email, sent } = fakeEmail()
    const h = deps(db, { run: doneRun(1) }).deps
    h.email = email
    expect(await (await handleDigestRun(cron(), h)).json()).toMatchObject({ ran: true, phase: 'done' })
    expect(row(db)).toMatchObject({ paused_at: null, unopened_streak: PAUSE_AFTER_UNOPENED - 1 })
    expect(events(db, 'digest_paused')).toHaveLength(0)
    expect(sent.map((m) => m.subject)).not.toContain('Your Verastar digest is paused')
  })
  it('the same reader without the stamp is paused (control)', async () => {
    const db = memoryDb({ users: ['A'] })
    seedDigest(db, 'A', { streak: PAUSE_AFTER_UNOPENED - 1 })
    expect(await (await handleDigestRun(cron(), deps(db, { run: doneRun(1) }).deps)).json()).toEqual({ ran: false, reason: PAUSED_REASON })
    expect(row(db).paused_at).toBeTruthy()
  })
  it('inactivityState: exempt caps the streak one below the threshold and never pauses', () => {
    const now = new Date()
    const record = { kind: 'daily', runBy: 'scheduler', server: { phase: 'done', finishedAt: YESTERDAY }, ranAt: YESTERDAY, results: [{}] }
    expect(inactivityState(record, PAUSE_AFTER_UNOPENED - 1, { now })).toMatchObject({ streak: PAUSE_AFTER_UNOPENED, pause: true })
    expect(inactivityState(record, PAUSE_AFTER_UNOPENED - 1, { now, exempt: true })).toMatchObject({ streak: PAUSE_AFTER_UNOPENED - 1, pause: false })
    expect(inactivityState(record, 2, { now, exempt: true })).toMatchObject({ streak: 3, pause: false })
    expect(inactivityState({ ...record, openedAt: YESTERDAY }, 5, { now, exempt: true })).toMatchObject({ streak: 0, pause: false })
  })
})

import { surveyEmailDue, SURVEY_EMAIL_GRACE_DAYS, SURVEY_EMAILS_PER_TICK } from '../../supabase/functions/digest-run/handler.js'

describe('day-30 survey for readers who get no digest', () => {
  const D = 24 * 60 * 60 * 1000
  const enrolled = (days, now = Date.now()) => new Date(now - days * D).toISOString()
  // A paused account in the test zone (local hour 11 now), enrolled `days` ago.
  function pausedDb({ days = 33, users = ['A'] } = {}) {
    const db = memoryDb({ users })
    for (const u of users) {
      db.t.sponsored_accounts.find((a) => a.user_id === u).created_at = enrolled(days)
      seedDigest(db, u, { streak: PAUSE_AFTER_UNOPENED, pausedAt: YESTERDAY })
    }
    return db
  }
  async function tick(db, { now = null } = {}) {
    const { email, sent } = fakeEmail()
    email.surveyUrl = async (userId) => `https://app.test/email-survey.html?u=${userId}&t=s`
    const h = deps(db).deps
    h.email = email
    if (now) h.now = () => now
    await handleDigestRun(cron(), h)
    return sent
  }

  it('a paused reader past day 30 gets one standalone survey email, with an untracked signed link, once', async () => {
    const db = pausedDb()
    const sent = await tick(db)
    expect(sent).toHaveLength(1)
    expect(sent[0].subject).toBe('Five quick questions about Verastar')
    expect(sent[0].text).toContain('Hello, A.')
    expect(sent[0].text).toContain('Answer the one-month survey: https://app.test/email-survey.html?u=A&t=s')
    expect(sent[0].text).not.toContain('digest-click')
    expect(sent[0].text).toContain('Answering does not restart a paused digest.')
    expect(db.t.sponsored_accounts[0].day30_survey_emailed_at).toBeTruthy()
    expect(events(db, 'day30_survey_emailed')).toEqual([expect.objectContaining({ user_id: 'A', payload: expect.objectContaining({ paused: true, schedule: true }) })])
    expect(row(db).paused_at).toBe(YESTERDAY) // nothing about the pause changes
    expect(await tick(db)).toHaveLength(0)
  })
  it('an account with no schedule row gets it at or after 6 am New York, not before', async () => {
    const at = (iso) => new Date(iso)
    for (const [now, expected] of [[at('2026-11-25T17:00:00Z'), 1], [at('2026-11-25T09:00:00Z'), 0], [at('2026-11-26T03:00:00Z'), 0]]) {
      const db = memoryDb({ users: [] })
      db.t.sponsored_accounts.push({ user_id: 'N', active: true, ends_at: null, created_at: enrolled(33, now.getTime()) })
      expect(await tick(db, { now })).toHaveLength(expected)
    }
  })
  it('nothing for a reader whose digests are going out, who answered, who unsubscribed, or who is inside the grace days', async () => {
    const cases = {
      'getting digests': (db) => { row(db).paused_at = null },
      'resuming (engaged after the pause)': (db) => { row(db).engaged_at = new Date().toISOString() },
      answered: (db) => { db.t.beta_survey_responses.push({ user_id: 'A', wave: 'day30', status: 'completed' }) },
      unsubscribed: (db) => { row(db).email_digest = false },
      'within grace': (db) => { db.t.sponsored_accounts[0].created_at = enrolled(30 + SURVEY_EMAIL_GRACE_DAYS - 0.5) },
      'before day 30': (db) => { db.t.sponsored_accounts[0].created_at = enrolled(20) },
      'a digest went out after day 30 opened': (db) => { db.t.events.push({ user_id: 'A', type: 'digest_emailed', payload: {}, ts: enrolled(1) }) },
      'already emailed': (db) => { db.t.sponsored_accounts[0].day30_survey_emailed_at = enrolled(1) },
    }
    for (const [name, change] of Object.entries(cases)) {
      const db = pausedDb()
      change(db)
      const sent = await tick(db)
      expect(sent.filter((m) => m.subject === 'Five quick questions about Verastar'), name).toHaveLength(0)
    }
  })
  it('a digest sent before day 30 opened does not count as having seen the line', async () => {
    const db = pausedDb()
    db.t.events.push({ user_id: 'A', type: 'digest_emailed', payload: {}, ts: enrolled(10) })
    expect(await tick(db)).toHaveLength(1)
  })
  it('sends nothing when the claim column is missing (migration not applied) or a read fails', async () => {
    const db = pausedDb()
    const from = db.admin.from
    db.admin.from = (table) => {
      const chain = from(table)
      if (table !== 'sponsored_accounts') return chain
      const select = chain.select
      chain.select = (cols) => (String(cols).includes('day30_survey_emailed_at') ? { then: (ok) => Promise.resolve({ data: null, error: { message: 'column does not exist' } }).then(ok) } : select(cols))
      return chain
    }
    expect(await tick(db)).toHaveLength(0)
  })
  it('sends nothing when the responses or the schedules cannot be read', async () => {
    for (const broken of ['beta_survey_responses', 'digest_schedules']) {
      const db = pausedDb()
      // Without this failure the account is invited (first test). A lost schedule read would
      // look like "no schedule", and a lost response like "not answered".
      const from = db.admin.from
      db.admin.from = (table) => {
        const chain = from(table)
        if (table === broken) {
          const select = chain.select
          chain.select = (cols) => {
            select(cols)
            if (table === 'beta_survey_responses' || String(cols).startsWith('user_id, enabled, email_digest')) {
              chain.then = (ok, no) => Promise.resolve({ data: null, error: { message: 'down' } }).then(ok, no)
            }
            return chain
          }
        }
        return chain
      }
      expect(await tick(db), broken).toHaveLength(0)
      expect(db.t.sponsored_accounts[0].day30_survey_emailed_at, broken).toBeFalsy()
    }
  })
  it('reads responses and schedules once for all candidates, and digest history only for those otherwise due', async () => {
    const users = ['A', 'B', 'C', 'D']
    const db = pausedDb({ users })
    db.t.beta_survey_responses.push({ user_id: 'A', wave: 'day30', status: 'completed' })
    db.t.digest_schedules.find((r) => r.user_id === 'B').email_digest = false
    db.t.digest_schedules.find((r) => r.user_id === 'C').paused_at = null
    const reads = {}
    const from = db.admin.from
    db.admin.from = (table) => {
      const chain = from(table)
      const select = chain.select
      chain.select = (cols) => {
        const key = table === 'digest_schedules' && !String(cols).startsWith('user_id, enabled, email_digest') ? 'other' : table
        if (table !== 'events') reads[key] = (reads[key] || 0) + 1
        return select(cols)
      }
      if (table === 'events') {
        const eq = chain.eq
        chain.eq = (k, v) => { if (k === 'type' && v === 'digest_emailed') reads.events = (reads.events || 0) + 1; return eq(k, v) }
      }
      return chain
    }
    const sent = await tick(db)
    expect(sent.filter((m) => m.subject === 'Five quick questions about Verastar')).toHaveLength(1)
    expect(events(db, 'day30_survey_emailed').map((e) => e.user_id)).toEqual(['D'])
    expect(reads).toMatchObject({ beta_survey_responses: 1, digest_schedules: 1, events: 1 })
  })
  it('a failed send is not retried', async () => {
    const db = pausedDb()
    const { email } = fakeEmail({ fail: true })
    const h = deps(db).deps
    h.email = email
    await handleDigestRun(cron(), h)
    expect(events(db, 'day30_survey_email_failed')).toHaveLength(1)
    expect(await tick(db)).toHaveLength(0)
  })
  it(`sends at most ${SURVEY_EMAILS_PER_TICK} per tick; the rest go on the next`, async () => {
    const users = Array.from({ length: SURVEY_EMAILS_PER_TICK + 2 }, (_, i) => `U${i}`)
    const db = pausedDb({ users })
    expect(await tick(db)).toHaveLength(SURVEY_EMAILS_PER_TICK)
    expect(await tick(db)).toHaveLength(2)
  })
  it('surveyEmailDue: the hour window follows the schedule’s zone and hour', () => {
    const now = new Date('2026-11-25T17:00:00Z') // 12:00 New York
    const account = { created_at: new Date(now.getTime() - 33 * D).toISOString() }
    expect(surveyEmailDue({ account, schedule: { enabled: false, timezone: 'America/New_York', hour_local: 9 }, now })).toBe(true)
    expect(surveyEmailDue({ account, schedule: { enabled: false, timezone: 'America/New_York', hour_local: 13 }, now })).toBe(false)
    expect(surveyEmailDue({ account, schedule: { enabled: false, timezone: 'Asia/Tokyo', hour_local: 6 }, now })).toBe(false) // 02:00 there
  })
})

describe('the every-minute check reads small briefs, not whole digests', () => {
  // Counts full daily:latest reads (readLatest is the only kv select filtered to that key).
  function countFullReads(db) {
    const counter = { n: 0 }
    const from = db.admin.from
    db.admin.from = (table) => {
      const chain = from(table)
      if (table === 'kv') {
        const eq = chain.eq
        chain.eq = (k, v) => { if (k === 'key' && v === 'daily:latest') counter.n += 1; return eq(k, v) }
      }
      return chain
    }
    return counter
  }
  const save = (db, user, value) => db.t.kv.push({ user_id: user, collection: 'digests', key: 'daily:latest', value })
  const now = () => new Date().toISOString()
  const day = () => localClock(new Date(), TZ).day
  const doneToday = () => ({ kind: 'daily', runBy: 'scheduler', ranAt: now(), server: { phase: 'done', finishedAt: now() }, results: [{ paper: { id: '1' } }] })

  it('an idle tick makes one brief call and no full reads, however many accounts there are', async () => {
    const users = Array.from({ length: 45 }, (_, i) => `U${i}`)
    const db = memoryDb({ users })
    for (const u of users) save(db, u, doneToday())
    for (const r of db.t.digest_schedules) Object.assign(r, { last_run_at: now(), delivered_day: day() })
    const full = countFullReads(db)
    const out = await (await handleDigestRun(cron(), deps(db).deps)).json()
    expect(out).toMatchObject({ ran: false, reason: "today's digest already exists" })
    expect(full.n).toBe(0)
    expect(db.rpcCalls).toEqual(['digest_briefs'])
  })
  it('only the claimed account is read whole, after its claim', async () => {
    const db = memoryDb({ users: ['A', 'B', 'C'] })
    save(db, 'A', doneToday())
    const full = countFullReads(db)
    const out = await (await handleDigestRun(cron(), deps(db, { run: async () => ({ phase: 'done', papers: 0, read: 0 }) }).deps)).json()
    expect(out).toMatchObject({ ran: true, user_id: 'B' })
    expect(full.n).toBe(1)
    expect(db.rpcCalls.filter((name) => name === 'digest_briefs')).toHaveLength(1)
  })
  it('an unfinished run is resumed from its brief even after the day was marked run', async () => {
    const db = memoryDb({ users: ['A'] })
    save(db, 'A', { ...doneToday(), server: { phase: 'reading', startedAt: now() } })
    Object.assign(db.t.digest_schedules[0], { last_run_at: now(), delivered_day: day() })
    let runs = 0
    const out = await (await handleDigestRun(cron(), deps(db, { run: async () => { runs += 1; return { phase: 'reading', papers: 0, read: 1 } } }).deps)).json()
    expect(out.ran).toBe(true)
    expect(runs).toBe(1)
  })
  it('a paused reader who opened the app resumes; one who did not stays paused, with no full read', async () => {
    const hoursAgo = (h) => new Date(Date.now() - h * 3600_000).toISOString()
    for (const [openedAt, ran] of [[hoursAgo(1), true], [hoursAgo(80), false], [null, false]]) {
      const db = memoryDb({ users: ['A'] })
      save(db, 'A', { ...doneToday(), ranAt: hoursAgo(72), server: { phase: 'done', finishedAt: hoursAgo(72) }, openedAt })
      Object.assign(db.t.digest_schedules[0], { paused_at: hoursAgo(48), last_run_at: hoursAgo(72) })
      const full = countFullReads(db)
      const out = await (await handleDigestRun(cron(), deps(db, { run: async () => ({ phase: 'done', papers: 0, read: 0 }) }).deps)).json()
      expect(out.ran, String(openedAt)).toBe(ran)
      if (!ran) { expect(out.reason).toBe('paused: digests unopened'); expect(full.n).toBe(0) }
    }
  })
  it('a digest saved between the brief and the claim stops the run (the full read decides)', async () => {
    const db = memoryDb({ users: ['A'] })
    const rpc = db.admin.rpc
    db.admin.rpc = async (name, args) => {
      const out = await rpc(name, args)
      if (name === 'digest_claim') save(db, 'A', doneToday())
      return out
    }
    let runs = 0
    const out = await (await handleDigestRun(cron(), deps(db, { run: async () => { runs += 1; return { phase: 'done' } } }).deps)).json()
    expect(out).toMatchObject({ ran: false, reason: "today's digest already exists" })
    expect(runs).toBe(0)
    expect(db.t.digest_schedules[0].claim_token).toBe(null)
  })
  it('when the brief read fails, it reads whole digests and still runs', async () => {
    const error = console.error
    const logged = []
    console.error = (line) => logged.push(line)
    try {
      const db = memoryDb({ users: ['A', 'B'], failRpc: { digest_briefs: true } })
      save(db, 'A', doneToday())
      const full = countFullReads(db)
      const out = await (await handleDigestRun(cron(), deps(db, { run: async () => ({ phase: 'done', papers: 0, read: 0 }) }).deps)).json()
      expect(out).toMatchObject({ ran: true, user_id: 'B' })
      expect(full.n).toBe(3) // A and B before the claim, B again after it
      expect(logged).toHaveLength(1)
      expect(logged[0]).toContain('digest_briefs unavailable')
    } finally { console.error = error }
  })
  it('a manual run reads its one digest whole and makes no brief call', async () => {
    const db = memoryDb({ users: ['A', 'B'] })
    const out = await (await handleDigestRun(manual(), deps(db, { user: { id: 'A' }, run: async () => ({ phase: 'done', papers: 0, read: 0 }) }).deps)).json()
    expect(out.ran).toBe(true)
    expect(db.rpcCalls).not.toContain('digest_briefs')
  })
})
