/**
 * The four context-fold tools. This module owns registration and the
 * model-facing result contracts; fold mechanics live in ./fold.ts.
 *
 * `compress` executes mid-turn by design: the model calls it like any tool,
 * the fold lands as checkpoint events on the session log, and the NEXT request
 * sees the folded surface. Gates (too-small ranges, degenerate summaries)
 * return guidance values — never thrown errors — so the model can retry.
 * @module
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { estimateMessage } from '@deepseek-ai/dsh-token-meter/estimate'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { appendFold, deriveFoldRecords, FoldError, messageOf, planFold } from './fold.ts'
import type { FoldPlan, FoldRecord } from './fold.ts'
import { searchContext } from './search.ts'
import type { SearchHit } from './search.ts'
import { foldUsage, renderStatus, usageLine } from './status.ts'
import type { FoldUsage } from './status.ts'
import {
  COMPRESS_DESCRIPTION,
  COMPRESS_KEEP_LAST_PARAMETER_DESCRIPTION,
  COMPRESS_SUMMARY_PARAMETER_DESCRIPTION,
  DECOMPRESS_DESCRIPTION,
  SEARCH_CONTEXT_DESCRIPTION,
  ACP_STATUS_DESCRIPTION,
} from './prompts.ts'

/** Every fold knob, resolved from plugin config (Task 8) or constructed directly in tests. */
export interface ResolvedFoldConfig {
  /** Master switch; `apply` mounts nothing when false. */
  enabled: boolean
  /** Messages at the recent tail never covered by a fold plan. */
  keepLast: number
  /** Minimum foldable-range character count before a compress call is accepted. */
  minFoldChars: number
  /** Minimum summary character count a model-written fold must produce. */
  minSummaryChars: number
  /** Character cap on the originals one decompress call may read back. */
  decompressCapChars: number
  /** Maximum hits one search_context call may return. */
  searchLimit: number
  /** Context growth as a fraction of the window that arms one growth nudge. */
  nudgeGrowthRatio: number
  /** Visible-context pressure fraction that arms a pressure nudge. */
  pressureNudgeRatio: number
  /**
   * Usage fraction below which a fired nudge is informational — but only
   * while the absolute usage is also below {@link nudgeInfoMaxTokens}, so a
   * million-token window still escalates once real token counts accumulate.
   */
  nudgeAdviseRatio: number
  /** Absolute usage cap (tokens) on the informational tier, independent of the window fraction. */
  nudgeInfoMaxTokens: number
  /**
   * Usage fraction at or above which a fired nudge demands compression
   * instead of suggesting it; past 0.9 the wording turns urgent.
   */
  nudgeDemandRatio: number
  /** Maximum tokens remaining when a demand-tier nudge may fire. */
  nudgeDemandRemainingTokens: number
  /** Maximum tokens remaining when an urgent-tier nudge may fire. */
  nudgeUrgentRemainingTokens: number
}

/** The compress tool's canonical value: a fold receipt or gate guidance. */
export interface CompressValue {
  ok: boolean
  folded?: number
  savedTokens?: number
  checkpointSeq?: number
  foldId?: string
  usage?: string
  reason?: string
  hint?: string
}

function gateValue(error: FoldError): CompressValue {
  if (error.code === 'fold/too-small') {
    return {
      ok: false,
      reason: error.message,
      hint: 'Wait until more consumed history exists, or lower the protected tail with keepLast, then try again; acp_status shows current usage.',
    }
  }
  return {
    ok: false,
    reason: error.message,
    hint: 'Nothing older than the protected tail is foldable yet; call acp_status to see usage and what can be folded.',
  }
}

/** Markers delimiting the deterministic user-instruction carry-forward in a fold. */
const PRESERVED_OPEN = '<!-- context-fold:preserved-context:start -->'
const PRESERVED_CLOSE = '<!-- context-fold:preserved-context:end -->'

function textOf(content: readonly ContentBlock[]): string {
  return content
    .map(block => (typeof (block as { text?: unknown }).text === 'string' ? (block as { text: string }).text : ''))
    .join('')
}

