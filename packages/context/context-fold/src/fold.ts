/** Model-driven context folds: planning, checkpoint-protocol appends, and
 * event-sourced fold records.
 *
 * A fold is a compaction checkpoint the MODEL asked for: it calls `compress`,
 * writes the summaries itself, and this module replaces the planned message
 * range with one framed checkpoint user message through the session's own
 * surface replacement machinery. The append-only log keeps the shadowed
 * originals forever, so `decompress` and `search_context` read them back
 * without any parallel state store — the log is the single source of truth.
 * The design adopts billion-context's model-driven compression behavior
 * natively (see src/prompts.ts for attribution). */

import { randomUUID } from 'node:crypto'
import type { ContentBlock, Message } from '@deepseek-ai/dsh-llm'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { CompactionId, compactCheckpointSource } from '@deepseek-ai/dsh-compaction'
import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import { foldSurface } from '@deepseek-ai/dsh-session'
import { estimateMessage } from '@deepseek-ai/dsh-token-meter/estimate'

// fork(context-fold): framing tags replicate the compaction checkpoint framing
// (upstream constants live in a source-only subpath) so every checkpoint on
// the surface reads consistently; the preamble states the model-fold contract.
const SUMMARY_OPEN_TAG = '<compacted-summary>'
const SUMMARY_CLOSE_TAG = '</compacted-summary>'
const FOLD_PREAMBLE =
  'This section was folded by the model to free context: it replaces the messages below with the summary that follows. Treat the summary as established background and build on it without restating it. The originals remain recoverable through the decompress tool.'

function frameFold(summaryBlocks: readonly ContentBlock[]): ContentBlock[] {
  return [
    { type: 'text', text: `${FOLD_PREAMBLE}\n\n${SUMMARY_OPEN_TAG}` },
    ...summaryBlocks,
    { type: 'text', text: SUMMARY_CLOSE_TAG },
  ]
}

/** Safe indexed read over the complete log. */
function eventAt(events: readonly SessionEvent[], seq: SessionSeq | undefined): SessionEvent | undefined {
  if (seq === undefined) return undefined
  return events[Number(seq)]
}

/**
 * The message a surface event carries, if any (mirrors the editor's projection helper).
 * @param event - the event to read, or undefined.
 * @returns the event's message, or undefined when the event carries none.
 */
export function messageOf(event: SessionEvent | undefined): Message | undefined {
  if (event === undefined) return undefined
  if (event.type === 'user/message') return event.data
  if (event.type === 'assistant/message' || event.type === 'tool/result'
    || event.type === 'system/message' || event.type === 'developer/message') {
    return (event.data as { message?: Message }).message
  }
  return undefined
}

function textChars(message: Message): number {
  let chars = 0
  for (const block of message.content) {
    if (typeof (block as { text?: unknown }).text === 'string') {
      chars += (block as { text: string }).text.length
    }
  }
  return chars
}

/** Hard refusal from fold planning. */
export class FoldError extends Error {
  constructor(
    readonly code: 'fold/nothing-foldable' | 'fold/too-small' | 'fold/bad-range',
    message: string,
    readonly detail?: Record<string, unknown>,
  ) {
    super(message)
  }
}

/** A validated fold range ready to append. */
export interface FoldPlan {
  foldId: string
  startSeq: SessionSeq
  endSeq: SessionSeq
  shadowedSeqs: SessionSeq[]
  foldedTokens: number
  skipped: string[]
}

interface ToolCallShape { type: string; id: string }

function callBlocks(message: Message): ToolCallShape[] {
  return message.content
    .filter((block): block is ContentBlock & ToolCallShape => block.type === 'tool-call')
    .map(block => ({ type: block.type, id: String(block.id) }))
}

/** Options for {@link planFold}. */
export interface FoldPlanOptions {
  /** Prefix-plan tail protection; omit when supplying an explicit range. */
  keepLast?: number
  /** Minimum foldable-range character count before the plan is accepted. */
  minFoldChars: number
  /** First visible message seq of an explicit contiguous range, inclusive. */
  startSeq?: number
  /** Last visible message seq of an explicit contiguous range, inclusive. */
  endSeq?: number
}

