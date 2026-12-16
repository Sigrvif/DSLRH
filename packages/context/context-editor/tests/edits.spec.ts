/** Edit operations: validated surface replacements for live and cold sessions. */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createMessage, createToolResultMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { editMessage, excludeFrom, excludeRange } from '../src/edits.ts'
import { previewFromEvents } from '../src/projection.ts'
import { compactCheckpointSource, CompactionId } from '@deepseek-ai/dsh-compaction'

const roots: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

const MODEL = 'm.gguf'

async function mounted(persistenceRoot?: string) {
  const root = persistenceRoot ?? await mkdtemp(join(tmpdir(), 'dsh-context-editor-edits-'))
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

function toolConversation(session: ReturnType<Context['sessions']['create']>, assistantSource: Record<string, unknown> = {}, resultExtra: Record<string, unknown> = {}) {
  const callId = ToolCallId('call-1')
  session.append('turn/start', { turn: 1 })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'original question' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('assistant/message', {
    stream: [],
    turn: 1,
    step: 1,
    message: createMessage({
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'model thought' },
        { type: 'text', text: 'model answer' },
        { type: 'tool-call', id: callId, name: 'read', arguments: '{}' },
      ],
      source: { kind: 'model', provider: MODEL, model: MODEL, ...assistantSource },
    }),
  }, { surfaceOp: 'append' })
  session.append('tool/call', { turn: 1, step: 1, callId, name: 'read', arguments: '{}' })
  session.append('tool/result', {
    turn: 1,
    step: 1,
    message: createToolResultMessage({
      callId,
      content: [{ type: 'text', text: 'tool output' }],
      isError: false,
    }),
    ...resultExtra,
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'stop' } as never })
  return session
}

