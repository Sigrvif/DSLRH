/** Fold planning and checkpoint-protocol appends over detached sessions. */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { CompactionId } from '@deepseek-ai/dsh-compaction'
import { ToolCallId, createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { Session } from '@deepseek-ai/dsh-session'
import { appendFold, deriveFoldRecords, FoldError, planFold } from '../src/fold.ts'
import { MODEL, addTurn, assistantCall, assistantWithCall, plainSession, surfaceSeqs, toolResult, user as userMessage } from './fixtures.ts'

const roots: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

describe('planFold', () => {
  it('plans a prefix fold that leaves the last keepLast messages visible', () => {
    const session = plainSession()
    const plan = planFold(session.snapshotEvents(), { keepLast: 2, minFoldChars: 1 })
    const nodes = surfaceSeqs(session)
    expect(plan.endSeq).toBe(nodes[nodes.length - 3])
    expect(plan.shadowedSeqs).toEqual(nodes.slice(1, nodes.length - 2))
    expect(plan.startSeq).toBe(nodes[1])
    expect(plan.foldedTokens).toBeGreaterThan(0)
    expect(plan.foldId).toMatch(/^[0-9a-f-]{36}$/u)
  })

  it('pins the first visible user message outside the fold', () => {
    const session = plainSession()
    const plan = planFold(session.snapshotEvents(), { keepLast: 2, minFoldChars: 1 })
    const nodes = surfaceSeqs(session)
    expect(plan.shadowedSeqs).not.toContain(nodes[0])
  })

  it('never folds the leading system prompt and still pins the first user message', () => {
    const session = Session.create(SessionId('fold-system-first'))
    session.append('system/message', { turn: 0, step: 0, message: createSystemMessage('You are a harness agent.') }, { surfaceOp: 'append' })
    addTurn(session, 1, [
      { kind: 'user', text: 'first user message stays visible' },
      { kind: 'assistant', text: 'assistant answer one with plenty of body text to fold away' },
      { kind: 'user', text: 'second user message with more text' },
      { kind: 'assistant', text: 'assistant answer two with plenty of body text to fold away' },
      { kind: 'user', text: 'recent user message' },
      { kind: 'assistant', text: 'recent assistant answer' },
    ])
    const plan = planFold(session.snapshotEvents(), { keepLast: 2, minFoldChars: 1 })
    const nodes = surfaceSeqs(session)
    const systemSeq = nodes[0]!
    const firstUserSeq = nodes[1]!
    expect(plan.shadowedSeqs).not.toContain(systemSeq)
    expect(plan.shadowedSeqs).not.toContain(firstUserSeq)
    expect(plan.startSeq).toBe(nodes[2])
    // And the fold appends cleanly over the system-led surface.
    const { checkpointSeq } = appendFold(session, plan, [{ type: 'text', text: 'SUMMARY' }], { summaryTokens: 3, provider: 'p', model: 'm' })
    const after = surfaceSeqs(session)
    expect(after).toContain(systemSeq)
    expect(after).toContain(checkpointSeq)
    for (const seq of plan.shadowedSeqs) expect(after).not.toContain(seq)
  })

  it('never folds a skill invocation; the window starts after it', () => {
    // fork(context-fold): skill invocations are standing instructions (the
    // `/name` gesture and the superpowers bootstrap) — compression must not
    // be the thing that drops the discipline out of the model's view.
    const session = Session.create(SessionId('fold-skill-invocation'))
    addTurn(session, 1, [
      { kind: 'user', text: 'first user message stays visible' },
    ])
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '<skill_content name="using-workflow">…' }],
      source: { kind: 'skill-invocation', name: 'using-workflow', form: 'instructions' },
    }), { surfaceOp: 'append' })
    addTurn(session, 2, [
      { kind: 'assistant', text: 'assistant answer with plenty of body text to fold away' },
      { kind: 'user', text: 'follow-up user message with more text' },
      { kind: 'assistant', text: 'second assistant answer with plenty of body text to fold away' },
    ])
    const plan = planFold(session.snapshotEvents(), { keepLast: 1, minFoldChars: 1 })
    const nodes = surfaceSeqs(session)
    const invocationSeq = nodes[1]!
    expect(plan.shadowedSeqs).not.toContain(invocationSeq)
    expect(plan.startSeq).toBe(nodes[2])
  })

  it('a mid-history invocation splits the range and older content stays unfolded', () => {
    const session = Session.create(SessionId('fold-invocation-mid'))
    addTurn(session, 1, [
      { kind: 'user', text: 'first user message stays visible' },
      { kind: 'assistant', text: 'old assistant answer with plenty of body text that would fold' },
    ])
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '<skill_content name="brainstorming">…' }],
      source: { kind: 'skill-invocation', name: 'brainstorming', form: 'instructions' },
    }), { surfaceOp: 'append' })
    addTurn(session, 2, [
      { kind: 'assistant', text: 'newer assistant answer with plenty of body text to fold away' },
      { kind: 'user', text: 'recent user message' },
      { kind: 'assistant', text: 'recent assistant answer with body' },
    ])
    const plan = planFold(session.snapshotEvents(), { keepLast: 1, minFoldChars: 1 })
    const nodes = surfaceSeqs(session)
    const invocationIdx = nodes.findIndex(seq => seq === plan.startSeq) - 1
    expect(nodes[invocationIdx]).toBeDefined()
    // Everything in the window sits after the invocation node.
    const nodeOrder = new Map(nodes.map((seq, index) => [Number(seq), index]))
    for (const seq of plan.shadowedSeqs) {
      expect(nodeOrder.get(Number(seq))!).toBeGreaterThan(invocationIdx)
    }
  })

  it('does not pin an assistant-first surface', () => {
    const session = Session.create(SessionId('fold-assistant-first'))
    addTurn(session, 1, [
      { kind: 'assistant', text: 'seeded assistant opener with body' },
      { kind: 'user', text: 'user reply' },
      { kind: 'assistant', text: 'assistant answer' },
      { kind: 'user', text: 'latest user message' },
    ])
    const plan = planFold(session.snapshotEvents(), { keepLast: 1, minFoldChars: 1 })
    const nodes = surfaceSeqs(session)
    expect(plan.startSeq).toBe(nodes[0])
    expect(plan.shadowedSeqs).toContain(nodes[1])
  })

  it('extends the boundary past a tool result whose call stays inside the range', () => {
    const session = Session.create(SessionId('fold-pair'))
    addTurn(session, 1, [
      { kind: 'user', text: 'first user message stays visible' },
      { kind: 'assistant', text: 'assistant answer one with body text' },
      { kind: 'call', callId: 'c1' },
      { kind: 'result', callId: 'c1' },
      { kind: 'user', text: 'follow-up user message' },
      { kind: 'assistant', text: 'recent assistant answer' },
    ])
    // keepLast 3 cuts between the call (inside) and its result (outside).
    const plan = planFold(session.snapshotEvents(), { keepLast: 3, minFoldChars: 1 })
    const nodes = surfaceSeqs(session)
    const resultSeq = nodes.find((seq) => {
      const event = session.snapshotEvents()[seq]
      return event?.type === 'tool/result'
    })
    expect(resultSeq).toBeDefined()
    expect(plan.endSeq).toBe(resultSeq)
    expect(plan.shadowedSeqs).toContain(resultSeq)
  })

  it('never folds a pending tool call', () => {
    const session = Session.create(SessionId('fold-pending'))
    addTurn(session, 1, [
      { kind: 'user', text: 'first user message stays visible' },
      { kind: 'assistant', text: 'assistant answer one with plenty of body text to fold away' },
      { kind: 'user', text: 'second user message with more text' },
      { kind: 'assistant', text: 'assistant answer two with plenty of body text to fold away' },
    ])
    addTurn(session, 2, [
      { kind: 'user', text: 'current turn request' },
      { kind: 'call', callId: 'c2' },
    ], false)
    const plan = planFold(session.snapshotEvents(), { keepLast: 1, minFoldChars: 1 })
    const pending = assistantWithCall(session.snapshotEvents(), 'c2')
    expect(pending).toBeDefined()
    expect(plan.shadowedSeqs).not.toContain(pending!.seq)
    expect(plan.endSeq).toBeLessThan(pending!.seq)
  })

  it('shrinks below an in-window assistant message whose call never got a result', () => {
    const session = Session.create(SessionId('fold-shrink'))
    addTurn(session, 1, [
      { kind: 'user', text: 'first user message stays visible' },
      { kind: 'assistant', text: 'assistant answer one with plenty of body text to fold away' },
      { kind: 'call', callId: 'c9' },
      // No result for c9; a later user message makes the gap land inside the window.
      { kind: 'user', text: 'a later user message that stays visible' },
    ])
    const plan = planFold(session.snapshotEvents(), { keepLast: 1, minFoldChars: 1 })
    const dangling = assistantWithCall(session.snapshotEvents(), 'c9')
    expect(dangling).toBeDefined()
    expect(plan.shadowedSeqs).not.toContain(dangling!.seq)
    expect(plan.endSeq).toBeLessThan(dangling!.seq)
  })

  it('skips interior non-surface and already-shadowed events with notes', () => {
    const session = plainSession()
    const nodes = surfaceSeqs(session)
    // Shadow nodes 1..2 with an empty exclusion, context-editor style; the
    // marker rides the event data record, not the typed message.
    session.append('user/message', {
      ...createUserMessage({ content: [], source: { kind: 'user' } }),
      contextEdit: { mode: 'excluded' },
    } as never, {
      surfaceOp: { op: 'replace', startSeq: nodes[1]!, endSeq: nodes[2]! },
      sourceEventSeqs: [nodes[1]!, nodes[2]!],
    })
    const plan = planFold(session.snapshotEvents(), { keepLast: 2, minFoldChars: 1 })
    expect(plan.shadowedSeqs).not.toContain(nodes[1]!)
    expect(plan.shadowedSeqs).not.toContain(nodes[2]!)
    // Interior protocol events inside the window's seq span are noted; after
    // earlier replacements node order can differ from seq order, so the span
    // runs between the window's min and max seqs.
    expect(plan.skipped.length).toBeGreaterThan(0)
    const low = Math.min(plan.startSeq, plan.endSeq)
    const high = Math.max(plan.startSeq, plan.endSeq)
    for (const note of plan.skipped) {
      const seq = Number((note.match(/seq (\d+)/u) ?? [])[1])
      expect(seq).toBeGreaterThanOrEqual(low)
      expect(seq).toBeLessThanOrEqual(high)
    }
  })

  it('refuses ranges under the minimum character gate', () => {
    const session = plainSession()
    expect(() => planFold(session.snapshotEvents(), { keepLast: 2, minFoldChars: 100000 }))
      .toThrow(expect.objectContaining({ code: 'fold/too-small' }) as never)
  })

  it('plans an explicit middle range without folding older or newer messages', () => {
    const session = plainSession()
    const nodes = surfaceSeqs(session)
    const plan = planFold(session.snapshotEvents(), {
      minFoldChars: 1,
      startSeq: Number(nodes[2]),
      endSeq: Number(nodes[4]),
    })
    expect(plan.shadowedSeqs).toEqual(nodes.slice(2, 5))
    expect(plan.startSeq).toBe(nodes[2])
    expect(plan.endSeq).toBe(nodes[4])
    const { checkpointSeq } = appendFold(session, plan, [{ type: 'text', text: 'SUMMARY' }], {
      summaryTokens: 3,
      provider: 'p',
      model: 'm',
    })
    const after = surfaceSeqs(session)
    expect(after).toContain(nodes[0])
    expect(after).toContain(nodes[1])
    expect(after).toContain(nodes[5])
    expect(after).toContain(checkpointSeq)
    for (const seq of plan.shadowedSeqs) expect(after).not.toContain(seq)
  })

  it('refuses unknown, reversed, incomplete, or keepLast-combined explicit ranges', () => {
    const session = plainSession()
    const nodes = surfaceSeqs(session)
    const events = session.snapshotEvents()
    expect(() => planFold(events, { minFoldChars: 1, startSeq: 9999, endSeq: Number(nodes[2]) }))
      .toThrow(expect.objectContaining({ code: 'fold/bad-range' }) as never)
    expect(() => planFold(events, { minFoldChars: 1, startSeq: Number(nodes[4]), endSeq: Number(nodes[2]) }))
      .toThrow(expect.objectContaining({ code: 'fold/bad-range' }) as never)
    expect(() => planFold(events, { minFoldChars: 1, startSeq: Number(nodes[2]) }))
      .toThrow(expect.objectContaining({ code: 'fold/bad-range' }) as never)
    expect(() => planFold(events, {
      minFoldChars: 1,
      keepLast: 2,
      startSeq: Number(nodes[2]),
      endSeq: Number(nodes[4]),
    })).toThrow(expect.objectContaining({ code: 'fold/bad-range' }) as never)
  })

  it('refuses explicit ranges covering the protected prefix, first user task, or a skill invocation', () => {
    const plain = plainSession()
    const plainNodes = surfaceSeqs(plain)
    expect(() => planFold(plain.snapshotEvents(), {
      minFoldChars: 1,
      startSeq: Number(plainNodes[0]),
      endSeq: Number(plainNodes[2]),
    })).toThrow(expect.objectContaining({ code: 'fold/bad-range' }) as never)

    const systemFirst = Session.create(SessionId('fold-range-system'))
    systemFirst.append('system/message', { turn: 0, step: 0, message: createSystemMessage('You are a harness agent.') }, { surfaceOp: 'append' })
    addTurn(systemFirst, 1, [
      { kind: 'user', text: 'first user message stays visible' },
      { kind: 'assistant', text: 'assistant answer with body text' },
      { kind: 'user', text: 'follow-up user message' },
    ])
    const systemNodes = surfaceSeqs(systemFirst)
    expect(() => planFold(systemFirst.snapshotEvents(), {
      minFoldChars: 1,
      startSeq: Number(systemNodes[0]),
      endSeq: Number(systemNodes[2]),
    })).toThrow(expect.objectContaining({ code: 'fold/bad-range' }) as never)

    const skill = Session.create(SessionId('fold-range-skill'))
    addTurn(skill, 1, [{ kind: 'user', text: 'first user message stays visible' }])
    skill.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '<skill_content name="brainstorming">…' }],
      source: { kind: 'skill-invocation', name: 'brainstorming', form: 'instructions' },
    }), { surfaceOp: 'append' })
    addTurn(skill, 2, [
      { kind: 'assistant', text: 'assistant answer with body text' },
      { kind: 'user', text: 'follow-up user message' },
    ])
    const skillNodes = surfaceSeqs(skill)
    expect(() => planFold(skill.snapshotEvents(), {
      minFoldChars: 1,
      startSeq: Number(skillNodes[1]),
      endSeq: Number(skillNodes[2]),
    })).toThrow(expect.objectContaining({ code: 'fold/bad-range' }) as never)
  })

  it('refuses explicit ranges that split a tool call/result pair or include a pending call', () => {
    const session = Session.create(SessionId('fold-range-pair'))
    addTurn(session, 1, [
      { kind: 'user', text: 'first user message stays visible' },
      { kind: 'assistant', text: 'assistant answer one with body text' },
      { kind: 'call', callId: 'c1' },
      { kind: 'result', callId: 'c1' },
      { kind: 'user', text: 'follow-up user message' },
      { kind: 'assistant', text: 'recent assistant answer' },
    ])
    const nodes = surfaceSeqs(session)
    const callIndex = nodes.findIndex(seq => JSON.stringify(session.snapshotEvents()[seq]?.data).includes('"tool-call"'))
    const resultIndex = nodes.findIndex(seq => session.snapshotEvents()[seq]?.type === 'tool/result')
    expect(callIndex).toBeGreaterThanOrEqual(0)
    expect(resultIndex).toBeGreaterThan(callIndex)
    expect(() => planFold(session.snapshotEvents(), {
      minFoldChars: 1,
      startSeq: Number(nodes[callIndex]),
      endSeq: Number(nodes[callIndex]),
    })).toThrow(expect.objectContaining({ code: 'fold/bad-range' }) as never)
    expect(() => planFold(session.snapshotEvents(), {
      minFoldChars: 1,
      startSeq: Number(nodes[resultIndex]),
      endSeq: Number(nodes[resultIndex]),
    })).toThrow(expect.objectContaining({ code: 'fold/bad-range' }) as never)
    const pairPlan = planFold(session.snapshotEvents(), {
      minFoldChars: 1,
      startSeq: Number(nodes[callIndex]),
      endSeq: Number(nodes[resultIndex]),
    })
    expect(pairPlan.shadowedSeqs).toEqual(nodes.slice(callIndex, resultIndex + 1))

    const pending = Session.create(SessionId('fold-range-pending'))
    addTurn(pending, 1, [
      { kind: 'user', text: 'first user message stays visible' },
      { kind: 'assistant', text: 'assistant answer with body text' },
      { kind: 'call', callId: 'c2' },
    ], false)
    const pendingNodes = surfaceSeqs(pending)
    const pendingCall = pendingNodes.findIndex(seq => JSON.stringify(pending.snapshotEvents()[seq]?.data).includes('"tool-call"'))
    expect(pendingCall).toBeGreaterThanOrEqual(0)
    expect(() => planFold(pending.snapshotEvents(), {
      minFoldChars: 1,
      startSeq: Number(pendingNodes[pendingCall]),
      endSeq: Number(pendingNodes[pendingCall]),
    })).toThrow(expect.objectContaining({ code: 'fold/bad-range' }) as never)
  })

  it('refuses when nothing is foldable', () => {
    const session = Session.create(SessionId('fold-empty'))
    addTurn(session, 1, [
      { kind: 'user', text: 'only a user message' },
      { kind: 'assistant', text: 'one answer' },
    ])
    try {
      planFold(session.snapshotEvents(), { keepLast: 2, minFoldChars: 1 })
      expect.unreachable('planFold should have thrown')
    } catch (error) {
      expect(error).toBeInstanceOf(FoldError)
      expect((error as FoldError).code).toBe('fold/nothing-foldable')
    }
  })
})