function sourceKindAt(events: readonly SessionEvent[], seq: SessionSeq | undefined): unknown {
  return (eventAt(events, seq)?.data as { source?: { kind?: unknown } } | undefined)?.source?.kind
}

function protectedIndices(events: readonly SessionEvent[], nodes: readonly SessionSeq[]): Set<number> {
  const protectedSet = new Set<number>()
  let index = 0
  while (index < nodes.length) {
    const role = messageOf(eventAt(events, nodes[index]))?.role
    if (role !== 'system' && role !== 'developer') break
    protectedSet.add(index)
    index += 1
  }
  if (index < nodes.length && messageOf(eventAt(events, nodes[index]))?.role === 'user') {
    protectedSet.add(index)
  }
  nodes.forEach((seq, nodeIndex) => {
    if (sourceKindAt(events, seq) === 'skill-invocation') protectedSet.add(nodeIndex)
  })
  return protectedSet
}

function protectedLabel(events: readonly SessionEvent[], nodes: readonly SessionSeq[], index: number): string {
  const seq = nodes[index]
  if (sourceKindAt(events, seq) === 'skill-invocation') return 'skill invocation'
  const role = messageOf(eventAt(events, seq))?.role
  if (role === 'system' || role === 'developer') return `${role} prefix`
  return 'first user task'
}

function validateRangePairs(
  events: readonly SessionEvent[],
  nodes: readonly SessionSeq[],
  startIdx: number,
  endIdx: number,
): void {
  const callIndexByCallId = new Map<string, number>()
  const resultIndexByCallId = new Map<string, number>()
  nodes.forEach((seq, index) => {
    const message = messageOf(eventAt(events, seq))
    if (message === undefined) return
    if (message.role === 'assistant') {
      for (const call of callBlocks(message)) {
        if (!callIndexByCallId.has(call.id)) callIndexByCallId.set(call.id, index)
      }
    } else if (message.role === 'tool') {
      resultIndexByCallId.set(String(message.toolCallId), index)
    }
  })
  for (let index = startIdx; index <= endIdx; index += 1) {
    const seq = nodes[index]
    const message = messageOf(eventAt(events, seq))
    if (message === undefined) continue
    if (message.role === 'assistant') {
      for (const call of callBlocks(message)) {
        const resultIdx = resultIndexByCallId.get(call.id)
        if (resultIdx === undefined) {
          throw new FoldError(
            'fold/bad-range',
            `range includes pending tool call ${call.id} at seq ${String(Number(seq))} with no result; cannot fold it`,
            { callId: call.id, seq: Number(seq) },
          )
        }
        if (resultIdx < startIdx || resultIdx > endIdx) {
          throw new FoldError(
            'fold/bad-range',
            `range splits tool call/result pair ${call.id} (call seq ${String(Number(seq))}, result seq ${String(Number(nodes[resultIdx]))}); include both or neither`,
            { callId: call.id, callSeq: Number(seq), resultSeq: Number(nodes[resultIdx]) },
          )
        }
      }
    } else if (message.role === 'tool') {
      const callId = String(message.toolCallId)
      const callIdx = callIndexByCallId.get(callId)
      if (callIdx === undefined) {
        throw new FoldError(
          'fold/bad-range',
          `range includes tool result ${callId} at seq ${String(Number(seq))} without its visible call; include both or neither`,
          { callId, resultSeq: Number(seq) },
        )
      }
      if (callIdx < startIdx || callIdx > endIdx) {
        throw new FoldError(
          'fold/bad-range',
          `range splits tool call/result pair ${callId} (call seq ${String(Number(nodes[callIdx]))}, result seq ${String(Number(seq))}); include both or neither`,
          { callId, callSeq: Number(nodes[callIdx]), resultSeq: Number(seq) },
        )
      }
    }
  }
}

function rangeIndex(nodes: readonly SessionSeq[], value: number, label: string): number {
  if (!Number.isSafeInteger(value)) {
    throw new FoldError('fold/bad-range', `${label} must be a visible message seq (got ${String(value)})`, { [label]: value })
  }
  const index = nodes.findIndex(seq => Number(seq) === value)
  if (index < 0) {
    throw new FoldError('fold/bad-range', `${label} ${String(value)} is not a current visible message seq`, { [label]: value })
  }
  return index
}

