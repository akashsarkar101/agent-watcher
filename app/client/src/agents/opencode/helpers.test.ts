import { describe, it, expect } from 'vitest'
import {
  opencodeIconId,
  opencodeLabel,
  opencodeStatus,
  opencodeSummary,
  opencodeToolName,
  OPENCODE_ICON_BY_HOOK,
} from './helpers'

describe('opencode icon mapping', () => {
  it('maps every known hook onto an existing icon key (no new icons)', () => {
    expect(OPENCODE_ICON_BY_HOOK).toMatchObject({
      'session.created': 'SessionStart',
      'session.deleted': 'SessionEnd',
      'session.execution.failed': 'StopFailure',
      'session.inbox.enqueued': 'UserPromptSubmit',
      'session.compaction.started': 'PreCompact',
      'session.compaction.ended': 'PostCompact',
      'permission.asked': 'PermissionRequest',
    })
  })

  it('maps tool names onto tool icons', () => {
    expect(opencodeIconId('session.tool.called', 'shell')).toBe('ToolBash')
    expect(opencodeIconId('session.tool.called', 'read')).toBe('ToolRead')
    expect(opencodeIconId('session.tool.called', 'webfetch')).toBe('ToolWebFetch')
    expect(opencodeIconId('session.tool.called', 'mcp__server__tool')).toBe('ToolMcp')
    expect(opencodeIconId('session.tool.called', 'something_new')).toBe('ToolDefault')
  })

  it('falls back to Default for an unknown hook', () => {
    expect(opencodeIconId('some_future_hook', null)).toBe('Default')
    expect(opencodeLabel('some_future_hook')).toBe('some_future_hook')
  })
})

describe('opencode summaries', () => {
  it('session.created → slug · agent · model', () => {
    expect(
      opencodeSummary('session.created', {
        slug: 'witty-island',
        agent: 'build',
        model: { id: 'm1', providerID: 'opencode' },
      }),
    ).toBe('witty-island · build · m1')
  })

  it('inbox prompt → the user text', () => {
    expect(
      opencodeSummary('session.inbox.enqueued', {
        item: { type: 'user', payload: { text: 'hello\nagain' } },
      }),
    ).toBe('hello again')
  })

  it('tool.called → name + args', () => {
    expect(
      opencodeSummary('session.tool.called', {
        name: 'shell',
        input: { command: 'ls -la' },
      }),
    ).toBe('shell command=ls -la')
  })

  it('tool.failed → error message', () => {
    expect(
      opencodeSummary('session.tool.failed', {
        name: 'read',
        error: { type: 'x', message: 'file not found' },
      }),
    ).toBe('read file not found')
  })

  it('step.ended → finish · tokens · cost', () => {
    expect(
      opencodeSummary('session.step.ended', {
        finish: 'stop',
        cost: 0.0012,
        tokens: { input: 1000, output: 200, reasoning: 0, cache: { read: 500, write: 0 } },
      }),
    ).toBe('stop · 200 out · 1.5k in · $0.0012')
  })
})

describe('opencode status', () => {
  it('start variants are running', () => {
    expect(opencodeStatus('session.tool.called', {})).toBe('running')
    expect(opencodeStatus('session.step.started', {})).toBe('running')
    expect(opencodeStatus('session.execution.started', {})).toBe('running')
  })
  it('failures are failed', () => {
    expect(opencodeStatus('session.tool.failed', {})).toBe('failed')
    expect(opencodeStatus('session.execution.failed', {})).toBe('failed')
    expect(opencodeStatus('session.step.ended', { finish: 'error' })).toBe('failed')
  })
  it('permission asked is pending; reject is failed', () => {
    expect(opencodeStatus('permission.asked', {})).toBe('pending')
    expect(opencodeStatus('permission.replied', { reply: 'reject' })).toBe('failed')
    expect(opencodeStatus('permission.replied', { reply: 'once' })).toBe('completed')
  })
})

describe('opencode tool name', () => {
  it('reads payload.name (plugin-injected), then aliases', () => {
    expect(opencodeToolName({ name: 'shell' })).toBe('shell')
    expect(opencodeToolName({ tool_name: 'shell' })).toBe('shell')
    expect(opencodeToolName({})).toBeNull()
  })
})
