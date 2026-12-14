import { describe, expect, it } from 'vitest'
import { CATALOG_DESCRIPTION_MAX_LENGTH, computeAnnouncementBudget, type CatalogSkill } from './protocol.ts'

function skill(overrides: Partial<CatalogSkill> = {}): CatalogSkill {
  return {
    name: 'demo',
    description: 'does things',
    invocation: { modelInvocable: true, userInvocable: true },
    provider: 'filesystem',
    writable: true,
    source: 'user-dsh',
    ...overrides,
  }
}

describe('computeAnnouncementBudget', () => {
  it('reports zero for an empty catalog', () => {
    expect(computeAnnouncementBudget([])).toEqual({
      skills: 0,
      chars: 0,
      approxTokens: 0,
      truncated: [],
    })
  })

  it('sums name, description and whenToUse', () => {
    const budget = computeAnnouncementBudget([
      skill({ name: 'abc', description: 'de', whenToUse: 'fg' }),
    ])
    expect(budget.skills).toBe(1)
    expect(budget.chars).toBe(7)
    expect(budget.approxTokens).toBe(3)
  })

  it('skips skills the model cannot invoke', () => {
    const budget = computeAnnouncementBudget([
      skill({ name: 'model-visible', description: '' }),
      skill({ name: 'hidden', description: '', invocation: { modelInvocable: false, userInvocable: true } }),
    ])
    expect(budget.skills).toBe(1)
    expect(budget.chars).toBe('model-visible'.length)
  })

  it('does not warn about total volume — dsh lists every skill in full', () => {
    // The old rule fired whenever the catalog passed 8000 chars; dsh renders
    // every entry and truncates only individual descriptions, so total volume
    // is a number to display, not a risk.
    const many = Array.from({ length: 40 }, (_, index) =>
      skill({ name: 'skill-' + index, description: 'y'.repeat(400) }))
    const budget = computeAnnouncementBudget(many)
    expect(budget.chars).toBeGreaterThan(8000)
    expect(budget.truncated).toEqual([])
  })

  it('flags only the descriptions the host will actually truncate', () => {
    const budget = computeAnnouncementBudget([
      skill({ name: 'short', description: 'z'.repeat(CATALOG_DESCRIPTION_MAX_LENGTH) }),
      skill({ name: 'long', description: 'z'.repeat(CATALOG_DESCRIPTION_MAX_LENGTH + 1) }),
      skill({ name: 'longer', description: 'z'.repeat(CATALOG_DESCRIPTION_MAX_LENGTH + 50) }),
    ])
    // Exactly at the threshold survives; anything longer is cut and listed
    // longest-first so the most wasteful description is named first.
    expect(budget.truncated).toEqual([
      { name: 'longer', length: CATALOG_DESCRIPTION_MAX_LENGTH + 50 },
      { name: 'long', length: CATALOG_DESCRIPTION_MAX_LENGTH + 1 },
    ])
  })

  it('ignores truncated descriptions on skills the model cannot invoke', () => {
    const budget = computeAnnouncementBudget([
      skill({ name: 'hidden', description: 'z'.repeat(900), invocation: { modelInvocable: false, userInvocable: true } }),
    ])
    expect(budget.truncated).toEqual([])
  })
})

describe('computeAnnouncementBudget deduplication', () => {
  it('counts a skill once when several workspaces list it', () => {
    const budget = computeAnnouncementBudget([
      skill({ name: 'shared', description: 'z'.repeat(900), workspace: '/w1' } as Partial<CatalogSkill>),
      skill({ name: 'shared', description: 'z'.repeat(900), workspace: '/w2' } as Partial<CatalogSkill>),
      skill({ name: 'shared', description: 'z'.repeat(900), workspace: '/w3' } as Partial<CatalogSkill>),
    ])
    expect(budget.skills).toBe(1)
    expect(budget.chars).toBe('shared'.length + 900)
    expect(budget.truncated).toHaveLength(1)
  })
})