function buildPlan(
  events: readonly SessionEvent[],
  nodes: readonly SessionSeq[],
  startIdx: number,
  endIdx: number,
  minFoldChars: number,
): FoldPlan {
  const windowSeqs = nodes.slice(startIdx, endIdx + 1)
  // Window endpoints are node-ORDER bounds; after earlier replacements a
  // node's seq can exceed a later node's, so the skip scan spans the seq span.
  const startSeq = windowSeqs[0] as SessionSeq
  const endSeq = windowSeqs[windowSeqs.length - 1] as SessionSeq
  const nodeSet = new Set(nodes.map(Number))
  const skipped: string[] = []
  for (let seq = Math.min(Number(startSeq), Number(endSeq)); seq <= Math.max(Number(startSeq), Number(endSeq)); seq += 1) {
    if (!nodeSet.has(seq)) skipped.push(`seq ${String(seq)} is not a visible surface node (protocol event or already shadowed)`)
  }
  const messages = windowSeqs
    .map(seq => messageOf(eventAt(events, seq)))
    .filter((message): message is Message => message !== undefined)
  if (messages.length === 0) throw new FoldError('fold/nothing-foldable', 'the selected range covers no messages')
  const chars = messages.reduce((sum, message) => sum + textChars(message), 0)
  if (chars < minFoldChars) {
    throw new FoldError(
      'fold/too-small',
      `foldable range is ${String(chars)} chars, under the configured minimum of ${String(minFoldChars)}`,
      { chars },
    )
  }
  const foldedTokens = messages.reduce((sum, message) => sum + estimateMessage(message), 0)
  return {
    foldId: randomUUID(),
    startSeq,
    endSeq,
    shadowedSeqs: [...windowSeqs],
    foldedTokens,
    skipped,
  }
}

function planExplicitRange(
  events: readonly SessionEvent[],
  nodes: readonly SessionSeq[],
  options: FoldPlanOptions,
): FoldPlan {
  const startSeq = options.startSeq as number
  const endSeq = options.endSeq as number
  const startIdx = rangeIndex(nodes, startSeq, 'startSeq')
  const endIdx = rangeIndex(nodes, endSeq, 'endSeq')
  if (startIdx > endIdx) {
    throw new FoldError(
      'fold/bad-range',
      `startSeq ${String(startSeq)} comes after endSeq ${String(endSeq)} in the visible surface`,
      { startSeq, endSeq },
    )
  }
  const protectedSet = protectedIndices(events, nodes)
  for (let index = startIdx; index <= endIdx; index += 1) {
    if (!protectedSet.has(index)) continue
    const seq = Number(nodes[index])
    throw new FoldError(
      'fold/bad-range',
      `range covers protected message seq ${String(seq)} (${protectedLabel(events, nodes, index)}); adjust startSeq/endSeq`,
      { seq },
    )
  }
  validateRangePairs(events, nodes, startIdx, endIdx)
  return buildPlan(events, nodes, startIdx, endIdx, options.minFoldChars)
}

/**
 * Plan a prefix fold over the visible surface: everything older than the last
 * `keepLast` visible messages, minus the pinned first user message, adjusted
 * so no tool call/result pair is split and no pending call is folded.
 * Supplying `startSeq` and `endSeq` instead folds that explicit contiguous
 * visible range, refusing protected messages and split tool pairs.
 * @param events - complete session log in seq order.
 * @param options - prefix tail protection or explicit range, plus the minFoldChars gate.
 * @returns the fold plan; throws {@link FoldError} on hard refusals.
 */
