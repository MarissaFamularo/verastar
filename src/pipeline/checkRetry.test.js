import { describe, it, expect, vi, beforeEach } from 'vitest'
vi.mock('../lib/anthropic.js', () => ({ MODELS: { fast: 'x' }, extractStructured: vi.fn() }))
import { extractStructured } from '../lib/anthropic.js'
import { checkFindings, NO_VERDICT_REASON } from './check.js'

const items = [
  { id: '43254575', finding: 'A finding', snippet: 'Evidence' },
  { id: 'design-caution:43254575', claimType: 'design-caution', finding: 'A caution', snippet: 'Evidence' },
  { id: 'design-caution:43254531', claimType: 'design-caution', finding: 'Another caution', snippet: 'Other evidence' },
]
beforeEach(() => extractStructured.mockReset())
describe('missing prose verdict retry', () => {
  it('retries missing cautions with distinct short IDs without confusing the finding', async () => {
    extractStructured.mockResolvedValueOnce({ verdicts: [
      { id: '43254575', supported: true, reason: 'finding' },
      { id: '43254531', supported: true, reason: 'lost prefix' },
    ] }).mockImplementationOnce(async ({ content }) => {
      expect(content).toContain('[1] CLAIM: A caution')
      expect(content).toContain('[2] CLAIM: Another caution')
      return { verdicts: [{ id: '2', supported: false, reason: 'unsupported' }, { id: '1', supported: true, reason: 'supported' }] }
    })
    const out = await checkFindings({ items })
    expect(out.get('43254575')).toEqual({ verdict: 'supported', reason: 'finding' })
    expect(out.get('design-caution:43254575')).toEqual({ verdict: 'supported', reason: 'supported' })
    expect(out.get('design-caution:43254531')).toEqual({ verdict: 'refuted', reason: 'unsupported' })
    expect(extractStructured).toHaveBeenCalledTimes(2)
  })
  it('keeps missing and invented retry IDs unchecked and retries only once', async () => {
    extractStructured.mockResolvedValueOnce({ verdicts: [] }).mockResolvedValueOnce({ verdicts: [{ id: 'ghost', supported: true }] })
    const out = await checkFindings({ items: [items[1]] })
    expect(out.get(items[1].id)).toEqual({ verdict: 'unchecked', reason: NO_VERDICT_REASON })
    expect(extractStructured).toHaveBeenCalledTimes(2)
  })
  it('preserves initial verdicts if the retry fails', async () => {
    extractStructured.mockResolvedValueOnce({ verdicts: [{ id: items[0].id, supported: true, reason: 'ok' }] }).mockRejectedValueOnce(new Error('network'))
    const out = await checkFindings({ items })
    expect(out.get(items[0].id).verdict).toBe('supported')
    expect(out.get(items[1].id).verdict).toBe('unchecked')
  })
})
