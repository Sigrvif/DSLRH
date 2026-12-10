/** fork(slr-unload): the SLR client against a real local HTTP server —
 * fingerprint, model match, unload outcomes, and the busy poll. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { AddressInfo } from 'node:net'
import { fetchModelMemory, probeSlrEndpoint, resetFingerprintCache, unloadSlrModel } from '../src/slr.ts'

let server: Server
let origin = ''
/** The unload answers the fake serves, one per request. */
let unloadAnswers: Array<{ status: number; body: unknown }> = []
/** How many models listings the fake served (the fingerprint cache must bound them). */
let listHits = 0

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => { chunks.push(c) })
    req.on('end', () => {
      if (req.url === '/v1/models') {
        listHits++
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          object: 'list',
          data: [{
            id: 'model.gguf', object: 'model', owned_by: 'slrcpp', created: 0,
            status: { value: 'loaded' },
          }, {
            id: 'other.gguf', object: 'model', owned_by: 'slrcpp', created: 0,
            status: { value: 'unloaded' },
          }],
        }))
        return
      }
      if (req.url === '/openai/models') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'gpt-x' }] }))
        return
      }
      if (req.url === '/memory' || (req.url ?? '').startsWith('/memory?')) {
        const id = new URL(`http://x${String(req.url)}`).searchParams.get('model') ?? ''
        const entry = id === 'loaded.gguf'
          ? { id, loaded: true, vramMiB: 4505, ramMiB: 230 }
          : id === 'down.gguf' ? { id, loaded: false } : undefined
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          models: entry === undefined ? [] : [entry],
          totalVramMiB: entry?.vramMiB ?? 0, totalRamMiB: entry?.ramMiB ?? 0,
          basis: 'engine memory breakdown at load',
        }))
        return
      }
      if (req.url === '/unload') {
        const answer = unloadAnswers.shift() ?? { status: 200, body: { unloaded: ['model.gguf'], busy: [] } }
        res.writeHead(answer.status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(answer.body))
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'no such route' } }))
    })
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
})

describe('the SLR fingerprint', () => {
  it('answers true for an slrcpp listing that names the model', async () => {
    resetFingerprintCache()
    await expect(probeSlrEndpoint(`${origin}/v1/models`, 'model.gguf', new AbortController().signal)).resolves.toBe(true)
  })

  it('answers false for a model the listing does not name', async () => {
    resetFingerprintCache()
    await expect(probeSlrEndpoint(`${origin}/v1/models`, 'absent.gguf', new AbortController().signal)).resolves.toBe(false)
  })

  it('answers false for an ordinary OpenAI-compatible listing', async () => {
    resetFingerprintCache()
    await expect(probeSlrEndpoint(`${origin}/openai/models`, 'gpt-x', new AbortController().signal)).resolves.toBe(false)
  })

  it('answers false for an unreachable endpoint', async () => {
    resetFingerprintCache()
    await expect(probeSlrEndpoint('http://127.0.0.1:1/models', 'x', new AbortController().signal)).resolves.toBe(false)
  })

  it('caches the verdict per endpoint and model for the TTL', async () => {
    resetFingerprintCache()
    let now = 1_000
    await probeSlrEndpoint(`${origin}/v1/models`, 'model.gguf', new AbortController().signal, () => now)
    const hitsAfterFirst = listHits
    await probeSlrEndpoint(`${origin}/v1/models`, 'model.gguf', new AbortController().signal, () => now)
    expect(listHits).toBe(hitsAfterFirst)
    now += 61_000
    await probeSlrEndpoint(`${origin}/v1/models`, 'model.gguf', new AbortController().signal, () => now)
    expect(listHits).toBe(hitsAfterFirst + 1)
  })
})