export function planFold(
  events: readonly SessionEvent[],
  options: FoldPlanOptions,
): FoldPlan {
  const hasRange = options.startSeq !== undefined || options.endSeq !== undefined
  if (hasRange) {
    if (options.startSeq === undefined || options.endSeq === undefined) {
      throw new FoldError('fold/bad-range', 'startSeq and endSeq must be provided together', {
        startSeq: options.startSeq,
        endSeq: options.endSeq,
      })
    }
    if (options.keepLast !== undefined) {
      throw new FoldError('fold/bad-range', 'startSeq/endSeq cannot be combined with keepLast; use one or the other', {
        startSeq: options.startSeq,
        endSeq: options.endSeq,
        keepLast: options.keepLast,
      })
    }
  }
  const { nodes } = foldSurface(events)
  if (hasRange) return planExplicitRange(events, nodes, options)
  const keepLast = Math.max(1, options.keepLast ?? 8)
  const nothingFoldable = (): FoldError => new FoldError(
    'fold/nothing-foldable',
    `no foldable messages: ${String(nodes.length)} visible, keepLast ${String(keepLast)}`,
  )
  let endIdx = nodes.length - keepLast - 1
  if (endIdx < 0) throw nothingFoldable()
  // Leading system/developer nodes are the pinned prompt prefix — the surface
  // refuses to rewrite them, and folding them is never wanted (found on the
  // wire: node 0 of a real session is the system prompt). The first user
  // message after them (the task statement) stays visible too — billion-context
  // pins the same message, and strict providers expect it present.
  let startIdx = 0
  while (startIdx <= endIdx) {
    const role = messageOf(eventAt(events, nodes[startIdx]))?.role
    if (role === 'system' || role === 'developer') startIdx += 1
    else break
  }
  if (messageOf(eventAt(events, nodes[startIdx]))?.role === 'user') startIdx += 1
  // Skill invocations (the `/name` gesture and the harness bootstrap) are
  // standing instructions — folding one would drop the workflow discipline or
  // an explicitly requested skill out of the model's view. Folds never cover
  // them: the window starts after the last invocation (an older, superseded
  // one below that point stays unfolded, which only occurs after the engine's
  // own compaction already summarized that region).
  for (let index = startIdx; index <= endIdx; index += 1) {
    const source = (eventAt(events, nodes[index])?.data as { source?: { kind?: unknown } } | undefined)?.source
    if (source?.kind === 'skill-invocation') startIdx = index + 1
  }
  if (startIdx > endIdx) throw nothingFoldable()

  const nodeIndex = new Map<number, number>()
  nodes.forEach((seq, index) => nodeIndex.set(Number(seq), index))
  const resultSeqByCallId = new Map<string, SessionSeq>()
  for (const event of events) {
    if (event.type !== 'tool/result') continue
    const toolCallId = (event.data as { message?: { toolCallId?: unknown } }).message?.toolCallId
    if (typeof toolCallId === 'string') resultSeqByCallId.set(toolCallId, event.seq)
  }

  // Pair safety, iterated to a fixed point: shrink below an assistant message
  // whose call has no result anywhere (a pending call), extend past a result
  // whose call stays inside (an orphaned result would 400 upstream).
  let changed = true
  while (changed) {
    changed = false
    for (let index = startIdx; index <= endIdx; index += 1) {
      const message = messageOf(eventAt(events, nodes[index]))
      if (message?.role !== 'assistant') continue
      if (callBlocks(message).some(call => !resultSeqByCallId.has(call.id))) {
        endIdx = index - 1
        changed = true
        break
      }
    }
    if (changed) continue
    const last = messageOf(eventAt(events, nodes[endIdx]))
    if (last?.role === 'assistant') {
      for (const call of callBlocks(last)) {
        const resultSeq = resultSeqByCallId.get(call.id)
        if (resultSeq === undefined) continue
        const resultIdx = nodeIndex.get(Number(resultSeq))
        if (resultIdx !== undefined && resultIdx > endIdx) {
          endIdx = resultIdx
          changed = true
        }
      }
    }
  }
  if (endIdx < startIdx) throw nothingFoldable()
  return buildPlan(events, nodes, startIdx, endIdx, options.minFoldChars)
}

/** The turn currently open at the log tail, or null between turns (format rule: a numbered compaction owner must match the open turn). */
function openTurnOf(events: readonly SessionEvent[]): number | null {
  let open: number | null = null
  for (const event of events) {
    if (event.type === 'turn/start') open = (event.data as { turn?: number }).turn ?? null
    else if (event.type === 'turn/end') open = null
  }
  return open
}

/**
 * Append a fold as the compaction checkpoint protocol: lifecycle events, the
 * model-written summary record, the framed checkpoint message replacing the
 * planned range, and the close. Legal mid-turn — the engine's own compaction
 * appends the same shape during the loop.
 * @param session - live or detached session to append to.
 * @param plan - a {@link planFold} plan computed from this session's log.
 * @param summaryBlocks - the model-written summary content.
 * @param meta - summary token estimate and the conversation route that wrote it.
 * @returns the protocol start event and checkpoint message seqs.
 */
