/** Insert new context entries at a chosen surface position (fork context-editor).
 *
 * The surface fold can only replace a range with one event and append at the
 * end, so an insertion after row X rewrites the tail run `[X..last]`: the
 * inserted entry takes the replace slot (marked `inserted`, citing the shadowed
 * run), and every shadowed original re-materializes as a citing copy after it —
 * the surface, i.e. what the model reads, is exactly the intended sequence. A
 * `compaction/prune` shadow price immediately precedes the replace so the token
 * meter prices the removal; the new entry and the copies are plain appends and
 * add their own tokens.
 *
 * A TOOL entry is a synthetic pair: an assistant message holding one tool-call
 * block (fresh call id) immediately followed by its result — providers accept
 * a result only next to its call, and the pair travels together. The pair's
 * assistant carries a fresh turn with a full boundary envelope so the client
 * renders it as its own little turn instead of hijacking an existing step. */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import { createAssistantMessage, createMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { foldSurface } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { estimateMessage } from '@deepseek-ai/dsh-token-meter/estimate'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { applyOperations, turnOpen } from './edits.ts'
import type { Replacement } from './edits.ts'
import type { InsertEntry } from './types.ts'
import { messageOf } from './projection.ts'
import { reMaterialized } from './restore.ts'
import { readEvents } from './condense.ts'
import { lastRequestRoute } from './refold.ts'

function textBlock(text: string): ContentBlock {
  return { type: 'text', text }
}

function insertMarker(): Record<string, unknown> {
  return { contextEdit: { mode: 'inserted' } }
}

function maxTurn(events: readonly SessionEvent[]): number {
  let max = 0
  for (const event of events) {
    const turn: unknown = (event.data as { turn?: unknown } | undefined)?.turn
    if (typeof turn === 'number' && Number.isSafeInteger(turn) && turn > max) max = turn
  }
  return max
}

/** The assistant message's attributed model source: the last real request's
 * route when the session has one, else a placeholder satisfying the reload
 * shape check for sessions that were seeded without any request. */
function assistantSource(events: readonly SessionEvent[]): { provider: string; model: string } {
  const route = lastRequestRoute(events)
  return route ?? { provider: 'inserted', model: 'inserted' }
}

/** The replace-slot event for one entry, shadowing [startSeq..endSeq]. */
function slotReplacement(events: readonly SessionEvent[], entry: InsertEntry, startSeq: number, endSeq: number): Replacement {
  const surfaceOp = { op: 'replace' as const, startSeq, endSeq }
  if (entry.role === 'user') {
    return {
      type: 'user/message',
      data: { ...createUserMessage({ content: [textBlock(entry.text)], source: { kind: 'user' } }), ...insertMarker() },
      surfaceOp,
      sourceEventSeqs: tailSeqsBetween(startSeq, endSeq),
    }
  }
  const turn = maxTurn(events) + 1

  const tool = entry.role === 'tool'
    ? entry.tool
    : undefined
  if (tool === undefined) {
    return {
      type: 'assistant/message',
      data: {
        turn,
        step: 1,
        stream: [],
        message: createAssistantMessage({ content: [textBlock(entry.text)], source: assistantSource(events) }),
        ...insertMarker(),
      },
      surfaceOp,
      sourceEventSeqs: tailSeqsBetween(startSeq, endSeq),
    }
  }
  const callId = randomUUID()
  const callBlock = { type: 'tool-call', id: callId, name: tool.name, arguments: tool.arguments } as ContentBlock
  return {
    type: 'assistant/message',
    data: {
      turn,
      step: 1,
      stream: [],
      // The assistant factory's input excludes tool-call blocks (those arrive
      // from the model stream); the generic constructor accepts the full union.
      message: createMessage({
        role: 'assistant',
        content: [callBlock],
        source: { kind: 'model', ...assistantSource(events) },
      }),
      ...insertMarker(),
    },
    surfaceOp,
    sourceEventSeqs: tailSeqsBetween(startSeq, endSeq),
  }
}

function tailSeqsBetween(startSeq: number, endSeq: number): number[] {
  const seqs: number[] = []
  for (let seq = Math.min(startSeq, endSeq); seq <= Math.max(startSeq, endSeq); seq += 1) seqs.push(seq)
  return seqs
}

/** The log-only events that complete an inserted assistant/tool entry: the
 * pair's result (the boundary envelope is appended around the whole batch). */
function followUps(entry: InsertEntry, slot: SessionEvent): Replacement[] {
  if (entry.role !== 'tool') return []
  const turn = (slot.data as { turn?: unknown }).turn
  if (typeof turn !== 'number') return []
  const toolResult: Replacement[] = [{
    type: 'tool/result',
    data: {
      turn,
      step: 1,
      message: createToolResultMessage({
        callId: ((slot.data as { message?: { content?: readonly ContentBlock[] } }).message?.content
          ?.find((block): block is ContentBlock & { id: string } => block.type === 'tool-call')?.id ?? '') as ToolCallId,
        content: [textBlock(entry.text)],
        isError: entry.tool?.isError === true,
      }),
    },
    surfaceOp: 'append',
    sourceEventSeqs: [slot.seq],
  }]
  return [
    { type: 'turn/start', data: { turn } },
    { type: 'step/start', data: { turn, step: 1 } },
    ...toolResult,
    { type: 'step/end', data: { turn, step: 1 } },
    { type: 'turn/end', data: { turn, reason: { kind: 'stop' } } },
  ]
}

function validateEntry(entry: InsertEntry): void {
  // The role arrives over the wire: the runtime guard validates the untrusted
  // string even though the static type promises the union.
  if (!(['user', 'assistant', 'tool'] as const).includes(entry.role)) {
    throw new RemoteError('context-editor/bad-param', `unknown insert role '${entry.role as string}'`, { field: 'role' })
  }
  if (typeof entry.text !== 'string') {
    throw new RemoteError('context-editor/bad-param', 'an insert entry requires text', { field: 'text' })
  }
  if (entry.role !== 'tool') return
  const tool = entry.tool
  if (tool === undefined || typeof tool.name !== 'string' || tool.name === '') {
    throw new RemoteError('context-editor/bad-param', 'a tool entry requires a tool name', { field: 'name' })
  }
  let argumentsRaw: unknown
  try {
    argumentsRaw = JSON.parse(tool.arguments)
  } catch {
    throw new RemoteError('context-editor/bad-param', 'the tool arguments are not valid JSON', { field: 'arguments' })
  }
  if (typeof argumentsRaw !== 'object' || argumentsRaw === null || Array.isArray(argumentsRaw)) {
    throw new RemoteError('context-editor/bad-param', 'the tool arguments must be a JSON object', { field: 'arguments' })
  }
}

/**
 * Insert one new entry after a surface row: the tail run from that row
 * re-materializes behind the inserted entry so the surface reads exactly the
 * intended sequence.
 * @param ctx - the host context.
 * @param sessionId - the session id whose context gains the entry.
 * @param afterSeq - log seq of the surface row to insert after.
 * @param entry - the entry to insert (role, text, tool fields for `tool`).
 */
export async function insertEntries(
  ctx: Context,
  sessionId: SessionId,
  afterSeq: number,
  entry: InsertEntry,
): Promise<void> {
  const events = await readEvents(ctx, sessionId)
  if (turnOpen(events)) {
    throw new RemoteError('context-editor/busy', `session '${sessionId}' has an open turn`, { sessionId })
  }
  validateEntry(entry)
  const { nodes } = foldSurface(events)
  const anchorIdx = nodes.findIndex(seq => Number(seq) === afterSeq)
  if (anchorIdx < 0) {
    throw new RemoteError('context-editor/bad-range', `seq ${String(afterSeq)} is not a current surface row`, { sessionId, startSeq: afterSeq, endSeq: afterSeq })
  }
  const headEvent = events[nodes[0] as number]
  if (anchorIdx === 0 && headEvent !== undefined && messageOf(headEvent)?.role === 'system') {
    throw new RemoteError('context-editor/bad-range', 'cannot insert after the system prompt', { sessionId, startSeq: afterSeq, endSeq: afterSeq })
  }
  const tailSeqs = [...nodes].slice(anchorIdx).map(Number)
  const lastSeq = tailSeqs.at(-1) as number
  const shadowed = tailSeqs
    .map(seq => events[seq])
    .filter((event): event is SessionEvent => event !== undefined && messageOf(event) !== undefined)
  const shadowedTokens = shadowed.reduce((sum, event) => {
    const message = messageOf(event)
    return message === undefined ? sum : sum + estimateMessage(message)
  }, 0)
  // The envelope's opening boundaries precede the prune: the shadow-price
  // claim must be the IMMEDIATE predecessor of the replace it prices.
  const turn = entry.role === 'user' ? undefined : maxTurn(events) + 1
  const envelopeHead: Replacement[] = entry.role === 'user' ? [] : [
    { type: 'turn/start', data: { turn } },
    { type: 'step/start', data: { turn, step: 1 } },
  ]
  const envelopeTail: Replacement[] = entry.role === 'user' ? [] : [
    { type: 'step/end', data: { turn, step: 1 } },
    { type: 'turn/end', data: { turn, reason: { kind: 'stop' } } },
  ]
  await applyOperations(ctx, sessionId, (current, append) => {
    void current
    for (const boundary of envelopeHead) append(boundary)
    append({
      type: 'compaction/prune',
      data: {
        shadowedRange: { start: afterSeq, end: lastSeq },
        shadowedSeqs: tailSeqs,
        shadowedTokenCount: shadowedTokens,
      },
    })
    const slot = append(slotReplacement(events, entry, afterSeq, lastSeq))
    for (const followUp of followUps(entry, slot)) append(followUp)
    for (const boundary of envelopeTail) append(boundary)
    for (const original of shadowed) {
      append(reMaterialized([original], slot, 'append'))
    }
  })
}