describe('fetchModelMemory', () => {
  it('reads a loaded model\'s measured footprint', async () => {
    await expect(fetchModelMemory(origin, 'loaded.gguf', new AbortController().signal))
      .resolves.toEqual({ loaded: true, vramMb: 4505, ramMb: 230 })
  })

  it('measures a known-but-unloaded model as loaded:false with zero footprint', async () => {
    await expect(fetchModelMemory(origin, 'down.gguf', new AbortController().signal))
      .resolves.toEqual({ loaded: false, vramMb: 0, ramMb: 0 })
  })

  it('answers undefined for a model absent from the answer and an unreachable runtime', async () => {
    await expect(fetchModelMemory(origin, 'absent.gguf', new AbortController().signal)).resolves.toBeUndefined()
    await expect(fetchModelMemory(origin, 'loaded.gguf', new AbortController().signal)).resolves.toBeDefined()
    const outcome = await fetchModelMemory('http://127.0.0.1:1', 'x', new AbortController().signal)
    expect(outcome).toBeUndefined()
  })

  it('answers undefined for a runtime that predates the route', async () => {
    // The plain models listing endpoint answers JSON without the memory shape.
    await expect(fetchModelMemory(`${origin}/v1/models`, 'x', new AbortController().signal)).resolves.toBeUndefined()
  })
})

describe('unloadSlrModel', () => {
  it('reports success when the runtime unloaded the model', async () => {
    unloadAnswers = [{ status: 200, body: { unloaded: ['model.gguf'], busy: [] } }]
    await expect(unloadSlrModel(origin, 'model.gguf', { busyWaitMs: 100 }, new AbortController().signal))
      .resolves.toMatchObject({ ok: true })
  })

  it('reports success when the model was already unloaded', async () => {
    unloadAnswers = [{ status: 200, body: { unloaded: [], busy: [] } }]
    await expect(unloadSlrModel(origin, 'model.gguf', { busyWaitMs: 100 }, new AbortController().signal))
      .resolves.toMatchObject({ ok: true })
  })

  it('polls while the model answers busy, then succeeds', async () => {
    unloadAnswers = [
      { status: 200, body: { unloaded: [], busy: ['model.gguf'] } },
      { status: 200, body: { unloaded: [], busy: ['model.gguf'] } },
      { status: 200, body: { unloaded: ['model.gguf'], busy: [] } },
    ]
    const outcome = await unloadSlrModel(origin, 'model.gguf', { busyWaitMs: 10_000 }, new AbortController().signal)
    expect(outcome.ok).toBe(true)
    expect(unloadAnswers).toHaveLength(0)
  })

  it('stops at the busy-wait cap with the reason', async () => {
    unloadAnswers = [{ status: 200, body: { unloaded: [], busy: ['model.gguf'] } }]
    const outcome = await unloadSlrModel(origin, 'model.gguf', { busyWaitMs: 0 }, new AbortController().signal)
    expect(outcome).toMatchObject({ ok: false, detail: 'the model stayed busy with another request' })
  })

  it('reports an unknown model from the 404', async () => {
    unloadAnswers = [{ status: 404, body: { error: { message: 'model not found' } } }]
    const outcome = await unloadSlrModel(origin, 'absent.gguf', { busyWaitMs: 100 }, new AbortController().signal)
    expect(outcome).toMatchObject({ ok: false, detail: 'the runtime does not serve a model named absent.gguf' })
  })

  it('reports a server failure and an unreachable runtime', async () => {
    unloadAnswers = [{ status: 503, body: { error: { message: 'not serving' } } }]
    await expect(unloadSlrModel(origin, 'model.gguf', { busyWaitMs: 100 }, new AbortController().signal))
      .resolves.toMatchObject({ ok: false, detail: 'the runtime answered 503' })
    const outcome = await unloadSlrModel('http://127.0.0.1:1', 'model.gguf', { busyWaitMs: 100 }, new AbortController().signal)
    expect(outcome.ok).toBe(false)
    expect(outcome.detail).toContain('unreachable')
  })
})
