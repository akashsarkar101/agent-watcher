import { useEffect, useMemo, useRef, useState } from 'react'
import { useQueries, useQuery } from '@tanstack/react-query'
import { api } from '@/lib/api-client'
import { useUIStore } from '@/stores/ui-store'
import { useFilterStore } from '@/stores/filter-store'
import { EventStore } from '@/agents/event-store'
import { TIME_RANGES } from '@/config/time-ranges'
import type { Agent, ParsedEvent, RecentSession, Session } from '@/types'
import type { EnrichedEvent } from '@/agents/types'

/** Last-hook values that mean a child (subagent) session is done for now. */
export const CHILD_DONE_HOOKS = new Set([
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
  'session.idle',
  'session.deleted',
  'session.archived',
  'SessionEnd',
])

type SessionRow = Session | RecentSession

/**
 * Child *sessions* of the selected session (OpenCode subagents run as
 * sessions with metadata.parentID), synthesized as Agents parented to the
 * session root. The client only subscribes to the selected session over
 * WS, so this polls the session list every 5s while a session is viewed.
 */
export function useChildSessionAgents(sessionId: string | null, projectId: number | null) {
  const { data: siblingSessions } = useQuery({
    queryKey: ['session-children', projectId ?? 'recent'],
    queryFn: () => (projectId ? api.getSessions(projectId) : api.getRecentSessions(200)),
    enabled: !!sessionId,
    refetchInterval: 5000,
  })

  const childAgents = useMemo<Agent[]>(() => {
    if (!sessionId || !siblingSessions) return []
    const result: Agent[] = []
    for (const s of siblingSessions as SessionRow[]) {
      const meta = (s.metadata ?? {}) as Record<string, unknown>
      if (s.id === sessionId || meta.parentID !== sessionId) continue
      const agentName = typeof meta.agent === 'string' ? meta.agent : null
      const title = typeof meta.title === 'string' ? meta.title : null
      result.push({
        id: s.id,
        sessionId,
        parentAgentId: sessionId,
        name: s.slug ?? agentName,
        description: title,
        agentType: agentName,
        agentClass: s.agentClasses?.[0] ?? null,
        // Subagent sessions are one-shot: a per-turn end hook as the last
        // event means it finished (grey dot); anything else is still
        // working. stoppedAt (deleted/archived) is terminal.
        status:
          s.stoppedAt || (s.lastHookName && CHILD_DONE_HOOKS.has(s.lastHookName))
            ? 'stopped'
            : 'active',
        eventCount: s.eventCount ?? 0,
        firstEventAt: s.startedAt ?? null,
        lastEventAt: s.lastActivity ?? s.startedAt ?? null,
        cwd: s.startCwd ?? null,
      })
    }
    return result
  }, [sessionId, siblingSessions])

  const childSessionById = useMemo(
    () => new Map((siblingSessions ?? []).map((s) => [s.id, s])),
    [siblingSessions],
  )

  return { childAgents, childSessionById, siblingSessions }
}

const CHILD_EVENTS_WINDOW_MS = TIME_RANGES['24h'].ms
// Keep polling a just-finished child briefly so its final events (e.g.
// execution.succeeded) are captured after the sessions list flips it done.
const CHILD_POLL_GRACE_MS = 60_000
const CHILD_EVENTS_FIELDS = ['sessionId', 'cwd', 'createdAt', '_meta']

/**
 * Accumulated raw events per child session, fetched incrementally with a
 * `since` cursor (per child) so polling stays cheap. Polling stops once a
 * child is finished and past the grace window — its history is static.
 */
export function useChildSessionEvents(sessionId: string | null, childAgents: Agent[]) {
  const [accum, setAccum] = useState<{
    sessionId: string | null
    byChild: Record<string, ParsedEvent[]>
  }>({
    sessionId: null,
    byChild: {},
  })
  const cursorRef = useRef<Record<string, number>>({})
  const seenRef = useRef<Record<string, Set<number>>>({})

  // Session switch: drop accumulated child events + cursors.
  useEffect(() => {
    cursorRef.current = {}
    seenRef.current = {}
    setAccum({ sessionId, byChild: {} })
  }, [sessionId])

  // Each query appends its own batch (deduped by event id) and advances
  // its cursor, so child reordering in the sessions list can't misalign.
  useQueries({
    queries: childAgents.map((a) => {
      const active =
        a.status === 'active' || Date.now() - (a.lastEventAt ?? 0) < CHILD_POLL_GRACE_MS
      const childId = a.id
      const forSession = sessionId
      return {
        queryKey: ['child-events', childId],
        queryFn: async (): Promise<ParsedEvent[]> => {
          const since = cursorRef.current[childId] ?? Date.now() - CHILD_EVENTS_WINDOW_MS
          const evs = await api.getEvents(childId, { since, fields: CHILD_EVENTS_FIELDS })
          if (evs.length > 0) {
            cursorRef.current[childId] = Math.max(...evs.map((e) => e.timestamp)) - 1
            const seen = (seenRef.current[childId] ??= new Set<number>())
            const fresh = evs.filter((e) => !seen.has(e.id))
            if (fresh.length > 0) {
              for (const e of fresh) seen.add(e.id)
              setAccum((prev) => {
                if (prev.sessionId !== forSession) return prev
                return {
                  sessionId: forSession,
                  byChild: {
                    ...prev.byChild,
                    [childId]: [...(prev.byChild[childId] ?? []), ...fresh],
                  },
                }
              })
            }
          }
          return evs
        },
        refetchInterval: active ? 5000 : false,
        staleTime: 0,
      }
    }),
  })

  return accum.sessionId === sessionId ? accum.byChild : {}
}

/**
 * Child-session agents + their enriched events, ready to render as extra
 * lanes in the parent timeline. Each child gets its own EventStore so its
 * (append-only) event stream processes incrementally.
 */
export function useChildSessionTimeline(sessionId: string | null, projectId: number | null) {
  const { childAgents, childSessionById } = useChildSessionAgents(sessionId, projectId)
  const rawByChild = useChildSessionEvents(sessionId, childAgents)
  const dedupEnabled = useUIStore((s) => s.dedupEnabled)

  const storesRef = useRef<{ sessionId: string | null; stores: Map<string, EventStore> }>({
    sessionId: null,
    stores: new Map(),
  })
  if (storesRef.current.sessionId !== sessionId) {
    storesRef.current = { sessionId, stores: new Map() }
  }

  const childEvents = useMemo<EnrichedEvent[]>(() => {
    const stores = storesRef.current.stores
    const compiled = useFilterStore.getState().compiled
    const out: EnrichedEvent[] = []
    for (const agent of childAgents) {
      let store = stores.get(agent.id)
      if (!store) {
        store = new EventStore()
        stores.set(agent.id, store)
      }
      store.setAgents(childAgents)
      const raw = rawByChild[agent.id] ?? []
      if (raw.length > 0) out.push(...store.process(raw, dedupEnabled, compiled))
    }
    return out
  }, [childAgents, rawByChild, dedupEnabled])

  return { childAgents, childSessionById, childEvents }
}