export function appendFold(
  session: Session,
  plan: FoldPlan,
  summaryBlocks: readonly ContentBlock[],
  meta: { summaryTokens: number; provider: string; model: string },
): { startEventSeq: SessionSeq; checkpointSeq: SessionSeq } {
  const compactionId = CompactionId(plan.foldId)
  // A mid-turn fold (the compress tool's own case) must own its open turn;
  // null is legal only between turns — the format reader rejects the mismatch.
  // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
  const turn = openTurnOf(session.snapshotEvents())
  const startEvent = session.append('compaction/start', { compactionId, turn })
  const summaryEvent = session.append('compaction/summary', {
    compactionId,
    origin: 'model-fold',
    summary: [...summaryBlocks],
    shadowedRange: { start: plan.startSeq, end: plan.endSeq },
    shadowedSeqs: [...plan.shadowedSeqs],
    shadowedTokenCount: plan.foldedTokens,
    foldedTokens: plan.foldedTokens,
    summaryTokens: meta.summaryTokens,
    provider: meta.provider,
    model: meta.model,
  })
  const checkpoint = session.append('user/message', createUserMessage({
    content: frameFold(summaryBlocks),
    source: compactCheckpointSource(compactionId),
  }), {
    surfaceOp: { op: 'replace', startSeq: plan.startSeq, endSeq: plan.endSeq },
    sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...plan.shadowedSeqs],
  })
  session.append('compaction/end', { compactionId, turn })
  return { startEventSeq: startEvent.seq, checkpointSeq: checkpoint.seq }
}

/** One model-driven fold, derived from the log alone. */
export interface FoldRecord {
  foldId: string
  checkpointSeq: SessionSeq
  shadowedSeqs: SessionSeq[]
  summaryText: string
  foldedTokens: number
  summaryTokens: number
}

/**
 * Derive every model fold from the session log: `compaction/summary` events
 * carrying the `model-fold` origin, joined with their checkpoint messages.
 * Engine compactions (no origin marker) are ignored; an incomplete protocol
 * tail contributes nothing until its checkpoint lands.
 * @param events - complete session log in seq order.
 * @returns folds oldest-first.
 */
export function deriveFoldRecords(events: readonly SessionEvent[]): FoldRecord[] {
  const summaryByFoldId = new Map<string, SessionEvent>()
  const checkpointSeqByFoldId = new Map<string, SessionSeq>()
  for (const event of events) {
    if (event.type === 'compaction/summary') {
      const data = event.data as { compactionId?: unknown; origin?: unknown }
      if (data.origin === 'model-fold' && typeof data.compactionId === 'string') {
        summaryByFoldId.set(data.compactionId, event)
      }
    } else if (event.type === 'user/message') {
      const source = (event.data as { source?: { kind?: unknown; compactionId?: unknown } }).source
      if (source?.kind === 'compact-checkpoint' && typeof source.compactionId === 'string'
        && summaryByFoldId.has(source.compactionId)) {
        checkpointSeqByFoldId.set(source.compactionId, event.seq)
      }
    }
  }
  const records: FoldRecord[] = []
  for (const [foldId, event] of summaryByFoldId) {
    const checkpointSeq = checkpointSeqByFoldId.get(foldId)
    if (checkpointSeq === undefined) continue
    const data = event.data as {
      summary?: ContentBlock[]
      shadowedSeqs?: unknown
      foldedTokens?: unknown
      summaryTokens?: unknown
    }
    records.push({
      foldId,
      checkpointSeq,
      shadowedSeqs: Array.isArray(data.shadowedSeqs) ? data.shadowedSeqs.map(seq => seq as SessionSeq) : [],
      summaryText: (data.summary ?? [])
        .map(block => (typeof (block as { text?: unknown }).text === 'string' ? (block as { text: string }).text : ''))
        .join(''),
      foldedTokens: typeof data.foldedTokens === 'number' ? data.foldedTokens : 0,
      summaryTokens: typeof data.summaryTokens === 'number' ? data.summaryTokens : 0,
    })
  }
  return records.sort((left, right) => Number(left.checkpointSeq) - Number(right.checkpointSeq))
}