describe('editMessage', () => {
  it('replaces a user message in place; derivation and preview agree', async () => {
    const { ctx } = await mounted()
    const session = ctx.sessions.create(SessionId('edit-user'))
    toolConversation(session)
    const userSeq = session.surface.nodes[0]!
    await editMessage(ctx, SessionId('edit-user'), userSeq, { text: 'edited question' })
    const derived = session.deriveMessages().map(message => JSON.stringify(message.content))
    expect(derived.some(text => text.includes('edited question'))).toBe(true)
    expect(derived.some(text => text.includes('original question'))).toBe(false)
    const preview = previewFromEvents('edit-user', session.snapshotEvents())
    const row = preview.rows.find(candidate => candidate.text === 'edited question')
    expect(row?.editedFrom).toEqual([userSeq])
  })

  it('edits one reasoning block and keeps the rest of the message intact', async () => {
    const { ctx } = await mounted()
    const session = ctx.sessions.create(SessionId('edit-reasoning'))
    toolConversation(session)
    const assistantSeq = session.surface.nodes[1]!
    await editMessage(ctx, SessionId('edit-reasoning'), assistantSeq, { text: 'edited thought', blockIndex: 0 })
    const assistantRow = previewFromEvents('edit-reasoning', session.snapshotEvents()).rows
      .find(candidate => candidate.text.includes('edited thought'))
    expect(assistantRow?.text).toContain('edited thought')
    expect(assistantRow?.text).toContain('model answer')
    const blocks = assistantRow?.blocks as { type: string; text?: string }[]
    expect(blocks.find(block => block.type === 'reasoning')?.text).toBe('edited thought')
    expect(blocks.some(block => block.type === 'tool-call')).toBe(true)
  })

  it('keeps a tool result identity while changing its content', async () => {
    const { ctx } = await mounted()
    const session = ctx.sessions.create(SessionId('edit-tool'))
    toolConversation(session)
    const toolSeq = session.surface.nodes[2]!
    await editMessage(ctx, SessionId('edit-tool'), toolSeq, { text: 'edited output' })
    const event = session.eventAt(SessionSeq(Number(session.surface.nodes.at(-1))))
    expect(event?.type).toBe('tool/result')
    const message = (event?.data as { message: { toolCallId: string; source: { callId: string } } }).message
    expect(message.toolCallId).toBe('call-1')
    expect(message.source.callId).toBe('call-1')
    void toolSeq
  })

  it('refuses non-message targets and in-flight turns', async () => {
    const { ctx } = await mounted()
    const session = ctx.sessions.create(SessionId('edit-bad'))
    toolConversation(session)
    await expect(editMessage(ctx, SessionId('edit-bad'), 0, { text: 'x' })).rejects.toThrow(/bad-range|not a message/u)
    session.append('turn/start', { turn: 2 })
    const nextSeq = session.surface.nodes.at(-1)!
    await expect(editMessage(ctx, SessionId('edit-bad'), nextSeq, { text: 'x' })).rejects.toThrow(/open turn/u)
  })

  it('survives a restart: the edit reaches a cold reader', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-context-editor-edit-restart-'))
    roots.push(root)
    const persistRoot = join(root, 'persist')
    const writer = await mounted(persistRoot)
    const session = writer.ctx.sessions.create(SessionId('edit-cold'), { meta: { cwd: root } })
    // The write handle must exist before the events: pre-handle appends are never routed.
    const writeHandle = await writer.ctx.sessionPersistence.create(session.header)
    toolConversation(session)
    await writer.ctx.sessions.flush(session)
    const userSeq = session.surface.nodes[0]!
    await editMessage(writer.ctx, SessionId('edit-cold'), userSeq, { text: 'edited for cold' })
    const reader = await mounted(persistRoot)
    const handle = await reader.ctx.sessionPersistence.open(SessionId('edit-cold'), 'read')
    try {
      const { events } = await handle.read()
      const preview = previewFromEvents('edit-cold', events)
      expect(preview.rows.some(row => row.text === 'edited for cold')).toBe(true)
    } finally {
      await handle.close()
      void writeHandle
    }
  })

  it('survives a restart: an edited assistant message reaches a cold reader', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-context-editor-assistant-restart-'))
    roots.push(root)
    const persistRoot = join(root, 'persist')
    const writer = await mounted(persistRoot)
    const session = writer.ctx.sessions.create(SessionId('assistant-cold'), { meta: { cwd: root } })
    // The write handle must exist before the events: pre-handle appends are never routed.
    const writeHandle = await writer.ctx.sessionPersistence.create(session.header)
    toolConversation(session)
    await writer.ctx.sessions.flush(session)
    const assistantSeq = session.surface.nodes[1]!
    await editMessage(writer.ctx, SessionId('assistant-cold'), assistantSeq, { text: 'edited for cold' })
    const reader = await mounted(persistRoot)
    const handle = await reader.ctx.sessionPersistence.open(SessionId('assistant-cold'), 'read')
    try {
      const { events } = await handle.read()
      const preview = previewFromEvents('assistant-cold', events)
      expect(preview.rows.some(row => row.text.includes('edited for cold'))).toBe(true)
      expect(preview.rows.some(row => row.text.includes('model answer'))).toBe(false)
      // The tool call the replacement kept stays advertised beside the tool result.
      expect(preview.rows.some(row => row.role === 'tool')).toBe(true)
    } finally {
      await handle.close()
      void writeHandle
    }
  })

  it('survives a restart: an edited tool result keeps its record and reaches a cold reader', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-context-editor-tool-restart-'))
    roots.push(root)
    const persistRoot = join(root, 'persist')
    const writer = await mounted(persistRoot)
    const session = writer.ctx.sessions.create(SessionId('tool-cold'), { meta: { cwd: root } })
    const writeHandle = await writer.ctx.sessionPersistence.create(session.header)
    // A result carrying meta (the pruner's mark) must survive the edit untouched.
    toolConversation(session, {}, { meta: { prunedChars: 11 } })
    await writer.ctx.sessions.flush(session)
    const toolSeq = session.surface.nodes[2]!
    await editMessage(writer.ctx, SessionId('tool-cold'), toolSeq, { text: 'edited for cold' })
    const reader = await mounted(persistRoot)
    const handle = await reader.ctx.sessionPersistence.open(SessionId('tool-cold'), 'read')
    try {
      const { events } = await handle.read()
      const replacement = events.at(-1)
      expect(replacement?.type).toBe('tool/result')
      expect((replacement?.data as { meta?: unknown }).meta).toEqual({ prunedChars: 11 })
      const preview = previewFromEvents('tool-cold', events)
      expect(preview.rows.some(row => row.text.includes('edited for cold'))).toBe(true)
      expect(preview.rows.filter(row => row.role === 'tool')).toHaveLength(1)
    } finally {
      await handle.close()
      void writeHandle
    }
  })

  it('strips only the edited reasoning block from the replay envelope', async () => {
    const { ctx } = await mounted()
    const session = ctx.sessions.create(SessionId('edit-signed'))
    toolConversation(session, {
      replayState: {
        response: { kind: 'deepseek-messages', version: 1, model: MODEL },
        blocks: [
          { type: 'reasoning', signature: 'sig-a' },
          { type: 'text' },
          { type: 'tool-call' },
        ],
      },
    })
    const assistantSeq = session.surface.nodes[1]!
    await editMessage(ctx, SessionId('edit-signed'), assistantSeq, { text: 'edited thought', blockIndex: 0 })
    // The replacement keeps the assistant's surface slot (index 1); the tail node is the tool result.
    const replacement = session.eventAt(SessionSeq(Number(session.surface.nodes[1])))
    const data = replacement?.data as { message: { source: { replayState?: { blocks: { type: string; signature?: string }[] } } } }
    const blocks = data.message.source.replayState?.blocks ?? []
    expect(blocks).toHaveLength(3)
    expect(blocks[0]).toEqual({ type: 'reasoning' })
    expect(blocks[1]).toEqual({ type: 'text' })
  })
})

