/** Effective-context projection: model-visible rows with their source citations over session events.
 *
 * Reads raw event data (not the derivation rule), so excluded replacements stay
 * visible here — flagged — while the model-side skip lives in core derivation. */

import { estimateMessage } from '@deepseek-ai/dsh-token-meter/estimate'
import { foldSurface } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ContentBlock, Message } from '@deepseek-ai/dsh-llm'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { checkpointSummaryText, isCompactCheckpointMessage } from './checkpoint.ts'
import type { ContextPreview, ContextRow } from './types.ts'

const ROLES: Record<string, ContextRow['role']> = {
  'system/message': 'system',
  'developer/message': 'developer',
  'user/message': 'user',
  'assistant/message': 'assistant',
  'tool/result': 'tool',
}

/**
 * The stored message of a surface event (data layouts differ per event type).
 * @param event - the session event to read.
 * @returns the event's message, or undefined for non-message events.
 */
export function messageOf(event: SessionEvent): Message | undefined {
  switch (event.type) {
    case 'user/message': return event.data
    case 'system/message':
    case 'developer/message':
    case 'assistant/message':
    case 'tool/result': return event.data.message
    default: return undefined
  }
}

function textOf(blocks: readonly ContentBlock[]): string {
  return blocks
    .map(block => block.type === 'text' || block.type === 'reasoning' ? block.text : '')
    .filter(text => text !== '')
    .join('\n')
}

function isExcluded(event: SessionEvent): boolean {
  const marker = (event.data as { contextEdit?: { mode?: string } }).contextEdit
  return marker?.mode === 'excluded'
}

function contextEditMode(event: SessionEvent): string | undefined {
  return (event.data as { contextEdit?: { mode?: string } }).contextEdit?.mode
}

function replaceRange(event: SessionEvent): { startSeq: number; endSeq: number } | undefined {
  const op = event.surfaceOp
  return typeof op === 'object' ? { startSeq: Number(op.startSeq), endSeq: Number(op.endSeq) } : undefined
}

function isReplacement(event: SessionEvent): boolean {
  return replaceRange(event) !== undefined
}

/** The source events a replacement cites, or the shadowed surfaceOp range when it cites none. */
function citedSeqsOf(event: SessionEvent): number[] {
  if (event.sourceEventSeqs !== undefined) return [...event.sourceEventSeqs]
  const range = replaceRange(event)
  if (range === undefined) return []
  const sources: number[] = []
  for (let seq = range.startSeq; seq <= range.endSeq; seq += 1) sources.push(seq)
  return sources
}

/**
 * Project the effective context from a session's events (live snapshot or cold read).
 * @param sessionId - the session id the projection reports.
 * @param events - the session's full event log, live snapshot or cold read.
 * @returns the model-visible rows with their source citations plus the latest request header.
 */
