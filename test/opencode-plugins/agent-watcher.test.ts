import { describe, it, expect } from 'vitest'
import {
  BoundedQueue,
  OpenCodeTranslator,
  resolveConfig,
  sanitize,
  type TranslatorContext,
} from '../../.opencode/plugins/agent-watcher/translate'

function ctx(overrides: Partial<TranslatorContext> = {}): TranslatorContext {
  return {
    directory: '/data/proj',
    config: {
      endpoint: 'http://localhost:4981/api/events',
      projectSlug: '',
      timeoutMs: 2000,
      queueSize: 1000,
      maxChars: 12000,
      debug: false,
    },
    ...overrides,
  }
}

function evt(type: string, data: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    id: 'evt_1',
    created: 1798419235789,
    type,
    location: { directory: '/data/proj' },
    durable: { aggregateID: 'ses_1', seq: 1, version: 1 },
    data,
    ...extra,
  }
}

describe('resolveConfig', () => {
  it('is inert without a URL', () => {
    expect(resolveConfig(undefined, {}).inert).toBe(true)
  })

  it('builds the /api/events endpoint from a base URL, env fallback', () => {
    const c = resolveConfig(undefined, { OPENCODE_AGENT_WATCHER_URL: 'http://localhost:4981/' })
    expect(c.inert).toBe(false)
    expect(c.endpoint).toBe('http://localhost:4981/api/events')
  })

  it('keeps a full /api/events URL as-is and lets options win', () => {
    const c = resolveConfig(
      { url: 'http://localhost:4981/api/events' },
      { OPENCODE_AGENT_WATCHER_URL: 'http://other:1' },
    )
    expect(c.endpoint).toBe('http://localhost:4981/api/events')
  })

  it('parses typed options with bounds', () => {
    const c = resolveConfig(
      { url: 'http://x', timeoutMs: 10, queueSize: '50', maxChars: 300, debug: true },
      {},
    )
    expect(c.timeoutMs).toBe(2000) // below minimum → default
    expect(c.queueSize).toBe(50)
    expect(c.maxChars).toBe(300)
    expect(c.debug).toBe(true)
  })
})