describe('appendFold', () => {
  it('writes the four-event protocol and the surface folds', () => {
    const session = plainSession()
    const eventsBefore = session.snapshotEvents()
    const plan = planFold(eventsBefore, { keepLast: 2, minFoldChars: 1 })
    const summaryBlocks: ContentBlock[] = [{ type: 'text', text: 'SUMMARY: the task and decisions' }]
    const { startEventSeq, checkpointSeq } = appendFold(session, plan, summaryBlocks, { summaryTokens: 7, provider: MODEL, model: MODEL })

    const events = session.snapshotEvents()
    expect(events.length).toBe(eventsBefore.length + 4)
    const start = events[events.length - 4]!
    const summary = events[events.length - 3]!
    const checkpoint = events[events.length - 2]!
    const end = events[events.length - 1]!
    expect(start.type).toBe('compaction/start')
    expect(start.seq).toBe(startEventSeq)
    expect(summary.type).toBe('compaction/summary')
    expect(summary.data).toMatchObject({
      origin: 'model-fold',
      shadowedSeqs: plan.shadowedSeqs,
      shadowedTokenCount: plan.foldedTokens,
      foldedTokens: plan.foldedTokens,
      summaryTokens: 7,
    })
    expect(checkpoint.type).toBe('user/message')
    expect(checkpoint.seq).toBe(checkpointSeq)
    expect(checkpoint.surfaceOp).toEqual({ op: 'replace', startSeq: plan.startSeq, endSeq: plan.endSeq })
    expect(checkpoint.sourceEventSeqs).toEqual([start.seq, summary.seq, ...plan.shadowedSeqs])
    expect((checkpoint.data as { source: { kind: string } }).source.kind).toBe('compact-checkpoint')
    expect(JSON.stringify(checkpoint.data)).toContain('SUMMARY: the task and decisions')
    expect(end.type).toBe('compaction/end')

    const nodes = surfaceSeqs(session)
    for (const seq of plan.shadowedSeqs) expect(nodes).not.toContain(seq)
    expect(nodes).toContain(checkpointSeq)
  })
})

