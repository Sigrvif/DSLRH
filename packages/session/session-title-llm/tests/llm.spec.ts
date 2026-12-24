import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished } from 'vitest'
import LlmRuntime, { createUserMessage, isAgentLoopRequest, LlmAdapter, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import AuxiliaryModel from '@deepseek-ai/dsh-auxiliary-model'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import { SessionTitleProviderId } from '@deepseek-ai/dsh-session-title'
import type { SessionTitleProviderRequest } from '@deepseek-ai/dsh-session-title'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import {
  bindSessionTitleModel,
  executeSessionTitleLlm,
  resolveSessionTitleLlmConfig,
  SESSION_TITLE_TIMEOUT_CODE,
} from '@deepseek-ai/dsh-session-title-llm'
import type { SessionTitleLlmConfig, SessionTitleLlmPreparedRequest } from '@deepseek-ai/dsh-session-title-llm'

class RecordingAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  constructor(
    private readonly script: readonly StreamChunk[],
    private readonly reasoningEfforts?: readonly string[],
  ) { super() }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const efforts = this.reasoningEfforts
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      ...efforts === undefined || efforts.length === 0
        ? {}
        : { reasoning: { efforts: efforts.map(id => ({ id: ReasoningEffortId(id), name: id })) } },
    })
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    yield * this.script
  }
}

class CooperativeAdapter extends LlmAdapter {
  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const signal = options.signal
    if (signal === undefined) throw new Error('expected title request signal')
    await new Promise<never>((_resolve, reject) => {
      const rejectAbort = (): void => {
        reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason)))
      }
      if (signal.aborted) { rejectAbort(); return }
      signal.addEventListener('abort', rejectAbort, { once: true })
    })
  }
}

const SCRIPT: StreamChunk[] = [
  { type: 'block-start', index: 0, blockType: 'text' },
  { type: 'text-delta', index: 0, text: '  五个字标题  ' },
  { type: 'finish', reason: { kind: 'stop' } },
]

const CONFIG = { maxInputBytes: 1_000, maxOutputTokens: 32, timeoutMs: 1_000 } as const
const TITLE_PROVIDER = SessionTitleProviderId('test-title-provider')
let nextSession = 0

function request(ctx: Context, signal = new AbortController().signal): SessionTitleProviderRequest {
  const session = ctx.sessions.create(SessionId(`title-call-${++nextSession}`))
  session.append('turn/start', { turn: 1 })
  const first = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: 'first prompt' }], source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  const second = session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: '第二个问题' }], source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  return {
    session,
    messages: [{ seq: first.seq, text: 'first prompt' }, { seq: second.seq, text: '第二个问题' }],
    route: { provider: 'current-route', model: 'current-model' },
    signal,
  }
}

function prepared(ctx: Context, providerRequest: SessionTitleProviderRequest,
  overrides: Partial<SessionTitleLlmPreparedRequest> = {}): SessionTitleLlmPreparedRequest {
  return {
    slot: bindSessionTitleModel(ctx, 'builtin'),
    system: 'Exact provider system prompt',
    input: 'Exact provider user input',
    messageSeqs: providerRequest.messages.map(message => message.seq),
    ...overrides,
  }
}

interface Fixture {
  ctx: Context
  adapter: RecordingAdapter
}

async function fixture(script: readonly StreamChunk[] = SCRIPT): Promise<Fixture> {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(SessionStore)
  await ctx.plugin(LlmRuntime)
  const adapter = new RecordingAdapter(script, ['off', 'low', 'high', 'max'])
  ctx.llm.registerAdapter(['current-route'], adapter)
  return { ctx, adapter }
}

