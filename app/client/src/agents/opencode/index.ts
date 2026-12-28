// OpenCode agent class registration.
// Maps OpenCode V2 event types onto existing icon-registry keys and renders
// nice per-hook summaries in the event stream + activity timeline.

import { Bot } from 'lucide-react'
import { AgentRegistry } from '../registry'
import { processEvent, deriveToolName, deriveStatus } from './process-event'
import { OpenCodeRowSummary } from './row-summary'
import { OpenCodeEventDetail } from './event-detail'
import { OpenCodeDotTooltip } from './dot-tooltip'

AgentRegistry.register({
  agentClass: 'opencode',
  displayName: 'opencode',
  Icon: Bot,
  processEvent,
  deriveToolName,
  deriveStatus,
  RowSummary: OpenCodeRowSummary,
  EventDetail: OpenCodeEventDetail,
  DotTooltip: OpenCodeDotTooltip,
})
