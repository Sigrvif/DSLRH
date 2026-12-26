/** Keyword search over fold summaries, fold originals, and visible messages. */
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import SessionProjections from '@deepseek-ai/dsh-session-projection'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { type ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { afterEach, describe, expect, it } from 'vitest'
import { appendFold, deriveFoldRecords, planFold } from '../src/fold.ts'
import { searchContext } from '../src/search.ts'
import type { SearchHit } from '../src/search.ts'
import { registerFoldTools, type ResolvedFoldConfig } from '../src/tools.ts'
import { MODEL, addTurn, plainSession } from './fixtures.ts'

function folded(session: Session, summary: string) {
  const plan = planFold(session.snapshotEvents(), { keepLast: 2, minFoldChars: 1 })
  appendFold(session, plan, [{ type: 'text', text: summary }], { summaryTokens: 8, provider: MODEL, model: MODEL })
}

function searchOf(session: Session, query: string, limit = 8): SearchHit[] {
  const events = session.snapshotEvents()
  return searchContext(query, deriveFoldRecords(events), events, limit)
}

describe('searchContext', () => {
  it('ranks the fold whose summary matches the query first', () => {
    const session = plainSession('search-rank')
    folded(session, 'Open objectives: wire the QUASAR telemetry export')
    const hits = searchOf(session, 'quasar telemetry')
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0]!.kind).toBe('fold')
    expect(hits[0]!.snippet.toLowerCase()).toContain('quasar')
  })

  it('surfaces the fold covering an original that matched, not the shadowed seq', () => {
    const session = Session.create(SessionId('search-original'))
    addTurn(session, 1, [
      { kind: 'user', text: 'first user message stays visible' },
      { kind: 'assistant', text: 'The registry key is BANANA-42, note it down' },
      { kind: 'user', text: 'second user message' },
      { kind: 'assistant', text: 'assistant answer two with enough body text to fold' },
      { kind: 'user', text: 'recent user message' },
      { kind: 'assistant', text: 'recent assistant answer' },
    ])
    folded(session, 'Summary that does not mention the key at all')
    const hits = searchOf(session, 'banana-42')
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0]!.kind).toBe('fold')
    expect(hits[0]!.foldId).toMatch(/^[0-9a-f]{8}$/u)
    const record = deriveFoldRecords(session.snapshotEvents())[0]!
    expect(record.shadowedSeqs).not.toContain(hits[0]!.seq)
  })

  it('matches visible messages by their current content', () => {
    const session = plainSession('search-visible')
    const hits = searchOf(session, 'recent assistant answer')
    expect(hits.some(hit => hit.kind === 'message' && hit.snippet.includes('recent assistant answer'))).toBe(true)
  })

  it('indexes tool-call names and arguments inside folded originals', () => {
    const session = Session.create(SessionId('search-tool-call'))
    addTurn(session, 1, [
      { kind: 'user', text: 'first user message stays visible' },
      { kind: 'call', callId: 'c1', text: 'calling read', arguments: '{"path":"src/SEARCH-ARGS.ts"}' },
      { kind: 'result', callId: 'c1', text: 'tool output' },
      { kind: 'user', text: 'second user message' },
      { kind: 'assistant', text: 'assistant answer two with enough body text to fold' },
      { kind: 'user', text: 'recent user message' },
      { kind: 'assistant', text: 'recent assistant answer' },
    ])
    folded(session, 'Open objectives: summary without the argument codeword')
    const hits = searchOf(session, 'search-args')
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0]!.kind).toBe('fold')
    expect(hits[0]!.snippet.toLowerCase()).toContain('search-args')
    expect(hits[0]!.snippet.toLowerCase()).toContain('tool-call')
  })

  it('indexes tool-result call identity and error status inside folded originals', () => {
    const session = Session.create(SessionId('search-tool-result-metadata'))
    addTurn(session, 1, [
      { kind: 'user', text: 'first user message stays visible' },
      { kind: 'call', callId: 'c1', text: 'calling read' },
      { kind: 'result', callId: 'c1', text: 'boom', isError: true },
      { kind: 'user', text: 'second user message' },
      { kind: 'assistant', text: 'assistant answer two with enough body text to fold' },
      { kind: 'user', text: 'recent user message' },
      { kind: 'assistant', text: 'recent assistant answer' },
    ])
    folded(session, 'Open objectives: summary without the result metadata')
    const hits = searchOf(session, 'error')
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0]!.kind).toBe('fold')
    expect(hits[0]!.snippet.toLowerCase()).toContain('tool result call=c1 error')
  })

  it('respects the limit and reports no hits for unrelated queries', () => {
    const session = plainSession('search-limit')
    folded(session, 'Open objectives: wire the QUASAR telemetry export')
    expect(searchOf(session, 'the', 1)).toHaveLength(1)
    expect(searchOf(session, 'zzzznothing')).toEqual([])
  })
})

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
  nudgeMinRatio: 0.2,
  nudgeAdviseRatio: 0.5,
  nudgeInfoMaxTokens: 300000,
  nudgeDemandRatio: 0.7,
  nudgeDemandTokens: 600000,
  nudgeUrgentRatio: 0.85,
}