describe('editMessage over compaction checkpoints', () => {
  /** The tool conversation with its first three surface nodes folded into one framed checkpoint. */
  function checkpointConversation(session: ReturnType<Context['sessions']['create']>) {
    toolConversation(session)
    const [start, middle, end] = session.surface.nodes
    session.append('user/message', createUserMessage({
      content: [
        { type: 'text', text: 'Auto checkpoint preamble.\n\n<compacted-summary>' },
        { type: 'text', text: 'summary of the earlier span' },
        { type: 'text', text: '</compacted-summary>' },
      ],
      source: compactCheckpointSource(CompactionId('ck-1')),
    }), {
      surfaceOp: { op: 'replace', startSeq: start!, endSeq: end! },
      sourceEventSeqs: [start!, middle!, end!],
    } as never)
    return SessionSeq(Number(session.surface.nodes.at(-1)))
  }

  it('rewraps a whole-row edit in the stored frame instead of flattening it', async () => {
    const { ctx } = await mounted()
    const session = ctx.sessions.create(SessionId('checkpoint-edit'))
    const checkpointSeq = checkpointConversation(session)
    await editMessage(ctx, SessionId('checkpoint-edit'), checkpointSeq, { text: 'edited summary' })
    // The replacement is a fresh event holding the checkpoint's surface slot;
    // a user/message replacement's data IS the message.
    const replacement = session.eventAt(SessionSeq(Number(session.surface.nodes.at(-1))))
    const message = replacement?.data as { content?: { type: string; text?: string }[]; source?: { kind?: string; compactionId?: string } }
    // Preamble and close tag survive; the summary payload is the one edit.
    const content = message?.content ?? []
    expect(content).toHaveLength(3)
    expect(content[0]?.text).toContain('<compacted-summary>')
    expect(content[1]?.text).toBe('edited summary')
    expect(content[2]?.text).toBe('</compacted-summary>')
    // The checkpoint source (and with it decompress/search) stays attached.
    expect(message?.source?.kind).toBe('compact-checkpoint')
    expect(message?.source?.compactionId).toBe('ck-1')
    // The edited checkpoint projects as its summary; its citation chains into
    // the first checkpoint, so no second restore is offered.
    const row = previewFromEvents('checkpoint-edit', session.snapshotEvents()).rows.at(-1)
    expect(row?.checkpoint).toBe(true)
    expect(row?.text).toBe('edited summary')
    expect(row?.editedFrom).toBeUndefined()
  })

  it('refuses block edits of the framing blocks but edits a summary block in place', async () => {
    const { ctx } = await mounted()
    const session = ctx.sessions.create(SessionId('checkpoint-blocks'))
    const checkpointSeq = checkpointConversation(session)
    await expect(editMessage(ctx, SessionId('checkpoint-blocks'), checkpointSeq, { text: 'x', blockIndex: 0 }))
      .rejects.toThrow(/bad-range|framing/u)
    await expect(editMessage(ctx, SessionId('checkpoint-blocks'), checkpointSeq, { text: 'x', blockIndex: 2 }))
      .rejects.toThrow(/bad-range|framing/u)
    await editMessage(ctx, SessionId('checkpoint-blocks'), checkpointSeq, { text: 'patched summary', blockIndex: 1 })
    const replacement = session.eventAt(SessionSeq(Number(session.surface.nodes.at(-1))))
    const content = (replacement?.data as { content?: { type: string; text?: string }[] }).content
    expect(content?.[1]?.text).toBe('patched summary')
    expect(content).toHaveLength(3)
  })

  it('keeps the preserved-context block when editing the summary of a compressed checkpoint', async () => {
    const { ctx } = await mounted()
    const session = ctx.sessions.create(SessionId('checkpoint-preserved-edit'))
    toolConversation(session)
    const [start, middle, end] = session.surface.nodes
    const preserved = '<!-- context-fold:preserved-context:start -->\nPreserved verbatim\n<!-- context-fold:preserved-context:end -->'
    session.append('user/message', createUserMessage({
      content: [
        { type: 'text', text: 'Auto checkpoint preamble.\n\n<compacted-summary>' },
        { type: 'text', text: `${preserved}\n\nsummary of the earlier span` },
        { type: 'text', text: '</compacted-summary>' },
      ],
      source: compactCheckpointSource(CompactionId('ck-preserved')),
    }), {
      surfaceOp: { op: 'replace', startSeq: start!, endSeq: end! },
      sourceEventSeqs: [start!, middle!, end!],
    } as never)
    const checkpointSeq = Number(session.surface.nodes.at(-1))
    // The projected row and edit draft carry the summary alone.
    expect(previewFromEvents('checkpoint-preserved-edit', session.snapshotEvents()).rows.at(-1)?.text)
      .toBe('summary of the earlier span')
    await editMessage(ctx, SessionId('checkpoint-preserved-edit'), checkpointSeq, { text: 'edited summary' })
    const replacement = session.eventAt(SessionSeq(Number(session.surface.nodes.at(-1))))
    const content = (replacement?.data as { content?: { type: string; text?: string }[] }).content
    expect(content?.[1]?.text).toBe(`${preserved}\n\nedited summary`)
    expect(previewFromEvents('checkpoint-preserved-edit', session.snapshotEvents()).rows.at(-1)?.text)
      .toBe('edited summary')
    // The preserved block is structural, like the frame tags.
    await expect(editMessage(ctx, SessionId('checkpoint-preserved-edit'), Number(replacement?.seq), { text: 'x', blockIndex: 1 }))
      .rejects.toThrow(/bad-range|framing/u)
  })
})

