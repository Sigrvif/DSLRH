/**
 * The Context tab appends its edits, restores and checkpoint expansions once a
 * turn has closed -- the one place a cited system, developer, assistant or tool
 * result event can follow `turn/end`. Inside a turn the lifecycle check is
 * unchanged: a batch result still cites the call it answers and closes that
 * lifecycle.
 */
// fork(context-editor): the lifecycle check accepts the Context tab's post-turn events and nothing else (2.4.40).

import { describe, expect, it } from 'vitest'
import { SESSION_FORMAT_VERSION, Session, SessionId, SessionLogOffset, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import { sessionFormatCatalog } from '@deepseek-ai/dsh-session-format-catalog'
import type { SessionFormatEvent } from '@deepseek-ai/dsh-session-format'

/** One row of a stored log: an event envelope without its seq/time, typed as the format sees it. */
type Row = Pick<SessionFormatEvent, 'type' | 'data'> & Partial<Pick<SessionFormatEvent, 'surfaceOp' | 'sourceEventSeqs'>>
const row = (type: SessionFormatEvent['type'], data: SessionFormatEvent['data']): Row => ({ type, data })
const appended = (type: SessionFormatEvent['type'], data: SessionFormatEvent['data']): Row => ({ ...row(type, data), surfaceOp: 'append' })
/** One event standing on the surface in place of, or beside, the events it cites. */
const cited = (candidate: Row, op: SessionFormatEvent['surfaceOp'], sources: number[]): Row =>
  ({ ...candidate, surfaceOp: op, sourceEventSeqs: sources })
/** The same event appended without citing anything. */
const uncited = (candidate: Row): Row => ({ type: candidate.type, data: candidate.data, surfaceOp: 'append' })

const step = { turn: 1, step: 1 }
const call = { type: 'tool-call', id: 'call', name: 'read', arguments: '{}' }
const answer = {
  id: 'answer', role: 'assistant', source: { kind: 'model', provider: 'mock', model: 'mock' },
  content: [{ type: 'text', text: 'the answer' }, call],
}
const output = {
  id: 'output', role: 'tool', source: { kind: 'tool', callId: 'call' }, toolCallId: 'call',
  content: [{ type: 'text', text: 'the output' }],
}
const question = { id: 'question', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'the question' }] }
const instruction = {
  id: 'instruction', role: 'developer', source: { kind: 'tool-registry' },
  content: [{ type: 'tool-addition', toolName: 'search' }, { type: 'tool-removal', toolName: 'old' }],
}
/**
 * One finished exchange. Seq 2 is the request header and seq 3 the developer
 * message it declares; seq 4 is the question, seq 5 the answer (its tool call
 * at seq 6), seq 7 the tool result.
 */
const exchange = (): Row[] => [
  row('turn/start', { turn: 1 }),
  row('step/start', step),
  row('request/header', {
    reason: 'initial',
    header: { config: { provider: 'mock', model: 'mock' }, tools: [{ name: 'search', description: 'Search', parameters: {}, deferLoading: true }] },
  }),
  appended('developer/message', { ...step, headerSeq: 2, message: instruction }),
  appended('user/message', question),
  appended('assistant/message', { ...step, stream: [], message: answer }),
  row('tool/call', { ...step, callId: 'call', name: 'read', arguments: '{}' }),
  appended('tool/result', { ...step, message: output }),
  row('step/end', step),
  row('turn/end', { turn: 1, reason: { kind: 'completed' } }),
]

/** What `editMessage` appends for the answer at seq 5: its first textual block replaced, the tool call kept. */
const editedAnswer = (): Row => cited(
  row('assistant/message', { ...step, message: { ...answer, content: [{ type: 'text', text: 'edited' }, call] }, contextEdit: { mode: 'edited' } }),
  { op: 'replace', startSeq: 5, endSeq: 5 }, [5],
)
/** What `editMessage` appends for the tool result at seq 7: the whole data record, only the content changed. */
const editedOutput = (): Row => cited(
  row('tool/result', { ...step, message: { ...output, content: [{ type: 'text', text: 'edited' }] } }),
  { op: 'replace', startSeq: 7, endSeq: 7 }, [7],
)
/** What `excludeRange` appends for a range: one empty stub that cites every seq of the range. */
const stub = (startSeq: number, endSeq: number): Row => cited(
  row('user/message', { ...question, id: 'stub', content: [], contextEdit: { mode: 'excluded' } }),
  { op: 'replace', startSeq, endSeq }, Array.from({ length: endSeq - startSeq + 1 }, (_, index) => startSeq + index),
)

