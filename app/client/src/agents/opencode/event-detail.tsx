import type { EnrichedEvent, FrameworkDataApi } from '../types'

function TextBlock({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-[10px] uppercase tracking-wider text-muted-foreground/60 mb-0.5">
        {label}
      </div>
      <div className="whitespace-pre-wrap break-words rounded bg-muted/50 p-2 text-xs leading-relaxed max-h-40 overflow-y-auto">
        {value}
      </div>
    </div>
  )
}

function Tokens({ tokens }: { tokens: Record<string, unknown> }) {
  const cache =
    typeof tokens.cache === 'object' && tokens.cache !== null
      ? (tokens.cache as Record<string, unknown>)
      : null
  const cells: Array<[string, unknown]> = [
    ['input', tokens.input],
    ['output', tokens.output],
    ['reasoning', tokens.reasoning],
    ['cache read', cache?.read],
    ['cache write', cache?.write],
  ]
  const shown = cells.filter(([, v]) => typeof v === 'number')
  if (shown.length === 0) return null
  return (
    <div>
      <div className="text-[10px] uppercase tracking-wider text-muted-foreground/60 mb-1">
        Tokens
      </div>
      <div className="grid grid-cols-5 gap-2">
        {shown.map(([k, v]) => (
          <div key={k} className="rounded bg-muted/30 px-2 py-1">
            <div className="text-[10px] text-muted-foreground/70">{k}</div>
            <div className="text-xs font-mono">{(v as number).toLocaleString()}</div>
          </div>
        ))}
      </div>
    </div>
  )
}

function errorText(error: unknown): string | null {
  if (typeof error === 'string' && error.trim()) return error
  if (typeof error === 'object' && error !== null) {
    const e = error as Record<string, unknown>
    if (typeof e.message === 'string' && e.message.trim()) return e.message
  }
  return null
}

/**
 * OpenCode detail view: surface the human-meaningful fields (prompt text,
 * tool input/result, token usage, errors) above the full raw payload.
 */
export function OpenCodeEventDetail({
  event,
}: {
  event: EnrichedEvent
  dataApi: FrameworkDataApi
}) {
  const p = event.payload as Record<string, any>
  const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null)

  const promptText =
    text(p.prompt) ?? text(p.text) ?? text((p.item as Record<string, any>)?.payload?.text)
  const err = errorText(p.error)
  const tokens = p.tokens && typeof p.tokens === 'object' ? p.tokens : null

  let resultText: string | null = null
  if (Array.isArray(p.content)) {
    const parts = p.content
      .map((c: any) => (c?.type === 'text' && typeof c.text === 'string' ? c.text : ''))
      .filter(Boolean)
    if (parts.length > 0) resultText = parts.join('\n')
  }

  return (
    <div className="space-y-2.5">
      {promptText && <TextBlock label="Prompt" value={promptText} />}
      {err && <TextBlock label="Error" value={err} />}
      {(p.name || p.tool_name) && (
        <TextBlock
          label="Tool"
          value={`${p.name ?? p.tool_name}${p.input ? `\n${JSON.stringify(p.input, null, 2)}` : ''}`}
        />
      )}
      {!p.name && !p.tool_name && p.input && (
        <TextBlock label="Input" value={JSON.stringify(p.input, null, 2)} />
      )}
      {resultText && <TextBlock label="Result" value={resultText} />}
      {tokens && <Tokens tokens={tokens} />}
      <div>
        <div className="text-[10px] uppercase tracking-wider text-muted-foreground/60 mb-0.5">
          Raw payload
        </div>
        <pre className="overflow-x-auto rounded bg-muted/50 p-2 font-mono text-[10px] leading-relaxed max-h-60 overflow-y-auto">
          {JSON.stringify(event.payload, null, 2)}
        </pre>
      </div>
    </div>
  )
}
