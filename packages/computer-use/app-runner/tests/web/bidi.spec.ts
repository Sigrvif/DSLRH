/**
 * The BiDi client against a fake endpoint: the handshake, replies matched by
 * number, refusals, events, the evaluate helper's shapes, and every way a
 * line or a connection can go wrong.
 */
import { describe, expect, it } from 'vitest'
import { BiDi, BiDiError } from '../../src/web/bidi.ts'
import { FakeBidi } from './fake-bidi.ts'

describe('the connection', () => {
  it('opens the socket, sends a request, and matches the reply by number', async () => {
    const fake = await FakeBidi.start((method) => {
      if (method === 'session.status') return { result: { ready: true, message: 'ready' } }
      return { result: {} }
    })
    try {
      const bidi = await BiDi.connect(fake.url)
      const status = await bidi.send('session.status', {})
      expect(status).toEqual({ ready: true, message: 'ready' })
      expect(fake.asked).toEqual([{ method: 'session.status', params: {} }])
      await bidi.close()
    } finally {
      await fake.close()
    }
  })

  it('refuses the handshake when nothing listens', async () => {
    await expect(BiDi.connect('ws://127.0.0.1:1/session', 500)).rejects.toThrow('refused the connection')
  })

  it('rejects a call that the browser never answers', async () => {
    const fake = await FakeBidi.start(method => method === 'session.end' ? { result: {}, delayMs: 10_000 } : { result: {} })
    try {
      const bidi = await BiDi.connect(fake.url)
      const never = bidi.send('session.end', {}, 300)
      await expect(never).rejects.toThrow('session.end did not answer within 300 ms')
      await bidi.close()
    } finally {
      await fake.close()
    }
  })
})

describe('the replies', () => {
  it('turns an error reply into a BiDiError with its code', async () => {
    const fake = await FakeBidi.start((method) => {
      if (method === 'browsingContext.close') return { error: { code: 'no such browsing context', message: 'The context is gone.' } }
      return { result: {} }
    })
    try {
      const bidi = await BiDi.connect(fake.url)
      const error = await bidi.send('browsingContext.close', { context: 'x' }).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(BiDiError)
      expect((error as BiDiError).code).toBe('no such browsing context')
      expect((error as BiDiError).message).toBe('The context is gone.')
      await bidi.close()
    } finally {
      await fake.close()
    }
  })

  it('fails everything waiting when the browser hangs up, and refuses later calls', async () => {
    const fake = await FakeBidi.start(() => ({ result: {} }))
    try {
      const bidi = await BiDi.connect(fake.url)
      // A request whose reply never comes: the close then fails it with the why.
      const pending = bidi.send('session.end', {}, 60_000)
      await fake.close()
      await expect(pending).rejects.toThrow('the browser closed the connection')
      expect(bidi.dead).toContain('the browser closed the connection')
      await expect(bidi.send('session.status')).rejects.toThrow('the browser closed the connection')
    } finally {
      await fake.close()
    }
  })

  it('ignores lines the protocol does not describe', async () => {
    const fake = await FakeBidi.start(() => ({ result: { ready: true } }))
    try {
      const bidi = await BiDi.connect(fake.url)
      fake.raw('this is not json')
      fake.raw(JSON.stringify(7))
      fake.raw(JSON.stringify({ type: 'event', method: 'x' }))
      fake.raw(JSON.stringify({ type: 'event', method: 'x', params: [1] }))
      fake.raw(JSON.stringify({ type: 'success', id: 99_999, result: {} }))
      const status = await bidi.send('session.status')
      expect(status).toEqual({ ready: true })
      await bidi.close()
    } finally {
      await fake.close()
    }
  })

  it('rejects the waiting call for every reply shape that is not one', async () => {
    // The real answers stay out of the way; the raw frames below answer first.
    const fake = await FakeBidi.start(method => ['a', 'b', 'c', 'd'].includes(method) ? { result: {}, delayMs: 30_000 } : { result: {} })
    try {
      const bidi = await BiDi.connect(fake.url)
      const noVerdict = bidi.send('a', {}, 2_000)
      fake.raw(JSON.stringify({ type: 'other', id: 1 }))
      await expect(noVerdict).rejects.toThrow('carries no verdict')
      const noResult = bidi.send('b', {}, 2_000)
      fake.raw(JSON.stringify({ type: 'success', id: 2, result: 7 }))
      await expect(noResult).rejects.toThrow('carries no result object')
      const noReason = bidi.send('c', {}, 2_000)
      fake.raw(JSON.stringify({ type: 'error', id: 3, error: 'x' }))
      await expect(noReason).rejects.toThrow('carries no code or reason')
      const noNumber = bidi.send('d', {}, 2_000)
      fake.raw(JSON.stringify({ type: 'success', result: {} }))
      await expect(noNumber).rejects.toThrow('did not answer within 2000 ms')
      await bidi.close()
    } finally {
      await fake.close()
    }
  })
})

