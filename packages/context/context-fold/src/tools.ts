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
import { renderFoldMessage } from './render.ts'
import { searchContext } from './search.ts'
import type { SearchHit } from './search.ts'
import { foldLedgerLine, foldUsage, renderStatus, usageLine } from './status.ts'
import type { FoldUsage } from './status.ts'
import {
  COMPRESS_DESCRIPTION,
  COMPRESS_KEEP_LAST_PARAMETER_DESCRIPTION,
  COMPRESS_START_SEQ_PARAMETER_DESCRIPTION,
  COMPRESS_END_SEQ_PARAMETER_DESCRIPTION,
  COMPRESS_SUMMARY_PARAMETER_DESCRIPTION,
  DECOMPRESS_DESCRIPTION,
  SEARCH_CONTEXT_DESCRIPTION,
  ACP_STATUS_DESCRIPTION,
} from './prompts.ts'
import { PRESERVED_OPEN, PRESERVED_CLOSE, headingRest, summaryPreview } from './summary.ts'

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
  /** Usage fraction below which no nudge fires. */
  nudgeMinRatio: number
  /**
   * Usage fraction below which a fired nudge is informational — together with
   * {@link nudgeInfoMaxTokens}, so a million-token window still escalates once
   * real token counts accumulate.
   */
  nudgeAdviseRatio: number
  /** Absolute usage cap (tokens) on the informational tier, independent of the window fraction. */
  nudgeInfoMaxTokens: number
  /**
   * Usage fraction at or above which a fired nudge demands compression
   * instead of suggesting it; at or above {@link nudgeUrgentRatio} the wording
   * turns urgent.
   */
  nudgeDemandRatio: number
  /** Absolute usage threshold (tokens) at or above which a fired nudge demands compression. */
  nudgeDemandTokens: number
  /** Usage fraction at or above which a nudge turns urgent and repeats each step until a fold lands. */
  nudgeUrgentRatio: number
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
  if (error.code === 'fold/bad-range') {
    return {
      ok: false,
      reason: error.message,
      hint: 'Use either startSeq and endSeq (current visible message seqs in surface order, without protected messages or split tool pairs) or keepLast, not both; omit both to use keepLast. search_context hits and acp_status show fold seqs.',
    }
  }
  return {
    ok: false,
    reason: error.message,
    hint: 'Nothing older than the protected tail is foldable yet; call acp_status to see usage and what can be folded.',
  }
}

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

const REQUIRED_SUMMARY_SECTIONS = [
  'Topic',
  'Decisions and constraints',
  'Files and line numbers',
  'Commands and ids',
  'Open questions and dead ends',
  'Open objectives',
] as const

const SUMMARY_SHAPE_HINT =
  'Use the required shape (all lines may carry an optional markdown heading prefix): '
  + 'Topic: <one-line subject>, Decisions and constraints:, Files and line numbers:, '
  + 'Commands and ids:, Open questions and dead ends:, Open objectives: <what remains>; then call compress again.'

/** Validate the structured summary shape; returns the refusal reason when a section is missing or empty. */
function summaryShapeProblem(summary: string): string | undefined {
  const lines = summary.split(/\r?\n/u)
  for (const label of REQUIRED_SUMMARY_SECTIONS) {
    const index = lines.findIndex(line => headingRest(line, label) !== undefined)
    if (index < 0) {
      if (label === 'Open objectives') return 'summary has no "Open objectives:" line - nothing was folded'
      return `summary is missing the required "${label}:" section - nothing was folded`
    }
    const rest = headingRest(lines[index] ?? '', label)
    if (label === 'Topic' && (rest ?? '') === '') {
      return 'summary needs a non-empty "Topic:" line - nothing was folded'
    }
    if (label === 'Open objectives' && (rest ?? '') === '') {
      const hasCarryForward = lines.slice(index + 1).some(line =>
        line.trim() !== '' && REQUIRED_SUMMARY_SECTIONS.every(section => headingRest(line, section) === undefined))
      if (!hasCarryForward) return 'summary has no "Open objectives:" carry-forward content - nothing was folded'
    }
  }
  return undefined
}

/** The decompress tool's canonical value. */
export interface DecompressValue {
  ok: boolean
  foldId?: string
  messageCount?: number
  content?: string
  offset?: number
  totalChars?: number
  nextOffset?: number
  reason?: string
  hint?: string
}

/** Markdown rendering of one fold's original messages, in fold order. */
function renderFoldOriginals(
  events: readonly SessionEvent[],
  record: FoldRecord,
): string {
  const lines: string[] = []
  for (const seq of record.shadowedSeqs) {
    const message = messageOf(events[Number(seq)])
    if (message === undefined) continue
    lines.push(renderFoldMessage(message))
  }
  return lines.join('\n')
}