/** Exercise physical JSON, catalog relationship admission, Session adoption, and derivation together. */
function reopen(rows: readonly Row[]) {
  const restore = sessionFormatCatalog.createRestore(
    { type: 'session', version: 4, id: 'context-edit', createdAt: 1, delegationDepth: 0, isSeeded: false },
    { recovery: 'strict', validation: 'current' },
  )
  for (const [seq, candidate] of rows.entries()) {
    const event: SessionFormatEvent = { ...candidate, seq, time: seq + 1 }
    restore.decodeRow(JSON.parse(JSON.stringify(sessionFormatCatalog.encodeCurrentEvent(event))))
  }
  const artifact = restore.finish()
  const { parentSession, ...source } = artifact.header
  const header: SessionHeader = {
    ...source,
    version: SESSION_FORMAT_VERSION,
    id: SessionId(source.id),
    ...(parentSession === undefined ? {} : { parentSession: SessionId(parentSession) }),
  }
  const session = Session.fromRestore(header.id, artifact.events as SessionEvent[], header, SessionLogOffset(0), 'detached')
  return { artifact, messages: session.deriveMessages() }
}

const textOf = (messages: readonly { role: string; content: unknown }[], role: string): string =>
  JSON.stringify(messages.filter(message => message.role === role).map(message => message.content))

describe('cited events after the turn has closed', () => {
  it('accepts a Context-tab edit of an assistant message, its tool call kept', () => {
    const { messages } = reopen([...exchange(), editedAnswer()])
    expect(textOf(messages, 'assistant')).toContain('edited')
    expect(textOf(messages, 'assistant')).not.toContain('the answer')
    expect(messages.filter(message => message.role === 'tool')).toHaveLength(1)
  })

  it('accepts a Context-tab edit of a tool result', () => {
    const { messages } = reopen([...exchange(), editedOutput()])
    expect(textOf(messages, 'tool')).toContain('edited')
  })

  it('accepts a restore: the first original re-materialized in place, the rest appended after it', () => {
    // excludeRange(5..7) leaves one stub at seq 10; restoreRange(5..7) re-materializes seq 5 in its place and appends seq 7.
    const { messages } = reopen([
      ...exchange(), stub(5, 7),
      cited(row('assistant/message', { ...step, stream: [], message: { ...answer, id: 'answer-again' } }), { op: 'replace', startSeq: 10, endSeq: 10 }, [10, 5, 7]),
      cited(row('tool/result', { ...step, message: { ...output, id: 'output-again' } }), 'append', [7]),
    ])
    expect(textOf(messages, 'assistant')).toContain('the answer')
    expect(textOf(messages, 'tool')).toContain('the output')
  })

  it('accepts a restore of an excluded developer message', () => {
    // excludeRange(3..3) leaves a stub at seq 10; restoreRange(3..3) re-materializes seq 3 in its place.
    const { artifact } = reopen([
      ...exchange(), stub(3, 3),
      cited(row('developer/message', { ...step, headerSeq: 2, message: { ...instruction, id: 'instruction-again' } }), { op: 'replace', startSeq: 10, endSeq: 10 }, [10, 3]),
    ])
    expect(artifact.events.at(-1)?.type).toBe('developer/message')
  })

  it('still rejects a cited tool/call after the turn has closed', () => {
    // A re-played call must never slip past the strict step, cited or not.
    expect(() => reopen([...exchange(), cited(row('tool/call', { ...step, callId: 'call', name: 'read', arguments: '{}' }), 'append', [6])])).toThrow(/open turn/)
  })

  it('still rejects a cited system message after the turn has closed', () => {
    // System messages live only at the protected surface head; no Context-tab operation replaces one.
    const system = { id: 'system', role: 'system', source: { kind: 'plugin', plugin: '@deepseek-ai/dsh-system-prompt' }, content: [] }
    expect(() => reopen([...exchange(), cited(row('system/message', { ...step, message: system }), { op: 'replace', startSeq: 4, endSeq: 4 }, [4])])).toThrow()
  })

  it.each([
    ['an assistant message', editedAnswer()],
    ['a tool result', editedOutput()],
    ['a developer message', cited(row('developer/message', { ...step, headerSeq: 2, message: instruction }), { op: 'replace', startSeq: 3, endSeq: 3 }, [3])],
  ] satisfies Array<[string, Row]>)('still rejects %s after the turn has closed when it cites nothing', (_name, candidate) => {
    expect(() => reopen([...exchange(), uncited(candidate)])).toThrow(/open turn/)
  })

  it('keeps the lifecycle check for cited results inside a step', () => {
    // A batch result cites the call it answers (core/tools/src/batch.ts); the check still owns it there.
    const head = exchange().slice(0, 7)
    const tail = exchange().slice(8)
    const batchResult = cited(row('tool/result', { ...step, message: output }), 'append', [6])
    expect(() => reopen([...head, batchResult, ...tail])).not.toThrow()
    const unknownCall: Row = {
      type: 'tool/result', surfaceOp: 'append', sourceEventSeqs: [6],
      data: { ...step, message: { ...output, source: { kind: 'tool', callId: 'unknown' }, toolCallId: 'unknown' } },
    }
    expect(() => reopen([...head, unknownCall, ...tail])).toThrow(/no advertised tool lifecycle/)
    expect(() => reopen([...head, batchResult, batchResult, ...tail])).toThrow(/no advertised tool lifecycle/)
  })
})
