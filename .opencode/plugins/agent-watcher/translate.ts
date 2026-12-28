// Pure translation helpers for the agent-watcher OpenCode plugin.
//
// Split from index.ts (which imports `@opencode/plugin`, only available
// inside the OpenCode runtime) so this logic can be unit-tested under
// vitest without the OpenCode dependency.
//
// OpenCode V2 event shape:
//   { id, created, type, durable?: { aggregateID, seq, version },
//     location?: { directory }, metadata?, data }
// where `created` is epoch milliseconds and `data` carries the payload
// (usually including `sessionID`).

export interface OpenCodeEventLike {
  id?: string
  created?: number
  type?: string
  durable?: { aggregateID?: string; seq?: number; version?: number }
  location?: { directory?: string }
  metadata?: Record<string, unknown>
  data?: Record<string, unknown>
}

export interface PluginConfig {
  /** Full POST endpoint, e.g. http://localhost:4981/api/events */
  endpoint: string
  projectSlug: string
  timeoutMs: number
  queueSize: number
  maxChars: number
  debug: boolean
}

export interface TranslatorContext {
  /** ctx.location.directory — instance-wide plugin location. */
  directory?: string
  project?: { id?: string; directory?: string; canonical?: boolean }
  config: PluginConfig
}

export interface Envelope {
  agentClass: 'opencode'
  sessionId: string
  agentId: string
  hookName: string
  cwd: string | null
  timestamp: number
  payload: Record<string, unknown>
  _meta?: Record<string, unknown>
  flags?: Record<string, boolean>
}

type Obj = Record<string, unknown>

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function truncateString(s: string, cap: number): string {
  return s.length <= cap ? s : `${s.slice(0, cap)}... [truncated ${s.length - cap} chars]`
}

/** Cap recursion depth, string length, and collection size — mirrors the
 *  Hermes plugin's sanitizer so huge tool outputs / compaction text can't
 *  bloat the events table. */
export function sanitize(value: unknown, maxChars: number, depth = 0): unknown {
  if (depth > 6) return '<max-depth>'
  if (value === null) return null
  if (typeof value === 'string') return truncateString(value, maxChars)
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'boolean') return value
  if (typeof value === 'bigint') return value.toString()
  if (Array.isArray(value)) {
    const out: unknown[] = value.slice(0, 200).map((v) => sanitize(v, maxChars, depth + 1))
    if (value.length > 200) out.push(`... ${value.length - 200} more items`)
    return out
  }
  if (isObj(value)) {
    const out: Obj = {}
    const keys = Object.keys(value)
    for (const k of keys.slice(0, 200)) {
      const v = sanitize(value[k], maxChars, depth + 1)
      if (v !== undefined) out[k] = v
    }
    if (keys.length > 200) out['_truncated'] = `... ${keys.length - 200} more keys`
    return out
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Config resolution — ctx.options wins, env vars are the fallback.
// ---------------------------------------------------------------------------

function optString(options: Obj, env: Obj, optKey: string, envKey: string): string {
  const fromOpt = options[optKey]
  if (typeof fromOpt === 'string' && fromOpt.trim()) return fromOpt.trim()
  const fromEnv = env[envKey]
  return typeof fromEnv === 'string' ? fromEnv.trim() : ''
}

function optInt(
  options: Obj,
  env: Obj,
  optKey: string,
  envKey: string,
  fallback: number,
  min: number,
): number {
  const raw = options[optKey] ?? env[envKey]
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? parseInt(raw, 10) : NaN
  return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback
}

function optBool(options: Obj, env: Obj, optKey: string, envKey: string): boolean {
  const raw = options[optKey] ?? env[envKey]
  if (typeof raw === 'boolean') return raw
  if (typeof raw === 'string') return ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase())
  return false
}

export interface ResolvedConfig extends PluginConfig {
  /** True when no server URL was configured — plugin stays inert. */
  inert: boolean
}

