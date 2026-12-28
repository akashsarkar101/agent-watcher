// Canonical cwd for a session row.
//
// Claude Code sessions carry cwd in `metadata.cwd`; OpenCode sessions
// (event-native, no transcript) carry it in the server's `start_cwd`
// column, surfaced as `startCwd`. Prefer the metadata value when
// present (back-compat), else fall back to `startCwd`.
export function sessionCwdOf(
  session:
    { metadata?: Record<string, unknown> | null; startCwd?: string | null } | null | undefined,
): string | null {
  if (!session) return null
  const fromMetadata = session.metadata?.cwd
  if (typeof fromMetadata === 'string' && fromMetadata) return fromMetadata
  return session.startCwd ?? null
}
