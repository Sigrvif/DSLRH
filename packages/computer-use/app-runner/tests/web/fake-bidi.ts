/**
 * A fake WebDriver BiDi endpoint: the handshake, the frame codec, and the
 * message shapes, answered from a function the test hands in. Everything
 * the browser asks of the page driver comes back scripted here, and every
 * request the driver makes is recorded.
 * @module
 */

import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { Duplex } from 'node:stream'
import type { AddressInfo } from 'node:net'

/** One answer of the fake browser. */
export interface FakeAnswer {
  readonly result?: Record<string, unknown>
  readonly error?: { readonly code: string; readonly message: string }
  readonly delayMs?: number
}

/** What answers a request: the method, the parameters, and the reply. */
export type Answer = (method: string, params: Record<string, unknown>) => FakeAnswer | Promise<FakeAnswer>

/** One request the driver made. */
export interface Asked {
  readonly method: string
  readonly params: Record<string, unknown>
}

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

/** A WebSocket payload split into complete frames, carried across chunks. */
class FrameReader {
  private carry = Buffer.alloc(0)

  /**
   * Feeds one chunk in and takes the complete text payloads.
   * @param chunk - the next bytes of the socket.
   * @returns the complete text frames, in order; a close request as the last entry when one arrived.
   */
  push(chunk: Buffer): { texts: string[]; closed: boolean } {
    this.carry = Buffer.concat([this.carry, chunk])
    const texts: string[] = []
    let closed = false
    for (;;) {
      if (this.carry.length < 2) break
      const opcode = this.carry[0]! & 0x0f
      const masked = (this.carry[1]! & 0x80) !== 0
      let length = this.carry[1]! & 0x7f
      let at = 2
      if (length === 126) {
        if (this.carry.length < 4) break
        length = this.carry.readUInt16BE(2)
        at = 4
      } else if (length === 127) {
        if (this.carry.length < 10) break
        const big = this.carry.readBigUInt64BE(2)
        length = Number(big)
        at = 10
      }
      const mask = masked ? this.carry.subarray(at, at + 4) : undefined
      if (mask !== undefined) at += 4
      if (this.carry.length < at + length) break
      const payload = Buffer.from(this.carry.subarray(at, at + length))
      if (mask !== undefined) for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ mask[i % 4]!
      this.carry = this.carry.subarray(at + length)
      if (opcode === 0x8) { closed = true; continue }
      if (opcode === 0x1 || opcode === 0x2) texts.push(payload.toString('utf8'))
    }
    return { texts, closed }
  }
}

/** One connected client of the fake browser. */
interface Client {
  readonly socket: Duplex
  readonly reader: FrameReader
}

/** The fake browser: one HTTP server, upgraded to WebSocket, answering from the test's function. */
export class FakeBidi {
  private readonly server: Server
  private readonly clients = new Set<Client>()
  private readonly answer: Answer

  /** Every request the driver made, in order. */
  readonly asked: Asked[] = []

  private constructor(answer: Answer) {
    this.answer = answer
    this.server = createServer()
    this.server.on('upgrade', (request: IncomingMessage, socket: Duplex) => { this.upgrade(request, socket) })
  }

  /**
   * Starts the fake browser.
   * @param answer - what replies to each request.
   * @returns the running fake, with its endpoint URL.
   */
  static async start(answer: Answer): Promise<FakeBidi> {
    const fake = new FakeBidi(answer)
    await new Promise<void>((resolve) => {
      fake.server.listen(0, '127.0.0.1', () => { resolve() })
    })
    return fake
  }

  /** The BiDi endpoint URL, as the browser would print it. */
  get url(): string {
    const { port } = this.server.address() as AddressInfo
    return `ws://127.0.0.1:${port}/session`
  }

  /**
   * Pushes one event to every connected client.
   * @param method - the event's method.
   * @param params - the event's parameters.
   */
  push(method: string, params: Record<string, unknown>): void {
    const text = JSON.stringify({ type: 'event', method, params })
    for (const client of this.clients) client.socket.write(frame(text))
  }

  /**
   * Writes one arbitrary line, exactly as it is given, to every connected
   * client: the shapes the protocol does not describe.
   * @param text - the line to write.
   */
  raw(text: string): void {
    for (const client of this.clients) client.socket.write(frame(text))
  }

  /**
   * Stops the fake browser.
   * @returns when the server is closed.
   */
  async close(): Promise<void> {
    for (const client of this.clients) client.socket.destroy()
    await new Promise<void>((resolve) => { this.server.close(() => { resolve() }) })
  }

  /** The upgrade: the one handshake the driver's WebSocket performs. */
  private upgrade(request: IncomingMessage, socket: Duplex): void {
    const key = request.headers['sec-websocket-key']
    if (typeof key !== 'string') {
      socket.destroy()
      return
    }
    const accept = createHash('sha1').update(key + GUID).digest('base64')
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
    const client: Client = { socket, reader: new FrameReader() }
    this.clients.add(client)
    socket.on('data', (chunk: Buffer) => {
      const { texts, closed } = client.reader.push(chunk)
      if (closed) {
        socket.end(frame('', 0x8))
        this.clients.delete(client)
        return
      }
      for (const text of texts) void this.serve(text)
    })
    socket.on('error', () => { this.clients.delete(client) })
    socket.on('close', () => { this.clients.delete(client) })
  }

  /** Answers one request line from the driver. */
  private async serve(text: string): Promise<void> {
    let request: Record<string, unknown>
    try {
      const parsed = JSON.parse(text) as unknown
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return
      request = parsed as Record<string, unknown>
    } catch {
      return
    }
    const id = request['id']
    const method = request['method']
    const params = request['params']
    if (typeof id !== 'number' || typeof method !== 'string') return
    this.asked.push({ method, params: params !== null && typeof params === 'object' && !Array.isArray(params) ? params as Record<string, unknown> : {} })
    const answer = await this.answer(method, this.asked[this.asked.length - 1]!.params)
    if (answer.delayMs !== undefined) await new Promise((resolve) => { setTimeout(resolve, answer.delayMs) })
    if (answer.error !== undefined) {
      this.send({ type: 'error', id, error: answer.error.code, message: answer.error.message })
      return
    }
    this.send({ type: 'success', id, result: answer.result ?? {} })
  }

  /** Writes one message to every connected client. */
  private send(message: Record<string, unknown>): void {
    const text = JSON.stringify(message)
    for (const client of this.clients) client.socket.write(frame(text))
  }
}

/** One server-to-client WebSocket frame: unmasked text, or a close. */
function frame(text: string, opcode = 0x1): Buffer {
  const payload = Buffer.from(text, 'utf8')
  const head = opcode === 0x8 ? Buffer.from([0x88]) : Buffer.from([0x81])
  if (payload.length < 126) return Buffer.concat([head, Buffer.from([payload.length]), payload])
  const long = Buffer.alloc(2)
  long.writeUInt16BE(payload.length, 0)
  return Buffer.concat([head, Buffer.from([126]), long, payload])
}