function extractPreservedContext(content: readonly ContentBlock[]): string | undefined {
  const text = textOf(content)
  const start = text.indexOf(PRESERVED_OPEN)
  const end = text.indexOf(PRESERVED_CLOSE, start + PRESERVED_OPEN.length)
  if (start < 0 || end < 0) return undefined
  const inner = text.slice(start + PRESERVED_OPEN.length, end).trim()
  return inner === '' ? undefined : inner
}

/**
 * Human user messages and workspace instructions covered by a fold are durable
 * constraints: preserve them verbatim beside the model's summary, and carry a
 * previous fold's preserved block forward when that checkpoint is folded again.
 */
function preservedContext(events: readonly SessionEvent[], shadowedSeqs: readonly number[]): string[] {
  const parts: string[] = []
  const seen = new Set<string>()
  for (const seq of shadowedSeqs) {
    const event = events[seq]
    if (event?.type !== 'user/message') continue
    const message = messageOf(event)
    if (message === undefined) continue
    const kind = (message.source as { kind?: unknown }).kind
    if (kind === 'compact-checkpoint') {
      const inherited = extractPreservedContext(message.content)
      if (inherited !== undefined && !seen.has(inherited)) {
        seen.add(inherited)
        parts.push(inherited)
      }
      continue
    }
    if (kind !== 'user' && kind !== 'agent-instructions') continue
    const text = textOf(message.content).trim()
    if (text === '') continue
    const label = kind === 'user' ? 'user message' : 'workspace instructions'
    const part = `[${label} seq ${String(seq)}]\n${text}`
    if (seen.has(part)) continue
    seen.add(part)
    parts.push(part)
  }
  return parts
}

function composeFoldSummary(preserved: readonly string[], summary: string): string {
  if (preserved.length === 0) return summary
  return `${PRESERVED_OPEN}\nPreserved verbatim from folded history (durable constraints and requests; keep these on later folds):\n\n${preserved.join('\n\n')}\n${PRESERVED_CLOSE}\n\n${summary}`
}

function hasOpenObjectives(summary: string): boolean {
  const lines = summary.split(/\r?\n/u)
  const index = lines.findIndex(line => line.trimStart().startsWith('Open objectives:'))
  if (index < 0) return false
  const line = lines[index] ?? ''
  const after = line.slice(line.indexOf(':') + 1).trim()
  return after !== '' || lines.slice(index + 1).some(rest => rest.trim() !== '')
}

/** The decompress tool's canonical value. */
export interface DecompressValue {
  ok: boolean
  foldId?: string
  messageCount?: number
  content?: string
  reason?: string
  hint?: string
}

/** Markdown rendering of one fold's original messages, in fold order. */
function renderFoldOriginals(
  events: readonly SessionEvent[],
  record: FoldRecord,
  cap: number,
): { content: string; truncated: boolean } {
  const lines: string[] = []
  for (const seq of record.shadowedSeqs) {
    const message = messageOf(events[Number(seq)])
    if (message === undefined) continue
    const text = message.content
      .map(block => (typeof (block as { text?: unknown }).text === 'string' ? (block as { text: string }).text : ''))
      .join('')
    lines.push(`[${message.role}] ${text}`)
  }
  const full = lines.join('\n')
  if (full.length <= cap) return { content: full, truncated: false }
  return {
    content: `${full.slice(0, cap)}\n\n[fold ${record.foldId.slice(0, 8)} truncated at ${String(cap)} chars - use search_context to find specific content within the fold]`,
    truncated: true,
  }
}