describe('OpenCodeTranslator', () => {
  it('injects the tool name from input.started into called/success', () => {
    const t = new OpenCodeTranslator()
    const started = t.translate(
      evt('session.tool.input.started', { sessionID: 'ses_1', id: 'call_1', name: 'shell' }),
      ctx(),
    )
    expect(started).toBeNull()

    const called = t.translate(
      evt('session.tool.called', {
        sessionID: 'ses_1',
        id: 'call_1',
        assistantMessageID: 'msg_1',
        input: { command: 'ls' },
        executed: false,
      }),
      ctx(),
    )
    expect(called).toMatchObject({
      agentClass: 'opencode',
      sessionId: 'ses_1',
      agentId: 'ses_1',
      hookName: 'session.tool.called',
      cwd: '/data/proj',
      payload: { name: 'shell' },
    })

    const success = t.translate(
      evt('session.tool.success', {
        sessionID: 'ses_1',
        id: 'call_1',
        content: [{ type: 'text', text: 'ok' }],
      }),
      ctx(),
    )
    expect(success?.payload.name).toBe('shell')
  })

  it('enriches step.ended with model/agent from step.started', () => {
    const t = new OpenCodeTranslator()
    t.translate(
      evt('session.step.started', {
        sessionID: 'ses_1',
        assistantMessageID: 'msg_1',
        agent: 'build',
        model: { id: 'deepseek-v4.1-flash-free', providerID: 'opencode' },
      }),
      ctx(),
    )
    const ended = t.translate(
      evt('session.step.ended', {
        sessionID: 'ses_1',
        assistantMessageID: 'msg_1',
        finish: 'tool-calls',
        cost: 0,
        tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 3, write: 0 } },
      }),
      ctx(),
    )
    expect(ended?.payload.agent).toBe('build')
    expect(ended?.payload.modelId).toBe('deepseek-v4.1-flash-free')
    expect(ended?.payload.providerId).toBe('opencode')
  })

  it('only emits user inbox items, flattened prompt + clearsNotification', () => {
    const t = new OpenCodeTranslator()
    const synthetic = t.translate(
      evt('session.inbox.enqueued', {
        sessionID: 'ses_1',
        item: { type: 'synthetic', payload: { text: 'sys' } },
      }),
      ctx(),
    )
    expect(synthetic).toBeNull()

    const user = t.translate(
      evt('session.inbox.enqueued', {
        sessionID: 'ses_1',
        item: { type: 'user', payload: { text: 'hello there' } },
      }),
      ctx(),
    )
    expect(user?.payload.prompt).toBe('hello there')
    expect(user?.flags).toMatchObject({ clearsNotification: true })
  })

  it('skips noise event types', () => {
    const t = new OpenCodeTranslator()
    for (const type of [
      'session.text.delta',
      'session.reasoning.delta',
      'session.tool.progress',
      'shell.created',
      'experimental.job.updated',
      'session.usage.updated',
      'session.inbox.delivered',
      'project.updated',
    ]) {
      expect(t.translate(evt(type, { sessionID: 'ses_1' }), ctx())).toBeNull()
    }
  })

  it('session.created carries slug/startCwd hints + resolveProject', () => {
    const t = new OpenCodeTranslator()
    const env = t.translate(
      evt('session.created', {
        sessionID: 'ses_1',
        slug: 'witty-island',
        agent: 'build',
        model: { id: 'm1', providerID: 'opencode' },
      }),
      ctx(),
    )
    expect(env?._meta?.session).toMatchObject({ slug: 'witty-island', startCwd: '/data/proj' })
    expect(env?.flags).toEqual({ resolveProject: true })
  })

  it('terminal session events stop the session', () => {
    const t = new OpenCodeTranslator()
    for (const type of ['session.deleted', 'session.archived']) {
      const env = t.translate(evt(type, { sessionID: 'ses_1' }), ctx())
      expect(env?.flags).toMatchObject({ stopsSession: true })
    }
  })

  it('truncates oversized strings in payloads', () => {
    const t = new OpenCodeTranslator()
    const env = t.translate(
      evt('session.tool.success', {
        sessionID: 'ses_1',
        id: 'call_9',
        content: [{ type: 'text', text: 'x'.repeat(5000) }],
      }),
      ctx({ config: { ...ctx().config, maxChars: 100 } }),
    )
    const content = env?.payload.content as Array<Record<string, unknown>>
    expect(String(content[0].text).length).toBeLessThan(200)
    expect(String(content[0].text)).toContain('[truncated')
  })

  it('first-seen fallback attaches startCwd when session.created was missed', () => {
    const t = new OpenCodeTranslator()
    const first = t.translate(
      evt('session.inbox.enqueued', {
        sessionID: 'ses_late',
        item: { type: 'user', payload: { text: 'hi' } },
      }),
      ctx(),
    )
    expect(first?._meta?.session).toMatchObject({ startCwd: '/data/proj' })
    expect(first?.flags?.resolveProject).toBe(true)

    const second = t.translate(evt('session.execution.started', { sessionID: 'ses_late' }), ctx())
    expect(second?._meta).toBeUndefined()
    expect(second?.flags).toBeUndefined()
  })

  it('requires a session id', () => {
    const t = new OpenCodeTranslator()
    expect(t.translate({ type: 'session.idle', created: 1, data: {} }, ctx())).toBeNull()
  })
})

describe('sanitize', () => {
  it('caps depth and collection size', () => {
    let deep: unknown = { h: 1 }
    for (const k of ['g', 'f', 'e', 'd', 'c', 'b', 'a']) deep = { [k]: deep }
    const out = sanitize(deep, 100)
    expect(JSON.stringify(out)).toContain('<max-depth>')
    expect(JSON.stringify(out)).not.toContain('"h":1')
    const arr = sanitize(
      Array.from({ length: 205 }, (_, i) => i),
      100,
    ) as unknown[]
    expect(arr).toHaveLength(201)
    expect(arr[200]).toContain('more items')
  })
})

describe('BoundedQueue', () => {
  it('drops incoming items past capacity', () => {
    const q = new BoundedQueue<number>(2)
    expect(q.push(1)).toBe(true)
    expect(q.push(2)).toBe(true)
    expect(q.push(3)).toBe(false)
    expect(q.dropped).toBe(1)
    expect(q.shift()).toBe(1)
    expect(q.size).toBe(1)
  })
})
