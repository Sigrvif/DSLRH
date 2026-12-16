/** The compress tool: gates, fold execution, and result rendering. */
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId, createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId, foldSurface } from '@deepseek-ai/dsh-session'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import SessionProjections from '@deepseek-ai/dsh-session-projection'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { type ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { afterEach, describe, expect, it } from 'vitest'
import { deriveFoldRecords } from '../src/fold.ts'
import { COMPRESS_DESCRIPTION } from '../src/prompts.ts'
import { registerFoldTools, type ResolvedFoldConfig } from '../src/tools.ts'
import { addTurn, plainSession } from './fixtures.ts'

const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

const CONFIG: ResolvedFoldConfig = {
  enabled: true,
  keepLast: 2,
  minFoldChars: 1,
  minSummaryChars: 20,
  decompressCapChars: 24000,
  searchLimit: 8,
  nudgeGrowthRatio: 0.1,
  pressureNudgeRatio: 0.75,
  nudgeAdviseRatio: 0.4,
  nudgeInfoMaxTokens: 200000,
  nudgeDemandRatio: 0.7,
  nudgeDemandRemainingTokens: 150000,
  nudgeUrgentRemainingTokens: 64000,
}

const SUMMARY = 'Open objectives: ship the fold feature.\n- Decision: folds are model-driven checkpoints\n- File: src/fold.ts:1'

async function mounted(config: ResolvedFoldConfig = CONFIG) {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(SessionProjections)
  await ctx.plugin(SandboxPolicy, { mode: 'danger-full-access' })
  const dispose = registerFoldTools(ctx, config)
  const call = (session: Session | undefined, arguments_: unknown) => executeToolFixture(ctx, {
    name: 'compress',
    arguments: arguments_,
    callId: ToolCallId('compress-call'),
    signal: new AbortController().signal,
    ...(session === undefined ? {} : { agent: { session } as unknown as Agent }),
  })
  return { ctx, call, dispose }
}

interface CompressValue {
  ok: boolean
  folded?: number
  savedTokens?: number
  checkpointSeq?: number
  foldId?: string
  reason?: string
  hint?: string
}

function valueOf(result: ToolExecutionResult): CompressValue {
  if (result.isError) throw new Error(`compress failed: ${JSON.stringify(result.content)}`)
  return result.value as unknown as CompressValue
}

describe('compress tool', () => {
  it('folds the planned range and records the checkpoint in the log', async () => {
    const session = Session.create(SessionId('compress-happy'))
    addTurn(session, 1, [
      { kind: 'user', text: 'first user message stays visible' },
      { kind: 'assistant', text: 'assistant answer one with enough body text to fold away '.repeat(8) },
      { kind: 'user', text: 'second user message' },
      { kind: 'assistant', text: 'assistant answer two with enough body text to fold away '.repeat(8) },
      { kind: 'user', text: 'recent user message' },
      { kind: 'assistant', text: 'recent assistant answer' },
    ])
    const eventsBefore = session.snapshotEvents().length
    const { call } = await mounted()
    const result = await call(session, { summary: SUMMARY })
    const value = valueOf(result)
    expect(value.ok).toBe(true)
    expect(value.folded).toBe(3)
    expect(value.savedTokens).toBeGreaterThan(0)
    expect(value.foldId).toMatch(/^[0-9a-f]{8}$/u)
    const events = session.snapshotEvents()
    expect(events.length).toBe(eventsBefore + 4)
    const records = deriveFoldRecords(events)
    expect(records).toHaveLength(1)
    // The surface no longer carries the folded originals.
    const nodes = [...foldSurface(events).nodes]
    for (const record of records) {
      for (const seq of record.shadowedSeqs) expect(nodes).not.toContain(seq)
    }
  })

  it('rejects a too-short summary before touching the log', async () => {
    const session = plainSession('compress-short')
    const eventsBefore = session.snapshotEvents().length
    const { call } = await mounted()
    const value = valueOf(await call(session, { summary: 'too short' }))
    expect(value.ok).toBe(false)
    expect(value.reason).toContain('summary')
    expect(typeof value.hint).toBe('string')
    expect(session.snapshotEvents().length).toBe(eventsBefore)
  })

  it('rejects a summary without an Open objectives line before touching the log', async () => {
    const session = plainSession('compress-no-objectives')
    const eventsBefore = session.snapshotEvents().length
    const { call } = await mounted()
    const value = valueOf(await call(session, {
      summary: 'A detailed summary with plenty of characters, commands and paths, but no carry-forward line.',
    }))
    expect(value.ok).toBe(false)
    expect(value.reason).toContain('Open objectives')
    expect(session.snapshotEvents().length).toBe(eventsBefore)
  })

  it('carries folded human user messages verbatim in the checkpoint', async () => {
    const session = plainSession('compress-preserve-user')
    const { call } = await mounted()
    const value = valueOf(await call(session, { summary: SUMMARY }))
    expect(value.ok).toBe(true)
    const checkpoint = session.snapshotEvents().find(event =>
      event.type === 'user/message' && (event.data.source as { kind?: string }).kind === 'compact-checkpoint')
    expect(checkpoint).toBeDefined()
    const text = checkpoint!.type === 'user/message'
      ? checkpoint!.data.content.filter(block => block.type === 'text').map(block => block.text).join('')
      : ''
    expect(text).toContain('second user message')
    expect(text).toContain('Open objectives: ship the fold feature.')
    expect(text).not.toContain('first user message stays visible')
  })

  it('preserves workspace instructions and ignores generated user-role notices', async () => {
    const session = Session.create(SessionId('compress-preserve-sources'))
    addTurn(session, 1, [
      { kind: 'user', text: 'pinned first user' },
      { kind: 'assistant', text: 'old assistant body to fold away' },
    ])
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'generated fold reminder that must not be preserved' }],
      source: { kind: 'context-fold' } as never,
    }), { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'repo rule: never publish without maintainer review' }],
      source: { kind: 'agent-instructions' } as never,
    }), { surfaceOp: 'append' })
    addTurn(session, 2, [
      { kind: 'assistant', text: 'second old assistant body to fold away' },
      { kind: 'user', text: 'recent user message' },
      { kind: 'assistant', text: 'recent assistant answer' },
    ])
    const { call } = await mounted()
    const value = valueOf(await call(session, { summary: SUMMARY }))
    expect(value.ok).toBe(true)
    const checkpoint = session.snapshotEvents().find(event =>
      event.type === 'user/message' && (event.data.source as { kind?: string }).kind === 'compact-checkpoint')
    expect(checkpoint).toBeDefined()
    const text = checkpoint!.type === 'user/message'
      ? checkpoint!.data.content.filter(block => block.type === 'text').map(block => block.text).join('')
      : ''
    expect(text).toContain('repo rule: never publish without maintainer review')
    expect(text).not.toContain('generated fold reminder that must not be preserved')
  })

  it('carries preserved user messages through a later fold', async () => {
    const session = Session.create(SessionId('compress-refold-preserve'))
    addTurn(session, 1, [
      { kind: 'user', text: 'pinned request' },
      { kind: 'assistant', text: 'old assistant answer with plenty of body text to fold' },
      { kind: 'user', text: 'KEEP: never release without maintainer review' },
      { kind: 'assistant', text: 'more old assistant answer body to fold away' },
      { kind: 'user', text: 'recent request' },
      { kind: 'assistant', text: 'recent answer' },
    ])
    const { call } = await mounted()
    expect(valueOf(await call(session, { summary: SUMMARY })).ok).toBe(true)
    addTurn(session, 2, [
      { kind: 'user', text: 'NEW: include the Windows test package' },
      { kind: 'assistant', text: 'new assistant answer with enough body text to fold' },
      { kind: 'user', text: 'latest request' },
      { kind: 'assistant', text: 'latest answer' },
    ])
    const second = valueOf(await call(session, { summary: 'Open objectives: ship the Windows test build.\n- Decision: second fold' }))
    expect(second.ok).toBe(true)
    const checkpoints = session.snapshotEvents().filter(event =>
      event.type === 'user/message' && (event.data.source as { kind?: string }).kind === 'compact-checkpoint')
    const last = checkpoints.at(-1)
    expect(last).toBeDefined()
    const text = last!.type === 'user/message'
      ? last!.data.content.filter(block => block.type === 'text').map(block => block.text).join('')
      : ''
    expect(text).toContain('KEEP: never release without maintainer review')
    expect(text).toContain('NEW: include the Windows test package')
  })

  it('returns guidance when the foldable range is under the minimum', async () => {
    const session = Session.create(SessionId('compress-small'))
    addTurn(session, 1, [
      { kind: 'user', text: 'hi' },
      { kind: 'assistant', text: 'hello' },
      { kind: 'user', text: 'again' },
      { kind: 'assistant', text: 'bye' },
    ])
    const { call } = await mounted({ ...CONFIG, minFoldChars: 100000 })
    const value = valueOf(await call(session, { summary: SUMMARY }))
    expect(value.ok).toBe(false)
    expect(value.reason).toContain('chars')
    expect(value.hint).toContain('acp_status')
  })

  it('fails as a tool error when no agent session rides the execution', async () => {
    const { call } = await mounted()
    const result = await call(undefined, { summary: SUMMARY })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('agent')
  })

  it('renders a markdown confirmation carrying the saved tokens', async () => {
    const session = plainSession('compress-render')
    const { ctx, call } = await mounted()
    await call(session, { summary: SUMMARY })
    const definition = [...ctx.tools.definitions()].find(tool => tool.name === 'compress')
    expect(definition).toBeDefined()
    const value = valueOf(await call(session, { summary: `${SUMMARY} second fold with more text` }))
    const content = definition!.output.render({ summary: SUMMARY }, value as never)
    const text = JSON.stringify(content)
    expect(value.ok).toBe(true)
    expect(text).toContain('Folded')
    expect(text).toContain(String(value.savedTokens))
    expect(text).toContain('decompress')
  })

  it('keeps the description byte-stable (cache anchor)', async () => {
    const { ctx } = await mounted()
    const definition = [...ctx.tools.definitions()].find(tool => tool.name === 'compress')
    expect(definition?.description).toBe(COMPRESS_DESCRIPTION)
    expect(COMPRESS_DESCRIPTION).toMatchInlineSnapshot(
      '"Fold consumed conversation history into a compact summary to free context. Call this when older conversation is no longer needed verbatim - compress by need, not by percentage. Write the summary yourself: preserve full file paths with line numbers, commands, ids, verbatim user quotes labeled as history, decisions, and an Open objectives carry-forward line; drop dead-end exploration but keep its lesson in one line. The summary replaces everything older than the protected recent tail (keepLast); the first user message stays visible. Folding is reversible: decompress restores the originals and search_context finds them. One compress call per batch; make it count."',
    )
  })
})
