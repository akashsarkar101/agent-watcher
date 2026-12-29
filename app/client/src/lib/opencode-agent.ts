// OpenCode within-session agent attribution.
//
// The OpenCode plugin stamps every event with agentId = sessionId, but a
// session can run several agents (primary-agent switching via Tab, e.g.
// build -> plan, plus invoked subagents that share the session). The
// executing agent travels in step payloads as `agent`. These helpers split
// one raw agentId into per-agent buckets: the session's default agent keeps
// the raw id (it is the session's Main agent), others get
// `${rawAgentId}::${agentName}` pseudo ids parented to it.

export const OPENCODE_TURN_END_HOOKS = new Set([
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
  'session.idle',
  'session.deleted',
  'session.archived',
])

const TERMINAL_HOOKS = new Set(['session.deleted', 'session.archived'])

/** Agent name carried by a payload, when present. */
export function opencodePayloadAgent(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null
  const agent = (payload as Record<string, unknown>).agent
  return typeof agent === 'string' && agent ? agent : null
}

/** Effective agent id for an event attributed to `agentName`. */
export function opencodePseudoAgentId(
  rawAgentId: string,
  agentName: string | null,
  defaultName: string | null,
): string {
  if (!agentName || !defaultName || agentName === defaultName) return rawAgentId
  return `${rawAgentId}::${agentName}`
}

export interface AttributedAgent {
  effectiveId: string
  /** Attributed agent name (null when nothing is known yet). */
  agentName: string | null
  rawAgentId: string
  isDefault: boolean
  /** True when this raw agentId has OpenCode session events. */
  isOpencode: boolean
}

interface RawState {
  defaultName: string | null
  currentName: string | null
  lastStepAgent: string | null
  lastStepSeq: number
  turnEndSeq: number
  terminalSeq: number
  lastSeq: number
  seq: number
}

/**
 * Sequential tracker used in a single pass over a session's events (in
 * order). Feed every event through `attribute`; query `activeAgentName`
 * afterwards for each raw agentId to learn which agent is executing now.
 */
export class OpenCodeAgentTracker {
  private byRaw = new Map<string, RawState>()

  attribute(
    rawAgentId: string,
    hookName: string,
    payload: Record<string, unknown> | null | undefined,
  ): AttributedAgent {
    if (!hookName.startsWith('session.')) {
      return { effectiveId: rawAgentId, agentName: null, rawAgentId, isDefault: true, isOpencode: false }
    }
    let s = this.byRaw.get(rawAgentId)
    if (!s) {
      s = {
        defaultName: null,
        currentName: null,
        lastStepAgent: null,
        lastStepSeq: -1,
        turnEndSeq: -1,
        terminalSeq: -1,
        lastSeq: -1,
        seq: 0,
      }
      this.byRaw.set(rawAgentId, s)
    }
    s.seq++
    s.lastSeq = s.seq

    const pa = opencodePayloadAgent(payload)
    const isStep = hookName === 'session.step.started' || hookName === 'session.step.ended'
    if (hookName === 'session.created' && pa && !s.defaultName) s.defaultName = pa
    if (isStep && pa) {
      if (!s.defaultName) s.defaultName = pa
      s.currentName = pa
      if (hookName === 'session.step.started') {
        s.lastStepAgent = pa
        s.lastStepSeq = s.seq
      }
    }
    if (OPENCODE_TURN_END_HOOKS.has(hookName)) s.turnEndSeq = s.seq
    if (TERMINAL_HOOKS.has(hookName)) s.terminalSeq = s.seq

    const name = isStep && pa ? pa : (s.currentName ?? s.defaultName)
    const isDefault = !name || name === s.defaultName
    return {
      effectiveId: isDefault ? rawAgentId : `${rawAgentId}::${name}`,
      agentName: name,
      rawAgentId,
      isDefault,
      isOpencode: true,
    }
  }

  /** Whether any OpenCode session events were seen for this agentId. */
  sawOpencode(rawAgentId: string): boolean {
    return this.byRaw.has(rawAgentId)
  }

  defaultName(rawAgentId: string): string | null {
    return this.byRaw.get(rawAgentId)?.defaultName ?? null
  }

  /** True when the raw agentId's last event is deleted/archived. */
  isTerminal(rawAgentId: string): boolean {
    const s = this.byRaw.get(rawAgentId)
    return !!s && s.terminalSeq >= 0 && s.terminalSeq === s.lastSeq
  }

  /**
   * Name of the agent executing now: the last step's agent while a turn is
   * in flight; the session default between turns (session live, waiting);
   * null when terminal.
   */
  activeAgentName(rawAgentId: string): string | null {
    const s = this.byRaw.get(rawAgentId)
    if (!s || this.isTerminal(rawAgentId)) return null
    if (s.turnEndSeq > s.lastStepSeq) return s.defaultName
    return s.lastStepAgent ?? s.defaultName
  }
}
