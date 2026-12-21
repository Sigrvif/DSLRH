/** previewFromEvents: model-visible rows with their source citations, straight over session events. */
import { describe, expect, it } from 'vitest'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { createAssistantMessage, createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { compactCheckpointSource, CompactionId } from '@deepseek-ai/dsh-compaction'
import { previewFromEvents } from '../src/projection.ts'

function conversation(): Session {
  const session = Session.create(SessionId('preview'))
  session.append('turn/start', { turn: 1 })
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'hello world' }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('step/start', { turn: 1, step: 1 })
  const assistant = createAssistantMessage({
    content: [
      { type: 'reasoning', text: 'thinking hard' },
      { type: 'text', text: 'the answer' },
    ],
    source: { kind: 'model', provider: 'llm-pi-ai', model: 'm.gguf' },
  } as never)
  session.append('assistant/message', { turn: 1, step: 1, stream: [], message: assistant }, { surfaceOp: 'append' })
  session.append('request/header', {
    header: {
      config: { provider: 'llm-pi-ai', model: 'm.gguf', temperature: 0.4 },
      tools: [{ name: 'read', description: 'read', parameters: {} }] as never,
    },
    reason: 'initial',
  })
  return session
}

describe('previewFromEvents', () => {
  it('projects surface rows in model-visible order with config and tools', () => {
    const session = conversation()
    const preview = previewFromEvents('preview', session.snapshotEvents())
    expect(preview.rows.map(row => row.role)).toEqual(['user', 'assistant'])
    expect(preview.rows[0]?.text).toBe('hello world')
    expect(preview.rows[1]?.text).toContain('thinking hard')
    expect(preview.rows[1]?.text).toContain('the answer')
    expect(preview.rows.every(row => row.estimateTokens > 0)).toBe(true)
    expect(preview.totalTokens).toBeGreaterThan(0)
    expect(preview.config).toMatchObject({ temperature: 0.4 })
    expect(preview.tools).toEqual([{ name: 'read', description: 'read', parameters: {} }])
  })

  it('marks replacement rows as edited with their cited source events', () => {
    const session = conversation()
    const assistantSeq = session.surface.nodes[1]!
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'edited answer' }],
        source: { kind: 'model', provider: 'llm-pi-ai', model: 'm.gguf' },
      } as never),
      contextEdit: { mode: 'edited' },
    } as never, { surfaceOp: { op: 'replace', startSeq: assistantSeq, endSeq: assistantSeq }, sourceEventSeqs: [assistantSeq] } as never)
    const preview = previewFromEvents('preview', session.snapshotEvents())
    expect(preview.rows).toHaveLength(2)
    expect(preview.rows[1]?.text).toBe('edited answer')
    expect(preview.rows[1]?.editedFrom).toEqual([assistantSeq])
    expect(preview.rows[1]?.excluded).toBe(false)
  })

  it('does not mark a normal system prompt update as edited', () => {
    const session = Session.create(SessionId('preview-system-update'))
    session.append('turn/start', { turn: 1 })
    const original = session.append('system/message', {
      turn: 1,
      step: 1,
      message: createSystemMessage('old prompt'),
    }, { surfaceOp: 'append' })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'hello' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('system/message', {
      turn: 2,
      step: 1,
      message: createSystemMessage('new prompt'),
    }, {
      surfaceOp: { op: 'replace', startSeq: original.seq, endSeq: original.seq },
      sourceEventSeqs: [original.seq],
    } as never)
    const row = previewFromEvents('preview-system-update', session.snapshotEvents()).rows[0]
    expect(row).toMatchObject({ role: 'system', text: 'new prompt' })
    expect(row?.editedFrom).toBeUndefined()
  })

  it('keeps the edited marker for a marked system prompt edit', () => {
    const session = Session.create(SessionId('preview-system-edit'))
    session.append('turn/start', { turn: 1 })
    const original = session.append('system/message', {
      turn: 1,
      step: 1,
      message: createSystemMessage('old prompt'),
    }, { surfaceOp: 'append' })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('system/message', {
      turn: 1,
      step: 1,
      message: createSystemMessage('edited prompt'),
      contextEdit: { mode: 'edited' },
    } as never, {
      surfaceOp: { op: 'replace', startSeq: original.seq, endSeq: original.seq },
      sourceEventSeqs: [original.seq],
    } as never)
    const row = previewFromEvents('preview-system-edit', session.snapshotEvents()).rows[0]
    expect(row).toMatchObject({ role: 'system', text: 'edited prompt', editedFrom: [original.seq] })
  })

  it('keeps the edited marker when the user edits a system prompt update', () => {
    const session = Session.create(SessionId('preview-system-update-edit'))
    session.append('turn/start', { turn: 1 })
    const original = session.append('system/message', {
      turn: 1,
      step: 1,
      message: createSystemMessage('old prompt'),
    }, { surfaceOp: 'append' })
    session.append('step/start', { turn: 1, step: 1 })
    const updated = session.append('system/message', {
      turn: 2,
      step: 1,
      message: createSystemMessage('updated prompt'),
    }, {
      surfaceOp: { op: 'replace', startSeq: original.seq, endSeq: original.seq },
      sourceEventSeqs: [original.seq],
    } as never)
    session.append('system/message', {
      turn: 2,
      step: 1,
      message: createSystemMessage('user edit'),
      contextEdit: { mode: 'edited' },
    } as never, {
      surfaceOp: { op: 'replace', startSeq: updated.seq, endSeq: updated.seq },
      sourceEventSeqs: [updated.seq],
    } as never)
    const row = previewFromEvents('preview-system-update-edit', session.snapshotEvents()).rows[0]
    expect(row).toMatchObject({ role: 'system', text: 'user edit', editedFrom: [updated.seq] })
  })

  it('marks empty context-edit replacements as excluded with the shadowed range', () => {
    const session = conversation()
    const userSeq = session.surface.nodes[0]!
    const assistantSeq = session.surface.nodes[1]!
    session.append('user/message', {
      ...createUserMessage({
        content: [],
        source: { kind: 'user' },
      }),
      contextEdit: { mode: 'excluded' },
    } as never, {
      surfaceOp: { op: 'replace', startSeq: userSeq, endSeq: assistantSeq },
      sourceEventSeqs: [userSeq, assistantSeq],
    })
    const preview = previewFromEvents('preview', session.snapshotEvents())
    expect(preview.rows).toHaveLength(1)
    expect(preview.rows[0]?.excluded).toBe(true)
    expect(preview.rows[0]?.excludes).toEqual([userSeq, assistantSeq])
    // The stub carries the shadowed text so the tab can show what was removed.
    expect(preview.rows[0]?.excludesText).toContain('hello world')
    expect(preview.rows[0]?.excludesText).toContain('the answer')
  })

  it('projects a framed compaction checkpoint as its summary with the shadowed citations', () => {
    const session = conversation()
    const userSeq = session.surface.nodes[0]!
    const assistantSeq = session.surface.nodes[1]!
    const summaryText = '- the user asked a question\n- the answer was given'
    session.append('user/message', createUserMessage({
      content: [
        { type: 'text', text: 'Checkpoint preamble.\n\n<compacted-summary>' },
        { type: 'text', text: summaryText },
        { type: 'text', text: '</compacted-summary>' },
      ],
      source: compactCheckpointSource(CompactionId('fold-1')),
    }), {
      surfaceOp: { op: 'replace', startSeq: userSeq, endSeq: assistantSeq },
      sourceEventSeqs: [userSeq, assistantSeq],
    } as never)
    const preview = previewFromEvents('preview', session.snapshotEvents())
    const row = preview.rows.at(-1)
    expect(row?.checkpoint).toBe(true)
    // The row reads as the summary alone: the framing boilerplate is structural.
    expect(row?.text).toBe(summaryText)
    expect(row?.editedFrom).toEqual([userSeq, assistantSeq])
    expect(row?.excluded).toBe(false)
    // The blocks snapshot keeps the full framed message as stored.
    const blocks = row?.blocks as { type: string; text?: string }[]
    expect(blocks[0]?.text).toContain('<compacted-summary>')
    expect(blocks.at(-1)?.text).toBe('</compacted-summary>')
  })

  it('precedes a checkpoint row with its folded originals outside the token total', () => {
    const session = conversation()
    const userSeq = session.surface.nodes[0]!
    const assistantSeq = session.surface.nodes[1]!
    session.append('user/message', createUserMessage({
      content: [
        { type: 'text', text: 'Checkpoint preamble.\n\n<compacted-summary>' },
        { type: 'text', text: 'fold summary' },
        { type: 'text', text: '</compacted-summary>' },
      ],
      source: compactCheckpointSource(CompactionId('fold-2')),
    }), {
      surfaceOp: { op: 'replace', startSeq: userSeq, endSeq: assistantSeq },
      sourceEventSeqs: [userSeq, assistantSeq],
    } as never)
    const preview = previewFromEvents('preview', session.snapshotEvents())
    expect(preview.rows).toHaveLength(3)
    const [foldedUser, foldedAssistant, checkpoint] = preview.rows
    expect(foldedUser?.folded).toBe(true)
    expect(foldedUser?.seq).toBe(userSeq)
    expect(foldedUser?.text).toBe('hello world')
    expect(foldedAssistant?.folded).toBe(true)
    expect(foldedAssistant?.text).toContain('the answer')
    expect(checkpoint?.checkpoint).toBe(true)
    expect(checkpoint?.folded).toBeUndefined()
    expect(checkpoint?.editedFrom).toEqual([userSeq, assistantSeq])
    // Folded originals are display-only: the total prices the live rows.
    const liveTotal = preview.rows.reduce((sum, row) => sum + (row.folded === true ? 0 : row.estimateTokens), 0)
    expect(preview.totalTokens).toBe(liveTotal)
  })

  it('renders a fold over an earlier fold as the live summary with the old one dimmed beneath', () => {
    const session = conversation()
    const userSeq = session.surface.nodes[0]!
    const assistantSeq = session.surface.nodes[1]!
    const fold = (compactionId: string, summaryText: string, startSeq: number, endSeq: number) => {
      session.append('user/message', createUserMessage({
        content: [
          { type: 'text', text: 'Checkpoint preamble.\n\n<compacted-summary>' },
          { type: 'text', text: summaryText },
          { type: 'text', text: '</compacted-summary>' },
        ],
        source: compactCheckpointSource(CompactionId(compactionId)),
      }), {
        surfaceOp: { op: 'replace', startSeq, endSeq },
        sourceEventSeqs: [startSeq, endSeq],
      } as never)
      return Number(session.surface.nodes.at(-1))
    }
    const firstCheckpointSeq = fold('fold-a', 'first fold summary', userSeq, assistantSeq)
    // New live traffic, then a second fold whose window covers the first checkpoint.
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'follow-up question' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const followUpSeq = Number(session.surface.nodes.at(-1))
    fold('fold-b', 'second fold summary', firstCheckpointSeq, followUpSeq)

    const preview = previewFromEvents('preview', session.snapshotEvents())
    // The second checkpoint is the only live row; the first summary is a
    // dimmed folded row beneath it, still readable.
    expect(preview.rows.filter(row => row.folded !== true)).toHaveLength(1)
    expect(preview.rows.at(-1)?.checkpoint).toBe(true)
    expect(preview.rows.at(-1)?.text).toBe('second fold summary')
    const foldedSummaries = preview.rows.filter(row => row.folded === true && row.checkpoint === true)
    expect(foldedSummaries.map(row => row.text)).toEqual(['first fold summary'])
    expect(foldedSummaries[0]?.seq).toBe(firstCheckpointSeq)
  })

  it('marks rows a restore put back with the checkpoint they undid', () => {
    const session = conversation()
    const userSeq = session.surface.nodes[0]!
    const assistantSeq = session.surface.nodes[1]!
    session.append('user/message', createUserMessage({
      content: [
        { type: 'text', text: 'Checkpoint preamble.\n\n<compacted-summary>' },
        { type: 'text', text: 'fold summary' },
        { type: 'text', text: '</compacted-summary>' },
      ],
      source: compactCheckpointSource(CompactionId('fold-3')),
    }), {
      surfaceOp: { op: 'replace', startSeq: userSeq, endSeq: assistantSeq },
      sourceEventSeqs: [userSeq, assistantSeq],
    } as never)
    const checkpointSeq = Number(session.surface.nodes.at(-1))
    // A tail restore re-materializes the originals: one in-place replacement
    // over the checkpoint's slot, then plain appends — all citing the checkpoint.
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'hello world' }],
      source: { kind: 'user' },
    }), {
      surfaceOp: { op: 'replace', startSeq: checkpointSeq, endSeq: checkpointSeq },
      sourceEventSeqs: [checkpointSeq, userSeq],
    } as never)
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      stream: [],
      message: createAssistantMessage({
        content: [{ type: 'text', text: 'the answer' }],
        source: { kind: 'model', provider: 'llm-pi-ai', model: 'm.gguf' },
      } as never),
    }, { surfaceOp: 'append', sourceEventSeqs: [checkpointSeq, assistantSeq] } as never)
    const preview = previewFromEvents('preview', session.snapshotEvents())
    // The checkpoint is gone from the surface; the restored rows cite it.
    expect(preview.rows.map(row => row.text)).toEqual(['hello world', 'the answer'])
    expect(preview.rows.map(row => row.refoldFrom)).toEqual([checkpointSeq, checkpointSeq])
    // The chain rule keeps restored rows plain (no undo affordance).
    expect(preview.rows.every(row => row.editedFrom === undefined)).toBe(true)
    expect(preview.rows.every(row => row.folded === undefined)).toBe(true)
  })

  it('projects a compressed checkpoint as its summary without the preserved-context block', () => {
    const session = conversation()
    const userSeq = session.surface.nodes[0]!
    const assistantSeq = session.surface.nodes[1]!
    const preserved = '<!-- context-fold:preserved-context:start -->\nPreserved verbatim\n<!-- context-fold:preserved-context:end -->'
    session.append('user/message', createUserMessage({
      content: [
        { type: 'text', text: 'Checkpoint preamble.\n\n<compacted-summary>' },
        { type: 'text', text: `${preserved}\n\n- the user asked a question\n- the answer was given` },
        { type: 'text', text: '</compacted-summary>' },
      ],
      source: compactCheckpointSource(CompactionId('fold-preserved')),
    }), {
      surfaceOp: { op: 'replace', startSeq: userSeq, endSeq: assistantSeq },
      sourceEventSeqs: [userSeq, assistantSeq],
    } as never)
    const row = previewFromEvents('preview', session.snapshotEvents()).rows.at(-1)
    expect(row?.checkpoint).toBe(true)
    expect(row?.text).toBe('- the user asked a question\n- the answer was given')
    expect((row?.blocks as { text?: string }[])[1]?.text).toContain('Preserved verbatim')
  })
})