function decompressTool(config: ResolvedFoldConfig): ToolDefinition {
  return defineTool({
    name: 'decompress',
    description: DECOMPRESS_DESCRIPTION,
    parameters: {
      foldId: { type: 'string', description: 'Fold id from acp_status or a compress receipt (short form works); omit for the newest fold.' },
      offset: { type: 'integer', description: 'Character offset into the originals to start reading from; omit to start at 0.' },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          foldId: { type: 'string' },
          messageCount: { type: 'number' },
          content: { type: 'string' },
          offset: { type: 'number' },
          totalChars: { type: 'number' },
          nextOffset: { type: 'number' },
          reason: { type: 'string' },
          hint: { type: 'string' },
        },
        additionalProperties: false,
      },
      render: (_args: { foldId?: string; offset?: number }, value: DecompressValue): ContentBlock[] => {
        if (!value.ok) return [{ type: 'text', text: `${value.reason ?? 'decompress was refused'}\n\n${value.hint ?? ''}` }]
        const body = value.content ?? ''
        if (value.nextOffset === undefined) return [{ type: 'text', text: body }]
        const start = value.offset ?? 0
        return [{
          type: 'text',
          text: `${body}\n\n[fold ${value.foldId ?? '?'} originals chars ${String(start)}..${String(value.nextOffset)} of ${String(value.totalChars ?? '?')}; call decompress with offset ${String(value.nextOffset)} for more, or use search_context for targeted recovery]`,
        }]
      },
    },
    execute(args: { foldId?: string; offset?: number }, exec): Promise<DecompressValue> {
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
      const offset = args.offset ?? 0
      if (!Number.isSafeInteger(offset) || offset < 0) {
        return Promise.resolve({
          ok: false,
          reason: `offset must be a non-negative integer (got ${String(offset)})`,
          hint: 'Omit offset to read from the start, or pass a non-negative character offset from a previous decompress result.',
        })
      }
      const full = renderFoldOriginals(events, target)
      const totalChars = full.length
      if (offset > 0 && offset >= totalChars) {
        return Promise.resolve({
          ok: false,
          reason: `offset ${String(offset)} is at or past the end of fold ${target.foldId.slice(0, 8)} (${String(totalChars)} chars)`,
          hint: 'Omit offset to read from the start, or pass an offset below totalChars.',
        })
      }
      const content = full.slice(offset, offset + config.decompressCapChars)
      const nextOffset = offset + content.length < totalChars ? offset + content.length : undefined
      return Promise.resolve({
        ok: true,
        foldId: target.foldId.slice(0, 8),
        messageCount: target.shadowedSeqs.length,
        content,
        offset,
        totalChars,
        ...(nextOffset === undefined ? {} : { nextOffset }),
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
      const records = deriveFoldRecords(events)
      const limit = Math.max(1, args.limit ?? config.searchLimit)
      const query = args.query.trim()
      let hits: SearchHit[]
      let text: string
      if (query === '') {
        if (records.length === 0) {
          hits = []
          text = 'No folds yet - nothing to list. Folds appear here after compress creates one.'
        } else {
          const shown = records.slice(0, limit)
          hits = shown.map(record => ({
            kind: 'fold' as const,
            foldId: record.foldId.slice(0, 8),
            seq: record.checkpointSeq,
            snippet: summaryPreview(record.summaryText),
            score: 0,
          }))
          const lines = [`Folds (${String(records.length)}, oldest first):`, ...shown.map(foldLedgerLine)]
          const hidden = records.length - shown.length
          if (hidden > 0) {
            lines.push(`[${String(hidden)} more fold${hidden === 1 ? '' : 's'} not shown; acp_status shows the full ledger]`)
          }
          text = lines.join('\n')
        }
      } else {
        hits = searchContext(args.query, records, events, limit)
        text = hits.length === 0
          ? `No matches for '${args.query}'. Try different keywords; folds are searchable by their summaries and their original content.`
          : hits.map(hit => hit.kind === 'fold'
            ? `[fold ${hit.foldId ?? '?'}] ${hit.snippet}`
            : `[message seq ${String(hit.seq)}] ${hit.snippet}`)
            .join('\n')
      }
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
      startSeq: { type: 'integer', description: COMPRESS_START_SEQ_PARAMETER_DESCRIPTION },
      endSeq: { type: 'integer', description: COMPRESS_END_SEQ_PARAMETER_DESCRIPTION },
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
    async execute(args: { summary: string; keepLast?: number; startSeq?: number; endSeq?: number }, exec): Promise<CompressValue> {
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
      const shapeProblem = summaryShapeProblem(text)
      if (shapeProblem !== undefined) {
        return {
          ok: false,
          reason: shapeProblem,
          hint: SUMMARY_SHAPE_HINT,
        }
      }
      let plan: FoldPlan
      try {
        // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
        const events = session.snapshotEvents()
        const hasRange = args.startSeq !== undefined || args.endSeq !== undefined
        plan = planFold(events, hasRange
          ? {
            minFoldChars: config.minFoldChars,
            ...(args.startSeq === undefined ? {} : { startSeq: args.startSeq }),
            ...(args.endSeq === undefined ? {} : { endSeq: args.endSeq }),
            ...(args.keepLast === undefined ? {} : { keepLast: args.keepLast }),
          }
          : {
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
  if (summaryTokens >= plan.foldedTokens) {
    return {
      ok: false,
      reason: `summary is ~${String(summaryTokens)} tokens for ~${String(plan.foldedTokens)} folded tokens - this fold would not save context and nothing was folded`,
      hint: 'Shorten the summary or fold a larger consumed range, then call compress again.',
    }
  }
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
    savedTokens: plan.foldedTokens - summaryTokens,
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
