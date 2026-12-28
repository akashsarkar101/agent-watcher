import { describe, it, expect } from 'vitest'
import { processEvent } from './process-event'
import type { RawEvent, EnrichedEvent, ProcessingContext } from '../types'

function raw(hookName: string, id: number, payload: Record<string, unknown>): RawEvent {
  return { id, agentId: 'ses_1', hookName, timestamp: id * 1000, payload }
}

function makeCtx(dedupEnabled = true) {
  const events: EnrichedEvent[] = []
  const grouped = new Map<string, EnrichedEvent[]>()
  const pending = new Map<string, string>()
  const turns = new Map<string, string>()
  const updates: Array<{ eventId: number; changes: Partial<EnrichedEvent> }> = []
  const ctx: ProcessingContext = {
    dedupEnabled,
    compiledFilters: [],
    getAgent: () => undefined,
    getGroupedEvents: (g) => grouped.get(g) ?? [],
    getAgentEvents: () => events,
    getCurrentTurn: (a) => turns.get(a) ?? null,
    setCurrentTurn: (a, t) => void turns.set(a, t),
    clearCurrentTurn: (a) => void turns.delete(a),
    getPendingGroup: (k) => pending.get(k) ?? null,
    setPendingGroup: (k, g) => void pending.set(k, g),
    clearPendingGroup: (k) => void pending.delete(k),
    stashPendingAgentMeta: () => {},
    consumePendingAgentMeta: () => null,
    updateEvent: (eventId, changes) => {
      updates.push({ eventId, changes })
      const target = events.find((e) => e.id === eventId)
      if (target) Object.assign(target, changes)
    },
  }
  const run = (r: RawEvent): EnrichedEvent => {
    const { event } = processEvent(r, ctx)
    events.push(event)
    if (event.groupId) {
      const arr = grouped.get(event.groupId) ?? []
      arr.push(event)
      grouped.set(event.groupId, arr)
    }
    return event
  }
  return { run, updates, events }
}

describe('opencode processEvent', () => {
  it('folds tool success into the called row under dedup', () => {
    const { run, updates } = makeCtx()
    const called = run(raw('session.tool.called', 1, { id: 'call_1', name: 'shell', input: {} }))
    expect(called.status).toBe('running')
    expect(called.displayEventStream).toBe(true)

    const success = run(
      raw('session.tool.success', 2, {
        id: 'call_1',
        name: 'shell',
        content: [{ type: 'text', text: 'done' }],
      }),
    )
    expect(success.displayEventStream).toBe(false)
    expect(success.displayTimeline).toBe(false)
    expect(updates).toEqual([
      expect.objectContaining({
        eventId: 1,
        changes: expect.objectContaining({ status: 'completed' }),
      }),
    ])
    expect(called.status).toBe('completed')
  })

  it('folds tool failure into called with failed status + error summary', () => {
    const { run } = makeCtx()
    const called = run(raw('session.tool.called', 1, { id: 'call_1', name: 'read', input: {} }))
    run(
      raw('session.tool.failed', 2, {
        id: 'call_1',
        name: 'read',
        error: { type: 'x', message: 'nope' },
      }),
    )
    expect(called.status).toBe('failed')
    expect(called.summary).toContain('nope')
  })

  it('folds step.ended tokens into step.started', () => {
    const { run } = makeCtx()
    const started = run(
      raw('session.step.started', 1, { assistantMessageID: 'msg_1', agent: 'build' }),
    )
    const ended = run(
      raw('session.step.ended', 2, {
        assistantMessageID: 'msg_1',
        finish: 'stop',
        tokens: { input: 10, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
      }),
    )
    expect(ended.displayEventStream).toBe(false)
    expect(started.status).toBe('completed')
    expect(started.payload.tokens).toMatchObject({ input: 10, output: 20 })
  })

  it('starts a turn on user prompt and clears it on execution success', () => {
    const { run } = makeCtx()
    const prompt = run(
      raw('session.inbox.enqueued', 1, { item: { type: 'user', payload: { text: 'hi' } } }),
    )
    expect(prompt.turnId).toBe('turn-1')
    const step = run(raw('session.step.started', 2, { assistantMessageID: 'm' }))
    expect(step.turnId).toBe('turn-1')
    run(raw('session.execution.succeeded', 3, {}))
    const next = run(raw('session.step.started', 4, { assistantMessageID: 'm2' }))
    expect(next.turnId).toBeNull()
  })

  it('keeps results visible when dedup is off', () => {
    const { run } = makeCtx(false)
    run(raw('session.tool.called', 1, { id: 'c1', name: 'shell' }))
    const success = run(raw('session.tool.success', 2, { id: 'c1', name: 'shell', content: [] }))
    expect(success.displayEventStream).toBe(true)
    expect(success.groupId).toBeNull()
  })
})
