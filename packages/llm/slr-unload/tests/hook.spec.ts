/** fork(slr-unload): the two listeners over fake dependencies — the up-front
 * rules, the watcher's reserve and pace fires, the gain guard, the marker,
 * and every no-op path. */
import { describe, expect, it } from 'vitest'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { createUnloadHooks, type HookDeps, type HookExecution } from '../src/hook.ts'
import type { ConfigSnapshot } from '../src/hook.ts'
import type { SlrTarget, SelectionFace } from '../src/endpoint.ts'

/** A settled success result the way the shell tools render one. */
const success = (text: string): ToolExecutionResult => ({
  content: [{ type: 'text', text }],
  isError: false as const,
  value: null,
})

const fail = (text: string): ToolExecutionResult => ({
  content: [{ type: 'text', text }],
  isError: true as const,
  error: { message: 'failed' },
})

const TARGET: SlrTarget = { origin: 'http://127.0.0.1:1234', modelId: 'model.gguf' }
const MEASURED: SlrTarget = { ...TARGET, ramMb: 12_000, vramMb: 4505, loaded: true }
const TRIVIAL: SlrTarget = { ...TARGET, ramMb: 300, vramMb: 0, loaded: true }
const UNLOADED: SlrTarget = { ...TARGET, ramMb: 0, vramMb: 0, loaded: false }
const agent: SelectionFace = { model: { current: () => ({ provider: 'slr-runtime', model: 'model.gguf' }) } }

const CONFIG: ConfigSnapshot = {
  enabled: true,
  gpuPatterns: ['blender'],
  skipPatterns: ['watch'],
  reserveMb: 1536,
  horizonMs: 3000,
  minGrowthMb: 256,
  minGainMb: 512,
  busyWaitMs: 10,
  flagModels: [],
}

/** Scripted memory readings; the last one repeats. */
function readings(sequence: Array<{ freeMb: number; totalMb: number }>): () => { freeMb: number; totalMb: number } {
  const queue = [...sequence]
  return () => queue.length > 1 ? queue.shift()! : queue[0]!
}

/** Build the deps with the caller's knobs and recording. */
function depsWith(overrides: {
  config?: Partial<ConfigSnapshot>
  memory?: () => { freeMb: number; totalMb: number }
  target?: SlrTarget | undefined
  unload?: HookDeps['unload']
  pollMs?: number
}): { deps: HookDeps; calls: { unloaded: Array<{ origin: string; modelId: string }> } } {
  const calls = { unloaded: [] as Array<{ origin: string; modelId: string }> }
  const deps: HookDeps = {
    readConfig: () => ({ ...CONFIG, ...overrides.config }),
    findTarget: async () => overrides.target === undefined ? TARGET : overrides.target,
    unload: overrides.unload ?? (async (origin, modelId) => {
      calls.unloaded.push({ origin, modelId })
      return { ok: true, detail: '' }
    }),
    readMemory: overrides.memory ?? readings([{ freeMb: 8000, totalMb: 32_000 }]),
    now: Date.now,
    pollMs: overrides.pollMs ?? 5,
  }
  return { deps, calls }
}

const exec = (overrides: Partial<HookExecution> & { callId: string }): HookExecution => ({
  name: 'bash',
  signal: new AbortController().signal,
  arguments: { command: 'pytest -q' },
  agent,
  ...overrides,
})

const settle = (ms = 50): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms) })

