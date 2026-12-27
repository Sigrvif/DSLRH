/** Growth and pressure nudges on agent/pre-step. */
import { Context } from '@deepseek-ai/cordis'
import { agentEvents, type Agent, type PreStepDecision } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { afterEach, describe, expect, it } from 'vitest'
import { appendFold, planFold } from '../src/fold.ts'
import { installNudge } from '../src/nudge.ts'
import type { ResolvedFoldConfig } from '../src/tools.ts'
import { assistant, MODEL, plainSession } from './fixtures.ts'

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

const SIGNAL = new AbortController().signal

let pressure = 0
let window: number | undefined = 100000

async function mounted(contextWindow: number | null = 100000) {
  const ctx = new Context()
  contexts.push(ctx)
  pressure = 0
  window = contextWindow ?? undefined
  ctx.provide('tokenMeter', {
    contextPressure: () => ({ pressureTokens: pressure, contextWindow: window }),
  } as unknown as TokenMeter)
  const dispose = installNudge(ctx, CONFIG)
  const step = (session: ReturnType<typeof plainSession>) =>
    agentEvents(ctx, { session } as unknown as Agent).waterfall(
      'agent/pre-step',
      { modelSelection: { provider: 'p', model: 'm' }, messages: [], turn: 1, step: 1, signal: SIGNAL },
      () => Promise.resolve({ kind: 'enter' as const, messages: [] as UserMessage[] }),
    )
  return { ctx, step, dispose }
}

function nudges(decision: PreStepDecision): number {
  if (decision.kind !== 'enter') throw new Error(`expected enter decision, got ${decision.kind}`)
  return decision.messages.length
}