function decompressTool(config: ResolvedFoldConfig): ToolDefinition {
  return defineTool({
    name: 'decompress',
    description: DECOMPRESS_DESCRIPTION,
    parameters: {
      foldId: { type: 'string', description: 'Fold id from acp_status or a compress receipt (short form works); omit for the newest fold.' },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          foldId: { type: 'string' },
          messageCount: { type: 'number' },
          content: { type: 'string' },
          reason: { type: 'string' },
          hint: { type: 'string' },
        },
        additionalProperties: false,
      },
      render: (_args: { foldId?: string }, value: DecompressValue): ContentBlock[] => {
        if (!value.ok) return [{ type: 'text', text: `${value.reason ?? 'decompress was refused'}\n\n${value.hint ?? ''}` }]
        return [{ type: 'text', text: value.content ?? '' }]
      },
    },
    execute(args: { foldId?: string }, exec): Promise<DecompressValue> {
      const session = exec.agent?.session
      if (session === undefined) {
        return Promise.reject(new Error('context-fold decompress: no agent session on the execution context; decompress runs only inside an agent turn'))
      }
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      const events = session.snapshotEvents()
      const records = deriveFoldRecords(events)
      if (records.length === 0) {
        return Promise.resolve({ ok: false, reason: 'no folds recorded for this session yet - nothing to decompress', hint: 'Call acp_status to see usage; compress creates folds.' })
      }
      let target: FoldRecord
      if (args.foldId === undefined) {
        target = records[records.length - 1] as FoldRecord
      } else {
        const given = args.foldId.trim().toLowerCase()
        const candidates = given.length >= 8
          ? records.filter(record => record.foldId.toLowerCase().startsWith(given))
          : []
        if (candidates.length !== 1) {
          return Promise.resolve({
            ok: false,
            reason: `fold id '${args.foldId}' matches ${String(candidates.length)} folds`,
            hint: `Available folds: ${records.map(record => record.foldId.slice(0, 8)).join(', ')}. Call acp_status for the full ledger.`,
          })
        }
        target = candidates[0] as FoldRecord
      }
      const { content } = renderFoldOriginals(events, target, config.decompressCapChars)
      return Promise.resolve({
        ok: true,
        foldId: target.foldId.slice(0, 8),
        messageCount: target.shadowedSeqs.length,
        content,
      })
    },
  })
}

/** The search_context tool's canonical value. */
export interface SearchContextValue {
  ok: boolean
  query: string
  hits: SearchHit[]
  text: string
}

function searchContextTool(config: ResolvedFoldConfig): ToolDefinition {
  return defineTool({
    name: 'search_context',
    description: SEARCH_CONTEXT_DESCRIPTION,
    parameters: {
      query: { type: 'string', required: true, description: 'Keywords to find. Multiple terms are AND-weighted; longer terms count more.' },
      limit: { type: 'integer', description: 'Maximum hits to return; defaults to the configured search limit.' },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          query: { type: 'string' },
          hits: { type: 'array', items: { type: 'json' } },
          text: { type: 'string' },
        },
        additionalProperties: false,
      },
      render: (_args, value): ContentBlock[] => [{ type: 'text', text: value.text ?? '' }],
    },
    execute(args: { query: string; limit?: number }, exec) {
      const session = exec.agent?.session
      if (session === undefined) {
        return Promise.reject(new Error('context-fold search_context: no agent session on the execution context; search runs only inside an agent turn'))
      }
      // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
      const events = session.snapshotEvents()
      const hits = searchContext(args.query, deriveFoldRecords(events), events, args.limit ?? config.searchLimit)
      const text = hits.length === 0
        ? `No matches for '${args.query}'. Try different keywords; folds are searchable by their summaries and their original content.`
        : hits.map(hit => hit.kind === 'fold'
          ? `[fold ${hit.foldId ?? '?'}] ${hit.snippet}`
          : `[message seq ${String(hit.seq)}] ${hit.snippet}`)
          .join('\n')
      const value: SearchContextValue = { ok: true, query: args.query, hits, text }
      return Promise.resolve({ ...value, hits: hits as never[] })
    },
  })
}

/** The acp_status tool's canonical value. */
export interface AcpStatusValue {
  ok: boolean
  text: string
}

function acpStatusTool(ctx: Context, config: ResolvedFoldConfig): ToolDefinition {
  return defineTool({
    name: 'acp_status',
    description: ACP_STATUS_DESCRIPTION,
    parameters: {},
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          text: { type: 'string' },
        },
        additionalProperties: false,
      },
      render: (_args: Record<string, never>, value: AcpStatusValue): ContentBlock[] => [{ type: 'text', text: value.text }],
    },
    async execute(_args: Record<string, never>, exec): Promise<AcpStatusValue> {
      const session = exec.agent?.session
      if (session === undefined) {
        throw new Error('context-fold acp_status: no agent session on the execution context; status runs only inside an agent turn')
      }
      const usage: FoldUsage = await foldUsage(ctx, session)
      return { ok: true, text: renderStatus(usage, config) }
    },
  })
}