describe('the up-front rules', () => {
  it('unloads before a flagged command and marks the result', async () => {
    const { deps, calls } = depsWith({})
    const hooks = createUnloadHooks(deps)
    await hooks.execute(exec({ callId: 'c1', arguments: { command: 'make', unload_model: true } }),
      async () => success('out\n[exit code: 0]'))
    expect(calls.unloaded).toEqual([{ origin: TARGET.origin, modelId: TARGET.modelId }])
    const marked = await hooks.postExecute(
      exec({ callId: 'c1' }), success('out\n[exit code: 0]'), async () => ({ kind: 'accept' }),
    )
    expect(marked.kind === 'accept' && marked.content?.[0]).toMatchObject({
      type: 'text',
      text: 'out\n[model unloaded before this command (you asked for it); it reloads on your next request]\n[exit code: 0]',
    })
  })

  it('unloads before a GPU-using command and skips a long-lived one', async () => {
    const { deps, calls } = depsWith({})
    const hooks = createUnloadHooks(deps)
    await hooks.execute(exec({ callId: 'g1', arguments: { command: 'blender -b scene' } }), async () => success(''))
    expect(calls.unloaded).toHaveLength(1)
    await hooks.execute(exec({ callId: 'g2', arguments: { command: 'blender --watch scene' } }), async () => success(''))
    expect(calls.unloaded).toHaveLength(1)
  })

  it('records a failed unload and marks the result with the reason', async () => {
    const { deps } = depsWith({
      unload: async () => ({ ok: false, detail: 'the model stayed busy with another request' }),
    })
    const hooks = createUnloadHooks(deps)
    await hooks.execute(exec({ callId: 'f1', arguments: { command: 'make', unload_model: true } }), async () => success('out'))
    const marked = await hooks.postExecute(exec({ callId: 'f1' }), success('out'), async () => ({ kind: 'accept' }))
    expect(marked.kind === 'accept' && marked.content?.[0]).toMatchObject({
      type: 'text',
      text: 'out\n[model unload failed (the model stayed busy with another request); the command ran with the model still loaded]',
    })
  })
})

describe('the watcher', () => {
  it('fires at the reserve while a command runs', async () => {
    let released = false
    const { deps, calls } = depsWith({
      target: MEASURED,
      memory: readings([
        { freeMb: 8000, totalMb: 32_000 },
        { freeMb: 1000, totalMb: 32_000 },
      ]),
    })
    const hooks = createUnloadHooks(deps)
    const pending = hooks.execute(exec({ callId: 'w1' }), async () => {
      await settle(80)
      released = true
      return success('out\n[exit code: 0]')
    })
    await settle(120)
    expect(calls.unloaded).toEqual([{ origin: TARGET.origin, modelId: TARGET.modelId }])
    expect(released).toBe(true)
    const result = await pending
    const marked = await hooks.postExecute(exec({ callId: 'w1' }), result, async () => ({ kind: 'accept' }))
    expect(marked.kind === 'accept' && marked.content?.[0]).toMatchObject({
      type: 'text',
      text: 'out\n[model unloaded while this command ran (free memory reached the reserve); it reloads on your next request]\n[exit code: 0]',
    })
  })

  it('fires on the pace projection while free memory is still above the reserve', async () => {
    const { deps, calls } = depsWith({
      target: MEASURED,
      memory: readings([
        { freeMb: 8000, totalMb: 32_000 },
        { freeMb: 7600, totalMb: 32_000 },
      ]),
    })
    const hooks = createUnloadHooks(deps)
    await hooks.execute(exec({ callId: 'w2' }), async () => {
      await settle(80)
      return success('')
    })
    await settle(60)
    expect(calls.unloaded).toHaveLength(1)
  })

  it('stays quiet for a command whose take-up is below the growth gate', async () => {
    const { deps, calls } = depsWith({
      target: MEASURED,
      memory: readings([
        { freeMb: 8000, totalMb: 32_000 },
        { freeMb: 7900, totalMb: 32_000 },
        { freeMb: 7850, totalMb: 32_000 },
      ]),
    })
    const hooks = createUnloadHooks(deps)
    await hooks.execute(exec({ callId: 'w3' }), async () => {
      await settle(80)
      return success('')
    })
    expect(calls.unloaded).toHaveLength(0)
  })

  it('stays quiet when the measured footprint is trivial (nothing worth the reload)', async () => {
    const { deps, calls } = depsWith({
      target: TRIVIAL,
      memory: readings([
        { freeMb: 8000, totalMb: 32_000 },
        { freeMb: 200, totalMb: 32_000 },
      ]),
    })
    const hooks = createUnloadHooks(deps)
    await hooks.execute(exec({ callId: 'w4' }), async () => {
      await settle(80)
      return success('')
    })
    expect(calls.unloaded).toHaveLength(0)
  })

  it('stays quiet when the footprint is unknown — the watcher never fires blind', async () => {
    const { deps, calls } = depsWith({
      memory: readings([
        { freeMb: 8000, totalMb: 32_000 },
        { freeMb: 200, totalMb: 32_000 },
      ]),
    })
    const hooks = createUnloadHooks(deps)
    await hooks.execute(exec({ callId: 'w4b' }), async () => {
      await settle(80)
      return success('')
    })
    expect(calls.unloaded).toHaveLength(0)
  })

  it('skips everything when the model is measured unloaded', async () => {
    const { deps, calls } = depsWith({ target: UNLOADED })
    const hooks = createUnloadHooks(deps)
    const result = await hooks.execute(
      exec({ callId: 'w5b', arguments: { command: 'x', unload_model: true } }),
      async () => success('out\n[exit code: 0]'),
    )
    expect(calls.unloaded).toHaveLength(0)
    const decided = await hooks.postExecute(exec({ callId: 'w5b' }), result, async () => ({ kind: 'accept' }))
    expect(decided).toEqual({ kind: 'accept' })
  })

  it('skips even a flagged command when the measured footprint is trivial', async () => {
    const { deps, calls } = depsWith({ target: TRIVIAL })
    const hooks = createUnloadHooks(deps)
    await hooks.execute(
      exec({ callId: 'w6', arguments: { command: 'make', unload_model: true } }),
      async () => success(''),
    )
    expect(calls.unloaded).toHaveLength(0)
  })

  it('does not watch a flagged command twice', async () => {
    const { deps, calls } = depsWith({})
    const hooks = createUnloadHooks(deps)
    await hooks.execute(exec({ callId: 'w5', arguments: { command: 'pytest', unload_model: true } }), async () => {
      await settle(60)
      return success('')
    })
    expect(calls.unloaded).toHaveLength(1)
  })
})

