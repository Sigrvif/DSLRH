/** refoldRange: re-apply a restored checkpoint's stored frame over its restored rows. */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { compactCheckpointSource, CompactionId } from '@deepseek-ai/dsh-compaction'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { createMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { expandCheckpoint } from '../src/restore.ts'
import { refoldRange } from '../src/refold.ts'
import { previewFromEvents } from '../src/projection.ts'

const roots: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function mounted() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-context-editor-refold-'))
  roots.push(root)
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root: join(root, `storage-${contexts.length}`) })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  return { ctx }
}

function framedContent(summaryText: string): ContentBlock[] {
  return [
    { type: 'text', text: 'Auto checkpoint preamble.\n\n<compacted-summary>' },
    { type: 'text', text: summaryText },
    { type: 'text', text: '</compacted-summary>' },
  ]
}

/** One question/answer turn (no trailing input), folded under a framed checkpoint. */
function foldedConversation(ctx: Context, id: SessionId) {
  const session = ctx.sessions.create(id)
  session.append('turn/start', { turn: 1 })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'question one' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('assistant/message', {
    turn: 1,
    step: 1,
    stream: [],
    message: createMessage({
      role: 'assistant',
      content: [{ type: 'text', text: 'answer one' }],
      source: { kind: 'model', provider: 'm', model: 'm' },
    }),
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'stop' } as never })
  const userSeq = session.surface.nodes[0]!
  const assistantSeq = session.surface.nodes[1]!
  const summary = createMessage({
    role: 'user',
    content: framedContent('summary of the turn'),
    source: compactCheckpointSource(CompactionId('cp-1')),
  })
  const startEvent = session.append('compaction/start', { compactionId: CompactionId('cp-1'), turn: null })
  const summaryEvent = session.append('compaction/summary', {
    compactionId: CompactionId('cp-1'),
    summary: [{ type: 'text', text: 'summary of the turn' }],
    shadowedRange: { start: userSeq, end: assistantSeq },
    shadowedSeqs: [userSeq, assistantSeq],
    shadowedTokenCount: 10,
    provider: 'm',
    model: 'm',
    rawOutput: [{ type: 'text', text: 'summary of the turn' }],
  } as never)
  session.append('user/message', summary, {
    surfaceOp: { op: 'replace', startSeq: userSeq, endSeq: assistantSeq },
    sourceEventSeqs: [startEvent.seq, summaryEvent.seq, userSeq, assistantSeq],
  })
  session.append('compaction/end', { compactionId: CompactionId('cp-1'), turn: null })
  return { session, checkpointSeq: Number(session.surface.nodes.at(-1)), userSeq, assistantSeq }
}

function previewOf(ctx: Context, id: SessionId) {
  const session = ctx.sessions.get(id)!
  return previewFromEvents(String(id), session.snapshotEvents())
}