function compressTool(ctx: Context, config: ResolvedFoldConfig): ToolDefinition {
  return defineTool({
    name: 'compress',
    description: COMPRESS_DESCRIPTION,
    parameters: {
      summary: { type: 'string', required: true, description: COMPRESS_SUMMARY_PARAMETER_DESCRIPTION },
      keepLast: { type: 'integer', description: COMPRESS_KEEP_LAST_PARAMETER_DESCRIPTION },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          folded: { type: 'number' },
          savedTokens: { type: 'number' },
          checkpointSeq: { type: 'number' },
          foldId: { type: 'string' },
          usage: { type: 'string' },
          reason: { type: 'string' },
          hint: { type: 'string' },
        },
        additionalProperties: false,
      },
      render: (_args: { summary: string }, value: CompressValue): ContentBlock[] => {
        if (!value.ok) {
          return [{ type: 'text', text: `${value.reason ?? 'the fold was refused'}\n\n${value.hint ?? ''}` }]
        }
        return [{
          type: 'text',
          text: `Folded ${String(value.folded ?? 0)} messages into fold ${value.foldId ?? '?'} (saved ~${String(value.savedTokens ?? 0)} tokens). ${value.usage ?? ''} The originals stay recoverable with decompress.`,
        }]
      },
    },
    async execute(args: { summary: string; keepLast?: number }, exec): Promise<CompressValue> {
      const session: Session | undefined = exec.agent?.session
      if (session === undefined) {
        throw new Error('context-fold compress: no agent session on the execution context; compress runs only inside an agent turn')
      }
      const text = args.summary.trim()
      if (text.length < config.minSummaryChars) {
        return {
          ok: false,
          reason: `summary is ${String(text.length)} chars, under the ${String(config.minSummaryChars)}-char minimum - nothing was folded`,
          hint: 'Rewrite the summary as a durable record: file paths with line numbers, commands, ids, decisions, verbatim user quotes labeled as history, and an Open objectives carry-forward line.',
        }
      }
      if (!hasOpenObjectives(text)) {
        return {
          ok: false,
          reason: 'summary has no "Open objectives:" line - nothing was folded',
          hint: 'End the summary with an "Open objectives:" line naming what remains to be done, then call compress again.',
        }
      }
      let plan: FoldPlan
      try {
        // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
        const events = session.snapshotEvents()
        plan = planFold(events, {
          keepLast: args.keepLast ?? config.keepLast,
          minFoldChars: config.minFoldChars,
        })
        const summaryText = composeFoldSummary(preservedContext(events, plan.shadowedSeqs), text)
        return await appendCompressResult(session, plan, summaryText, ctx)
      } catch (error) {
        if (error instanceof FoldError) return gateValue(error)
        throw error
      }
    },
  })
}

async function appendCompressResult(
  session: Session,
  plan: FoldPlan,
  summaryText: string,
  ctx: Context,
): Promise<CompressValue> {
  const route = session.requestHeader()?.config
  const summaryTokens = estimateMessage(createUserMessage({
    content: [{ type: 'text', text: summaryText }],
    source: { kind: 'user' },
  }))
  const summaryBlocks: ContentBlock[] = [{ type: 'text', text: summaryText }]
  const { checkpointSeq } = appendFold(session, plan, summaryBlocks, {
    summaryTokens,
    provider: route?.provider ?? 'unknown',
    model: route?.model ?? 'unknown',
  })
  const usage = usageLine(await foldUsage(ctx, session))
  return {
    ok: true,
    folded: plan.shadowedSeqs.length,
    savedTokens: Math.max(0, plan.foldedTokens - summaryTokens),
    checkpointSeq: Number(checkpointSeq),
    foldId: plan.foldId.slice(0, 8),
    usage,
  }
}

/**
 * Register the context-fold tools on a context.
 * @param ctx - host context carrying the tools service.
 * @param config - resolved fold configuration.
 * @returns disposer unregistering everything this call registered.
 */
export function registerFoldTools(ctx: Context, config: ResolvedFoldConfig): () => void {
  const disposers: Array<() => void> = [
    ctx.tools.register(compressTool(ctx, config)),
    ctx.tools.register(decompressTool(config)),
    ctx.tools.register(searchContextTool(config)),
    ctx.tools.register(acpStatusTool(ctx, config)),
  ]
  return () => {
    for (const dispose of disposers) dispose()
  }
}
