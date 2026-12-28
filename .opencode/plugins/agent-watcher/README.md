# agent-watcher — OpenCode plugin

Fire-and-forget observability for [OpenCode](https://opencode.ai) (V2
plugin API). Subscribes to a curated subset of OpenCode's event stream
and ships each event to an
[agent-watcher](https://github.com/akashsarkar101/agent-watcher) backend so
OpenCode sessions show up in the same dashboard as Claude Code, Codex,
and Hermes.

**Pure observation.** Never mutates events, never blocks the agent. The
subscription loop only translates an event and enqueues it (bounded);
all network I/O happens in a background drain loop with a per-POST
timeout. A missing or hung backend is invisible to OpenCode.

## Install

Copy this directory from your AgentWatcher clone into your project's
plugins folder so `index.ts` is auto-discovered:

```bash
# Run this in YOUR project (not in the AgentWatcher clone).
# Adjust the source path to wherever you cloned agent-watcher:
cd ~/my-project
mkdir -p .opencode/plugins
cp -R ~/agent-watcher/.opencode/plugins/agent-watcher .opencode/plugins/
```

Global install: copy the directory to `~/.config/opencode/plugins/agent-watcher/`
instead (then put the `opencode.json` below in `~/.config/opencode/`, with an
absolute `package` path).

Alternatively — or additionally, to pass options — reference it from your
project's `opencode.json`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    { "package": "./.opencode/plugins/agent-watcher", "options": { "url": "http://localhost:4981" } }
  ]
}
```

## Configure

Via plugin options (preferred, see above) or environment variables:

```bash
OPENCODE_AGENT_WATCHER_URL=http://localhost:4981
```

> Env-var caveat: the variable must be present when the plugin *first loads*
> for a project. If OpenCode already ran in the project without it, the
> already-loaded plugin stays inert — use the `opencode.json` options (they
> reload on save) or restart the OpenCode service with the variable set
> (`opencode service restart`).

| Option (env) | Default | Purpose |
| --- | --- | --- |
| `url` (`OPENCODE_AGENT_WATCHER_URL`) | — | agent-watcher base URL (or full `.../api/events` URL). **Unset = plugin inert.** |
| `projectSlug` (`OPENCODE_AGENT_WATCHER_PROJECT_SLUG`) | — | `_meta.project.slug` on every envelope; creates/assigns that project. |
| `timeoutMs` (`OPENCODE_AGENT_WATCHER_TIMEOUT_MS`) | `2000` | Per-POST timeout in the drain loop. |
| `queueSize` (`OPENCODE_AGENT_WATCHER_QUEUE_SIZE`) | `1000` | Max queued envelopes before new ones are dropped. |
| `maxChars` (`OPENCODE_AGENT_WATCHER_MAX_CHARS`) | `12000` | Per-string truncation cap when sanitizing payloads. |
| `debug` (`OPENCODE_AGENT_WATCHER_DEBUG`) | `false` | Log drops/failures to the console. |

The backend must already be running (`just start` in Docker, `just start-local`
without Docker, or `/observe start` from Claude Code).

## What gets sent

One JSON POST per curated event to `${url}/api/events`:

```json
{
  "agentClass": "opencode",
  "sessionId": "ses_…",
  "agentId": "ses_…",
  "hookName": "session.tool.called",
  "cwd": "/path/to/project",
  "timestamp": 1798419235789,
  "payload": { "sessionID": "ses_…", "id": "call_…", "name": "shell", "input": { "command": "ls" } }
}
```

### Events observed

Session lifecycle (`session.created/renamed/deleted/archived/idle`),
execution (`session.execution.*`), steps (`session.step.started/ended`),
tools (`session.tool.called/success/failed`), user prompts
(`session.inbox.enqueued` with `item.type === "user"`), compaction
(`session.compaction.*`), retries (`session.retry.scheduled`), model
selection (`session.model.selected`), and permissions
(`permission.asked/replied`).

Curation notes:

- Tool names only appear on `session.tool.input.started`, so the plugin
  remembers them by tool-call id and injects `name` into the
  called/success/failed payloads. The `input.*` events themselves are
  never shipped.
- Step model/agent (from `session.step.started`) are injected into
  `session.step.ended`, whose per-step token/cost deltas drive the
  event-native stats view.
- Deltas, text/reasoning streams, tool progress, shell/job noise,
  cumulative usage updates, and `*.updated` config/registry churn are
  skipped entirely — they would flood the server without adding rows
  worth rendering.
- `session.deleted` / `session.archived` carry `flags.stopsSession`;
  user prompts carry `flags.clearsNotification`; `session.created`
  requests server project resolution by cwd unless a project slug is
  configured.

### Sanitization

- Recursion depth capped at 6; deeper structures collapse to `"<max-depth>"`.
- Strings truncated to `maxChars` (default 12 000) with a marker.
- Objects/arrays capped at 200 entries.

## Verify

```bash
opencode   # start a session, send a prompt, run a tool
open http://localhost:4981
```

Enable `debug` to log POST failures. Note the plugin only sees events
while it is loaded — sessions started before install (or before the
backend was reachable) simply have no rows.

## Disable

Remove the plugin directory / config entry, or remove the `url` option /
unset `OPENCODE_AGENT_WATCHER_URL` — the plugin is inert without a URL.

## Why fire-and-forget?

| Backend state | What OpenCode feels |
| --- | --- |
| URL unset | Nothing — no subscription. |
| Connection refused | Drain fails fast; agent loop untouched. |
| Hung TCP | Drain blocks ≤ `timeoutMs` per POST; queue fills, then drops. |
| Slow backend | Queue overflows past `queueSize` → incoming events dropped. |
