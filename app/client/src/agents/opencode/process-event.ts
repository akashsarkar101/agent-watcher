// OpenCode agent class — event enrichment.

import { applyFilters } from '@/lib/filters/matcher'
import { passesAllFilter } from '@/lib/filters/all-filter'
import { opencodePayloadAgent, opencodePseudoAgentId } from '@/lib/opencode-agent'
import type { RawEvent, EnrichedEvent, EventStatus, ProcessingContext } from '../types'
import {
  opencodeIconId,
  opencodeLabel,
  opencodeSearchText,
  opencodeStatus,
  opencodeSummary,
  opencodeToolName,
  toolCallIdOf,
} from './helpers'

/** Tool name lives at payload.name (injected by the plugin from
 *  session.tool.input.started), with generic aliases as fallback. */
export function deriveToolName(event: RawEvent): string | null {
  return opencodeToolName(event.payload as Record<string, unknown>)
}

/** OpenCode events are observations; status comes from hook + payload. */
export function deriveStatus(event: RawEvent): EventStatus | null {
  return opencodeStatus(event.hookName, event.payload as Record<string, unknown>)
}

const TURN_END_HOOKS = new Set([
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
  'session.idle',
  'session.deleted',
  'session.archived',
])

export function processEvent(raw: RawEvent, ctx: ProcessingContext): { event: EnrichedEvent } {
  const payload = (raw.payload ?? {}) as Record<string, unknown>
  const hookName = raw.hookName

  // Within-session agent attribution: the plugin stamps agentId=sessionId
  // for every agent, but step payloads carry the executing agent. Track
  // the default (session.created / first step) and current agents via
  // pending-group slots so non-default agents get pseudo ids matching
  // useAgents (see lib/opencode-agent).
  const payloadAgent = opencodePayloadAgent(payload)
  const isStep = hookName === 'session.step.started' || hookName === 'session.step.ended'
  const defaultKey = `ocdefault:${raw.agentId}`
  const currentKey = `occurrent:${raw.agentId}`
  let defaultAgent = ctx.getPendingGroup(defaultKey)
  let currentAgent = ctx.getPendingGroup(currentKey)
  if (hookName === 'session.created' && payloadAgent && !defaultAgent) {
    defaultAgent = payloadAgent
    ctx.setPendingGroup(defaultKey, payloadAgent)
  }
  if (isStep && payloadAgent) {
    if (!defaultAgent) {
      defaultAgent = payloadAgent
      ctx.setPendingGroup(defaultKey, payloadAgent)
    }
    currentAgent = payloadAgent
    ctx.setPendingGroup(currentKey, payloadAgent)
  }
  const effectiveAgentName = isStep && payloadAgent ? payloadAgent : (currentAgent ?? defaultAgent)
  const effectiveAgentId = opencodePseudoAgentId(raw.agentId, effectiveAgentName, defaultAgent)
  const toolName = opencodeToolName(payload)
  const summary = opencodeSummary(hookName, payload)
  const passesAll = passesAllFilter(raw, toolName, ctx.compiledFilters)

  const dedup = ctx.dedupEnabled

  // Turn tracking (only when dedup is on): a user prompt opens a turn,
  // execution completion / idle / terminal session events close it.
  let turnId: string | null = dedup ? ctx.getCurrentTurn(raw.agentId) : null
  if (dedup) {
    if (hookName === 'session.inbox.enqueued') {
      turnId = `turn-${raw.id}`
      ctx.setCurrentTurn(raw.agentId, turnId)
    } else if (TURN_END_HOOKS.has(hookName)) {
      ctx.clearCurrentTurn(raw.agentId)
    }
  }

  // Grouping (only when dedup is on):
  //  - tool called/success/failed share the tool-call `id`; the result
  //    folds into `called` (mirrors Claude PreToolUse/PostToolUse).
  //  - step started/ended share `assistantMessageID`; ended folds into
  //    started, merging its token/cost payload onto the visible row.
  //  - compaction started/ended|failed pair via a pending group.
  let groupId: string | null = null
  let displayEventStream = true
  let displayTimeline = true
  let statusOverride: EventStatus | null = null

  if (dedup) {
    if (
      hookName === 'session.tool.called' ||
      hookName === 'session.tool.success' ||
      hookName === 'session.tool.failed'
    ) {
      const callId = toolCallIdOf(payload)
      if (callId) {
        groupId = callId
        if (hookName !== 'session.tool.called') {
          const grouped = ctx.getGroupedEvents(groupId)
          const called = grouped.find((e) => e.hookName === 'session.tool.called')
          if (called) {
            displayEventStream = false
            displayTimeline = false
            const newStatus: EventStatus =
              hookName === 'session.tool.failed' ? 'failed' : 'completed'
            const mergedRaw: RawEvent = {
              id: called.id,
              agentId: called.agentId,
              hookName: called.hookName,
              timestamp: called.timestamp,
              payload: { ...called.payload, ...payload },
            }
            const resultSummary = opencodeSummary(hookName, payload)
            ctx.updateEvent(called.id, {
              status: newStatus,
              payload: mergedRaw.payload,
              filters: applyFilters(mergedRaw, called.toolName, ctx.compiledFilters),
              searchText: `${called.searchText} ${resultSummary}`.toLowerCase().slice(0, 800),
              // A failure folds onto the called row, whose summary was
              // computed before the error existed — surface it.
              ...(hookName === 'session.tool.failed' && resultSummary
                ? { summary: resultSummary }
                : {}),
            })
          }
        }
      }
    } else if (hookName === 'session.step.started' || hookName === 'session.step.ended') {
      const msgId = payload.assistantMessageID
      if (typeof msgId === 'string' && msgId) {
        groupId = `step-${msgId}`
        if (hookName === 'session.step.ended') {
          const grouped = ctx.getGroupedEvents(groupId)
          const started = grouped.find((e) => e.hookName === 'session.step.started')
          if (started) {
            displayEventStream = false
            displayTimeline = false
            const mergedRaw: RawEvent = {
              id: started.id,
              agentId: started.agentId,
              hookName: started.hookName,
              timestamp: started.timestamp,
              payload: { ...started.payload, ...payload },
            }
            ctx.updateEvent(started.id, {
              status: opencodeStatus(hookName, payload),
              payload: mergedRaw.payload,
              filters: applyFilters(mergedRaw, started.toolName, ctx.compiledFilters),
              summary: opencodeSummary(hookName, payload) || started.summary,
              searchText: `${started.searchText} ${opencodeSummary(hookName, payload)}`
                .toLowerCase()
                .slice(0, 800),
            })
          }
        }
      }
    } else if (hookName === 'session.compaction.started') {
      groupId = `compact-${raw.id}`
      ctx.setPendingGroup(`compact:${raw.agentId}`, groupId)
    } else if (
      hookName === 'session.compaction.ended' ||
      hookName === 'session.compaction.failed'
    ) {
      const pending = ctx.getPendingGroup(`compact:${raw.agentId}`)
      if (pending) {
        groupId = pending
        ctx.clearPendingGroup(`compact:${raw.agentId}`)
        const grouped = ctx.getGroupedEvents(groupId)
        const started = grouped.find((e) => e.hookName === 'session.compaction.started')
        if (started) {
          displayEventStream = false
          displayTimeline = false
          const failed = hookName === 'session.compaction.failed'
          const mergedRaw: RawEvent = {
            id: started.id,
            agentId: started.agentId,
            hookName: started.hookName,
            timestamp: started.timestamp,
            payload: { ...started.payload, ...payload },
          }
          ctx.updateEvent(started.id, {
            status: failed ? 'failed' : 'completed',
            payload: mergedRaw.payload,
            filters: applyFilters(mergedRaw, started.toolName, ctx.compiledFilters),
            summary: failed
              ? opencodeSummary(hookName, payload) || 'Compaction failed'
              : 'Compacted context',
          })
        }
      }
    }
  }

  const enriched: EnrichedEvent = {
    id: raw.id,
    agentId: effectiveAgentId,
    hookName,
    timestamp: raw.timestamp,
    toolName,
    groupId,
    turnId,
    displayEventStream: passesAll && displayEventStream,
    displayTimeline: passesAll && displayTimeline,
    label: opencodeLabel(hookName),
    labelTooltip: hookName,
    iconId: opencodeIconId(hookName, toolName),
    dedupMode: dedup,
    status: statusOverride ?? opencodeStatus(hookName, payload),
    filters: applyFilters(raw, toolName, ctx.compiledFilters),
    searchText: opencodeSearchText(hookName, summary, toolName, payload),
    payload,
    summary,
  }

  return { event: enriched }
}