export function resolveConfig(
  options: Record<string, unknown> | undefined,
  env: Record<string, unknown>,
): ResolvedConfig {
  const opts = options ?? {}
  const rawUrl =
    optString(opts, env, 'url', 'OPENCODE_AGENT_WATCHER_URL') ||
    optString(opts, env, 'agentsObserveUrl', 'OPENCODE_AGENT_WATCHER_URL')
  let endpoint = ''
  if (rawUrl) {
    const base = rawUrl.replace(/\/+$/, '')
    endpoint = base.endsWith('/api/events') ? base : `${base}/api/events`
  }
  return {
    endpoint,
    inert: !endpoint,
    projectSlug: optString(opts, env, 'projectSlug', 'OPENCODE_AGENT_WATCHER_PROJECT_SLUG'),
    timeoutMs: optInt(opts, env, 'timeoutMs', 'OPENCODE_AGENT_WATCHER_TIMEOUT_MS', 2000, 50),
    queueSize: optInt(opts, env, 'queueSize', 'OPENCODE_AGENT_WATCHER_QUEUE_SIZE', 1000, 16),
    maxChars: optInt(opts, env, 'maxChars', 'OPENCODE_AGENT_WATCHER_MAX_CHARS', 12000, 256),
    debug: optBool(opts, env, 'debug', 'OPENCODE_AGENT_WATCHER_DEBUG'),
  }
}

// ---------------------------------------------------------------------------
// Event curation
// ---------------------------------------------------------------------------

/** Internal-only types: tracked for enrichment, never emitted. */
export const INTERNAL_EVENT_TYPES: ReadonlySet<string> = new Set(['session.tool.input.started'])

/** Types worth shipping to agent-watcher. Everything else (deltas,
 *  progress, shell/job noise, `*.updated` config/registry churn,
 *  cumulative usage) is dropped before it can flood the server. */
export const CURATED_EVENT_TYPES: readonly string[] = [
  'session.created',
  'session.renamed',
  'session.deleted',
  'session.archived',
  'session.idle',
  'session.execution.started',
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
  'session.step.started',
  'session.step.ended',
  'session.tool.input.started',
  'session.tool.called',
  'session.tool.success',
  'session.tool.failed',
  'session.inbox.enqueued',
  'session.compaction.started',
  'session.compaction.ended',
  'session.compaction.failed',
  'session.retry.scheduled',
  'session.model.selected',
  'permission.asked',
  'permission.replied',
]

const EMITTED_EVENT_TYPES: ReadonlySet<string> = new Set(
  CURATED_EVENT_TYPES.filter((t) => !INTERNAL_EVENT_TYPES.has(t)),
)

const MAX_TRACKED = 5000

function remember<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.set(key, value)
  while (map.size > MAX_TRACKED) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

interface StepInfo {
  model?: unknown
  agent?: unknown
}

export class OpenCodeTranslator {
  private toolNameByCallId = new Map<string, string>()
  private stepByAssistantMessageId = new Map<string, StepInfo>()
  private seenSessions = new Set<string>()