describe('installNudge', () => {
  it('does not nudge below the minimum usage floor', async () => {
    const { step } = await mounted()
    window = 1000000
    const session = plainSession('nudge-quiet')
    await step(session)
    pressure = 100000
    expect(nudges(await step(session))).toBe(0)
    pressure = 199999
    expect(nudges(await step(session))).toBe(0)
    pressure = 200000
    expect(nudges(await step(session))).toBe(1)
  })

  it('nudges once when growth crosses the threshold, not again without new growth', async () => {
    const { step } = await mounted()
    const session = plainSession('nudge-growth')
    await step(session)
    pressure = 20000
    const decision = await step(session)
    expect(nudges(decision)).toBe(1)
    const text = JSON.stringify(decision.kind === 'enter' ? decision.messages : [])
    expect(text).toContain('compress')
    expect(nudges(await step(session))).toBe(0)
    pressure = 21000
    expect(nudges(await step(session))).toBe(0)
  })

  it('re-arms after another full threshold of growth', async () => {
    const { step } = await mounted()
    const session = plainSession('nudge-rearm')
    await step(session)
    pressure = 20000
    expect(nudges(await step(session))).toBe(1)
    pressure = 29999
    expect(nudges(await step(session))).toBe(0)
    pressure = 30000
    expect(nudges(await step(session))).toBe(1)
  })

  it('fires on pressure ratio alone and escalates near the limit', async () => {
    const { step } = await mounted()
    const filling = plainSession('nudge-ratio')
    pressure = 80000
    const fillingDecision = await step(filling)
    expect(nudges(fillingDecision)).toBe(1)
    const fillingText = JSON.stringify(fillingDecision.kind === 'enter' ? fillingDecision.messages : [])
    expect(fillingText).not.toContain('NOW')
    expect(fillingText).toContain('tokens remain in the window')

    const critical = plainSession('nudge-critical')
    pressure = 92000
    const criticalDecision = await step(critical)
    expect(nudges(criticalDecision)).toBe(1)
    expect(JSON.stringify(criticalDecision.kind === 'enter' ? criticalDecision.messages : [])).toContain('NOW')
  })

  it('turns urgent at the configured 85% threshold', async () => {
    const { step } = await mounted()
    const below = plainSession('nudge-urgent-below')
    pressure = 0
    await step(below)
    pressure = 84999
    const belowDecision = await step(below)
    expect(nudges(belowDecision)).toBe(1)
    const belowText = JSON.stringify(belowDecision.kind === 'enter' ? belowDecision.messages : [])
    expect(belowText).toContain('Compress the oldest consumed ranges you no longer need verbatim now')
    expect(belowText).not.toContain('Call compress NOW')

    const at = plainSession('nudge-urgent-at')
    pressure = 0
    await step(at)
    pressure = 85000
    const atDecision = await step(at)
    expect(nudges(atDecision)).toBe(1)
    expect(JSON.stringify(atDecision.kind === 'enter' ? atDecision.messages : [])).toContain('Call compress NOW')
  })

  it('repeats the urgent nudge on every step until a fold lands', async () => {
    const { step } = await mounted()
    const session = plainSession('nudge-urgent-repeat')
    pressure = 0
    await step(session)
    pressure = 85000
    expect(nudges(await step(session))).toBe(1)
    expect(nudges(await step(session))).toBe(1)
    pressure = 86000
    expect(nudges(await step(session))).toBe(1)
    const plan = planFold(session.snapshotEvents(), { keepLast: 2, minFoldChars: 1 })
    appendFold(session, plan, [{ type: 'text', text: 'Open objectives: urgent repeat verification' }], { summaryTokens: 8, provider: MODEL, model: MODEL })
    pressure = 85000
    expect(nudges(await step(session))).toBe(0)
    expect(nudges(await step(session))).toBe(0)
  })

  it('escalates the nudge wording with context usage', async () => {
    const { step } = await mounted()
    // A large window so the growth gate can fire at low ratios.
    window = 300000
    // 20% of the window: the growth threshold fires, but the wording is
    // informational - a flat "compress now" here made small models fold
    // needlessly early.
    const early = plainSession('nudge-tier-info')
    pressure = 2000
    await step(early)
    pressure = 60000
    const earlyDecision = await step(early)
    const earlyText = JSON.stringify(earlyDecision.kind === 'enter' ? earlyDecision.messages : [])
    expect(nudges(earlyDecision)).toBe(1)
    expect(earlyText).toContain('no action is needed yet')
    expect(earlyText).not.toContain('Consider calling compress')

    // 53%: advisory - the incumbent wording.
    const advise = plainSession('nudge-tier-advise')
    pressure = 2000
    await step(advise)
    pressure = 160000
    const adviseDecision = await step(advise)
    const adviseText = JSON.stringify(adviseDecision.kind === 'enter' ? adviseDecision.messages : [])
    expect(adviseText).toContain('Consider calling compress on older consumed ranges once you no longer need them verbatim')

    // 80%: demanding - imperative, naming the remaining headroom.
    const demand = plainSession('nudge-tier-demand')
    pressure = 2000
    await step(demand)
    pressure = 240000
    const demandDecision = await step(demand)
    const demandText = JSON.stringify(demandDecision.kind === 'enter' ? demandDecision.messages : [])
    expect(demandText).toContain('Compress the oldest consumed ranges you no longer need verbatim now')
    expect(demandText).toContain('tokens remain in the window')
    expect(demandText).not.toContain('Do not postpone folding')
  })

  it('escalates a million-token window by usage percentage', async () => {
    const { step } = await mounted()
    window = 1000000
    const advisory = plainSession('nudge-large-advisory')
    pressure = 0
    await step(advisory)
    pressure = 550000
    const advisoryDecision = await step(advisory)
    expect(nudges(advisoryDecision)).toBe(1)
    const advisoryText = JSON.stringify(advisoryDecision.kind === 'enter' ? advisoryDecision.messages : [])
    expect(advisoryText).toContain('Consider calling compress')
    expect(advisoryText).not.toContain('Compress the oldest consumed ranges')

    const demand = plainSession('nudge-large-demand')
    pressure = 0
    await step(demand)
    pressure = 780000
    const demandDecision = await step(demand)
    expect(nudges(demandDecision)).toBe(1)
    const demandText = JSON.stringify(demandDecision.kind === 'enter' ? demandDecision.messages : [])
    expect(demandText).toContain('Compress the oldest consumed ranges you no longer need verbatim now')
    expect(demandText).toContain('220,000 tokens remain in the window')
    expect(demandText).not.toContain('NOW')

    const urgent = plainSession('nudge-large-urgent')
    pressure = 0
    await step(urgent)
    pressure = 910000
    const urgentDecision = await step(urgent)
    expect(nudges(urgentDecision)).toBe(1)
    const urgentText = JSON.stringify(urgentDecision.kind === 'enter' ? urgentDecision.messages : [])
    expect(urgentText).toContain('NOW')
    expect(urgentText).toContain('90,000 tokens remain in the window')
  })

  it('stops being informational on absolute token count, not just ratio', async () => {
    const { step } = await mounted()
    // A million-token window: 30% usage is below the advise ratio, but the
    // absolute usage reached the 300k informational cap, so the wording
    // escalates even before half the window is used.
    window = 1000000
    const large = plainSession('nudge-tier-absolute')
    pressure = 2000
    await step(large)
    pressure = 300000
    const decision = await step(large)
    const text = JSON.stringify(decision.kind === 'enter' ? decision.messages : [])
    expect(text).toContain('Consider calling compress on older consumed ranges once you no longer need them verbatim')
    expect(text).not.toContain('no action is needed yet')
  })

  it('escalates to demanding at the absolute demand token threshold', async () => {
    const { step } = await mounted()
    window = 1000000
    const large = plainSession('nudge-demand-tokens')
    pressure = 2000
    await step(large)
    pressure = 600000
    const decision = await step(large)
    expect(nudges(decision)).toBe(1)
    const text = JSON.stringify(decision.kind === 'enter' ? decision.messages : [])
    expect(text).toContain('Compress the oldest consumed ranges you no longer need verbatim now')
    expect(text).not.toContain('Call compress NOW')
  })

  it('resets the baseline when a fold lands', async () => {
    const { step } = await mounted()
    const session = plainSession('nudge-fold')
    await step(session)
    pressure = 60000
    await step(session)
    // A fold lands; pressure after folding sits at the folded-down level.
    const plan = planFold(session.snapshotEvents(), { keepLast: 2, minFoldChars: 1 })
    appendFold(session, plan, [{ type: 'text', text: 'Open objectives: nudge reset verification' }], { summaryTokens: 8, provider: MODEL, model: MODEL })
    pressure = 60000
    expect(nudges(await step(session))).toBe(0)
    // Growth accrues from the new baseline.
    pressure = 115000
    const decision = await step(session)
    expect(nudges(decision)).toBe(1)
    const text = JSON.stringify(decision.kind === 'enter' ? decision.messages : [])
    expect(text).toContain('since the last fold')
  })

  it('releases the growth gate from the folded-down baseline', async () => {
    const { step } = await mounted()
    const session = plainSession('nudge-fold-rearm')
    await step(session)
    pressure = 60000
    expect(nudges(await step(session))).toBe(1)
    const plan = planFold(session.snapshotEvents(), { keepLast: 2, minFoldChars: 1 })
    appendFold(session, plan, [{ type: 'text', text: 'Open objectives: fold rearm verification' }], {
      summaryTokens: 8, provider: MODEL, model: MODEL,
    })
    pressure = 30000
    expect(nudges(await step(session))).toBe(0)
    pressure = 40000
    const decision = await step(session)
    expect(nudges(decision)).toBe(1)
    const text = JSON.stringify(decision.kind === 'enter' ? decision.messages : [])
    expect(text).toContain('since the last fold')
    expect(text).toContain('grown ~10,000')
  })

  it('restores the nudge cadence from persisted notices after a restart', async () => {
    const seedCtx = await mounted()
    const seed = plainSession('nudge-restart-seed')
    pressure = 0
    await seedCtx.step(seed)
    pressure = 20000
    const seedDecision = await seedCtx.step(seed)
    expect(nudges(seedDecision)).toBe(1)
    const notice = seedDecision.kind === 'enter' ? seedDecision.messages[0] : undefined
    if (notice === undefined) throw new Error('expected the seed nudge message')

    const resumed = plainSession('nudge-restart-resume')
    resumed.append('user/message', notice, { surfaceOp: 'append' })
    const restarted = await mounted()
    pressure = 30000
    const decision = await restarted.step(resumed)
    expect(nudges(decision)).toBe(1)
    const text = JSON.stringify(decision.kind === 'enter' ? decision.messages : [])
    expect(text).toContain('since this session began')
    expect(text).toContain('grown ~30,000')
  })

  it('restores the post-fold baseline from the log after a restart', async () => {
    const seedCtx = await mounted()
    const seed = plainSession('nudge-restart-fold-seed')
    pressure = 0
    await seedCtx.step(seed)
    pressure = 60000
    const seedDecision = await seedCtx.step(seed)
    expect(nudges(seedDecision)).toBe(1)
    const notice = seedDecision.kind === 'enter' ? seedDecision.messages[0] : undefined
    if (notice === undefined) throw new Error('expected the seed nudge message')

    const resumed = plainSession('nudge-restart-fold')
    resumed.append('user/message', notice, { surfaceOp: 'append' })
    const plan = planFold(resumed.snapshotEvents(), { keepLast: 2, minFoldChars: 1 })
    appendFold(resumed, plan, [{ type: 'text', text: 'Open objectives: restart fold verification' }], {
      summaryTokens: 8, provider: MODEL, model: MODEL,
    })
    const baseline = Math.max(0, 60000 - (plan.foldedTokens - 8))
    const restarted = await mounted()
    pressure = baseline + 10000
    const decision = await restarted.step(resumed)
    expect(nudges(decision)).toBe(1)
    const text = JSON.stringify(decision.kind === 'enter' ? decision.messages : [])
    expect(text).toContain('since the last fold')
    expect(text).toContain('grown ~10,000')
  })

  it('restores the fold baseline from a prior provider sample when no notice exists', async () => {
    const resumed = plainSession('nudge-restart-fold-sample')
    resumed.append('assistant/message', {
      stream: [],
      turn: 2,
      step: 1,
      message: assistant('provider sample'),
      usage: { inputTokens: 60000, outputTokens: 0 },
    }, { surfaceOp: 'append' })
    const plan = planFold(resumed.snapshotEvents(), { keepLast: 2, minFoldChars: 1 })
    appendFold(resumed, plan, [{ type: 'text', text: 'Open objectives: provider sample fold' }], {
      summaryTokens: 8, provider: MODEL, model: MODEL,
    })
    const baseline = Math.max(0, 60000 - (plan.foldedTokens - 8))
    const restarted = await mounted()
    pressure = baseline + 10000
    const decision = await restarted.step(resumed)
    expect(nudges(decision)).toBe(1)
    const text = JSON.stringify(decision.kind === 'enter' ? decision.messages : [])
    expect(text).toContain('since the last fold')
    expect(text).toContain('grown ~10,000')
  })

  it('resumes a fold without a prior measurement from the observed pressure', async () => {
    const resumed = plainSession('nudge-restart-fold-nosignal')
    const plan = planFold(resumed.snapshotEvents(), { keepLast: 2, minFoldChars: 1 })
    appendFold(resumed, plan, [{ type: 'text', text: 'Open objectives: no signal fold' }], {
      summaryTokens: 8, provider: MODEL, model: MODEL,
    })
    const restarted = await mounted()
    pressure = 50000
    expect(nudges(await restarted.step(resumed))).toBe(0)
    pressure = 60000
    const decision = await restarted.step(resumed)
    expect(nudges(decision)).toBe(1)
    const text = JSON.stringify(decision.kind === 'enter' ? decision.messages : [])
    expect(text).toContain('since the last fold')
    expect(text).toContain('grown ~10,000')
  })

  it('names session start and external-shrink baselines honestly', async () => {
    const { step } = await mounted()
    const started = plainSession('nudge-baseline-start')
    await step(started)
    pressure = 25000
    const startDecision = await step(started)
    const startText = JSON.stringify(startDecision.kind === 'enter' ? startDecision.messages : [])
    expect(startText).toContain('since this session began')
    expect(startText).not.toContain('since the last fold')

    const shrunk = plainSession('nudge-baseline-shrink')
    pressure = 0
    await step(shrunk)
    pressure = 60000
    await step(shrunk)
    pressure = 30000
    await step(shrunk)
    pressure = 60000
    const shrinkDecision = await step(shrunk)
    expect(nudges(shrinkDecision)).toBe(1)
    const shrinkText = JSON.stringify(shrinkDecision.kind === 'enter' ? shrinkDecision.messages : [])
    expect(shrinkText).toContain('since the last context reduction')
  })

  it('does not re-nudge on the ratio path without new growth after a fold', async () => {
    const { step } = await mounted()
    const session = plainSession('nudge-ratio-rearm')
    pressure = 92000
    await step(session)
    // A fold lands, but the window stays above the ratio threshold.
    const plan = planFold(session.snapshotEvents(), { keepLast: 2, minFoldChars: 1 })
    appendFold(session, plan, [{ type: 'text', text: 'Open objectives: cadence re-arm verification' }], { summaryTokens: 8, provider: MODEL, model: MODEL })
    pressure = 91000
    expect(nudges(await step(session))).toBe(0)
    expect(nudges(await step(session))).toBe(0)
    pressure = 145000
    expect(nudges(await step(session))).toBe(1)
  })

  it('re-arms after the context shrinks without a model fold (engine compaction)', async () => {
    const { step } = await mounted()
    const session = plainSession('nudge-shrink')
    await step(session)
    pressure = 60000
    await step(session)
    // The engine's own compaction shrinks the context; no model fold exists,
    // so the fold-count signal cannot see it.
    pressure = 30000
    await step(session)
    pressure = 85000
    expect(nudges(await step(session))).toBe(1)
  })

  it('does not treat downward estimate drift as a shrink', async () => {
    const { step } = await mounted()
    window = 400000
    const session = plainSession('nudge-drift')
    await step(session)
    pressure = 100000
    await step(session) // first nudge: 100000 growth over the step-1 baseline
    pressure = 101000
    await step(session) // quiet: barely past the fired nudge
    // The pruner rewrote a result and estimates moved: pressure ticks down a
    // little. That is not an event - the baseline must survive it, or the
    // growth cadence goes silent for the rest of the session (the final
    // pressure is only 54500 above the drifted value, but 115000 above the
    // real one).
    pressure = 100500
    await step(session)
    pressure = 155000
    expect(nudges(await step(session))).toBe(1)
  })

  it('never nudges when the meter has no measurement', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    installNudge(ctx, CONFIG)
    const session = plainSession('nudge-unmeasured')
    const decision = await agentEvents(ctx, { session } as unknown as Agent).waterfall(
      'agent/pre-step',
      { modelSelection: { provider: 'p', model: 'm' }, messages: [], turn: 1, step: 1, signal: SIGNAL },
      () => Promise.resolve({ kind: 'enter' as const, messages: [] as UserMessage[] }),
    )
    expect(nudges(decision)).toBe(0)
  })

  it('does not nudge on growth when the window is unknown', async () => {
    const { step } = await mounted(null)
    const session = plainSession('nudge-unknown-window')
    await step(session)
    pressure = 500000
    expect(nudges(await step(session))).toBe(0)
  })
})
