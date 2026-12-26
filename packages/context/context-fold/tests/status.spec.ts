/** Usage reporting: foldUsage wiring, renderStatus formatting, acp_status tool. */
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import SessionProjections from '@deepseek-ai/dsh-session-projection'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import ToolRuntime, { type ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { afterEach, describe, expect, it } from 'vitest'
import type { FoldRecord } from '../src/fold.ts'
import { foldUsage, reminderTier, renderStatus } from '../src/status.ts'
import type { FoldUsage } from '../src/status.ts'
import { registerFoldTools, type ResolvedFoldConfig } from '../src/tools.ts'
import { MODEL, addTurn, plainSession } from './fixtures.ts'
import { appendFold, planFold } from '../src/fold.ts'

const RECORD_A: FoldRecord = {
  foldId: 'aaaaaaaa-1111-2222-3333-444444444444',
  checkpointSeq: 40 as FoldRecord['checkpointSeq'],
  shadowedSeqs: [],
  summaryText: 'first fold summary',
  foldedTokens: 20000,
  summaryTokens: 350,
}

const RECORD_B: FoldRecord = {
  foldId: 'bbbbbbbb-1111-2222-3333-444444444444',
  checkpointSeq: 80 as FoldRecord['checkpointSeq'],
  shadowedSeqs: [],
  summaryText: 'second fold summary',
  foldedTokens: 25000,
  summaryTokens: 400,
}

const USAGE: FoldUsage = {
  pressureTokens: 12000,
  contextWindow: 131072,
  foldCount: 2,
  foldedTokens: 45000,
  records: [RECORD_A, RECORD_B],
}

const STATUS_POLICY = {
  nudgeAdviseRatio: 0.5,
  nudgeInfoMaxTokens: 300000,
  nudgeDemandRatio: 0.7,
  nudgeDemandTokens: 600000,
  nudgeUrgentRatio: 0.85,
}

describe('renderStatus', () => {
  it('formats usage, the fold ledger oldest-first, and healthy guidance', () => {
    const text = renderStatus(USAGE, STATUS_POLICY)
    expect(text).toContain('12,000')
    expect(text).toContain('131,072')
    expect(text).toContain('119,072 tokens free')
    expect(text).toContain('aaaaaaaa')
    expect(text.indexOf('aaaaaaaa')).toBeLessThan(text.indexOf('bbbbbbbb'))
    expect(text).toContain('healthy')
  })

  it('reports an idle ledger and an unknown window honestly', () => {
    const text = renderStatus({ pressureTokens: 500, contextWindow: undefined, foldCount: 0, foldedTokens: 0, records: [] }, STATUS_POLICY)
    expect(text).toContain('No folds yet')
    expect(text).toContain('unknown')
  })

  it('flips to compress guidance at the pressure ratio and escalates wording near the limit', () => {
    const filling = renderStatus({ ...USAGE, pressureTokens: 100000, contextWindow: 131072 }, STATUS_POLICY)
    expect(filling).toContain('compress')
    const critical = renderStatus({ ...USAGE, pressureTokens: 128000, contextWindow: 131072 }, STATUS_POLICY)
    expect(critical.toLowerCase()).toContain('now')
    expect(critical).not.toContain('healthy')
  })

  it('escalates a large window by usage percentage', () => {
    const demanding = renderStatus({ ...USAGE, pressureTokens: 780000, contextWindow: 1000000 }, STATUS_POLICY)
    expect(demanding).toContain('220,000 tokens free')
    expect(demanding).toContain('context is filling')
    expect(demanding).not.toContain('healthy')
    const urgent = renderStatus({ ...USAGE, pressureTokens: 920000, contextWindow: 1000000 }, STATUS_POLICY)
    expect(urgent.toLowerCase()).toContain('now')
    expect(urgent).not.toContain('healthy')
  })

  it('escalates reminder tiers at either the percentage or absolute token threshold', () => {
    expect(reminderTier(299999, 1000000, STATUS_POLICY)).toBe('informational')
    expect(reminderTier(300000, 1000000, STATUS_POLICY)).toBe('advisory')
    expect(reminderTier(599999, 1000000, STATUS_POLICY)).toBe('advisory')
    expect(reminderTier(600000, 1000000, STATUS_POLICY)).toBe('demanding')
    expect(reminderTier(849999, 1000000, STATUS_POLICY)).toBe('demanding')
    expect(reminderTier(850000, 1000000, STATUS_POLICY)).toBe('urgent')
  })

  it('shows topic previews, seq spans, signed deltas, and preserved labels in the ledger', () => {
    const preservedSummary = [
      '<!-- context-fold:preserved-context:start -->',
      'Preserved verbatim from folded history (durable constraints and requests; keep these on later folds):',
      '',
      '[user message seq 5]',
      'keep this constraint',
      '',
      '[workspace instructions seq 3]',
      'repo rule',
      '<!-- context-fold:preserved-context:end -->',
      '',
      'Topic: ledger preview test',
      'Decisions and constraints: checked the ledger shape',
      'Files and line numbers: src/status.ts:1',
      'Commands and ids: none',
      'Open questions and dead ends: none',
      'Open objectives: verify the ledger',
    ].join('\n')
    const text = renderStatus({
      ...USAGE,
      foldCount: 1,
      records: [{ ...RECORD_A, shadowedSeqs: [10, 11, 12] as FoldRecord['shadowedSeqs'], summaryText: preservedSummary }],
    }, STATUS_POLICY)
    expect(text).toContain('seqs 10..12 (3 msgs)')
    expect(text).toContain('(saved ~19,650)')
    expect(text).toContain('checkpoint seq 40')
    expect(text).toContain('topic: ledger preview test')
    expect(text).toContain('preserved: user seq 5, workspace instructions seq 3')
    expect(text).not.toContain('<!-- context-fold:preserved-context:start -->')
  })

  it('reports legacy growth folds as grew and bounds preserved label lists', () => {
    const manyLabels = Array.from({ length: 6 }, (_, index) => `[user message seq ${index + 10}]\ntext`).join('\n\n')
    const grown = {
      ...RECORD_A,
      summaryText: [
        '<!-- context-fold:preserved-context:start -->',
        manyLabels,
        '<!-- context-fold:preserved-context:end -->',
        '',
        'legacy fold summary',
      ].join('\n'),
      foldedTokens: 200,
      summaryTokens: 700,
    }
    const text = renderStatus({ ...USAGE, foldCount: 1, records: [grown] }, STATUS_POLICY)
    expect(text).toContain('(grew ~500)')
    expect(text).toContain('topic: legacy fold summary')
    expect(text).toContain('preserved: user seq 10, user seq 11, user seq 12, user seq 13, +2 more')
  })
})

describe('foldUsage', () => {
  it('reads pressure from the token meter and records from the log', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    ctx.provide('tokenMeter', {
      contextPressure: () => ({ pressureTokens: 32100, contextWindow: 131072 }),
    } as unknown as TokenMeter)
    const session = plainSession('status-usage')
    const plan = planFold(session.snapshotEvents(), { keepLast: 2, minFoldChars: 1 })
    appendFold(session, plan, [{ type: 'text', text: 'Open objectives: status wiring' }], { summaryTokens: 9, provider: MODEL, model: MODEL })
    const usage = await foldUsage(ctx, session)
    expect(usage.pressureTokens).toBe(32100)
    expect(usage.contextWindow).toBe(131072)
    expect(usage.foldCount).toBe(1)
    expect(usage.foldedTokens).toBe(plan.foldedTokens)
  })

  it('leaves numbers absent when nothing has been measured', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    const session = plainSession('status-empty')
    const usage = await foldUsage(ctx, session)
    expect(usage.pressureTokens).toBeUndefined()
    expect(usage.contextWindow).toBeUndefined()
    expect(usage.records).toEqual([])
  })

  // fork(context-editor): the receipt must answer for the next request — the
  // raw sample predates the fold it reports, so it restated the pre-fold size.
  it('prefers the projected occupancy over the raw provider sample', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    ctx.provide('tokenMeter', {
      contextPressure: () => ({ pressureTokens: 115_000, projectedTokens: 41_000, contextWindow: 131_072 }),
    } as unknown as TokenMeter)
    const session = plainSession('status-projected')
    const usage = await foldUsage(ctx, session)
    expect(usage.pressureTokens).toBe(41_000)
    expect(usage.contextWindow).toBe(131_072)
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

async function mounted() {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(SessionProjections)
  await ctx.plugin(SandboxPolicy, { mode: 'danger-full-access' })
  ctx.provide('tokenMeter', {
    contextPressure: () => ({ pressureTokens: 32100, contextWindow: 131072 }),
  } as unknown as TokenMeter)
  registerFoldTools(ctx, CONFIG)
  const call = (name: string, session: Session, arguments_: unknown) => executeToolFixture(ctx, {
    name,
    arguments: arguments_,
    callId: ToolCallId(`${name}-call`),
    signal: new AbortController().signal,
    agent: { session } as unknown as Agent,
  })
  return { ctx, call }
}

describe('acp_status tool', () => {
  it('renders the usage report with the fold ledger', async () => {
    const session = plainSession('status-tool')
    const plan = planFold(session.snapshotEvents(), { keepLast: 2, minFoldChars: 1 })
    appendFold(session, plan, [{ type: 'text', text: 'Open objectives: status wiring' }], { summaryTokens: 9, provider: MODEL, model: MODEL })
    const { call } = await mounted()
    const result: ToolExecutionResult = await call('acp_status', session, {})
    if (result.isError) throw new Error(`acp_status failed: ${JSON.stringify(result.content)}`)
    const value = result.value as unknown as { ok: boolean; text: string }
    expect(value.ok).toBe(true)
    expect(value.text).toContain('32,100')
    expect(value.text).toContain(plan.foldId.slice(0, 8))
  })

  it('compress receipts carry a one-line usage suffix', async () => {
    const session = Session.create(SessionId('status-compress-suffix'))
    addTurn(session, 1, [
      { kind: 'user', text: 'first user message stays visible' },
      { kind: 'assistant', text: 'assistant answer one with enough body text to fold away '.repeat(8) },
      { kind: 'user', text: 'second user message' },
      { kind: 'assistant', text: 'assistant answer two with enough body text to fold away '.repeat(8) },
      { kind: 'user', text: 'recent user message' },
      { kind: 'assistant', text: 'recent assistant answer' },
    ])
    const { call } = await mounted()
    const result = await call('compress', session, {
      summary: [
        'Topic: usage suffix on receipts',
        'Decisions and constraints: folds are checkpoints',
        'Files and line numbers: src/fold.ts:1',
        'Commands and ids: none',
        'Open questions and dead ends: none',
        'Open objectives: usage suffix on receipts.',
      ].join('\n'),
    })
    if (result.isError) throw new Error(`compress failed: ${JSON.stringify(result.content)}`)
    const value = result.value as unknown as { ok: boolean; usage?: string }
    expect(value.ok).toBe(true)
    expect(value.usage).toContain('32,100')
  })
})