  /** Translate one raw OpenCode event into an agent-watcher envelope,
   *  or null when the event should not be shipped. */
  translate(event: OpenCodeEventLike, ctx: TranslatorContext, nowMs?: number): Envelope | null {
    const type = typeof event.type === 'string' ? event.type : ''
    const data = isObj(event.data) ? event.data : {}

    // Tool-name correlation: input.started carries `name`, called/results
    // don't. Remember it keyed by tool-call id; inject below.
    if (type === 'session.tool.input.started') {
      const callId = data.id
      const name = data.name
      if (typeof callId === 'string' && typeof name === 'string') {
        remember(this.toolNameByCallId, callId, name)
      }
      return null
    }

    if (!EMITTED_EVENT_TYPES.has(type)) return null

    const sessionId =
      (typeof data.sessionID === 'string' ? data.sessionID : undefined) ??
      event.durable?.aggregateID
    if (!sessionId) return null

    // Only real user prompts are worth a row; synthetic / compaction /
    // move inbox items are noise.
    if (type === 'session.inbox.enqueued') {
      const item = isObj(data.item) ? data.item : null
      if (!item || item.type !== 'user') return null
    }

    const { maxChars } = ctx.config
    const payload = (sanitize(data, maxChars) as Obj) ?? {}

    // Step correlation: step.started knows model + agent; step.ended
    // (per-step token/cost deltas) doesn't. Enrich the ended payload so
    // event-native stats can attribute tokens without re-joining.
    if (type === 'session.step.started') {
      const msgId = payload.assistantMessageID
      if (typeof msgId === 'string') {
        remember(this.stepByAssistantMessageId, msgId, {
          model: payload.model,
          agent: payload.agent,
        })
      }
    }
    if (type === 'session.step.ended') {
      const msgId = payload.assistantMessageID
      const step = typeof msgId === 'string' ? this.stepByAssistantMessageId.get(msgId) : undefined
      if (step?.model !== undefined && payload.model === undefined) payload.model = step.model
      if (step?.agent !== undefined && payload.agent === undefined) payload.agent = step.agent
    }
    const model = payload.model
    if (isObj(model) && typeof model.id === 'string') {
      payload.modelId = model.id
      if (typeof model.providerID === 'string') payload.providerId = model.providerID
    } else if (typeof model === 'string') {
      payload.modelId = model
    }

    // Tool enrichment: inject the remembered tool name.
    if (
      type === 'session.tool.called' ||
      type === 'session.tool.success' ||
      type === 'session.tool.failed'
    ) {
      const callId = payload.id
      const name = typeof callId === 'string' ? this.toolNameByCallId.get(callId) : undefined
      if (name && payload.name === undefined) payload.name = name
    }

    // Prompt text, flattened for client prompt-linking convenience.
    if (type === 'session.inbox.enqueued') {
      const item = isObj(payload.item) ? payload.item : null
      const ip = item && isObj(item.payload) ? item.payload : null
      if (ip && typeof ip.text === 'string') {
        payload.prompt = ip.text
        payload.text = ip.text
      }
    }

    const cwd =
      (typeof event.location?.directory === 'string' ? event.location.directory : undefined) ??
      ctx.directory ??
      null
    const timestamp =
      typeof event.created === 'number' && Number.isFinite(event.created)
        ? event.created
        : (nowMs ?? Date.now())

    const envelope: Envelope = {
      agentClass: 'opencode',
      sessionId,
      agentId: sessionId,
      hookName: type,
      cwd,
      timestamp,
      payload,
    }

    const meta: Obj = {}
    if (ctx.config.projectSlug) meta.project = { slug: ctx.config.projectSlug }
    const flags: Obj = {}

    if (type === 'session.created') {
      const sessionMeta: Obj = {}
      for (const k of ['title', 'agent', 'model', 'parentID', 'version', 'projectID']) {
        if (payload[k] !== undefined) sessionMeta[k] = payload[k]
      }
      meta.session = {
        ...(typeof payload.slug === 'string' ? { slug: payload.slug } : {}),
        ...(cwd ? { startCwd: cwd } : {}),
        ...(Object.keys(sessionMeta).length ? { metadata: sessionMeta } : {}),
      }
      if (typeof payload.agent === 'string') {
        meta.agent = { name: payload.agent, type: payload.agent }
      }
      // No explicit slug → let the server sibling-match a project by cwd.
      if (!ctx.config.projectSlug) flags.resolveProject = true
    }

    // First-seen fallback: session.created can fire before this plugin
    // instance subscribed (e.g. the location loads the plugin after the
    // session exists). Attach startCwd + project resolution to the
    // first envelope we ship for a session so project assignment and
    // cwd display still work.
    if (!this.seenSessions.has(sessionId)) {
      this.seenSessions.add(sessionId)
      if (this.seenSessions.size > MAX_TRACKED) {
        const oldest = this.seenSessions.values().next().value
        if (oldest !== undefined) this.seenSessions.delete(oldest)
      }
      if (type !== 'session.created') {
        if (cwd && !isObj(meta.session)) meta.session = { startCwd: cwd }
        if (!ctx.config.projectSlug) flags.resolveProject = true
      }
    }

    if (type === 'session.deleted' || type === 'session.archived') {
      flags.stopsSession = true
    }
    if (type === 'session.inbox.enqueued') flags.clearsNotification = true
    if (type === 'permission.asked') flags.startsNotification = true

    if (Object.keys(meta).length) envelope._meta = meta
    if (Object.keys(flags).length) envelope.flags = flags
    return envelope
  }
}

/** Bounded FIFO used between the subscription loop and the POST worker.
 *  `push` never blocks; when full the incoming item is dropped. */
export class BoundedQueue<T> {
  private items: T[] = []
  dropped = 0

  constructor(private maxSize: number) {}

  push(item: T): boolean {
    if (this.items.length >= this.maxSize) {
      this.dropped++
      return false
    }
    this.items.push(item)
    return true
  }

  shift(): T | undefined {
    return this.items.shift()
  }

  get size(): number {
    return this.items.length
  }
}
