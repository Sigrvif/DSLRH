/** Re-fold a restored checkpoint: put the stored frame back over the restored
 * rows without a model call (fork context-editor).
 *
 * Restoring a compaction checkpoint re-materializes its originals; this is the
 * reverse. The stored checkpoint's exact content is re-applied as a fresh fold
 * through the official compaction event protocol (start → summary → framed
 * checkpoint → end), the same durable shape condense.ts writes — with the
 * stored summary instead of a fresh one. The protocol group matters twice
 * over: the token meter's shadow-price claim (`shadowedTokenCount`) is what
 * prices the fold out of the projected occupancy, and the fold consumers
 * (`decompress`, `search_context`) key on the same event shapes. */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { compactCheckpointSource, CompactionId } from '@deepseek-ai/dsh-compaction'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { estimateMessage } from '@deepseek-ai/dsh-token-meter/estimate'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { checkpointFrameOf, isCompactCheckpointMessage } from './checkpoint.ts'
import { applyOperations, turnOpen } from './edits.ts'
import { messageOf } from './projection.ts'
import { readEvents } from './condense.ts'

/** The provider/model route recorded on the original `compaction/summary` event, copied for attribution. */
interface SummaryRoute {
  provider: string
  model: string
}

function summaryRouteOf(events: readonly SessionEvent[], checkpointSeq: number): SummaryRoute | undefined {
  const checkpoint = events[checkpointSeq]
  for (const candidate of checkpoint?.sourceEventSeqs ?? []) {
    const event = events[Number(candidate)]
    if (event?.type !== 'compaction/summary') continue
    const data = event.data as { provider?: unknown; model?: unknown }
    if (typeof data.provider === 'string' && typeof data.model === 'string') {
      return { provider: data.provider, model: data.model }
    }
  }
  return undefined
}

/**
 * The last recorded request route (exported for the insert batch — fork context-editor).
 * @param events - the session's event log to scan.
 * @returns the recorded provider/model route, or undefined when no request header exists.
 */
export function lastRequestRoute(events: readonly SessionEvent[]): SummaryRoute | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'request/header') continue
    const config = event.data.header.config as { provider?: unknown; model?: unknown }
    if (typeof config.provider === 'string' && typeof config.model === 'string') {
      return { provider: config.provider, model: config.model }
    }
  }
  return undefined
}

/**
 * Re-apply a restored compaction checkpoint over its restored rows.
 * @param ctx - the host context.
 * @param sessionId - the session id whose restored rows fold back.
 * @param startSeq - first log seq of the restored range to fold.
 * @param endSeq - last log seq of the restored range to fold.
 * @param checkpointSeq - log seq of the restored checkpoint whose frame is re-applied.
 */
export async function refoldRange(
  ctx: Context,
  sessionId: SessionId,
  startSeq: number,
  endSeq: number,
  checkpointSeq: number,
): Promise<void> {
  const events = await readEvents(ctx, sessionId)
  if (turnOpen(events)) {
    throw new RemoteError('context-editor/busy', `session '${sessionId}' has an open turn`, { sessionId })
  }
  const checkpoint = events[checkpointSeq]
  const message = checkpoint === undefined ? undefined : messageOf(checkpoint)
  if (message === undefined || !isCompactCheckpointMessage(message)) {
    throw new RemoteError('context-editor/bad-range', `event ${String(checkpointSeq)} is not a compaction checkpoint`, { sessionId, startSeq: checkpointSeq, endSeq: checkpointSeq })
  }
  // The summary payload for the protocol's summary event is the frame's middle
  // blocks; an unframed checkpoint has nothing to re-apply faithfully.
  if (checkpointFrameOf(message.content) === undefined) {
    throw new RemoteError('context-editor/bad-range', `the checkpoint at ${String(checkpointSeq)} carries no readable summary frame`, { sessionId, startSeq: checkpointSeq, endSeq: checkpointSeq })
  }
  const region: SessionEvent[] = []
  for (let seq = startSeq; seq <= endSeq; seq += 1) {
    const event = events[seq]
    if (event !== undefined && messageOf(event) !== undefined) region.push(event)
  }
  if (region.length === 0) {
    throw new RemoteError('context-editor/bad-range', `range ${String(startSeq)}..${String(endSeq)} covers no message events`, { sessionId, startSeq, endSeq })
  }
  // The recorded route is attribution only — a re-fold runs no model — so it
  // rides along when known and is omitted otherwise.
  const route = summaryRouteOf(events, checkpointSeq) ?? lastRequestRoute(events)
  const compactionId = CompactionId(randomUUID())
  const shadowedSeqs = region.map(event => event.seq)
  const regionMessages = region.map(event => messageOf(event))
    .filter((regionMessage): regionMessage is NonNullable<ReturnType<typeof messageOf>> => regionMessage !== undefined)
  const shadowedTokenCount = regionMessages.reduce((sum, regionMessage) => sum + estimateMessage(regionMessage), 0)
  await applyOperations(ctx, sessionId, (current, append) => {
    void current
    const startEvent = append({
      type: 'compaction/start',
      data: { compactionId, turn: null },
    })
    const summaryEvent = append({
      type: 'compaction/summary',
      data: {
        compactionId,
        summary: [...message.content.slice(1, -1)],
        shadowedRange: { start: startSeq, end: endSeq },
        shadowedSeqs,
        shadowedTokenCount,
        ...(route !== undefined ? { provider: route.provider, model: route.model } : {}),
        rawOutput: [...message.content.slice(1, -1)],
        llmStreamCall: false,
      },
    })
    append({
      type: 'user/message',
      data: createUserMessage({
        content: [...message.content],
        source: compactCheckpointSource(compactionId),
      }),
      surfaceOp: { op: 'replace', startSeq, endSeq },
      sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...shadowedSeqs],
    })
    append({ type: 'compaction/end', data: { compactionId } })
  })
}
