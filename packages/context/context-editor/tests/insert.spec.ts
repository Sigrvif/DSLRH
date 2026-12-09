/** insertEntries: fabricate one entry after a surface row; the tail run
 * re-materializes behind it. Reverts go through restoreRange. */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import { createMessage, createUserMessage, createSystemMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { SessionId } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { excludeRange } from '../src/edits.ts'
import { insertEntries } from '../src/insert.ts'
import { previewFromEvents } from '../src/projection.ts'
import { restoreRange } from '../src/restore.ts'

const roots: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function mounted() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-context-editor-insert-'))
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

function questionTurn(ctx: Context, id: Parameters<Context['sessions']['create']>[0]) {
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
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'question two' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  return session
}

function previewOf(ctx: Context, id: SessionId) {
  const session = ctx.sessions.get(id)!
  return previewFromEvents(String(id), session.snapshotEvents())
}

function textsOf(ctx: Context, id: SessionId): string[] {
  return previewOf(ctx, id).rows.map(row => row.text)
}

describe('insertEntries', () => {
  it('inserts a user entry mid-history: the tail run re-materializes in order', async () => {
    const { ctx } = await mounted()
    const id = SessionId('insert-user')
    const session = questionTurn(ctx, id)
    const runBefore = session.surface.nodes.map(Number)
    await insertEntries(ctx, id, runBefore[0] as number, { role: 'user', text: 'the fabricated correction' })
    // The surface reads exactly the intended sequence.
    expect(textsOf(ctx, id)).toEqual([
      'the fabricated correction', 'question one', 'answer one', 'question two',
    ])
    const preview = previewOf(ctx, id)
    const insertedRow = preview.rows.find(row => row.inserted === true)
    expect(insertedRow?.text).toBe('the fabricated correction')
    // The slot replacement cites the shadowed run; Restore reverts through it.
    expect(insertedRow?.editedFrom).toEqual(runBefore)
    // The shadow price prices the whole replaced run.
    const events = session.snapshotEvents()
    const prune = events.find((event): event is Extract<SessionEvent, { type: 'compaction/prune' }> => event.type === 'compaction/prune')
    expect(prune?.data).toMatchObject({ shadowedRange: { start: runBefore[0] } })
    expect(prune?.data.shadowedTokenCount).toBeGreaterThan(0)
    // The model's derived history carries the entry at the right position.
    const derivedTexts = session.deriveMessages().map(message =>
      message.content.filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
        .map(block => block.text ?? '').join(''))
    expect(derivedTexts[0]).toBe('the fabricated correction')
    expect(derivedTexts[1]).toBe('question one')
  })

  it('inserts an assistant entry with its own turn envelope', async () => {
    const { ctx } = await mounted()
    const id = SessionId('insert-assistant')
    const session = questionTurn(ctx, id)
    const userSeq = session.surface.nodes[0]!
    await insertEntries(ctx, id, userSeq, { role: 'assistant', text: 'fabricated reply' })
    const events = session.snapshotEvents()
    const inserted = events.find((event): event is Extract<SessionEvent, { type: 'assistant/message' }> =>
      event.type === 'assistant/message'
      && event.data.message.content[0]?.type === 'text'
      && event.data.message.content[0]?.text === 'fabricated reply')
    expect(inserted).toBeDefined()
    const turn = (inserted?.data as { turn?: number }).turn ?? 0
    // Fresh turn above every existing one, with a full boundary envelope.
    expect(turn).toBe(2)
    const envelope = events.filter(event => (event.data as { turn?: unknown }).turn === turn)
      .map(event => event.type)
    expect(envelope).toEqual(['turn/start', 'step/start', 'assistant/message', 'step/end', 'turn/end'])
    expect((inserted?.data as { stream?: unknown }).stream).toEqual([])
    void userSeq
  })

  it('inserts a tool entry as an adjacent call-and-result pair with a fresh call id', async () => {
    const { ctx } = await mounted()
    const id = SessionId('insert-tool')
    const session = questionTurn(ctx, id)
    const userSeq = session.surface.nodes[0]!
    await insertEntries(ctx, id, userSeq, {
      role: 'tool',
      text: 'fabricated result',
      tool: { name: 'read', arguments: '{"path":"x.txt"}', isError: false },
    })
    const derived = session.deriveMessages()
    // Wire adjacency: the pair sits together, call first, result second.
    const assistant = derived.find((message): message is Extract<typeof message, { role: 'assistant' }> => message.role === 'assistant')
      ?.content.find((block): block is ContentBlock & { type: 'tool-call'; id: string; arguments: string } => block.type === 'tool-call')
    const result = derived.find((message): message is Extract<typeof message, { role: 'tool' }> => message.role === 'tool')
    expect(assistant).toBeDefined()
    expect(result).toBeDefined()
    expect(result?.toolCallId).toBe(result?.source.callId)
    expect(JSON.parse(assistant?.arguments ?? '{}')).toEqual({ path: 'x.txt' })
    // Adjacency: the result immediately follows the call-carrying assistant.
    const assistantIdx = derived.findIndex(message => message.role === 'assistant')
    expect(derived[assistantIdx + 1]?.role).toBe('tool')
  })

  it('refuses the system head, unknown rows, open turns, and malformed tool fields', async () => {
    const { ctx } = await mounted()
    const id = SessionId('insert-refusals')
    const session = ctx.sessions.create(id)
    session.append('system/message', { turn: 0, step: 0, message: createSystemMessage('the system prompt') }, { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'question one' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const systemSeq = session.surface.nodes[0]!
    await expect(insertEntries(ctx, id, systemSeq, { role: 'user', text: 'x' }))
      .rejects.toThrow(/system prompt/u)
    await expect(insertEntries(ctx, id, 999, { role: 'user', text: 'x' }))
      .rejects.toMatchObject({ code: 'context-editor/bad-range' })
    await expect(insertEntries(ctx, id, systemSeq, {
      role: 'tool', text: 'x', tool: { name: 'read', arguments: 'not json', isError: false },
    })).rejects.toMatchObject({ code: 'context-editor/bad-param' })
    session.append('turn/start', { turn: 1 })
    await expect(insertEntries(ctx, id, session.surface.nodes[1]!, { role: 'user', text: 'x' }))
      .rejects.toMatchObject({ code: 'context-editor/busy' })
  })

  it('reverts an insert through restoreRange: entries leave, originals return in order', async () => {
    const { ctx } = await mounted()
    const id = SessionId('insert-revert')
    const session = questionTurn(ctx, id)
    const userSeq = session.surface.nodes[0]!
    await insertEntries(ctx, id, userSeq, { role: 'user', text: 'the fabricated correction' })
    const preview = previewOf(ctx, id)
    const insertedRow = preview.rows.find(row => row.inserted === true)
    expect(insertedRow).toBeDefined()
    const cited = insertedRow?.editedFrom ?? []
    await restoreRange(ctx, id, cited[0] as number, cited.at(-1) as number)
    expect(textsOf(ctx, id)).toEqual(['question one', 'answer one', 'question two'])
    expect(previewOf(ctx, id).rows.some(row => row.inserted === true)).toBe(false)
    void session
  })

  it('reverts an insert whose first original is a tool result', async () => {
    const { ctx } = await mounted()
    const id = SessionId('insert-revert-tool')
    const session = ctx.sessions.create(id)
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
    session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId, content: [{ type: 'text', text: 'the original result' }], isError: false }),
    }, { surfaceOp: 'append' })
    const toolSeq = session.surface.nodes.at(-1)!
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'stop' } as never })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'question two' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    await insertEntries(ctx, id, toolSeq, { role: 'user', text: 'inserted after the tool row' })
    // Surface order: the entry lands between the result and the older tail.
    expect(textsOf(ctx, id)).toEqual([
      'question one', '', 'inserted after the tool row', 'the original result', 'question two',
    ])
    const preview = previewOf(ctx, id)
    const insertedRow = preview.rows.find(row => row.inserted === true)
    const cited = insertedRow?.editedFrom ?? []
    // The revert's slot re-materializes the tool result over a multi-node run —
    // the inserted/reverted marker relaxation is what lets it through.
    await restoreRange(ctx, id, cited[0] as number, cited.at(-1) as number)
    expect(textsOf(ctx, id)).toEqual(['question one', '', 'the original result', 'question two'])
  })

  it('restores an excluded tool result (the stub target no longer refuses)', async () => {
    const { ctx } = await mounted()
    const id = SessionId('insert-excluded-tool')
    const session = ctx.sessions.create(id)
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'question one' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'tool-call', id: ToolCallId('call-9'), name: 'read', arguments: '{}' }],
        source: { kind: 'model', provider: 'm', model: 'm' },
      }),
    }, { surfaceOp: 'append' })
    const toolSeq = session.surface.nodes.at(-1)!
    session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({ callId: ToolCallId('call-9'), content: [{ type: 'text', text: 'the real result' }], isError: false }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'stop' } as never })
    await excludeRange(ctx, id, toolSeq, toolSeq)
    expect(textsOf(ctx, id).some(text => text === 'the real result')).toBe(true)
    await restoreRange(ctx, id, toolSeq, toolSeq)
    // The stub was replaced by the re-materialized original result.
    expect(textsOf(ctx, id)).toEqual(['question one', '', 'the real result'])
  })
})
