/** Restore operations: in-place expansion of edits/exclusions/checkpoints, branch fallback. */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { compactCheckpointSource, CompactionId } from '@deepseek-ai/dsh-compaction'
import { createMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { SessionId } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { editMessage, excludeRange } from '../src/edits.ts'
import { previewFromEvents } from '../src/projection.ts'
import { refoldRange } from '../src/refold.ts'
import { createRecoveryBranch, expandCheckpoint, restoreRange } from '../src/restore.ts'

const roots: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function mounted(persistenceRoot?: string) {
  const root = persistenceRoot ?? await mkdtemp(join(tmpdir(), 'dsh-context-editor-restore-'))
  if (persistenceRoot === undefined) roots.push(root)
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root: join(root, `storage-${contexts.length}`) })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  return { ctx }
}

function questionTurn(ctx: Context, id: Parameters<Context['sessions']['create']>[0], trailing = true) {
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
  if (trailing) {
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'question two' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
  }
  return session
}

function texts(session: ReturnType<Context['sessions']['create']>): string[] {
  return previewFromEvents('restore', session.snapshotEvents()).rows.map(row => row.text)
}

describe('restoreRange', () => {
  it('restores a single edited message in place', async () => {
    const { ctx } = await mounted()
    const session = questionTurn(ctx, SessionId('restore-edit'))
    const userSeq = session.surface.nodes[0]!
    await editMessage(ctx, SessionId('restore-edit'), userSeq, { text: 'edited' })
    expect(texts(session)[0]).toBe('edited')
    await restoreRange(ctx, SessionId('restore-edit'), userSeq, userSeq)
    expect(texts(session)[0]).toBe('question one')
    expect(texts(session)).toHaveLength(3)
  })

  it('restores a tail range exclusion in place when the replacement is the last node', async () => {
    const { ctx } = await mounted()
    const session = questionTurn(ctx, SessionId('restore-tail'), false)
    const assistantSeq = session.surface.nodes[1]!
    await excludeRange(ctx, SessionId('restore-tail'), assistantSeq, assistantSeq)
    // The preview keeps excluded rows visible (flagged); the model no longer sees them.
    expect(texts(session)).toEqual(['question one', ''])
    await restoreRange(ctx, SessionId('restore-tail'), assistantSeq, assistantSeq)
    expect(texts(session)).toEqual(['question one', 'answer one'])
  })

  it('demands a branch for a mid-history multi-original restoration', async () => {
    const { ctx } = await mounted()
    const session = questionTurn(ctx, SessionId('restore-mid'))
    const userSeq = session.surface.nodes[0]!
    const assistantSeq = session.surface.nodes[1]!
    await excludeRange(ctx, SessionId('restore-mid'), userSeq, assistantSeq)
    // question two (the tail node) makes the 2-original replacement mid-history.
    await expect(restoreRange(ctx, SessionId('restore-mid'), userSeq, assistantSeq))
      .rejects.toMatchObject({ code: 'context-editor/requires-branch' })
  })

  it('restores a single original mid-history in place', async () => {
    const { ctx } = await mounted()
    const session = questionTurn(ctx, SessionId('restore-mid-single'))
    const assistantSeq = session.surface.nodes[1]!
    await excludeRange(ctx, SessionId('restore-mid-single'), assistantSeq, assistantSeq)
    await restoreRange(ctx, SessionId('restore-mid-single'), assistantSeq, assistantSeq)
    expect(texts(session)).toEqual(['question one', 'answer one', 'question two'])
  })

  it('survives a restart: restoring an edited assistant message reaches a cold reader', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-context-editor-restore-restart-'))
    roots.push(root)
    const writer = await mounted(join(root, 'persist'))
    const session = writer.ctx.sessions.create(SessionId('restore-cold'), { meta: { cwd: root } })
    // The write handle must exist before the events: pre-handle appends are never routed.
    const writeHandle = await writer.ctx.sessionPersistence.create(session.header)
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
    await writer.ctx.sessions.flush(session)
    const assistantSeq = session.surface.nodes[1]!
    await editMessage(writer.ctx, SessionId('restore-cold'), assistantSeq, { text: 'edited for cold' })
    await restoreRange(writer.ctx, SessionId('restore-cold'), assistantSeq, assistantSeq)
    const reader = await mounted(join(root, 'persist'))
    const handle = await reader.ctx.sessionPersistence.open(SessionId('restore-cold'), 'read')
    try {
      const { events } = await handle.read()
      const preview = previewFromEvents('restore-cold', events)
      expect(preview.rows.some(row => row.text === 'answer one')).toBe(true)
      expect(preview.rows.some(row => row.text === 'edited for cold')).toBe(false)
    } finally {
      await handle.close()
      void writeHandle
    }
  })
})