export function previewFromEvents(sessionId: string, events: readonly SessionEvent[]): ContextPreview {
  const { nodes, replacements } = foldSurface(events)
  const rows: ContextRow[] = []
  // fork(context-editor): folds stay readable. A checkpoint row is preceded by
  // the rows it shadowed (flagged `folded`, outside the token total) so the tab
  // shows what unfolding would bring back.
  const shadowedByCheckpoint = new Map<number, number[]>()
  for (const replacement of replacements) {
    shadowedByCheckpoint.set(Number(replacement.seq), replacement.shadowedSeqs.map(Number))
  }
  const checkpointSeqOf = (candidate: SessionEvent | undefined): number | undefined => {
    const message = candidate === undefined ? undefined : messageOf(candidate)
    return message !== undefined && isCompactCheckpointMessage(message) ? Number(candidate?.seq) : undefined
  }
  for (const seq of nodes) {
    const event = events[seq]
    const message = event === undefined ? undefined : messageOf(event)
    if (event === undefined || message === undefined) continue
    const replaced = isReplacement(event)
    const excluded = isExcluded(event)
    const editMode = contextEditMode(event)
    // fork(context-editor): a fabricated entry (the Context tab's insert)
    // shows its own badge; its Restore reverts the whole insert.
    const inserted = replaced
      && editMode === 'inserted'
    const checkpoint = isCompactCheckpointMessage(message)
    // A Context Editor edit/insert, a checkpoint, or a content-only tool-result
    // rewrite carries the edited/restore affordance. A normal system or
    // developer prompt update is an unmarked replacement and is not an edit.
    const editReplacement = replaced && (checkpoint || editMode === 'edited' || editMode === 'inserted' || event.type === 'tool/result')
    // The range fallback cites the shadowed SURFACE nodes only. Rows
    // whose cited sources chain into another replacement are restores: their
    // "originals" were already re-materialized, so no undo is offered. A user
    // edit of a replacement is not a restore: its cited target is the pre-edit
    // version to undo.
    const sources = replaced
      ? citedSeqsOf(event).filter(candidate => messageOf(events[candidate] ?? { type: 'turn/start', data: {} } as never) !== undefined)
      : undefined
    const chainsIntoRestore = !(editMode === 'edited' && !checkpoint)
      && sources !== undefined
      && sources.some(candidate => isReplacement(events[candidate] ?? { type: 'turn/start', data: {} } as never))
    const citedSeqs = sources !== undefined && sources.length > 0 && !chainsIntoRestore ? sources : undefined
    // The excluded stub shows what it removed: the cited originals' text, read
    // straight from the raw log (they are no longer surface nodes themselves).
    const excludesText = excluded && citedSeqs !== undefined
      ? citedSeqs
        .map(candidate => messageOf(events[candidate] ?? { type: 'turn/start', data: {} } as never))
        .filter((cited): cited is Message => cited !== undefined)
        .map(cited => textOf(cited.content))
        .filter(text => text !== '')
        .join('\n')
      : undefined
    // A compaction checkpoint row (engine compaction, the model's compress
    // tool, the tab's own Condense) reads as its summary alone: the framing
    // boilerplate around it is structural, and the summary is what the tab
    // previews, searches, and edits.
    const summary = checkpoint ? checkpointSummaryText(message.content) : undefined
    if (checkpoint) {
      // An edited checkpoint is an edit replacement, not a fresh fold: its row
      // shows alone, exactly like any edited row shows without its original.
      const editMarker = (event.data as { contextEdit?: { mode?: string } }).contextEdit?.mode
      const shadowed = editMarker === undefined ? shadowedByCheckpoint.get(seq) : undefined
      if (shadowed !== undefined) {
        for (const shadowedSeq of shadowed) {
          const shadowedEvent = events[shadowedSeq]
          const shadowedMessage = shadowedEvent === undefined ? undefined : messageOf(shadowedEvent)
          if (shadowedEvent === undefined || shadowedMessage === undefined) continue
          const shadowedIsCheckpoint = isCompactCheckpointMessage(shadowedMessage)
          const shadowedSummary = shadowedIsCheckpoint ? checkpointSummaryText(shadowedMessage.content) : undefined
          rows.push({
            seq: shadowedSeq,
            role: ROLES[shadowedEvent.type] ?? 'user',
            text: shadowedSummary ?? textOf(shadowedMessage.content),
            blocks: shadowedMessage.content as unknown as JsonValue[],
            excluded: false,
            folded: true,
            ...(shadowedIsCheckpoint ? { checkpoint: true } : {}),
            estimateTokens: estimateMessage(shadowedMessage),
          })
        }
      }
    }
    // fork(context-editor): rows a restore put back cite the checkpoint they
    // undid (restore appends cite their covering checkpoint) — that link is
    // the Re-fold affordance. Excluded stubs and checkpoint rows themselves
    // keep their own affordances instead.
    let refoldFrom: number | undefined
    if (!checkpoint && !excluded && event.sourceEventSeqs !== undefined) {
      for (const candidate of event.sourceEventSeqs) {
        const found = checkpointSeqOf(events[Number(candidate)])
        if (found !== undefined) {
          refoldFrom = found
          break
        }
      }
    }
    rows.push({
      seq,
      role: ROLES[event.type] ?? 'user',
      text: summary ?? textOf(message.content),
      blocks: message.content as unknown as JsonValue[],
      excluded,
      ...(replaced && citedSeqs !== undefined
        ? excluded
          ? { excludes: citedSeqs }
          : editReplacement ? { editedFrom: citedSeqs } : {}
        : {}),
      ...(inserted ? { inserted: true } : {}),
      ...(summary !== undefined ? { checkpoint: true } : {}),
      ...(excludesText !== undefined && excludesText !== '' ? { excludesText } : {}),
      ...(refoldFrom !== undefined ? { refoldFrom } : {}),
      estimateTokens: estimateMessage(message),
    })
  }
  let config: { [key: string]: JsonValue } = {}
  let tools: JsonValue[] | undefined
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'request/header') continue
    config = { ...event.data.header.config }
    tools = event.data.header.tools === undefined ? undefined : ([...event.data.header.tools] as unknown as JsonValue[])
    break
  }
  return {
    sessionId,
    rows,
    totalTokens: rows.reduce((sum, row) => sum + (row.folded === true ? 0 : row.estimateTokens), 0),
    config,
    ...tools === undefined ? {} : { tools },
  }
}