describe('executeSessionTitleLlm', () => {
  it('dispatches the prepared system and input, logs attribution, and uses the primary route without an auxiliary service', async () => {
    const { ctx, adapter } = await fixture()
    const providerRequest = request(ctx)
    let requestWasLoggedAtDispatch = false
    adapter.requests.length = 0
    const originalStream = adapter.stream.bind(adapter)
    adapter.stream = async function* (options) {
      requestWasLoggedAtDispatch = providerRequest.session.snapshotEvents()
        .some(event => event.type === 'session/title-llm-request')
      yield* originalStream(options)
    }
    const result = await executeSessionTitleLlm(ctx, resolveSessionTitleLlmConfig(CONFIG), providerRequest, TITLE_PROVIDER,
      prepared(ctx, providerRequest, { system: 'Provider-owned system instruction', input: 'Provider-owned user payload with 第二个问题' }))
    expect(result.blocks).toEqual([{ type: 'text', text: '  五个字标题  ' }])
    expect(result.finish).toEqual({ kind: 'stop' })
    expect(result.model).toEqual({ provider: 'current-route', model: 'current-model' })
    expect(requestWasLoggedAtDispatch).toBe(true)
    const options = adapter.requests[0]!
    expect(Object.isFrozen(options)).toBe(true)
    expect(isAgentLoopRequest(options)).toBe(false)
    expect(options).toMatchObject({
      provider: 'current-route', model: 'current-model', maxTokens: 32, purpose: 'session-title',
      system: 'Provider-owned system instruction',
    })
  })

  it('uses the shared auxiliary model and its lowest effort when the service is mounted', async () => {
    const { ctx, adapter } = await fixture()
    await ctx.plugin(AuxiliaryModel, { model: { provider: 'aux-route', model: 'aux-model' } })
    const aux = new RecordingAdapter(SCRIPT, ['low', 'high'])
    ctx.llm.registerAdapter(['aux-route'], aux)
    const providerRequest = request(ctx)
    const result = await executeSessionTitleLlm(ctx, resolveSessionTitleLlmConfig(CONFIG), providerRequest, TITLE_PROVIDER,
      prepared(ctx, providerRequest))
    expect(result.model).toEqual({ provider: 'aux-route', model: 'aux-model' })
    expect(adapter.requests).toEqual([])
    expect(aux.requests[0]).toMatchObject({ provider: 'aux-route', model: 'aux-model', reasoningEffort: 'low' })
  })

  it('times out through the capability error code', async () => {
    const { ctx } = await fixture([])
    ctx.llm.registerAdapter(['slow-route'], new CooperativeAdapter())
    const providerRequest = request(ctx)
    const slowRequest = { ...providerRequest, route: { provider: 'slow-route', model: 'slow-model' } }
    await expect(executeSessionTitleLlm(ctx, resolveSessionTitleLlmConfig({ ...CONFIG, timeoutMs: 20 }), slowRequest,
      TITLE_PROVIDER, prepared(ctx, slowRequest))).rejects.toMatchObject({ code: SESSION_TITLE_TIMEOUT_CODE })
  })

  it('requires every execution limit and rejects moved route fields', () => {
    expect(() => resolveSessionTitleLlmConfig(undefined as never)).toThrow(/configuration is required/)
    expect(() => resolveSessionTitleLlmConfig({ ...CONFIG, extra: true } as SessionTitleLlmConfig))
      .toThrow(/unknown config key "extra"/)
    expect(() => resolveSessionTitleLlmConfig({ ...CONFIG, maxInputBytes: 0 }))
      .toThrow(/maxInputBytes.*positive integer/)
    expect(() => resolveSessionTitleLlmConfig({ ...CONFIG, provider: 'only-provider' } as SessionTitleLlmConfig))
      .toThrow(/Move provider and model into config.model/)
    expect(() => resolveSessionTitleLlmConfig({ ...CONFIG, timeoutMs: MAX_TIMER_DELAY_MS + 1 }))
      .toThrow(/timeoutMs must not exceed/)
    expect(() => resolveSessionTitleLlmConfig(CONFIG)).not.toThrow()
  })
})