describe('the no-op paths', () => {
  it('does nothing when disabled, and never resolves the target', async () => {
    let targetAsked = 0
    const { deps, calls } = depsWith({ config: { enabled: false } })
    const hooks = createUnloadHooks({ ...deps, findTarget: async () => { targetAsked++; return TARGET } })
    await hooks.execute(exec({ callId: 'n1' }), async () => success('out'))
    expect(targetAsked).toBe(0)
    expect(calls.unloaded).toHaveLength(0)
    const decided = await hooks.postExecute(exec({ callId: 'n1' }), success('out'), async () => ({ kind: 'accept' }))
    expect(decided).toEqual({ kind: 'accept' })
  })

  it('does nothing without a target, for background calls, and for other tools', async () => {
    const { deps, calls } = depsWith({ target: undefined })
    const hooks = createUnloadHooks(deps)
    await hooks.execute(exec({ callId: 'n2' }), async () => success('a'))
    await hooks.execute(exec({ callId: 'n3', arguments: { command: 'x', run_in_background: true } }), async () => success('b'))
    await hooks.execute(exec({ callId: 'n4', name: 'read_file' }), async () => success('c'))
    expect(calls.unloaded).toHaveLength(0)
  })

  it('leaves error results and non-text results untouched', async () => {
    const { deps } = depsWith({})
    const hooks = createUnloadHooks(deps)
    await hooks.execute(exec({ callId: 'e1', arguments: { command: 'x', unload_model: true } }), async () => success(''))
    const failed = await hooks.postExecute(exec({ callId: 'e1' }), fail('boom\n[exit code: 1]'), async () => ({ kind: 'accept' }))
    expect(failed).toEqual({ kind: 'accept' })
    await hooks.execute(exec({ callId: 'e2', arguments: { command: 'x', unload_model: true } }), async () => success(''))
    const blocked = await hooks.postExecute(exec({ callId: 'e2' }), success(''), async () => ({ kind: 'block', feedback: [{ type: 'text', text: 'no' }] }))
    expect(blocked.kind).toBe('block')
  })

  it('passes through a post-execute call it holds no state for', async () => {
    const { deps } = depsWith({})
    const hooks = createUnloadHooks(deps)
    const decided = await hooks.postExecute(exec({ callId: 'p1' }), success('plain'), async () => ({ kind: 'accept' }))
    expect(decided).toEqual({ kind: 'accept' })
  })
})
