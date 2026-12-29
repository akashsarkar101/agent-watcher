import { useEffect, useMemo } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '@/lib/api-client'
import { OpenCodeAgentTracker } from '@/lib/opencode-agent'
import type { Agent, ServerAgent, ParsedEvent } from '@/types'

// Module-level dedup — shared across all useAgents instances so multiple
// components (event-stream, combobox, timeline) don't each fire a fetch
// for the same unknown agent.
const pendingFetches = new Set<string>()

/**
 * Derives full Agent objects from server metadata + events.
 * Status, eventCount, and timing are computed from events.
 * Detects unknown agents and fetches their metadata on demand — that
 * fetch is a side effect and lives in a useEffect, not the render-time
 * useMemo that builds the Agent[] (React's rules: pure renders, side
 * effects in useEffect).
 */
export function useAgents(sessionId: string | null, events: ParsedEvent[] | undefined): Agent[] {
  const queryClient = useQueryClient()

  const { data: serverAgents } = useQuery({
    queryKey: ['agents', sessionId],
    queryFn: () => api.getAgents(sessionId!),
    enabled: !!sessionId,
  })

  // Pure render: compute per-agent stats + parent map from events. No side effects.
  // Parent derivation: PostToolUse with toolName=Agent declares
  // tool_response.agentId as a child of event.agentId. Server no longer
  // tracks this; per spec Layer 3 derives hierarchy from events.
  const { agentStats, parentMap, ocTracker } = useMemo(() => {
    const stats = new Map<
      string,
      {
        eventCount: number
        firstEventAt: number
        lastEventAt: number
        lastStoppedAt: number // timestamp of last stop signal, 0 if never
        cwd: string | null
        rawAgentId: string
        agentName: string | null
      }
    >()
    const parents = new Map<string, string>() // childAgentId -> parentAgentId
    const ocTracker = new OpenCodeAgentTracker()
    if (!events) return { agentStats: stats, parentMap: parents, ocTracker }
    const stopSubtypes = new Set([
      'Stop',
      'SessionEnd',
      'stop_hook_summary',
      // OpenCode: only deleted/archived are terminal — the same events
      // the plugin flags `stopsSession`, which is what ends the session
      // server-side. Per-turn ends (execution.succeeded/failed/
      // interrupted, session.idle) must NOT stop the agent: between
      // turns the agent is idle but the session is live, and marking it
      // stopped made the Agents list disagree with the timeline dots
      // and the sidebar's active session dot.
      'session.deleted',
      'session.archived',
    ])
    for (const e of events) {
      const p = e.payload as Record<string, unknown> | null | undefined
      // OpenCode stamps agentId=sessionId for every agent in the session;
      // split stats by the executing agent in step payloads (see
      // lib/opencode-agent). Non-OpenCode events attribute to the raw id.
      const attr = ocTracker.attribute(e.agentId, e.hookName ?? '', p)
      let s = stats.get(attr.effectiveId)
      if (!s) {
        s = {
          eventCount: 0,
          firstEventAt: e.timestamp,
          lastEventAt: e.timestamp,
          lastStoppedAt: 0,
          cwd: null,
          rawAgentId: e.agentId,
          agentName: attr.agentName,
        }
        stats.set(attr.effectiveId, s)
      }
      if (!s.agentName && attr.agentName) s.agentName = attr.agentName
      if (!s.cwd) {
        // Claude Code carries payload.cwd; OpenCode carries the envelope
        // cwd (WS/fields) or payload.location.directory on session.created.
        const locDir = (p as any)?.location?.directory
        const candidate =
          typeof (p as any)?.cwd === 'string'
            ? (p as any).cwd
            : typeof e.cwd === 'string' && e.cwd
              ? e.cwd
              : typeof locDir === 'string'
                ? locDir
                : null
        if (candidate) s.cwd = candidate
      }
      s.eventCount++
      if (e.timestamp < s.firstEventAt) s.firstEventAt = e.timestamp
      if (e.timestamp > s.lastEventAt) s.lastEventAt = e.timestamp
      if (stopSubtypes.has(e.hookName ?? '')) {
        s.lastStoppedAt = Math.max(s.lastStoppedAt, e.timestamp)
      }
      // SubagentStop targets the agent ID in the payload, not the event's agentId
      if (e.hookName === 'SubagentStop') {
        const targetId = (p as any)?.agent_id
        if (targetId) {
          const target = stats.get(targetId)
          if (target) target.lastStoppedAt = Math.max(target.lastStoppedAt, e.timestamp)
        }
      }
      // Layer 3 hierarchy: PostToolUse:Agent declares tool_response.agentId
      // as a child of event.agentId. First-write wins (a child shouldn't
      // be re-parented mid-session under Claude Code semantics).
      if (e.hookName === 'PostToolUse') {
        const toolName = (p as any)?.tool_name
        if (toolName === 'Agent') {
          const childId = (p as any)?.tool_response?.agentId
          if (typeof childId === 'string' && childId !== e.agentId && !parents.has(childId)) {
            parents.set(childId, e.agentId)
          }
        }
      }
    }
    return { agentStats: stats, parentMap: parents, ocTracker }
  }, [events])

  // Side effect: for every agentId seen in events but not present in
  // serverAgents, fetch the metadata and patch it into the ['agents',
  // sessionId] cache.
  //
  // Gate on `serverAgents !== undefined` so we don't fire one
  // /api/agents/:id call per event-derived agent before the bulk
  // /api/sessions/:id/agents response has even returned. Without this,
  // a session with N agents that received events before the bulk fetch
  // completed could trigger N individual lazy-fetches that the bulk
  // response would have covered.
  useEffect(() => {
    if (!sessionId || agentStats.size === 0) return
    if (serverAgents === undefined) return // wait for the bulk fetch
    const serverIds = new Set<string>()
    for (const a of serverAgents) serverIds.add(a.id)
    for (const agentId of agentStats.keys()) {
      if (agentId.includes('::')) continue // OpenCode pseudo-agent; raw id is known server-side
      if (serverIds.has(agentId)) continue
      if (pendingFetches.has(agentId)) continue
      pendingFetches.add(agentId)
      api
        .getAgent(agentId)
        .then((agent) => {
          queryClient.setQueryData<ServerAgent[]>(['agents', sessionId], (old) => {
            if (!old) return [agent]
            if (old.some((a) => a.id === agent.id)) {
              return old.map((a) => (a.id === agent.id ? agent : a))
            }
            return [...old, agent]
          })
        })
        .catch(() => {})
    }
  }, [agentStats, serverAgents, sessionId, queryClient])

  // Pure render: merge event-derived stats with server metadata.
  // parentAgentId is purely Layer 3 derivation (from PostToolUse:Agent
  // events), NOT a server field — the agents table dropped that column
  // per spec.
  //
  // Parent derivation precedence:
  // 1. Explicit: PostToolUse:Agent declared this agent as a child of
  //    event.agentId.
  // 2. Default: any non-root agent (id !== sessionId) falls back to the
  //    session root. Covers subagents that only emit SubagentStop with
  //    no upstream PostToolUse:Agent (the common case for older sessions
  //    or subagents spawned via paths the Agent tool doesn't cover).
  // 3. Root: id === sessionId → null (no parent).
  return useMemo(() => {
    const serverMap = new Map<string, ServerAgent>()
    if (serverAgents) for (const a of serverAgents) serverMap.set(a.id, a)
    const result: Agent[] = []
    for (const [agentId, s] of agentStats) {
      const rawAgentId = s.rawAgentId
      const server = serverMap.get(rawAgentId)
      const isPseudo = agentId !== rawAgentId
      const agentName = s.agentName ?? ocTracker.defaultName(rawAgentId)
      let parentAgentId: string | null = parentMap.get(agentId) ?? null
      if (isPseudo) {
        parentAgentId = rawAgentId
      } else if (!parentAgentId && sessionId && agentId !== sessionId) {
        parentAgentId = sessionId
      }
      // OpenCode within-session agents: exactly one executes now (the last
      // step's agent); between turns the session default is the active one.
      let status: Agent['status'] =
        s.lastStoppedAt >= s.lastEventAt ? 'stopped' : 'active'
      if (ocTracker.sawOpencode(rawAgentId)) {
        status = ocTracker.isTerminal(rawAgentId)
          ? 'stopped'
          : agentName === ocTracker.activeAgentName(rawAgentId)
            ? 'active'
            : 'stopped'
      }
      result.push({
        id: agentId,
        sessionId: sessionId || '',
        parentAgentId,
        description: server?.description ?? null,
        name: isPseudo ? agentName : (server?.name ?? agentName ?? null),
        agentType: isPseudo ? agentName : (server?.agentType ?? agentName ?? null),
        agentClass: server?.agentClass ?? null,
        status,
        eventCount: s.eventCount,
        firstEventAt: s.firstEventAt,
        lastEventAt: s.lastEventAt,
        cwd: s.cwd,
      })
    }
    return result
  }, [agentStats, parentMap, serverAgents, sessionId, ocTracker])
}
