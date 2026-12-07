import type * as acp from '@agentclientprotocol/sdk'
import type { PrintModeEvent } from '@codebuff/common/types/print-mode'

/** Longest tool result surfaced to an ACP client, in characters. */
const MAX_TOOL_RESULT_CHARS = 8_000

const TOOL_KINDS: Record<string, acp.ToolKind> = {
  read_files: 'read',
  read_image: 'read',
  list_directory: 'read',
  glob: 'search',
  code_search: 'search',
  write_file: 'edit',
  str_replace: 'edit',
  create_plan: 'think',
  spawn_agents: 'other',
  spawn_agent_inline: 'other',
  run_terminal_command: 'execute',
  web_search: 'fetch',
  read_url: 'fetch',
}

/**
 * Presents a Freebuff print-mode tool event as an ACP tool call. The output is
 * display text only; the agent runtime has already produced it.
 */
export function toolCallTitle(toolName: string): string {
  const words = toolName.replace(/_/g, ' ').trim()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

/** Display-only text for a tool result, clipped so one frame stays sane. */
export function toolResultText(output: unknown): string {
  let text: string
  if (Array.isArray(output)) {
    text = output
      .map((item) => {
        if (item && typeof item === 'object' && 'type' in item) {
          const entry = item as { type?: string; text?: string; value?: unknown }
          if (entry.type === 'text') return entry.text ?? ''
          if (entry.type === 'json') {
            try {
              return JSON.stringify(entry.value, null, 2)
            } catch {
              return String(entry.value)
            }
          }
        }
        return String(item)
      })
      .join('\n')
  } else if (typeof output === 'string') {
    text = output
  } else if (output === null || output === undefined) {
    text = ''
  } else {
    try {
      text = JSON.stringify(output, null, 2)
    } catch {
      text = String(output)
    }
  }
  return text.length > MAX_TOOL_RESULT_CHARS
    ? `${text.slice(0, MAX_TOOL_RESULT_CHARS)}\n…[truncated]`
    : text
}

/**
 * Maps one Freebuff stream event to an ACP `session/update`, or null when the
 * event has no client-facing counterpart (subagent bookkeeping, retrying
 * stream errors, finish/start markers).
 */
export function mapPrintModeEvent(
  event: PrintModeEvent,
): acp.SessionUpdate | null {
  switch (event.type) {
    case 'text':
      return event.text
        ? {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: event.text },
          }
        : null
    case 'reasoning_delta':
      return event.text
        ? {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: event.text },
          }
        : null
    case 'tool_call':
      return {
        sessionUpdate: 'tool_call',
        toolCallId: event.toolCallId,
        title: toolCallTitle(event.toolName),
        name: event.toolName,
        kind: TOOL_KINDS[event.toolName] ?? 'other',
        status: 'in_progress',
        rawInput: event.input,
      }
    case 'tool_result':
      return {
        sessionUpdate: 'tool_call_update',
        toolCallId: event.toolCallId,
        status: 'completed',
        content: [
          {
            type: 'content',
            content: { type: 'text', text: toolResultText(event.output) },
          },
        ],
      }
    default:
      return null
  }
}

/** Turns prompt content blocks into the single text prompt Freebuff accepts. */
export function promptBlocksToText(blocks: acp.ContentBlock[]): string {
  const parts: string[] = []
  for (const block of blocks) {
    switch (block.type) {
      case 'text':
        parts.push(block.text)
        break
      case 'resource_link':
        parts.push(`[${block.name}]( ${block.uri} )`)
        break
      case 'resource':
        if ('text' in block.resource && typeof block.resource.text === 'string') {
          parts.push(block.resource.text)
        }
        break
      case 'image':
      case 'audio':
        // Advertised as unsupported in session/initialize; ignore if sent.
        break
    }
  }
  return parts.join('\n\n').trim()
}