describe('refoldRange', () => {
  it('puts a restored checkpoint back: stored frame verbatim, fresh fold protocol', async () => {
    const { ctx } = await mounted()
    const id = SessionId('refold-frame')
    const { checkpointSeq } = foldedConversation(ctx, id)
    await expandCheckpoint(ctx, id, checkpointSeq)
    // The restored rows cite the checkpoint they undid.
    const restored = previewOf(ctx, id)
    expect(restored.rows.map(row => row.text)).toEqual(['question one', 'answer one'])
    expect(restored.rows.map(row => row.refoldFrom)).toEqual([checkpointSeq, checkpointSeq])
    const restoredRange = restored.rows.map(row => row.seq)
    const rangeStart = restoredRange[0]!
    const rangeEnd = restoredRange.at(-1)!
    await refoldRange(ctx, id, rangeStart, rangeEnd, checkpointSeq)
    // The projection folds again: originals beneath the checkpoint row.
    const refolded = previewOf(ctx, id)
    expect(refolded.rows.map(row => row.text)).toEqual(['question one', 'answer one', 'summary of the turn'])
    expect(refolded.rows.map(row => row.folded)).toEqual([true, true, undefined])
    // The live model input is exactly the framed checkpoint.
    const session = ctx.sessions.get(id)!
    expect(session.deriveMessages()).toHaveLength(1)
    // The re-applied checkpoint carries the stored content verbatim under a fresh id.
    const events = session.snapshotEvents()
    const newCheckpointSeq = Number(session.surface.nodes.at(-1))
    const newCheckpoint = events[newCheckpointSeq]?.data as { content?: ContentBlock[]; source?: { kind?: string; compactionId?: string } }
    const storedMessage = events[checkpointSeq]?.data as { content?: ContentBlock[] }
    expect(newCheckpoint?.content).toEqual(storedMessage?.content)
    expect(newCheckpoint?.source?.kind).toBe('compact-checkpoint')
    expect(newCheckpoint?.source?.compactionId).not.toBe('cp-1')
    // The protocol group prices the fold: start → summary (claim) → checkpoint → end.
    const freshId = newCheckpoint?.source?.compactionId
    const protocol = events.filter((event): event is SessionEvent => event.type.startsWith('compaction/')
      && (event.data as { compactionId?: unknown }).compactionId === freshId)
    expect(protocol.map(event => event.type)).toEqual(['compaction/start', 'compaction/summary', 'compaction/end'])
    const summaryData = protocol[1]?.data as {
      compactionId?: string
      shadowedSeqs?: number[]
      shadowedTokenCount?: number
      summary?: ContentBlock[]
      provider?: string
      model?: string
    }
    expect(summaryData?.compactionId).toBe(newCheckpoint?.source?.compactionId)
    expect(summaryData?.shadowedSeqs).toEqual(restoredRange)
    expect(summaryData?.shadowedTokenCount).toBeGreaterThan(0)
    expect(summaryData?.provider).toBe('m')
    expect(summaryData?.model).toBe('m')
    // The summary payload is the stored frame's middle block.
    expect((summaryData?.summary?.[0] as { text?: string })?.text).toBe('summary of the turn')
    // The checkpoint's citations cover the protocol events and the shadowed rows.
    const surfaceEvent = events[newCheckpointSeq]
    expect(surfaceEvent?.sourceEventSeqs?.slice(0, 2)).toEqual([protocol[0]?.seq, protocol[1]?.seq])
    expect(surfaceEvent?.surfaceOp).toEqual({ op: 'replace', startSeq: rangeStart, endSeq: rangeEnd })
  })

  it('refuses to re-fold from a non-checkpoint event', async () => {
    const { ctx } = await mounted()
    const id = SessionId('refold-not-checkpoint')
    const { session, checkpointSeq, userSeq } = foldedConversation(ctx, id)
    await expandCheckpoint(ctx, id, checkpointSeq)
    const plainSeq = userSeq
    const events = session.snapshotEvents()
    expect((events[plainSeq] as { type?: string }).type).toBe('user/message')
    await expect(refoldRange(ctx, id, plainSeq, plainSeq, plainSeq))
      .rejects.toMatchObject({ code: 'context-editor/bad-range' })
  })

  it('refuses a range covering no message events', async () => {
    const { ctx } = await mounted()
    const id = SessionId('refold-empty')
    const { session, checkpointSeq } = foldedConversation(ctx, id)
    await expandCheckpoint(ctx, id, checkpointSeq)
    const events = session.snapshotEvents()
    // A lone turn boundary is log-only: no message events in the range.
    const boundary = events.findIndex(event => event.type === 'turn/end')
    await expect(refoldRange(ctx, id, boundary, boundary, checkpointSeq))
      .rejects.toThrow(/covers no message events/u)
  })

  it('refuses while the session holds an open turn', async () => {
    const { ctx } = await mounted()
    const id = SessionId('refold-busy')
    const { session, checkpointSeq } = foldedConversation(ctx, id)
    await expandCheckpoint(ctx, id, checkpointSeq)
    session.append('turn/start', { turn: 2 })
    await expect(refoldRange(ctx, id, 0, checkpointSeq, checkpointSeq))
      .rejects.toMatchObject({ code: 'context-editor/busy' })
  })
})