describe('createRecoveryBranch', () => {
  it('refuses to restore a restore and offers no source citation for the restored row', async () => {
    const { ctx } = await mounted()
    questionTurn(ctx, SessionId('restore-restore'))
    const session = ctx.sessions.get(SessionId('restore-restore'))!
    const userSeq = session.surface.nodes[0]!
    await editMessage(ctx, SessionId('restore-restore'), userSeq, { text: 'edited question' })
    // The edit replacement is whatever surface event now covers the original row.
    const editedSeq = session.snapshotEvents()
      .find(event => typeof event.surfaceOp === 'object' && event.surfaceOp !== null
        && Number(event.surfaceOp.startSeq) <= userSeq && Number(event.surfaceOp.endSeq) >= userSeq)!.seq
    await restoreRange(ctx, SessionId('restore-restore'), userSeq, userSeq)
    // The restored row keeps the original text and carries no undo affordance.
    const preview = previewFromEvents('restore-restore', session.snapshotEvents())
    const restoredRow = preview.rows.find(row => row.text === 'question one')
    expect(restoredRow).toBeDefined()
    expect(restoredRow?.editedFrom).toBeUndefined()
    expect(restoredRow?.excludes).toBeUndefined()
    // Restoring the restored row again targets nothing (the UI's fallback)…
    const restoredSeq = restoredRow!.seq
    await expect(restoreRange(ctx, SessionId('restore-restore'), restoredSeq, restoredSeq))
      .rejects.toThrow(/no replacement shadows/u)
    // …and going through the intermediate edit's event is refused outright
    // instead of re-applying the edit and duplicating the original.
    await expect(restoreRange(ctx, SessionId('restore-restore'), editedSeq, editedSeq))
      .rejects.toThrow(/already restores earlier edits/u)
  })

  it('forks a child whose log ends at the boundary', async () => {
    const { ctx } = await mounted()
    const session = questionTurn(ctx, SessionId('recovery'))
    const assistantSeq = session.surface.nodes[1]!
    const childId = await createRecoveryBranch(ctx, SessionId('recovery'), assistantSeq - 1)
    const child = ctx.sessions.get(childId)
    expect(child).toBeDefined()
    expect(child?.header.isSeeded).toBe(true)
    expect(texts(child!)).toEqual(['question one'])
  })
})

