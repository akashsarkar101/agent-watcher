// OpenCode agent class — hook → display mapping helpers.
//
// OpenCode (V2 plugin API) emits its own event types (session.created,
// session.tool.called, session.step.ended, …) rather than the Claude
// Code hook set. We map each onto the CLOSEST existing icon-registry id
// so events render with sensible icons/colors — no new icons are added.

import type { EventStatus } from '../types'

type Payload = Record<string, unknown>

function asObj(v: unknown): Payload | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Payload) : null
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v ? v : null
}

/** Collapse whitespace/newlines into a single line and trim. */
export function oneLine(s: unknown): string {
  if (typeof s !== 'string') return ''
  return s.replace(/\s*\n\s*/g, ' ').trim()
}

/** Truncate to n chars with an ellipsis. */
export function truncate(s: string, n = 140): string {
  return s.length > n ? s.slice(0, n - 1) + '…' : s
}

/** Compact token/count formatting: 1234 → "1.2k", 21 → "21". */
export function fmtCount(n: unknown): string | null {
  if (typeof n !== 'number' || !Number.isFinite(n)) return null
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k`
  return String(n)
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

/** Model id string from an enriched payload: object form {id, providerID}
 *  (as emitted by step.started) or the plugin-injected `modelId`. */
export function modelIdOf(payload: Payload): string | null {
  if (typeof payload.modelId === 'string') return payload.modelId
  const m = asObj(payload.model)
  if (m && typeof m.id === 'string') return m.id
  return str(payload.model)
}

/** Human-readable error message from an OpenCode StructuredError-ish blob. */
export function errorMessageOf(payload: Payload): string | null {
  const err = asObj(payload.error)
  if (err) return str(err.message)
  if (typeof payload.error === 'string') return payload.error
  return null
}

export const OPENCODE_ICON_BY_HOOK: Record<string, string> = {
  'session.created': 'SessionStart',
  'session.renamed': 'ConfigChange',
  'session.deleted': 'SessionEnd',
  'session.archived': 'SessionEnd',
  'session.idle': 'stop_hook_summary',
  'session.execution.started': 'Setup',
  'session.execution.succeeded': 'Stop',
  'session.execution.failed': 'StopFailure',
  'session.execution.interrupted': 'StopFailure',
  'session.step.started': 'ToolAgent',
  'session.step.ended': 'ToolAgent',
  'session.tool.called': 'ToolDefault',
  'session.tool.success': 'ToolDefault',
  'session.tool.failed': 'ToolDefault',
  'session.inbox.enqueued': 'UserPromptSubmit',
  'session.compaction.started': 'PreCompact',
  'session.compaction.ended': 'PostCompact',
  'session.compaction.failed': 'PostCompact',
  'session.retry.scheduled': 'Notification',
  'session.model.selected': 'ConfigChange',
  'permission.asked': 'PermissionRequest',
  'permission.replied': 'PermissionRequest',
}

export const OPENCODE_LABEL_BY_HOOK: Record<string, string> = {
  'session.created': 'Session',
  'session.renamed': 'Renamed',
  'session.deleted': 'Session',
  'session.archived': 'Session',
  'session.idle': 'Idle',
  'session.execution.started': 'Exec',
  'session.execution.succeeded': 'Exec',
  'session.execution.failed': 'Exec',
  'session.execution.interrupted': 'Exec',
  'session.step.started': 'Step',
  'session.step.ended': 'Step',
  'session.tool.called': 'Tool',
  'session.tool.success': 'Tool',
  'session.tool.failed': 'Tool',
  'session.inbox.enqueued': 'Prompt',
  'session.compaction.started': 'Compact',
  'session.compaction.ended': 'Compact',
  'session.compaction.failed': 'Compact',
  'session.retry.scheduled': 'Retry',
  'session.model.selected': 'Model',
  'permission.asked': 'Permission',
  'permission.replied': 'Permission',
}

/** OpenCode tool name → existing tool icon id. */
const TOOL_ICON_BY_NAME: Record<string, string> = {
  shell: 'ToolBash',
  bash: 'ToolBash',
  read: 'ToolRead',
  write: 'ToolWrite',
  edit: 'ToolEdit',
  patch: 'ToolEdit',
  apply_patch: 'ToolEdit',
  glob: 'ToolGlob',
  grep: 'ToolGrep',
  webfetch: 'ToolWebFetch',
  web_fetch: 'ToolWebFetch',
  WebFetch: 'ToolWebFetch',
  websearch: 'ToolWebSearch',
  web_search: 'ToolWebSearch',
  WebSearch: 'ToolWebSearch',
  task: 'ToolAgent',
  agent: 'ToolAgent',
  Agent: 'ToolAgent',
  skill: 'ToolStructuredOutput',
  todowrite: 'ToolDefault',
}

export function opencodeIconId(hookName: string, toolName: string | null): string {
  if (
    hookName === 'session.tool.called' ||
    hookName === 'session.tool.success' ||
    hookName === 'session.tool.failed'
  ) {
    if (toolName?.startsWith('mcp__')) return 'ToolMcp'
    return TOOL_ICON_BY_NAME[toolName ?? ''] ?? 'ToolDefault'
  }
  return OPENCODE_ICON_BY_HOOK[hookName] ?? 'Default'
}

export function opencodeLabel(hookName: string): string {
  return OPENCODE_LABEL_BY_HOOK[hookName] ?? hookName
}

/** Tool call id shared by called/success/failed for one invocation. */
export function toolCallIdOf(payload: Payload): string | null {
  return str(payload.id)
}

/** The plugin injects `name`; fall back to generic aliases for older rows. */
export function opencodeToolName(payload: Payload): string | null {
  return str(payload.name) ?? str(payload.tool_name) ?? str(payload.toolName)
}

/** Display status per hook. Tool/step/compaction "start" variants are
 *  running until their terminal partner folds in under dedup. */
export function opencodeStatus(hookName: string, payload: Payload): EventStatus {
  switch (hookName) {
    case 'session.tool.called':
    case 'session.step.started':
    case 'session.execution.started':
    case 'session.compaction.started':
      return 'running'
    case 'session.tool.failed':
    case 'session.execution.failed':
    case 'session.execution.interrupted':
    case 'session.compaction.failed':
      return 'failed'
    case 'session.step.ended': {
      const finish = str(payload.finish)
      return finish && /error/i.test(finish) ? 'failed' : 'completed'
    }
    case 'permission.asked':
      return 'pending'
    case 'permission.replied':
      return payload.reply === 'reject' ? 'failed' : 'completed'
    case 'session.retry.scheduled':
      return 'failed'
    default:
      return 'completed'
  }
}

/** Best-effort one-line rendering of tool input entries (`k=v k=v`). */
function argsSummary(input: unknown): string {
  const obj = asObj(input)
  if (!obj) return ''
  return Object.entries(obj)
    .slice(0, 4)
    .map(([k, v]) => `${k}=${truncate(oneLine(typeof v === 'string' ? v : JSON.stringify(v)), 60)}`)
    .join(' ')
}

function resultTextOf(payload: Payload): string {
  const content = payload.content
  if (!Array.isArray(content)) return ''
  return content
    .map((c) => {
      const o = asObj(c)
      return o && o.type === 'text' && typeof o.text === 'string' ? o.text : ''
    })
    .filter(Boolean)
    .join(' ')
}

/** One-line summary text per hook, pulled from the relevant payload fields. */
export function opencodeSummary(hookName: string, payload: Payload): string {
  switch (hookName) {
    case 'session.created': {
      const bits = [str(payload.slug), str(payload.title), str(payload.agent), modelIdOf(payload)]
      return truncate(bits.filter(Boolean).join(' · ')) || 'Session created'
    }
    case 'session.renamed':
      return truncate(oneLine(payload.title)) || 'Session renamed'
    case 'session.deleted':
      return 'Session deleted'
    case 'session.archived':
      return 'Session archived'
    case 'session.idle':
      return 'Session idle'
    case 'session.execution.started':
      return 'Execution started'
    case 'session.execution.succeeded':
      return 'Execution succeeded'
    case 'session.execution.failed':
      return truncate(oneLine(errorMessageOf(payload))) || 'Execution failed'
    case 'session.execution.interrupted':
      return truncate(oneLine(payload.reason)) || 'Execution interrupted'
    case 'session.step.started': {
      const bits = [str(payload.agent), modelIdOf(payload)]
      return bits.filter(Boolean).join(' · ') || 'Step started'
    }
    case 'session.step.ended': {
      const tokens = asObj(payload.tokens)
      const cache = tokens ? asObj(tokens.cache) : null
      const bits: string[] = []
      if (str(payload.finish)) bits.push(str(payload.finish) as string)
      const out = fmtCount(tokens?.output)
      if (out) bits.push(`${out} out`)
      const inp = fmtCount((num(tokens?.input) || 0) + num(cache?.read) + num(cache?.write))
      if (inp && inp !== '0') bits.push(`${inp} in`)
      if (typeof payload.cost === 'number' && payload.cost > 0) {
        bits.push(`$${payload.cost.toFixed(4)}`)
      }
      return bits.join(' · ') || 'Step ended'
    }
    case 'session.tool.called': {
      const tool = opencodeToolName(payload) ?? 'tool'
      const args = argsSummary(payload.input)
      return truncate(`${tool}${args ? ` ${args}` : ''}`)
    }
    case 'session.tool.success': {
      const tool = opencodeToolName(payload) ?? 'tool'
      const text = truncate(oneLine(resultTextOf(payload)), 120)
      return truncate(`${tool}${text ? ` ${text}` : ''}`)
    }
    case 'session.tool.failed': {
      const tool = opencodeToolName(payload) ?? 'tool'
      const err = truncate(oneLine(errorMessageOf(payload)), 140)
      return truncate(`${tool}${err ? ` ${err}` : ' failed'}`)
    }
    case 'session.inbox.enqueued': {
      const item = asObj(payload.item)
      const ip = item ? asObj(item.payload) : null
      const text = str(payload.prompt) ?? str(payload.text) ?? str(ip?.text)
      return truncate(oneLine(text)) || 'Prompt'
    }
    case 'session.compaction.started':
      return truncate(oneLine(payload.reason)) || 'Compaction started'
    case 'session.compaction.ended': {
      const tokens = asObj(payload.tokens)
      const out = fmtCount(tokens?.output)
      const text = truncate(oneLine(payload.text), 80)
      const bits = [text, out ? `${out} tok` : null].filter(Boolean)
      return bits.join(' · ') || 'Compacted context'
    }
    case 'session.compaction.failed':
      return truncate(oneLine(errorMessageOf(payload))) || 'Compaction failed'
    case 'session.retry.scheduled': {
      const err = truncate(oneLine(errorMessageOf(payload)), 100)
      const attempt = typeof payload.attempt === 'number' ? `attempt ${payload.attempt}` : null
      return [attempt, err].filter(Boolean).join(' · ') || 'Retry scheduled'
    }
    case 'session.model.selected':
      return modelIdOf(payload) ?? 'Model selected'
    case 'permission.asked': {
      const action = str(payload.action)
      const resources = Array.isArray(payload.resources)
        ? payload.resources.map(String).join(', ')
        : ''
      const msg = truncate(oneLine(payload.message), 100)
      return truncate([action, resources, msg].filter(Boolean).join(' · ')) || 'Permission asked'
    }
    case 'permission.replied':
      return str(payload.reply) ?? 'Replied'
    default:
      return ''
  }
}

/** Targeted search text — avoids stringifying OpenCode' large payloads
 *  (tool results, compaction text) on every event. */
export function opencodeSearchText(
  hookName: string,
  summary: string,
  toolName: string | null,
  payload: Payload,
): string {
  const err = errorMessageOf(payload)
  return [hookName, toolName, summary, modelIdOf(payload), str(payload.agent), err]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .slice(0, 500)
}