describe('appendFold mid-turn durability', () => {
  it('a fold written during an open turn replays through persistence', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-context-fold-midturn-'))
    roots.push(root)
    const ctx = new Context()
    contexts.push(ctx)
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions'), compression: 'none' })
    const sessionId = SessionId('fold-midturn')
    const session = ctx.sessions.create(sessionId)
    // The write handle must exist before the events: pre-handle appends are never routed.
    await ctx.sessionPersistence.create(session.header)
    addTurn(session, 1, [
      { kind: 'user', text: 'first user message stays visible with enough body' },
      { kind: 'assistant', text: 'assistant answer one with plenty of body text to fold' },
      { kind: 'user', text: 'second user message with more text' },
      { kind: 'assistant', text: 'assistant answer two with plenty of body text to fold' },
    ])
    // Turn 2 in the real loop's shape: the fold lands DURING tool execution —
    // between tool/call and tool/result of one step.
    session.append('turn/start', { turn: 2 })
    session.append('step/start', { turn: 2, step: 1 })
    session.append('user/message', userMessage('current turn request with body text'), { surfaceOp: 'append' })
    session.append('step/end', { turn: 2, step: 1 })
    session.append('step/start', { turn: 2, step: 2 })
    session.append('assistant/message', { stream: [], turn: 2, step: 2, message: assistantCall('c2') }, { surfaceOp: 'append' })
    session.append('tool/call', { turn: 2, step: 2, callId: ToolCallId('c2'), name: 'read', arguments: '{}' })
    const plan = planFold(session.snapshotEvents(), { keepLast: 1, minFoldChars: 1 })
    appendFold(session, plan, [{ type: 'text', text: 'SUMMARY: mid-turn fold' }], { summaryTokens: 4, provider: 'p', model: 'm' })
    session.append('tool/result', { turn: 2, step: 2, message: toolResult('c2') }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 2, step: 2 })
    session.append('turn/end', { turn: 2, reason: { kind: 'stop' } as never })
    expect(await ctx.sessions.flush(session)).toBe(true)
    // Cold read must accept the log (the format validator matches compaction
    // ownership against the open turn).
    const read = await ctx.sessionPersistence.open(sessionId, 'read')
    try {
      const { events } = await read.read()
      expect(events.length).toBeGreaterThan(0)
    } finally {
      await read.close()
    }
  })
})