describe('search_context tool', () => {
  it('renders fold and message hits with ids and snippets', async () => {
    const session = plainSession('search-tool')
    folded(session, 'Open objectives: wire the QUASAR telemetry export')
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(SessionProjections)
    await ctx.plugin(SandboxPolicy, { mode: 'danger-full-access' })
    registerFoldTools(ctx, CONFIG)
    const result: ToolExecutionResult = await executeToolFixture(ctx, {
      name: 'search_context',
      arguments: { query: 'quasar telemetry' },
      callId: ToolCallId('search-call'),
      signal: new AbortController().signal,
      agent: { session } as unknown as Agent,
    })
    if (result.isError) throw new Error(`search_context failed: ${JSON.stringify(result.content)}`)
    const value = result.value as unknown as { ok: boolean; hits: SearchHit[]; text: string }
    expect(value.ok).toBe(true)
    expect(value.hits[0]!.kind).toBe('fold')
    expect(value.text).toContain('[fold ')
    expect(value.text.toLowerCase()).toContain('quasar')
  })

  it('answers friendly guidance when nothing matches', async () => {
    const session = plainSession('search-tool-empty')
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(SessionProjections)
    await ctx.plugin(SandboxPolicy, { mode: 'danger-full-access' })
    registerFoldTools(ctx, CONFIG)
    const result = await executeToolFixture(ctx, {
      name: 'search_context',
      arguments: { query: 'zzzznothing' },
      callId: ToolCallId('search-call'),
      signal: new AbortController().signal,
      agent: { session } as unknown as Agent,
    })
    if (result.isError) throw new Error(`search_context failed: ${JSON.stringify(result.content)}`)
    const value = result.value as unknown as { ok: boolean; text: string }
    expect(value.ok).toBe(true)
    expect(value.text.toLowerCase()).toContain('no matches')
  })

  it('lists the fold ledger with previews for an empty query and caps at the limit', async () => {
    const session = Session.create(SessionId('search-tool-list'))
    addTurn(session, 1, [
      { kind: 'user', text: 'first user message stays visible' },
      { kind: 'assistant', text: 'assistant answer one with enough body text to fold' },
      { kind: 'user', text: 'second user message' },
      { kind: 'assistant', text: 'assistant answer two with enough body text to fold' },
      { kind: 'user', text: 'recent user message' },
      { kind: 'assistant', text: 'recent assistant answer' },
    ])
    folded(session, 'Topic: first ledger fold\nDecisions and constraints: one\nOpen objectives: first fold')
    addTurn(session, 2, [
      { kind: 'user', text: 'new turn user message' },
      { kind: 'assistant', text: 'new turn assistant answer with enough body text to fold' },
      { kind: 'user', text: 'latest user message' },
      { kind: 'assistant', text: 'latest assistant answer' },
    ])
    folded(session, 'Topic: second ledger fold\nDecisions and constraints: two\nOpen objectives: second fold')
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(SessionProjections)
    await ctx.plugin(SandboxPolicy, { mode: 'danger-full-access' })
    registerFoldTools(ctx, CONFIG)
    const call = (query: string, limit?: number) => executeToolFixture(ctx, {
      name: 'search_context',
      arguments: limit === undefined ? { query } : { query, limit },
      callId: ToolCallId('search-call'),
      signal: new AbortController().signal,
      agent: { session } as never,
    })
    const all = await call('   ')
    if (all.isError) throw new Error(`search_context failed: ${JSON.stringify(all.content)}`)
    const allValue = all.value as { ok?: boolean; hits?: SearchHit[]; text?: string }
    expect(allValue.ok).toBe(true)
    expect(allValue.hits ?? []).toHaveLength(2)
    const allText = allValue.text ?? ''
    expect(allText).toContain('first ledger fold')
    expect(allText).toContain('second ledger fold')
    expect(allText.indexOf('first ledger fold')).toBeLessThan(allText.indexOf('second ledger fold'))
    const limited = await call('', 1)
    if (limited.isError) throw new Error(`search_context failed: ${JSON.stringify(limited.content)}`)
    const limitedValue = limited.value as { ok?: boolean; hits?: SearchHit[]; text?: string }
    expect(limitedValue.hits ?? []).toHaveLength(1)
    const limitedText = limitedValue.text ?? ''
    expect(limitedText).toContain('1 more fold')
    expect(limitedText).not.toContain('second ledger fold')
  })

  it('answers friendly guidance for an empty query when there are no folds', async () => {
    const session = plainSession('search-tool-empty-list')
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(SessionProjections)
    await ctx.plugin(SandboxPolicy, { mode: 'danger-full-access' })
    registerFoldTools(ctx, CONFIG)
    const result = await executeToolFixture(ctx, {
      name: 'search_context',
      arguments: { query: '' },
      callId: ToolCallId('search-call'),
      signal: new AbortController().signal,
      agent: { session } as never,
    })
    if (result.isError) throw new Error(`search_context failed: ${JSON.stringify(result.content)}`)
    const value = result.value as { ok?: boolean; text?: string }
    expect(value.ok).toBe(true)
    expect((value.text ?? '').toLowerCase()).toContain('no folds yet')
  })
})