describe('the events', () => {
  it('hands each subscriber the parameters of the events it asked for', async () => {
    const fake = await FakeBidi.start(() => ({ result: {} }))
    try {
      const bidi = await BiDi.connect(fake.url)
      const seen: Record<string, unknown>[] = []
      bidi.on('browsingContext.contextCreated', (params) => { seen.push(params) })
      fake.push('browsingContext.contextCreated', { context: 'tab-9' })
      fake.push('other.event', { context: 'not for you' })
      // The event races the push on another task; one turn is enough.
      await new Promise((resolve) => { setTimeout(resolve, 20) })
      expect(seen).toEqual([{ context: 'tab-9' }])
      await bidi.close()
    } finally {
      await fake.close()
    }
  })
})


describe('the shapes of an evaluation and a connection', () => {
  it('unwraps the browser that wraps its values, and reports a thrown page script', async () => {
    const fake = await FakeBidi.start((_method, params) => {
      const expression = typeof params['expression'] === 'string' ? params['expression'] : ''
      if (expression.includes('wrapped')) return { result: { type: 'success', realm: 'r', result: { type: 'string', value: 'in' } } }
      if (expression.includes('thrown')) return { result: { type: 'exception', exceptionDetails: { text: 'SyntaxError: no' } } }
      if (expression.includes('mystery')) return { result: { type: 'exception', exceptionDetails: 'not an object' } }
      if (expression.includes('nullish')) return { result: { type: 'success', realm: 'r', result: { type: 'null' } } }
      if (expression.includes('empty')) return { result: { type: 'success', realm: 'r', result: null } }
      return { result: { type: 'string', value: 'plain' } }
    })
    try {
      const bidi = await BiDi.connect(fake.url)
      expect(await bidi.evaluate('ctx', 'wrapped')).toBe('in')
      expect(await bidi.evaluate('ctx', 'plain')).toBe('plain')
      expect(await bidi.evaluate('ctx', 'nullish')).toBeUndefined()
      expect(await bidi.evaluate('ctx', 'empty')).toBeUndefined()
      await expect(bidi.evaluate('ctx', 'thrown')).rejects.toThrow('the page threw: SyntaxError: no')
      await expect(bidi.evaluate('ctx', 'mystery')).rejects.toThrow('the page threw: unknown error')
      await bidi.close()
      // A second close finds the socket already shut.
      await bidi.close()
    } finally {
      await fake.close()
    }
  })

  it('keeps a second subscriber of the same event, and takes the first handler off nothing', async () => {
    const fake = await FakeBidi.start(() => ({ result: {} }))
    try {
      const bidi = await BiDi.connect(fake.url)
      const first: Record<string, unknown>[] = []
      const second: Record<string, unknown>[] = []
      bidi.on('x.event', (params) => { first.push(params) })
      bidi.on('x.event', (params) => { second.push(params) })
      fake.push('x.event', { n: 1 })
      await new Promise((resolve) => { setTimeout(resolve, 20) })
      expect(first).toEqual([{ n: 1 }])
      expect(second).toEqual([{ n: 1 }])
      await bidi.close()
    } finally {
      await fake.close()
    }
  })

  it('gives up on a handshake the endpoint never completes', async () => {
    // A listener that accepts and says nothing: the open never arrives.
    const net = await import('node:net')
    const holding = new Set<import('node:net').Socket>()
    const deaf = net.createServer((socket) => {
      holding.add(socket)
      socket.on('error', () => {})
    })
    await new Promise<void>((resolve) => { deaf.listen(0, '127.0.0.1', resolve) })
    const { port } = deaf.address() as { port: number }
    try {
      // The endpoint's silence surfaces as the connection's own refusal.
      await expect(BiDi.connect(`ws://127.0.0.1:${port}/session`, 400)).rejects.toThrow('refused the connection')
    } finally {
      // The server's close waits for its connections; the deaf sockets never end on their own.
      for (const socket of holding) socket.destroy()
      await new Promise<void>((resolve) => { deaf.close(() => { resolve() }) })
    }
  })
})

describe('the evaluate helper', () => {
  it('takes a string value, and nothing for undefined and null', async () => {
    let expressionSeen = ''
    const fake = await FakeBidi.start((_method, params) => {
      expressionSeen = String(params['expression'])
      const expression = expressionSeen
      if (expression.includes('page')) return { result: { type: 'string', value: '{"title":"x"}' } }
      if (expression.includes('void')) return { result: { type: 'undefined' } }
      if (expression.includes('nullish')) return { result: { type: 'null' } }
      return { result: { type: 'number', value: 7 } }
    })
    try {
      const bidi = await BiDi.connect(fake.url)
      expect(await bidi.evaluate('ctx', 'read page')).toEqual('{"title":"x"}')
      expect(await bidi.evaluate('ctx', 'return void')).toBeUndefined()
      expect(await bidi.evaluate('ctx', 'return nullish')).toBeUndefined()
      expect(await bidi.evaluate('ctx', 'count')).toBe(7)
      expect(expressionSeen).toBe('count')
      await bidi.close()
    } finally {
      await fake.close()
    }
  })

  it('returns the value as it is for shapes beyond undefined and null', async () => {
    const fake = await FakeBidi.start(() => ({ result: { type: 'number', value: 7 } }))
    try {
      const bidi = await BiDi.connect(fake.url)
      expect(await bidi.evaluate('ctx', 'count')).toBe(7)
      await bidi.close()
    } finally {
      await fake.close()
    }
  })
})