describe('expandCheckpoint', () => {
  it('expands a tail compaction checkpoint back to its originals', async () => {
    const { ctx } = await mounted()
    const session = questionTurn(ctx, SessionId('expand-cp'), false)
    const userSeq = session.surface.nodes[0]!
    const assistantSeq = session.surface.nodes[1]!
    const summary = createMessage({
      role: 'user',
      content: [{ type: 'text', text: 'summary of the turn' }],
      source: compactCheckpointSource(CompactionId('cp-1')),
    })
    session.append('compaction/start', { compactionId: CompactionId('cp-1'), turn: 1 })
    session.append('compaction/summary', {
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
      sourceEventSeqs: [userSeq, assistantSeq],
    })
    session.append('compaction/end', { compactionId: CompactionId('cp-1'), turn: null })
    // The fold keeps its originals readable above the checkpoint row.
    expect(texts(session)).toEqual(['question one', 'answer one', 'summary of the turn'])
    await expandCheckpoint(ctx, SessionId('expand-cp'), session.surface.nodes[0]!)
    expect(texts(session)).toEqual(['question one', 'answer one'])
  })

  it('expands an edited checkpoint through its edit citation to the originals', async () => {
    const { ctx } = await mounted()
    const session = questionTurn(ctx, SessionId('expand-edited-cp'), false)
    const userSeq = session.surface.nodes[0]!
    const assistantSeq = session.surface.nodes[1]!
    session.append('compaction/start', { compactionId: CompactionId('cp-edit-1'), turn: 1 })
    session.append('compaction/summary', {
      compactionId: CompactionId('cp-edit-1'),
      summary: [{ type: 'text', text: 'summary of the turn' }],
      shadowedRange: { start: userSeq, end: assistantSeq },
      shadowedSeqs: [userSeq, assistantSeq],
      shadowedTokenCount: 10,
      provider: 'm',
      model: 'm',
      rawOutput: [{ type: 'text', text: 'summary of the turn' }],
    } as never)
    session.append('user/message', createMessage({
      role: 'user',
      content: [
        { type: 'text', text: 'Preamble.\n\n<compacted-summary>' },
        { type: 'text', text: 'summary of the turn' },
        { type: 'text', text: '</compacted-summary>' },
      ],
      source: compactCheckpointSource(CompactionId('cp-edit-1')),
    }), {
      surfaceOp: { op: 'replace', startSeq: userSeq, endSeq: assistantSeq },
      sourceEventSeqs: [userSeq, assistantSeq],
    })
    session.append('compaction/end', { compactionId: CompactionId('cp-edit-1'), turn: null })
    const checkpointSeq = Number(session.surface.nodes.at(-1))
    await editMessage(ctx, SessionId('expand-edited-cp'), checkpointSeq, { text: 'edited summary' })
    expect(texts(session)).toEqual(['edited summary'])
    const editedSeq = Number(session.surface.nodes.at(-1))
    await expandCheckpoint(ctx, SessionId('expand-edited-cp'), editedSeq)
    expect(texts(session)).toEqual(['question one', 'answer one'])
  })

  it('restores a mid-history model checkpoint in place and re-folds its group', async () => {
    const { ctx } = await mounted()
    const session = questionTurn(ctx, SessionId('expand-mid-cp'), true)
    const userSeq = session.surface.nodes[0]!
    const assistantSeq = session.surface.nodes[1]!
    session.append('user/message', createMessage({
      role: 'user',
      content: [
        { type: 'text', text: 'Preamble.\n\n<compacted-summary>' },
        { type: 'text', text: 'summary of the turn' },
        { type: 'text', text: '</compacted-summary>' },
      ],
      source: compactCheckpointSource(CompactionId('cp-mid-1')),
    }), {
      surfaceOp: { op: 'replace', startSeq: userSeq, endSeq: assistantSeq },
      sourceEventSeqs: [userSeq, assistantSeq],
    })
    const checkpointSeq = Number(session.surface.nodes[0])
    // The later question keeps the checkpoint mid-history, as a model fold's
    // compress tool turn does.
    expect(texts(session)).toEqual(['question one', 'answer one', 'summary of the turn', 'question two'])
    await expandCheckpoint(ctx, SessionId('expand-mid-cp'), checkpointSeq)
    expect(texts(session)).toEqual(['question one', 'answer one', 'question two'])
    const preview = previewFromEvents('restore', session.snapshotEvents())
    expect(preview.rows.map(row => row.refoldFrom)).toEqual([checkpointSeq, checkpointSeq, undefined])
    await refoldRange(ctx, SessionId('expand-mid-cp'), preview.rows[0]!.seq, preview.rows[1]!.seq, checkpointSeq)
    expect(texts(session)).toEqual(['question one', 'answer one', 'summary of the turn', 'question two'])
    expect(previewFromEvents('restore', session.snapshotEvents()).rows.map(row => row.folded))
      .toEqual([true, true, undefined, undefined])
  })

  it('restores an edited mid-history checkpoint without dropping later rows', async () => {
    const { ctx } = await mounted()
    const session = questionTurn(ctx, SessionId('expand-edited-mid-cp'), true)
    const userSeq = session.surface.nodes[0]!
    const assistantSeq = session.surface.nodes[1]!
    session.append('user/message', createMessage({
      role: 'user',
      content: [
        { type: 'text', text: 'Preamble.\n\n<compacted-summary>' },
        { type: 'text', text: 'summary of the turn' },
        { type: 'text', text: '</compacted-summary>' },
      ],
      source: compactCheckpointSource(CompactionId('cp-mid-edit')),
    }), {
      surfaceOp: { op: 'replace', startSeq: userSeq, endSeq: assistantSeq },
      sourceEventSeqs: [userSeq, assistantSeq],
    })
    const checkpointSeq = Number(session.surface.nodes[0])
    await editMessage(ctx, SessionId('expand-edited-mid-cp'), checkpointSeq, { text: 'edited summary' })
    const editedSeq = Number(session.surface.nodes[0])
    expect(texts(session)).toEqual(['edited summary', 'question two'])
    await expandCheckpoint(ctx, SessionId('expand-edited-mid-cp'), editedSeq)
    expect(texts(session)).toEqual(['question one', 'answer one', 'question two'])
  })

  it('expands a nested fold to the true originals, including a prior fold', async () => {
    const { ctx } = await mounted()
    const session = questionTurn(ctx, SessionId('expand-nested-cp'), true)
    const userSeq = session.surface.nodes[0]!
    const assistantSeq = session.surface.nodes[1]!
    const questionTwoSeq = session.surface.nodes[2]!
    session.append('user/message', createMessage({
      role: 'user',
      content: [
        { type: 'text', text: 'Preamble.\n\n<compacted-summary>' },
        { type: 'text', text: 'first summary' },
        { type: 'text', text: '</compacted-summary>' },
      ],
      source: compactCheckpointSource(CompactionId('cp-nested-1')),
    }), {
      surfaceOp: { op: 'replace', startSeq: userSeq, endSeq: assistantSeq },
      sourceEventSeqs: [userSeq, assistantSeq],
    })
    const firstCheckpointSeq = session.surface.nodes[0]!
    session.append('user/message', createMessage({
      role: 'user',
      content: [
        { type: 'text', text: 'Preamble.\n\n<compacted-summary>' },
        { type: 'text', text: 'second summary' },
        { type: 'text', text: '</compacted-summary>' },
      ],
      source: compactCheckpointSource(CompactionId('cp-nested-2')),
    }), {
      surfaceOp: { op: 'replace', startSeq: firstCheckpointSeq, endSeq: questionTwoSeq },
      sourceEventSeqs: [firstCheckpointSeq, questionTwoSeq],
    })
    const secondCheckpointSeq = Number(session.surface.nodes.at(-1))
    await expandCheckpoint(ctx, SessionId('expand-nested-cp'), secondCheckpointSeq)
    expect(texts(session)).toEqual(['question one', 'answer one', 'question two'])
    expect(previewFromEvents('restore', session.snapshotEvents()).rows.some(row => row.checkpoint === true)).toBe(false)
  })

  it('restores a mid-history checkpoint whose first original is a tool result', async () => {
    const { ctx } = await mounted()
    const session = ctx.sessions.create(SessionId('expand-tool-first'))
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'question one' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('step/start', { turn: 1, step: 1 })
    const callId = ToolCallId('call-1')
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'tool-call', id: callId, name: 'read', arguments: '{}' }],
        source: { kind: 'model', provider: 'm', model: 'm' },
      }),
    }, { surfaceOp: 'append' })
    const resultSeq = session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId, content: [{ type: 'text', text: 'the result' }], isError: false }),
    }, { surfaceOp: 'append' }).seq
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'stop' } as never })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'question two' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const checkpointEvent = session.append('user/message', createMessage({
      role: 'user',
      content: [
        { type: 'text', text: 'Preamble.\n\n<compacted-summary>' },
        { type: 'text', text: 'tool summary' },
        { type: 'text', text: '</compacted-summary>' },
      ],
      source: compactCheckpointSource(CompactionId('cp-tool-first')),
    }), {
      surfaceOp: { op: 'replace', startSeq: resultSeq, endSeq: resultSeq },
      sourceEventSeqs: [resultSeq],
    })
    await expandCheckpoint(ctx, SessionId('expand-tool-first'), Number(checkpointEvent.seq))
    expect(texts(session)).toEqual(['question one', '', 'the result', 'question two'])
  })
})
