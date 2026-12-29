import { describe, expect, it } from 'vitest'
import type {
  SessionEventLikeEntry, SessionLiveEventEntry,
} from '@deepseek-ai/dsh-api-session-controller/client'
import { createMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import { ConversationLocationIndex } from '@deepseek-ai/dsh-client-ui-conversation/client'

/** The structural shape every durable test event shares; SessionEvent is assignable to it. */
interface TestEvent {
  readonly seq: number
  readonly time: number
  readonly type: string
  readonly data: unknown
  readonly surfaceOp?: unknown
  readonly sourceEventSeqs?: readonly number[]
}

function at(seq: number, type: string, data: unknown, extra: Omit<TestEvent, 'seq' | 'time' | 'type' | 'data'> = {}): SessionLiveEventEntry {
  const event: TestEvent = { seq, time: 1_700_000_000_000 + seq, type, data, ...extra }
  return { type: 'event', event: event as SessionEvent }
}

function userMessage(text: string): Record<string, unknown> {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

/** One exchange closed by its turn, followed by one post-turn Context-tab replacement. */
function editedWindow(): SessionEventLikeEntry[] {
  return [
    at(1, 'turn/start', { turn: 1 }),
    at(2, 'step/start', { turn: 1, step: 1 }),
    at(3, 'user/message', userMessage('question'), { surfaceOp: 'append' }),
    at(4, 'assistant/message', {
      turn: 1, step: 1,
      stream: [],
      message: createMessage({
        role: 'assistant', content: [{ type: 'text', text: 'answer' }],
        source: { kind: 'model', provider: 'test', model: 'test' },
      }),
    }, { surfaceOp: 'append' }),
    at(5, 'step/end', { turn: 1, step: 1 }),
    at(6, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    at(7, 'user/message', {
      ...userMessage('edited question'),
      contextEdit: { mode: 'edited' },
    }, { surfaceOp: { op: 'replace', startSeq: 3, endSeq: 3 }, sourceEventSeqs: [3] }),
  ]
}

describe('fork(context-editor) cited locations', () => {
  it('resolves a replacement to the location of the earliest event it cites', () => {
    const index = new ConversationLocationIndex()
    const entries = editedWindow()
    index.rebuild(entries)
    const original = entries[2]?.event as SessionEvent
    const replacement = entries.at(-1)?.event as SessionEvent
    expect(index.locationOf(original)).toMatchObject({ kind: 'step', turn: { turn: 1 }, step: { step: 1 } })
    // The replacement presents where the original sat, not where the append landed.
    expect(index.locationOf(replacement)).toEqual(index.locationOf(original))
  })

  it('indexes the replacement into the cited turn membership', () => {
    const index = new ConversationLocationIndex()
    const entries = editedWindow()
    index.rebuild(entries)
    const replacement = entries.at(-1)?.event as SessionEvent
    const turn = index.snapshot().turns.get(1)
    // turnNavigation and bottom folding read turn membership through the index.
    expect(turn?.steps.map(step => step.step)).toContain(1)
    expect(index.locationOf(replacement).kind).toBe('step')
  })

  it('keeps the natural coordinates when the cited events are outside the window', () => {
    // A replacement with an unloaded citation resolves exactly like a plain
    // event appended at the same post-turn position.
    const index = new ConversationLocationIndex()
    index.rebuild([
      at(1, 'turn/start', { turn: 2 }),
      at(2, 'step/start', { turn: 2, step: 1 }),
      at(3, 'step/end', { turn: 2, step: 1 }),
      at(4, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
      at(5, 'user/message', userMessage('plain'), { surfaceOp: 'append' }),
      at(6, 'user/message', {
        ...userMessage('edited question'),
        contextEdit: { mode: 'edited' },
      }, { surfaceOp: { op: 'replace', startSeq: 40, endSeq: 40 }, sourceEventSeqs: [40] }),
    ])
    const plain = index.locationOf({ seq: 5 } as SessionEvent)
    const replacement = index.locationOf({ seq: 6 } as SessionEvent)
    expect(replacement).toEqual(plain)
  })

  it('resolves restored appends to the original turn they cite', () => {
    const index = new ConversationLocationIndex()
    index.rebuild([
      at(1, 'turn/start', { turn: 1 }),
      at(2, 'step/start', { turn: 1, step: 1 }),
      at(3, 'user/message', userMessage('original prompt'), { surfaceOp: 'append' }),
      at(4, 'step/end', { turn: 1, step: 1 }),
      at(5, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
      at(6, 'turn/start', { turn: 2 }),
      at(7, 'step/start', { turn: 2, step: 1 }),
      at(8, 'step/end', { turn: 2, step: 1 }),
      at(9, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
      at(10, 'user/message', userMessage('original prompt'), {
        surfaceOp: 'append',
        sourceEventSeqs: [3],
      }),
    ])
    expect(index.locationOf({ seq: 10 } as SessionEvent)).toEqual(index.locationOf({ seq: 3 } as SessionEvent))
  })
})
