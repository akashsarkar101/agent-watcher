// agent-watcher — OpenCode V2 plugin.
//
// Fire-and-forget observability for OpenCode. Subscribes to a curated
// subset of the OpenCode event stream, translates each event into an
// agent-watcher envelope (see ./translate.ts), and POSTs it to
// `${OPENCODE_AGENT_WATCHER_URL}/api/events` from a background drain
// loop — the subscription loop never awaits the network.
//
// Inert when no URL is configured via plugin options or env
// (OPENCODE_AGENT_WATCHER_URL); setup returns before subscribing.

import { Plugin } from '@opencode/plugin'
import {
  BoundedQueue,
  CURATED_EVENT_TYPES,
  OpenCodeTranslator,
  resolveConfig,
  type Envelope,
} from './translate'

export default Plugin.define({
  id: 'agent-watcher',
  async setup(ctx) {
    const config = resolveConfig(ctx.options as Record<string, unknown> | undefined, process.env)
    if (config.inert) {
      if (config.debug) {
        console.info('[agent-watcher] OPENCODE_AGENT_WATCHER_URL not set — plugin inert')
      }
      return () => {}
    }

    const log = (...args: unknown[]) => {
      if (config.debug) console.info('[agent-watcher]', ...args)
    }

    const queue = new BoundedQueue<Envelope>(config.queueSize)
    const translator = new OpenCodeTranslator()
    const controller = new AbortController()
    let wake: (() => void) | null = null

    const post = async (envelope: Envelope): Promise<void> => {
      const timeout = new AbortController()
      const timer = setTimeout(() => timeout.abort(), config.timeoutMs)
      try {
        const res = await fetch(config.endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(envelope),
          signal: timeout.signal,
        })
        // Drain a bounded chunk so the connection can close cleanly.
        await res.body?.cancel().catch(() => {})
      } catch (err) {
        log('POST failed:', err instanceof Error ? err.message : err)
      } finally {
        clearTimeout(timer)
      }
    }

    // Background drain: POSTs sequentially so a hung backend only stalls
    // the queue (which drops past capacity), never the agent loop.
    const drain = (async () => {
      while (!controller.signal.aborted) {
        const envelope = queue.shift()
        if (envelope) {
          await post(envelope)
          continue
        }
        await new Promise<void>((resolve) => {
          wake = resolve
          const onAbort = () => resolve()
          controller.signal.addEventListener('abort', onAbort, { once: true })
          // Re-check after arming in case an item landed meanwhile.
          if (queue.size > 0) resolve()
        })
      }
    })()
    drain.catch(() => {})

    const translatorCtx = {
      directory: ctx.location?.directory,
      project: ctx.location?.project,
      config,
    }

    const subscribeLoop = (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          signal: controller.signal,
          types: [...CURATED_EVENT_TYPES],
        })) {
          try {
            const envelope = translator.translate(event, translatorCtx)
            if (envelope && queue.push(envelope)) wake?.()
          } catch (err) {
            log('translate failed:', err instanceof Error ? err.message : err)
          }
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          log('event subscription ended:', err instanceof Error ? err.message : err)
        }
      }
    })()
    subscribeLoop.catch(() => {})

    log(`subscribed -> ${config.endpoint} (queue=${config.queueSize})`)

    return () => {
      controller.abort()
      wake?.()
    }
  },
})