describe('excludeFrom', () => {
  it('shadows one message and the whole tail with one excluded replacement', async () => {
    const { ctx } = await mounted()
    const session = ctx.sessions.create(SessionId('exclude-from'))
    toolConversation(session)
    const start = session.surface.nodes[1]!
    const end = session.surface.nodes[2]!
    await excludeFrom(ctx, SessionId('exclude-from'), start)
    const preview = previewFromEvents('exclude-from', session.snapshotEvents())
    expect(preview.rows).toHaveLength(2)
    expect(preview.rows[0]?.excluded).toBe(false)
    expect(preview.rows[1]?.excluded).toBe(true)
    expect(preview.rows[1]?.excludes).toEqual([start, end])
    expect(preview.rows[1]?.excludesText).toContain('model answer')
    expect(preview.rows[1]?.excludesText).toContain('tool output')
    // Only the untouched prefix reaches the model.
    expect(session.deriveMessages()).toHaveLength(1)
  })

  it('keeps non-surface closers outside the replacement range', async () => {
    const { ctx } = await mounted()
    const session = ctx.sessions.create(SessionId('exclude-from-tail'))
    toolConversation(session)
    const start = session.surface.nodes[0]!
    await excludeFrom(ctx, SessionId('exclude-from-tail'), start)
    const events = session.snapshotEvents()
    // The trailing turn/end log event survives beside the appended replacement;
    // the model sees nothing.
    expect(events.filter(event => event.type === 'turn/end')).toHaveLength(1)
    expect(session.deriveMessages()).toHaveLength(0)
  })

  it('refuses a start beyond the last message and an open turn', async () => {
    const { ctx } = await mounted()
    const session = ctx.sessions.create(SessionId('exclude-from-bad'))
    toolConversation(session)
    await expect(excludeFrom(ctx, SessionId('exclude-from-bad'), 99)).rejects.toThrow(/bad-range|no message/u)
    session.append('turn/start', { turn: 2 })
    const nextSeq = session.surface.nodes.at(-1)!
    await expect(excludeFrom(ctx, SessionId('exclude-from-bad'), nextSeq)).rejects.toThrow(/open turn/u)
  })

  it('survives a restart: the exclusion reaches a cold reader', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-context-editor-exclude-cold-'))
    roots.push(root)
    const persistRoot = join(root, 'persist')
    const writer = await mounted(persistRoot)
    const session = writer.ctx.sessions.create(SessionId('exclude-cold'), { meta: { cwd: root } })
    const writeHandle = await writer.ctx.sessionPersistence.create(session.header)
    toolConversation(session)
    await writer.ctx.sessions.flush(session)
    const start = session.surface.nodes[0]!
    const end = session.surface.nodes[2]!
    await excludeFrom(writer.ctx, SessionId('exclude-cold'), start)
    const reader = await mounted(persistRoot)
    const handle = await reader.ctx.sessionPersistence.open(SessionId('exclude-cold'), 'read')
    try {
      const { events } = await handle.read()
      const preview = previewFromEvents('exclude-cold', events)
      expect(preview.rows).toHaveLength(1)
      expect(preview.rows[0]?.excluded).toBe(true)
      // Cold storage keeps the surfaceOp range, not the live citation list, so
      // the stub's source list re-derives: every shadowed message event, in order.
      expect(preview.rows[0]?.excludes).toContain(start)
      expect(preview.rows[0]?.excludes).toContain(end)
    } finally {
      await handle.close()
      void writeHandle
    }
  })
})

describe('excludeRange', () => {
  it('shadows a whole range with one empty excluded replacement', async () => {
    const { ctx } = await mounted()
    const session = ctx.sessions.create(SessionId('exclude-range'))
    toolConversation(session)
    const nodes = session.surface.nodes
    const start = nodes[1]!
    const end = nodes[2]!
    await excludeRange(ctx, SessionId('exclude-range'), start, end)
    const preview = previewFromEvents('exclude-range', session.snapshotEvents())
    expect(preview.rows).toHaveLength(2)
    expect(preview.rows[0]?.excluded).toBe(false)
    expect(preview.rows[1]?.excluded).toBe(true)
    expect(preview.rows[1]?.excludes).toEqual([start, end])
    // The derivation rule drops the excluded replacement from model input:
    // only the untouched prefix (the user message) remains.
    const derived = session.deriveMessages()
    expect(derived.length).toBe(1)
  })
})
