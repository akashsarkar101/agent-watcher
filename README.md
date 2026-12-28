# AgentWatcher

**See what your AI agents are doing — live.**

Real-time observability dashboard for AI coding agents: **Claude Code, OpenCode, Codex, and Hermes**.
Watch every tool call as it streams in, replay full multi-agent sessions, filter and search the
event stream, and track token usage and cost per session, prompt, and model.

<p align="center">
  <img src="docs/assets/dashboard2.png" alt="AgentWatcher dashboard — expanded event row" width="100%" />
</p>

<p align="center">
  <img src="docs/assets/session-token-usage1.png" alt="Session token usage and cost breakdown" width="100%" />
</p>

![Version](https://img.shields.io/badge/version-0.9.12-blue)
![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)
![Docker](https://img.shields.io/badge/runs%20on-Docker%20%7C%20Node.js-2496ED)

---

## Why AgentWatcher?

When an agent runs autonomously — spawning subagents, calling tools, reading files, executing
commands — the terminal shows you a fraction of what's happening. Subagents are invisible, tool
calls blur together, and when something goes wrong three agents deep, you're left reading logs
after the fact.

AgentWatcher captures every event as it happens and streams it to a live dashboard, so you can:

- **Watch agents work in real time** — prompts, LLM steps, tool calls, permissions, compaction,
  retries, and errors, streaming into the timeline as they happen.
- **See the full agent hierarchy** — which subagent each parent spawned, on its own lane.
- **Replay any session** — expand any event to its full payload: command, input, result, tokens.
- **Filter and search everything** — pills for Prompts, Tools, Agents, Errors, Compaction… plus
  full-text search across all events.
- **Know what it costs** — per-session token usage by model, per-prompt breakdowns, tool counts
  and durations, and estimated cost in the session stats view.
- **Never miss a finished agent** — a notification bell when an agent finishes or needs permission.

## Supported agents

| Agent       | How it connects                                 | Stats source              |
| ----------- | ----------------------------------------------- | ------------------------- |
| Claude Code | Plugin hooks (`hooks.json` → hook CLI)          | Transcript JSONL + events |
| OpenCode    | V2 plugin (`.opencode/plugins/agent-watcher`)   | Events only (built-in)    |
| Codex       | Hook CLI with the `codex` agent class           | Transcript JSONL + events |
| Hermes      | Python plugin (`.hermes/plugins/agent-watcher`) | Events only (built-in)    |

All four land in the **same dashboard, same projects, same filters** — the server is
agent-class-agnostic and the client renders each agent's events with its own rules
(see [How it works](#how-it-works)).

## Prerequisites

- [Docker](https://www.docker.com/) — for the container server (`just start`); not needed for the local server (`just start-local`, Node only)
- [Node.js](https://nodejs.org/) — hook scripts and plugins run via `node`; also runs the local server
- [just](https://github.com/casey/just) — task runner for the `just …` commands below
- Bash — hooks use a fast fire-and-forget shell script

## Quick start

### Claude Code (easiest — recommended)

```bash
# Add this repo as a marketplace, then install the plugin
claude plugin marketplace add akashsarkar101/agent-watcher
claude plugin install agent-watcher

# Just run Claude — the plugin auto-starts the server and captures events
claude

# Inside Claude, manage the watcher with /observe
> /observe status    # server health, version, config
> /observe stats     # open this session's stats in the dashboard
> /observe logs      # recent server logs
> /observe debug     # diagnose server issues

# Open the dashboard
open http://localhost:4981
```

### OpenCode

OpenCode ships its own plugin with this repo — copy it into **your** project, point it at
your server, done. You need two folders: the AgentWatcher clone (runs the server) and your
own project (where the plugin goes).

```bash
# 1. Terminal A — start the AgentWatcher server from a clone of this repo
git clone https://github.com/akashsarkar101/agent-watcher.git
cd agent-watcher
just start          # Docker: dashboard + API on http://localhost:4981
# …or without Docker (Node only, runs in the foreground — Ctrl+C stops it):
just start-local    # ignore npm/Vite warnings; wait for "Starting server on http://localhost:4981"

# 2. Terminal B — install the plugin into YOUR project (not the clone above)
cd ~/my-project     # example: adjust to your project folder
mkdir -p .opencode/plugins
cp -R ~/agent-watcher/.opencode/plugins/agent-watcher .opencode/plugins/
#    …or globally: copy it to ~/.config/opencode/plugins/agent-watcher/
```

Then create `opencode.json` in your project root (`~/my-project/opencode.json`) with the
server URL as a plugin option — this is the reliable configuration:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "./.opencode/plugins/agent-watcher",
      "options": { "url": "http://localhost:4981" }
    }
  ]
}
```

```bash
# 3. Run OpenCode in your project — sessions now stream into the dashboard
opencode
#    Send a prompt and run a tool, then open http://localhost:4981,
#    expand your project in the sidebar, and click the session.
```

> **Why not just the env var?** `OPENCODE_AGENT_WATCHER_URL=http://localhost:4981` also
> works, but only if it is set *before* the plugin first loads for that project (e.g. in
> the terminal that starts OpenCode). If you already ran OpenCode in the project without
> it, the already-loaded plugin stays inert until it reloads — use the `opencode.json`
> options above (they reload on save), or restart the OpenCode service with the variable
> set. Sessions from before the plugin was installed/configured never appear.

Stop the server with Ctrl+C (local mode) or `just stop` (Docker). Data persists across
restarts in `~/.agent-watcher/data/` — and Docker and local mode share that same host
data directory, so history survives switching between them.

The plugin is **fire-and-forget**: it subscribes to a curated subset of OpenCode events
(session lifecycle, execution, steps, tools, prompts, compaction, permissions — never token
deltas or stream noise), translates and sanitizes them, and POSTs them in the background.
If the server is down, OpenCode never notices. Without a URL (option or env var), the
plugin is inert.
Full details: [`.opencode/plugins/agent-watcher/README.md`](./.opencode/plugins/agent-watcher/README.md).

### Codex

Codex uses the same hook CLI with its own agent class:

```bash
# 1. Start the server (clone + just start, below)
# 2. Wire the hooks — see .codex/hooks.json in this repo for the hook definitions
# 3. Tell the CLI which agent class to dispatch to:
export AGENT_WATCHER_AGENT_CLASS=codex
export AGENT_WATCHER_NOTIFICATION_ON_EVENTS=Stop   # Codex has no Notification hook
```

Token/cost stats for Codex come from its rollout transcripts in `~/.codex/sessions`.

### Hermes

```bash
# 1. Copy the plugin and enable it (see .hermes/plugins/agent-watcher/README.md)
cp -R .hermes/plugins/agent-watcher ~/.hermes/plugins/
hermes plugins enable agent-watcher

# 2. Configure in ~/.hermes/.env
echo 'HERMES_AGENT_WATCHER_URL=http://localhost:4981' >> ~/.hermes/.env

# 3. Run Hermes as usual — events appear in the dashboard
```

### From source (any agent)

```bash
git clone https://github.com/akashsarkar101/agent-watcher.git
cd agent-watcher

just install   # install all dependencies (server + client)
just start     # start the server via Docker
# — or without Docker (Node only; Ctrl+C stops it):
just start-local
# — or for development with hot reload:
just dev       # client on http://localhost:5174, API on http://localhost:4981
```

Then wire your agent as shown above (plugin install is the simplest path for Claude Code).

**Dashboard URL:** <http://localhost:4981> (production/Docker) · <http://localhost:5174> (dev)

## Using the dashboard

- **Sidebar** — projects and their sessions (plus an _Unassigned_ bucket for sessions whose
  project hasn't been resolved yet), pinned sessions, labels, and a notification bell for
  finished/permission-waiting agents.
- **Timeline** — one lane per agent; dots are events, animated live. Hover for a tooltip,
  click to jump to the event in the stream. Subagents get their own lanes under their parent.
- **Event stream** — every event as a row: icon, label, one-line summary, filter pills.
  Click a row to expand the full payload (tool input/result, tokens, errors).
- **Filters** — primary pills (Prompts, Tools, Agents, Tasks, MCP, Session, Permissions,
  Notifications, Stop, Compact, Config, Errors) and secondary pills (dynamic tool names like
  `Bash`, `Read`, `shell`). The **All** filter controls global visibility exclusions.
  Toggle **Dedup Events** to merge tool-call/result pairs into single rows (recommended) or
  see the raw stream.
- **Search** — across hook names, tool names, summaries, models, and errors.
- **Session details & stats** — click a session's edit (✎) button: working directory, session
  ID, a copy-paste **resume command** (`claude --resume …` / `opencode --session …`), transcript
  path, and a **Stats** tab with duration, tool calls (with min/median/max durations), files
  touched, git commits, permissions, and the token/cost breakdown — totals, by model, and
  per-prompt. Labels can be managed per session too.
- **`/observe` skills (Claude Code)** — `view`, `stats`, `status`, `start`, `stop`, `restart`,
  `logs`, `debug` right from inside your Claude session.

## How it works

### The big picture

```mermaid
flowchart LR
    subgraph Agents["AI agents on your machine"]
        CC["Claude Code<br/>/ Codex"]
        OC["OpenCode"]
        HE["Hermes"]
    end
    subgraph Capture["Capture (fire-and-forget)"]
        HK["hooks.json → hook.sh<br/>→ observe_cli.mjs"]
        PL["OpenCode / Hermes plugins<br/>subscribe + translate"]
    end
    SRV["AgentWatcher server<br/>Hono API + SQLite<br/>port 4981"]
    DB[("SQLite<br/>events · sessions<br/>agents · projects · filters")]
    CLI["React dashboard<br/>EventStore + agent classes<br/>timeline · stream · stats"]
    Agents --> HK --> SRV
    Agents --> PL --> SRV
    SRV --> DB
    SRV ---|"WebSocket live events"| CLI
    CLI ---|"REST initial load"| SRV
```

### What happens when you start a session

1. **The agent emits events.** Claude Code/Codex fire lifecycle hooks (session start, prompt
   submit, pre/post tool use, stop…) with a JSON payload on stdin. OpenCode publishes typed
   events on its event bus (`session.created`, `session.tool.called`, `session.step.ended`, …).
   Hermes fires plugin hooks.

2. **Capture translates to one envelope.** Every path builds the same shape and POSTs it to
   `POST /api/events`:

   ```jsonc
   {
     "agentClass": "claude-code", // or "opencode", "codex", "hermes"
     "sessionId": "…",
     "agentId": "…", // agentId == sessionId for the main agent
     "hookName": "PreToolUse", // or "session.tool.called" for OpenCode
     "cwd": "/path/to/project",
     "timestamp": 1798419235789,
     "payload": {/* the raw event, sanitized */},
     "_meta": { "session": { "slug": "…", "startCwd": "…" } },
     "flags": { "resolveProject": true },
   }
   ```
   - Claude/Codex: `.claude/settings.json` hook config → `hooks/scripts/hook.sh` →
     `observe_cli.mjs`, which dispatches to `hooks/scripts/lib/agents/<class>.mjs` to build
     the envelope (including agent-specific flags like notification triggers).
   - OpenCode: the plugin subscribes only to a curated event list, injects enrichment it
     observed earlier (tool **names** from `session.tool.input.started`, step **model/agent**
     from `session.step.started`), truncates oversized payloads, and POSTs from a bounded
     background queue — the agent loop never waits on the network.
   - The Claude Code plugin path additionally auto-starts the server: an MCP server keeps a
     Docker container running and heartbeats it (`/observe start|stop|restart` manage it).

3. **The server stores, dedups, and routes — without knowing anything about agents.**
   On each POST it:
   - validates the envelope;
   - dedups by a signature hash (same content within a 5-second bucket is one event);
   - upserts the session (slug, `startCwd`, metadata — first write wins) and **resolves the
     project**: an explicit `_meta.project.slug` wins, otherwise — only when the envelope
     asks (`flags.resolveProject`) — it matches a sibling project by working directory,
     otherwise the session stays _Unassigned_ until you move it;
   - upserts the agent (its class is locked at first write);
   - inserts the event into SQLite, then applies flags in order — clear notification →
     start notification → stop session;
   - broadcasts the event over WebSocket to clients viewing that session.

4. **The client turns raw events into a story.** On load it fetches history over REST
   (opting into `cwd`/`_meta` fields), then appends live WebSocket events — no refetching.
   The `EventStore` looks up each agent's **agent class** and runs that class's
   `processEvent`, which derives everything you see per event: icon, label, status
   (running/completed/failed), one-line summary, search text, filter pills, turn grouping,
   and dedup rules (e.g. a tool's result folds into its call row; OpenCode's
   `session.step.ended` token totals fold into `session.step.started`).
   Agent status (`active`/`stopped`) is likewise derived from the stream — e.g. Claude
   Code's `Stop`/`SessionEnd`, OpenCode's execution-finished/idle, Hermes' session end.

5. **Stats have two sources.** Claude Code and Codex keep JSONL transcripts on disk; their
   token tool/commit numbers are parsed from there and merged with event-derived stats.
   OpenCode and Hermes carry usage **in their events** (per-step token deltas + cost), so a
   per-class stats provider computes everything from events alone — same UI, no transcript.

This split is deliberate — the **three-layer contract**:

| Layer   | Owns                                        | Never does                          |
| ------- | ------------------------------------------- | ----------------------------------- |
| Capture | Translating agent events into envelopes     | Knowing about the dashboard         |
| Server  | Storage, dedup, project resolution, routing | Interpreting payloads or hook names |
| Client  | Icons, statuses, grouping, summaries, stats | Storing anything of its own         |

It's why OpenCode support needed **zero server changes**: a new capture plugin plus a new
client agent class was the entire integration.

### Components

| Piece              | Where                                                          | What it does                                                                                                                                                                                                                                          |
| ------------------ | -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hook CLI           | `hooks/scripts/` (`hook.sh`, `observe_cli.mjs`, `lib/agents/`) | Reads hook JSON from stdin, builds the envelope per agent class, POSTs it. Also the `observe` CLI (`start/stop/restart/logs/health/db-reset`).                                                                                                        |
| MCP autostart      | `hooks/scripts/mcp_server.mjs`                                 | Keeps the Docker server alive while Claude Code runs the plugin.                                                                                                                                                                                      |
| OpenCode plugin    | `.opencode/plugins/agent-watcher/`                             | Subscribes to curated OpenCode events, enriches + sanitizes, fire-and-forget POSTs.                                                                                                                                                                   |
| Hermes plugin      | `.hermes/plugins/agent-watcher/`                               | Same idea for Hermes hooks, on a daemon worker thread.                                                                                                                                                                                                |
| Server             | `app/server/src/`                                              | Hono HTTP + WebSocket API. Routes: events, sessions, projects, agents, filters, models/pricing, transcript-stats, admin. Services: project resolver, background-tick collapse. Storage: SQLite adapter (events, sessions, agents, projects, filters). |
| Client             | `app/client/src/`                                              | React 19 + shadcn dashboard. `agents/` holds one class per agent (`claude-code`, `codex`, `hermes`, `opencode`, `default` fallback); `components/` the timeline, event stream, sidebar, and settings/stats modal; `lib/filters` the filter engine.    |
| Transcript parsers | `app/server/src/transcript-parser/`                            | Claude Code JSONL + Codex rollout parsing for token/tool stats; models.dev pricing cache.                                                                                                                                                             |

Dev vs production: in **dev** (`just dev`) client and server are separate processes
(client :5174, API :4981, hot reload). In **production/Docker** the client bundle is built
into the server image and both are served from one process on :4981.

## Configuration

The most-used variables (full list in [`docs/ENVIRONMENT.md`](./docs/ENVIRONMENT.md), source of
truth in `hooks/scripts/lib/config.mjs` and `app/server/src/config.ts`):

| Variable                               | Default            | Purpose                                                                    |
| -------------------------------------- | ------------------ | -------------------------------------------------------------------------- |
| `AGENT_WATCHER_SERVER_PORT`            | `4981`             | Server port (dev client: `AGENT_WATCHER_DEV_CLIENT_PORT`, default `5174`). |
| `AGENT_WATCHER_LOCAL_DATA_ROOT`        | `~/.agent-watcher` | Where the SQLite DB and logs live.                                         |
| `AGENT_WATCHER_PROJECT_SLUG`           | _(auto)_           | Project slug reported by the hook CLI.                                     |
| `AGENT_WATCHER_AGENT_CLASS`            | `claude-code`      | Which agent class the hook CLI dispatches to (`codex`, …).                 |
| `AGENT_WATCHER_NOTIFICATION_ON_EVENTS` | `Notification`     | Hook events that ring the bell; `""` disables.                             |
| `AGENT_WATCHER_RUNTIME`                | `docker`           | `docker` \| `local` \| `dev` server runtime.                               |
| `OPENCODE_AGENT_WATCHER_URL`           | _(unset = inert)_  | OpenCode plugin: AgentWatcher base URL.                                    |
| `HERMES_AGENT_WATCHER_URL`             | _(unset = inert)_  | Hermes plugin: AgentWatcher base URL.                                      |

## Data location & privacy

- DB and logs live under `~/.agent-watcher/` (`data/observe.db`, `logs/`) — or under
  `$CLAUDE_PLUGIN_DATA` (`~/.claude/plugins/data/agent-watcher-agent-watcher/`) when installed
  as a Claude plugin. Override with `AGENT_WATCHER_LOCAL_DATA_ROOT`.
- Everything runs **on your machine**: the server binds `127.0.0.1` by default, events never
  leave it, and the only outbound call is fetching model pricing from models.dev
  (cached 24h; disable with `AGENT_WATCHER_TRANSCRIPT_STATS=0`).

## Development

```bash
just install   # install dependencies (server + client)
just dev       # hot-reload dev: client :5174 + API :4981
just test      # all tests (root scripts + server + client)
just check     # tests + formatting + client build — run before every commit
just fmt       # format source files
just build     # build the Docker image locally
just health    # check server health
just db-reset  # delete the database (stops/restarts server)
just --list    # every available command
```

Project layout:

```text
app/server/                 # Hono server: routes, services, SQLite, WebSocket
app/client/                 # React 19 dashboard (agent classes, timeline, stats)
hooks/                      # Claude Code plugin hooks + observe CLI + MCP autostart
.opencode/plugins/agent-watcher/   # OpenCode V2 plugin
.hermes/plugins/agent-watcher/     # Hermes plugin
skills/                     # /observe skills for Claude Code
.claude-plugin/             # Plugin + marketplace manifests
scripts/                    # Release tooling
test/                       # Root-level tests (hook scripts, OpenCode plugin)
docs/                       # Environment reference, plans/specs, screenshots
justfile                    # All dev tasks (source of truth — prefer over npm)
```

TypeScript throughout, kebab-case file names, Conventional Commits. Worktrees need their own
`.env` with unique ports — see [`docs/DEVELOPMENT.md`](./docs/DEVELOPMENT.md).

## Troubleshooting

| Problem                          | Fix                                                                                                                                                                   |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Server not running               | `/observe start` in Claude, or `just start` from a clone                                                                                                              |
| Docker not running               | Start Docker Desktop/daemon, then start the server again — or skip Docker entirely with `just start-local` (Node only)                                                |
| Port conflict on 4981            | Set `AGENT_WATCHER_SERVER_PORT=<port>` in `.env`                                                                                                                      |
| Plugin not capturing events      | `/observe debug` in Claude — checks server health, Docker logs, MCP/CLI logs                                                                                          |
| OpenCode/Hermes sessions missing | Plugin is inert without a URL — for OpenCode check the `plugins` options in `opencode.json` (preferred) or `OPENCODE_AGENT_WATCHER_URL` set *before* first load, plus that the server is running; for Hermes check `HERMES_AGENT_WATCHER_URL` |
| No token stats for a session     | Claude/Codex stats need their transcript dirs readable (see `AGENT_WATCHER_TRANSCRIPT_*` in `docs/ENVIRONMENT.md`); OpenCode/Hermes compute from events automatically |
| WebSocket "Disconnected"         | The client auto-reconnects every 3s; events during the gap are refetched on reconnect                                                                                 |
| Database issues                  | `just db-reset` deletes and recreates the DB on next start                                                                                                            |

## Acknowledgements

AgentWatcher started life as **Agents Observe** by [simple10](https://github.com/simple10/agents-observe),
then grew OpenCode support and a full rename. Grateful for the original work — see that repo to
pull upstream fixes (`git pull upstream main` works here too, `upstream` is pre-configured if
you cloned this working copy).

Related projects that inspired or complement AgentWatcher:

- [Agent Super Spy](https://github.com/simple10/agent-super-spy) — full observability stack for agents, local or remote
- [Multi-Agent Observability System](https://github.com/disler/claude-code-hooks-multi-agent-observability) — inspired the original project
- [Claude DevTools](https://github.com/matt1398/claude-devtools) — visualization for Claude session files

## License

MIT — see [LICENSE](./LICENSE).

## Reference

- [Claude Code Hooks](https://code.claude.com/docs/en/hooks.md) — official hook list
- [`docs/ENVIRONMENT.md`](./docs/ENVIRONMENT.md) — every environment variable
- [`docs/DEVELOPMENT.md`](./docs/DEVELOPMENT.md) — architecture notes, worktrees, testing
