/** fork(slr-unload): the session → SLR endpoint evidence chain, against a
 * real local server for the fingerprint half. */
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { createServer, type Server } from 'node:http'
import { AddressInfo } from 'node:net'
import { resolveSlrTarget, type EndpointServices, type SelectionFace } from '../src/endpoint.ts'
import { resetFingerprintCache } from '../src/slr.ts'

function servicesWith(baseURL: string, provider = 'slr-runtime', model = 'model.gguf'): EndpointServices {
  const configured = { providers: { [provider]: { baseURL, models: [{ id: model }] } } }
  return {
    settings: { describe: () => [{ ns: 'llm-pi-ai', value: configured }] },
    llm: {
      listConfigurableProviders: () => [
        { provider: 'slr-runtime', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'slr-runtime'] },
        { provider: 'cloud-route', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'cloud-route'] },
      ],
    },
  }
}

const session = (provider: string, model: string): SelectionFace => ({
  model: { current: () => ({ provider, model }) },
})

let server: Server
let origin = ''

beforeAll(async () => {
  server = createServer((req, res) => {
    if ((req.url ?? '').split('?')[0] === '/memory') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        models: [{ id: 'model.gguf', loaded: true, vramMiB: 4505, ramMiB: 230 }],
        totalVramMiB: 4505, totalRamMiB: 230, basis: 'engine memory breakdown at load',
      }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      object: 'list',
      data: [{ id: 'model.gguf', object: 'model', owned_by: 'slrcpp', created: 0, status: { value: 'loaded' } }],
    }))
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve) })
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
})

describe('resolveSlrTarget', () => {
  it('resolves a loopback SLR endpoint serving the session model, with its measured footprint', async () => {
    resetFingerprintCache()
    const target = await resolveSlrTarget(servicesWith(`${origin}/v1`), session('slr-runtime', 'model.gguf'), new AbortController().signal)
    expect(target).toEqual({ origin, modelId: 'model.gguf', ramMb: 230, vramMb: 4505, loaded: true })
  })

  it('carries no measured fields against a runtime that predates the memory route', async () => {
    resetFingerprintCache()
    const stale = await new Promise<{ server: Server; origin: string }>((resolve) => {
      const s2 = createServer((req, res) => {
        if ((req.url ?? '').split('?')[0] === '/v1/models') {
          // The fingerprint answers: this endpoint IS an SLR Runtime.
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            object: 'list',
            data: [{ id: 'model.gguf', object: 'model', owned_by: 'slrcpp', created: 0, status: { value: 'loaded' } }],
          }))
          return
        }
        // The memory route does not exist on a pre-3.094 runtime.
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'no such route' } }))
      })
      s2.listen(0, '127.0.0.1', () => {
        resolve({ server: s2, origin: `http://127.0.0.1:${(s2.address() as AddressInfo).port}` })
      })
    })
    onTestFinished(() => { void stale.server.close() })
    const target = await resolveSlrTarget(
      servicesWith(`${stale.origin}/v1`),
      session('slr-runtime', 'model.gguf'),
      new AbortController().signal,
    )
    expect(target).toEqual({ origin: stale.origin, modelId: 'model.gguf' })
  })

  it('refuses a non-loopback endpoint before any HTTP', async () => {
    resetFingerprintCache()
    const target = await resolveSlrTarget(
      servicesWith('https://api.example.test/v1'),
      session('slr-runtime', 'model.gguf'),
      new AbortController().signal,
    )
    expect(target).toBeUndefined()
  })

  it('refuses a session on a cloud route even while an SLR runtime runs', async () => {
    resetFingerprintCache()
    const target = await resolveSlrTarget(servicesWith('https://api.example.test/v1', 'cloud-route', 'cloud-model'), session('cloud-route', 'cloud-model'), new AbortController().signal)
    expect(target).toBeUndefined()
  })

  it('refuses a route whose profile names no baseURL', async () => {
    resetFingerprintCache()
    const services: EndpointServices = {
      settings: { describe: () => [{ ns: 'llm-pi-ai', value: { providers: { 'slr-runtime': { models: [{ id: 'model.gguf' }] } } } }] },
      llm: servicesWith(`${origin}/v1`).llm,
    }
    const target = await resolveSlrTarget(services, session('slr-runtime', 'model.gguf'), new AbortController().signal)
    expect(target).toBeUndefined()
  })

  it('refuses a session without a current selection and a bare composition', async () => {
    resetFingerprintCache()
    const noSelection: SelectionFace = { model: { current: () => undefined } }
    await expect(resolveSlrTarget(servicesWith(`${origin}/v1`), noSelection, new AbortController().signal)).resolves.toBeUndefined()
    await expect(resolveSlrTarget(
      { settings: undefined, llm: undefined },
      session('slr-runtime', 'model.gguf'),
      new AbortController().signal,
    )).resolves.toBeUndefined()
  })
})
