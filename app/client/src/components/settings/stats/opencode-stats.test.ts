import { describe, it, expect } from 'vitest'
import type { ParsedEvent } from '@/types'
import {
  computeOpenCodeOverview,
  computeOpenCodeTokenStats,
  opencodeModelIds,
} from './opencode-stats'

let nextId = 1
function ev(hookName: string, payload: Record<string, unknown>, timestamp: number): ParsedEvent {
  return { id: nextId++, agentId: 'ses_1', hookName, timestamp, payload } as unknown as ParsedEvent
}

// One turn: created → prompt → step (tools) → step end (tokens+cost) → exec ok.
function sampleEvents(): ParsedEvent[] {
  nextId = 1
  return [
    ev(
      'session.created',
      { slug: 'witty-island', agent: 'build', model: { id: 'model-a', providerID: 'opencode' } },
      1000,
    ),
    ev(
      'session.inbox.enqueued',
      { item: { type: 'user', payload: { text: 'hello again' } }, prompt: 'hello again' },
      1100,
    ),
    ev('session.execution.started', {}, 1150),
    ev(
      'session.tool.called',
      { id: 'call_1', name: 'shell', input: { command: 'git commit -m x' } },
      1200,
    ),
    ev('session.tool.success', { id: 'call_1', name: 'shell', content: [] }, 1250),
    ev('session.tool.called', { id: 'call_2', name: 'read', input: { path: '/a/b.txt' } }, 1300),
    ev(
      'session.tool.failed',
      { id: 'call_2', name: 'read', error: { type: 'x', message: 'no' } },
      1400,
    ),
    ev(
      'session.step.ended',
      {
        assistantMessageID: 'msg_1',
        finish: 'stop',
        cost: 0.001,
        model: { id: 'model-a', providerID: 'opencode' },
        tokens: { input: 1000, output: 200, reasoning: 10, cache: { read: 500, write: 100 } },
      },
      1500,
    ),
    ev('session.execution.succeeded', {}, 1600),
    ev('permission.asked', { action: 'shell', resources: ['ls'] }, 1700),
    ev('permission.replied', { reply: 'reject' }, 1800),
  ]
}

describe('computeOpenCodeOverview', () => {
  const s = computeOpenCodeOverview(sampleEvents(), 'ses_1')
  it('counts prompts, tools, permissions', () => {
    expect(s.userPrompts).toBe(1)
    expect(s.turns).toBe(1)
    expect(s.toolCalls).toBe(2)
    expect(s.mainAgentToolCount).toBe(2)
    expect(s.permissionRequests).toBe(1)
    expect(s.permissionDenials).toBe(1)
  })
  it('derives tool success rate + durations from called→result pairs', () => {
    expect(s.toolSuccessRate).toBe('50%')
    expect(s.tools).toEqual([
      expect.objectContaining({ name: 'shell', count: 1, medianMs: 50 }),
      expect.objectContaining({ name: 'read', count: 1, medianMs: 100 }),
    ])
    expect(s.longestToolCall).toEqual({ tool: 'read', durationMs: 100, eventId: 6 })
  })
  it('sums token totals (bundled input) from step.ended', () => {
    expect(s.totalTokens).toEqual({ input: 1600, output: 200, cacheRead: 500, cacheCreation: 100 })
  })
  it('tracks files + git commits from tool inputs', () => {
    expect(s.filesRead).toBe(1)
    expect(s.gitCommits).toBe(1)
  })
})

describe('computeOpenCodeTokenStats', () => {
  const t = computeOpenCodeTokenStats(sampleEvents(), 'ses_1', {})

  it('aggregates by model with bundled input + event cost', () => {
    expect(t.byModel).toHaveLength(1)
    const row = t.byModel[0]
    expect(row.model).toBe('model-a')
    expect(row.calls).toBe(1)
    expect(row.inputTokens).toBe(1600)
    expect(row.outputTokens).toBe(200)
    expect(row.cacheReadTokens).toBe(500)
    expect(row.cacheCreate5mTokens).toBe(100)
    expect(row.costCents).toBeCloseTo(0.1, 6) // $0.001 → 0.1¢
  })

  it('builds a per-turn prompt row', () => {
    expect(t.prompts).toHaveLength(1)
    const p = t.prompts[0]
    expect(p.text).toBe('hello again')
    expect(p.requests).toBe(1)
    expect(p.toolCount).toBe(2)
    expect(p.models).toEqual(['model-a'])
  })

  it('summary reflects totals + cache hit rate', () => {
    expect(t.summary.totalCalls).toBe(1)
    expect(t.summary.inputTotal).toBe(1600)
    expect(t.summary.cacheHitRate).toBeCloseTo(500 / 1600, 4)
    expect(t.summary.costTotalCents).toBeCloseTo(0.1, 6)
    expect(t.summary.filesRead).toBe(1)
  })

  it('falls back to pricing when the event has no cost', () => {
    const events = sampleEvents().map((e) =>
      e.hookName === 'session.step.ended'
        ? { ...e, payload: { ...(e.payload as object), cost: undefined } }
        : e,
    )
    const priced = computeOpenCodeTokenStats(events, 'ses_1', {
      'model-a': {
        inputPerM: 1,
        outputPerM: 2,
        cacheReadPerM: 0.1,
        cacheCreate5mPerM: 1,
        cacheCreate1hPerM: 0,
      },
    })
    // (1000*1 + 200*2 + 500*0.1 + 100*1) / 1e6 * 100 = 0.155
    expect(priced.byModel[0].costCents).toBeCloseTo(0.155, 4)

    const unpriced = computeOpenCodeTokenStats(events, 'ses_1', {})
    expect(unpriced.byModel[0].costCents).toBeNull()
  })
})

describe('opencodeModelIds', () => {
  it('returns distinct models from step events', () => {
    expect(opencodeModelIds(sampleEvents())).toEqual(['model-a'])
  })
})
