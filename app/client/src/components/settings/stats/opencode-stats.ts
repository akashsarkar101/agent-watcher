// OpenCode stats provider.
//
// OpenCode carries per-step token usage + cost directly in its events
// (session.step.ended, enriched by the plugin with the step's model) and
// has no transcript JSONL — so we compute both the Overview stats and
// the token dataset from events alone, like Hermes. The token dataset
// is shaped as TranscriptStatsData so TokenUsageSection renders it
// unchanged.

import type { ParsedEvent } from '@/types'
import type {
  TranscriptStatsData,
  TranscriptStatsByModel,
  TranscriptStatsModelPricing,
  TranscriptStatsPrompt,
} from '@/lib/api-client'
import type { SessionStatsData, ToolStat } from '@/components/settings/session-modal'
import type { AgentStatsProvider, PricingMap } from './types'

type Payload = Record<string, any>

function payloadOf(e: ParsedEvent): Payload {
  return (e.payload ?? {}) as Payload
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

function median(sorted: number[]): number {
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? Math.round((sorted[mid - 1] + sorted[mid]) / 2) : sorted[mid]
}

function fmtDuration(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`
  const h = Math.floor(ms / 3_600_000)
  const m = Math.round((ms % 3_600_000) / 60_000)
  return `${h}h ${m}m`
}

/** Model id as keyed in the pricing map / byModel rows. */
export function opencodeModelId(payload: Payload): string {
  if (typeof payload.modelId === 'string' && payload.modelId) return payload.modelId
  const m = payload.model
  if (m && typeof m === 'object' && typeof m.id === 'string') return m.id
  if (typeof m === 'string' && m) return m
  return 'unknown'
}

function isUserPrompt(e: ParsedEvent): boolean {
  if (e.hookName !== 'session.inbox.enqueued') return false
  const p = payloadOf(e)
  const itemType = p.item?.type
  // The plugin only ships user items; tolerate un-typed payloads that
  // carry prompt/text at the top level.
  return itemType === undefined || itemType === 'user'
}

function promptTextOf(e: ParsedEvent): string {
  const p = payloadOf(e)
  if (typeof p.prompt === 'string') return p.prompt
  if (typeof p.text === 'string') return p.text
  if (typeof p.item?.payload?.text === 'string') return p.item.payload.text
  return ''
}

function toolNameOf(p: Payload): string {
  if (typeof p.name === 'string' && p.name) return p.name
  if (typeof p.tool_name === 'string' && p.tool_name) return p.tool_name
  return 'tool'
}

/** Per-step usage from a session.step.ended payload. OpenCode reports
 *  per-step deltas: `input` is fresh (excludes cache), `output` excludes
 *  reasoning accounting here (matches the transcript convention). */
function stepUsage(p: Payload) {
  const t = (p.tokens ?? {}) as Payload
  const cache = (t.cache ?? {}) as Payload
  const fresh = num(t.input)
  const output = num(t.output)
  const reasoning = num(t.reasoning)
  const cacheRead = num(cache.read)
  const cacheWrite = num(cache.write)
  return { fresh, output, reasoning, cacheRead, cacheWrite }
}

/** Cost in cents for one step. The event's own `cost` (USD) is
 *  authoritative when present; otherwise fall back to model pricing.
 *  Returns null when neither is available. */
function stepCostCents(
  p: Payload,
  pricing: TranscriptStatsModelPricing | null | undefined,
): number | null {
  if (typeof p.cost === 'number' && Number.isFinite(p.cost)) return p.cost * 100
  if (!pricing) return null
  const u = stepUsage(p)
  const dollars =
    (u.fresh * pricing.inputPerM +
      u.output * pricing.outputPerM +
      u.cacheRead * pricing.cacheReadPerM +
      u.cacheWrite * pricing.cacheCreate5mPerM) /
    1_000_000
  return dollars * 100
}

function collectFileStats(events: ParsedEvent[]) {
  const read = new Set<string>()
  const edited = new Set<string>()
  let gitCommits = 0
  for (const e of events) {
    if (e.hookName !== 'session.tool.called') continue
    const p = payloadOf(e)
    const tool = toolNameOf(p)
    const input = p.input && typeof p.input === 'object' ? p.input : {}
    const path = typeof input.path === 'string' ? input.path : null
    const filePath = typeof input.file_path === 'string' ? input.file_path : null
    const file = filePath ?? path
    if (tool === 'read' && file) read.add(file)
    if (
      (tool === 'write' || tool === 'edit' || tool === 'patch' || tool === 'apply_patch') &&
      file
    ) {
      edited.add(file)
    }
    if ((tool === 'shell' || tool === 'bash') && typeof input.command === 'string') {
      if (/git\s+commit\b/.test(input.command)) gitCommits++
    }
  }
  return { read, edited, gitCommits }
}

/** Overview + Tool Usage stats for the SessionStats top sections. */
export function computeOpenCodeOverview(
  events: ParsedEvent[],
  _sessionId: string,
): SessionStatsData {
  let userPrompts = 0
  let toolCalls = 0
  let toolSuccess = 0
  let toolFailed = 0
  let permissionRequests = 0
  let permissionDenials = 0
  let subagentsSpawned = 0
  const toolCounts = new Map<string, number>()
  const toolDurations = new Map<string, number[]>()
  const calledAt = new Map<string, { tool: string; timestamp: number; eventId: number }>()
  let longestToolCall: { tool: string; durationMs: number; eventId: number } | null = null
  const totalTokens = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }

  const { read: filesReadSet, edited: filesEditedSet, gitCommits } = collectFileStats(events)

  const firstTs = events.length > 0 ? events[0].timestamp : 0
  const lastTs = events.length > 0 ? events[events.length - 1].timestamp : 0

  for (const e of events) {
    const p = payloadOf(e)
    if (isUserPrompt(e)) userPrompts++
    if (e.hookName === 'session.created' && p.parentID) subagentsSpawned++
    if (e.hookName === 'permission.asked') permissionRequests++
    if (e.hookName === 'permission.replied' && p.reply === 'reject') permissionDenials++

    if (e.hookName === 'session.tool.called') {
      toolCalls++
      const tool = toolNameOf(p)
      toolCounts.set(tool, (toolCounts.get(tool) ?? 0) + 1)
      if (typeof p.id === 'string') {
        calledAt.set(p.id, { tool, timestamp: e.timestamp, eventId: e.id })
      }
    }
    if (e.hookName === 'session.tool.success' || e.hookName === 'session.tool.failed') {
      const failed = e.hookName === 'session.tool.failed'
      if (failed) toolFailed++
      else toolSuccess++
      if (typeof p.id === 'string') {
        const call = calledAt.get(p.id)
        if (call) {
          const duration = e.timestamp - call.timestamp
          if (duration >= 0) {
            const arr = toolDurations.get(call.tool) ?? []
            arr.push(duration)
            toolDurations.set(call.tool, arr)
            if (!longestToolCall || duration > longestToolCall.durationMs) {
              longestToolCall = { tool: call.tool, durationMs: duration, eventId: call.eventId }
            }
          }
        }
      }
    }
    if (e.hookName === 'session.step.ended') {
      const u = stepUsage(p)
      totalTokens.input += u.fresh + u.cacheRead + u.cacheWrite
      totalTokens.output += u.output
      totalTokens.cacheRead += u.cacheRead
      totalTokens.cacheCreation += u.cacheWrite
    }
  }

  const tools: ToolStat[] = [...toolCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([name, count]) => {
      const durs = (toolDurations.get(name) ?? []).slice().sort((a, b) => a - b)
      return {
        name,
        count,
        minMs: durs.length > 0 ? durs[0] : null,
        medianMs: durs.length > 0 ? median(durs) : null,
        maxMs: durs.length > 0 ? durs[durs.length - 1] : null,
      }
    })

  const durationMs = lastTs - firstTs
  const completed = toolSuccess + toolFailed
  const toolSuccessRate = completed > 0 ? `${Math.round((toolSuccess / completed) * 100)}%` : '—'

  return {
    duration: fmtDuration(durationMs),
    totalEvents: events.length,
    toolCalls,
    subagentsSpawned,
    userPrompts,
    gitCommits,
    permissionRequests,
    permissionDenials,
    toolSuccessRate,
    tools,
    longestToolCall,
    filesTouched: new Set([...filesReadSet, ...filesEditedSet]).size,
    filesRead: filesReadSet.size,
    filesEdited: filesEditedSet.size,
    turns: userPrompts,
    userPromptsFromEvents: userPrompts,
    agentUsage: [],
    totalTokens,
    sessionDurationMs: durationMs,
    mainAgentToolCount: toolCalls,
  }
}

/** Build the TranscriptStatsData-shaped token dataset from events + pricing. */
export function computeOpenCodeTokenStats(
  events: ParsedEvent[],
  _sessionId: string,
  pricing: PricingMap,
): TranscriptStatsData {
  const byModelMap = new Map<string, TranscriptStatsByModel>()
  const prompts: TranscriptStatsPrompt[] = []

  let turn: {
    promptId: string
    text: string
    timestamp: number
    firstTs: number | null
    lastTs: number | null
    toolCount: number
    requests: number
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheCreate5mTokens: number
    cacheCreate1hTokens: number
    models: Set<string>
    costCents: number | null
  } | null = null

  const flushTurn = () => {
    if (!turn) return
    const durationMs =
      turn.firstTs != null && turn.lastTs != null && turn.lastTs > turn.firstTs
        ? turn.lastTs - turn.firstTs
        : null
    prompts.push({
      promptId: turn.promptId,
      text: turn.text,
      command: null,
      timestamp: turn.timestamp,
      durationMs,
      toolCount: turn.toolCount,
      requests: turn.requests,
      inputTokens: turn.inputTokens,
      outputTokens: turn.outputTokens,
      cacheReadTokens: turn.cacheReadTokens,
      cacheCreate5mTokens: turn.cacheCreate5mTokens,
      cacheCreate1hTokens: turn.cacheCreate1hTokens,
      models: [...turn.models],
      costCents: turn.costCents,
    })
    turn = null
  }

  const touchTurn = (ts: number) => {
    if (!turn) return
    turn.firstTs = turn.firstTs == null ? ts : Math.min(turn.firstTs, ts)
    turn.lastTs = turn.lastTs == null ? ts : Math.max(turn.lastTs, ts)
  }

  let inputTotal = 0
  let outputTotal = 0
  let cacheReadTotal = 0
  let costTotalCents: number | null = 0
  let totalCalls = 0
  const firstTs = events.length > 0 ? events[0].timestamp : null
  const lastTs = events.length > 0 ? events[events.length - 1].timestamp : null

  for (const e of events) {
    const p = payloadOf(e)
    if (isUserPrompt(e)) {
      flushTurn()
      turn = {
        promptId: String(e.id),
        text: promptTextOf(e),
        timestamp: e.timestamp,
        firstTs: e.timestamp,
        lastTs: e.timestamp,
        toolCount: 0,
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreate5mTokens: 0,
        cacheCreate1hTokens: 0,
        models: new Set<string>(),
        costCents: 0,
      }
      continue
    }
    if (e.hookName === 'session.tool.called') {
      if (turn) {
        turn.toolCount++
        touchTurn(e.timestamp)
      }
      continue
    }
    if (e.hookName === 'session.step.ended') {
      const model = opencodeModelId(p)
      const u = stepUsage(p)
      const bundledInput = u.fresh + u.cacheRead + u.cacheWrite
      const cost = stepCostCents(p, pricing[model])

      const row = byModelMap.get(model) ?? {
        model,
        calls: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreate5mTokens: 0,
        cacheCreate1hTokens: 0,
        costCents: 0 as number | null,
      }
      row.calls++
      row.inputTokens += bundledInput
      row.outputTokens += u.output
      row.cacheReadTokens += u.cacheRead
      row.cacheCreate5mTokens += u.cacheWrite
      row.costCents = row.costCents == null || cost == null ? null : row.costCents + cost
      byModelMap.set(model, row)

      totalCalls++
      inputTotal += bundledInput
      outputTotal += u.output
      cacheReadTotal += u.cacheRead
      costTotalCents = costTotalCents == null || cost == null ? null : costTotalCents + cost

      if (turn) {
        turn.requests++
        turn.inputTokens += bundledInput
        turn.outputTokens += u.output
        turn.cacheReadTokens += u.cacheRead
        turn.cacheCreate5mTokens += u.cacheWrite
        turn.models.add(model)
        touchTurn(e.timestamp)
        turn.costCents = turn.costCents == null || cost == null ? null : turn.costCents + cost
      }
    }
  }
  flushTurn()

  const { read, edited, gitCommits } = collectFileStats(events)
  const models: Record<string, { pricing: TranscriptStatsModelPricing | null }> = {}
  for (const model of byModelMap.keys()) models[model] = { pricing: pricing[model] ?? null }

  return {
    source: 'jsonl',
    summary: {
      totalCalls,
      inputTotal,
      outputTotal,
      cacheHitRate: inputTotal > 0 ? cacheReadTotal / inputTotal : 0,
      costTotalCents,
      startedAt: firstTs,
      durationMs: firstTs != null && lastTs != null ? lastTs - firstTs : null,
      toolCalls: prompts.reduce((s, p) => s + p.toolCount, 0),
      filesRead: read.size,
      filesEdited: edited.size,
      gitCommits,
      toolStats: [],
      userPrompts: prompts.length,
    },
    byModel: [...byModelMap.values()],
    prompts,
    subagents: [],
    models,
    errors: [],
  }
}

/** Distinct model ids referenced by step-ended events (enriched payloads).
 *  Falls back to step-started / created models for sessions whose steps
 *  ended before plugin enrichment existed. */
export function opencodeModelIds(events: ParsedEvent[]): string[] {
  const out = new Set<string>()
  for (const e of events) {
    if (
      e.hookName === 'session.step.ended' ||
      e.hookName === 'session.step.started' ||
      e.hookName === 'session.created'
    ) {
      const id = opencodeModelId(payloadOf(e))
      if (id !== 'unknown') out.add(id)
    }
  }
  return [...out]
}

export const opencodeStatsProvider: AgentStatsProvider = {
  agentClass: 'opencode',
  usesTranscript: false,
  computeOverview: computeOpenCodeOverview,
  modelIds: opencodeModelIds,
  computeTokenStats: computeOpenCodeTokenStats,
}