describe('deriveFoldRecords', () => {
  it('round-trips appended folds from the log alone', () => {
    const session = plainSession()
    const plan = planFold(session.snapshotEvents(), { keepLast: 2, minFoldChars: 1 })
    const { checkpointSeq } = appendFold(
      session,
      plan,
      [{ type: 'text', text: 'SUMMARY: the task and decisions' }],
      { summaryTokens: 7, provider: MODEL, model: MODEL },
    )
    const records = deriveFoldRecords(session.snapshotEvents())
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({
      foldId: plan.foldId,
      checkpointSeq,
      shadowedSeqs: plan.shadowedSeqs,
      foldedTokens: plan.foldedTokens,
      summaryTokens: 7,
    })
    expect(records[0]!.summaryText).toContain('SUMMARY: the task and decisions')
  })

  it('ignores engine compaction checkpoints without the model-fold origin', () => {
    const session = plainSession()
    const plan = planFold(session.snapshotEvents(), { keepLast: 2, minFoldChars: 1 })
    appendFold(session, plan, [{ type: 'text', text: 'SUMMARY' }], { summaryTokens: 7, provider: MODEL, model: MODEL })
    // An engine-shaped summary (no origin marker) must not become a fold record.
    const engineId = CompactionId('engine-id-0001')
    session.append('compaction/start', { compactionId: engineId, turn: null })
    session.append('compaction/summary', {
      compactionId: engineId,
      summary: [{ type: 'text', text: 'engine summary' }],
      shadowedRange: { start: SessionSeq(0), end: SessionSeq(1) },
      shadowedSeqs: [SessionSeq(0), SessionSeq(1)],
      shadowedTokenCount: 10,
      provider: MODEL,
      model: MODEL,
    })
    session.append('compaction/end', { compactionId: engineId, turn: null })
    const records = deriveFoldRecords(session.snapshotEvents())
    expect(records).toHaveLength(1)
    expect(records[0]!.foldId).toBe(plan.foldId)
  })
})

describe('FoldError', () => {
  it('carries a stable code and detail', () => {
    const error = new FoldError('fold/too-small', 'range too small', { chars: 3 })
    expect(error).toBeInstanceOf(Error)
    expect(error.code).toBe('fold/too-small')
    expect(error.detail).toEqual({ chars: 3 })
  })
})
