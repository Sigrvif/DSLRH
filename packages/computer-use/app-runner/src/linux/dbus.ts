/**
 * A D-Bus connection with no library behind it: the authentication handshake,
 * the wire format, method calls with their replies, and serving one object.
 * The Linux desktop talks to its private session bus and to its accessibility
 * bus with it, so nothing it does depends on what the machine installed
 * besides the bus daemon.
 * @module
 */

import { createConnection, type Socket } from 'node:net'
import { userInfo } from 'node:os'
import { reasons } from '../error.ts'

/** A value inside a variant: its signature, and the value itself. */
export interface DBusVariant {
  readonly signature: string
  readonly value: BusValue
}

/**
 * A D-Bus value as the wire carries it. A 64-bit integer is a `bigint` only
 * when it does not fit a plain number; a struct and a dictionary entry are
 * arrays; an object path and a signature are strings.
 */
export type BusValue = number | bigint | boolean | string | readonly BusValue[] | DBusVariant

/** What a served method answers: the signature of its reply, and the values. */
export type Reply = readonly [signature: string, values: readonly BusValue[]]

/** One method of a served interface. */
export type Method = (args: readonly BusValue[], message: Message) => Reply | Promise<Reply>

/** One served interface: properties by name, and methods by name. */
export type Served = Readonly<Record<string, Readonly<Record<string, BusValue | Method>>>>

/** A decoded message. */
export interface Message {
  /** 1 for a method call, 2 for a method return, 3 for an error, 4 for a signal. */
  readonly type: number
  readonly serial: number
  /** A method call that expects no reply. */
  readonly oneWay: boolean
  /** Header fields by code. */
  readonly fields: ReadonlyMap<number, string | number>
  /** Body values. */
  readonly body: readonly BusValue[]
}

/** One header field. */
export interface HeaderField {
  readonly code: number
  /** `o`, `s`, `g`, or `u`. */
  readonly type: string
  readonly value: string | number
}

/** A failure the remote chose to report: its error name, and its message. */
export class DBusError extends Error {
  constructor(
    /** The error name, such as `org.freedesktop.DBus.Error.UnknownMethod`. */
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

/** Header field codes. */
const HEADER = { path: 1, iface: 2, member: 3, error: 4, replySerial: 5, destination: 6, sender: 7, signature: 8 } as const

/** Size on the wire of each type's fixed part; a boolean takes four bytes. */
const FIXED: Readonly<Record<string, number>> = {
  y: 1, b: 4, n: 2, q: 2, i: 4, u: 4, x: 8, t: 8, d: 8, h: 4, s: 4, o: 4, g: 4, a: 4, v: 1, '(': 8, '{': 8,
}

const SAFE_MIN = BigInt(Number.MIN_SAFE_INTEGER)
const SAFE_MAX = BigInt(Number.MAX_SAFE_INTEGER)
const CRLF = Buffer.from('\r\n')
const PROPERTIES = 'org.freedesktop.DBus.Properties'
const DAEMON = 'org.freedesktop.DBus'
const DAEMON_PATH = '/org/freedesktop/DBus'
const UTF8 = new TextEncoder()
const DECODER = new TextDecoder()

/** The wire size of a fixed-size type; undefined for a signature that names no type. */
function sizeOf(type: string | undefined): number | undefined {
  return type === undefined ? undefined : FIXED[type]
}

/** The alignment of a type. */
function alignment(type: string): number {
  const size = sizeOf(type)
  if (size === undefined) throw new Error(`cannot handle a D-Bus value of type ${JSON.stringify(type)}`)
  return size
}

/** How long a call waits for its reply by default (ms). */
const CALL_TIMEOUT_MS = 8_000

/** How long the bus gets to accept the authentication (ms). */
const AUTH_TIMEOUT_MS = 5_000

/**
 * The length of the first complete type in a signature.
 * @param signature - a signature with at least one complete type.
 * @returns how many characters that first type takes: `"au"` → 2, `"(su)i"` → 4, `"a{ss}u"` → 5.
 */
export function complete(signature: string): number {
  const first = signature[0]
  if (first === undefined) throw new Error('a D-Bus signature ends inside a type')
  if (first === 'a') return 1 + complete(signature.slice(1))
  if (first !== '(' && first !== '{') return 1
  let depth = 1
  let index = 1
  for (; depth > 0 && index < signature.length; index++) {
    const next = signature[index]
    if (next === '(' || next === '{') depth += 1
    else if (next === ')' || next === '}') depth -= 1
  }
  if (depth !== 0) throw new Error('a D-Bus signature ends inside a type')
  return index
}

/** Appends values to a message body in the wire layout. */
class Writer {
  private readonly parts: Uint8Array[] = []
  private size = 0

  /** Every byte written so far. */
  bytes(): Uint8Array {
    const out = new Uint8Array(this.size)
    let at = 0
    for (const part of this.parts) {
      out.set(part, at)
      at += part.length
    }
    return out
  }

  private raw(bytes: Uint8Array): void {
    this.parts.push(bytes)
    this.size += bytes.length
  }

  /** Pads until the next value sits at a multiple of its size. */
  align(to: number): void {
    const pad = (to - (this.size % to)) % to
    if (pad > 0) this.raw(new Uint8Array(pad))
  }

  /** An unsigned integer of one, two, four, or eight bytes. */
  uint(value: number | bigint, bytes: number): void {
    this.align(bytes)
    const out = new Uint8Array(8)
    new DataView(out.buffer).setBigUint64(0, BigInt.asUintN(64, BigInt(value)), true)
    this.raw(out.subarray(0, bytes))
  }

  /** A string with its length and its terminating NUL; the length leaves the NUL out. */
  private string(value: string): void {
    const raw = UTF8.encode(value)
    this.uint(raw.length, 4)
    this.raw(raw)
    this.raw(new Uint8Array(1))
  }

  /**
   * Writes one value of the first complete type of a signature.
   * @param signature - the signature to start at.
   * @param value - the value of its first type.
   * @returns the signature after that first type.
   */
  value(signature: string, value: BusValue): string {
    const type = signature[0]
    if (type === 's' || type === 'o' || type === 'g') {
      if (typeof value !== 'string') throw new Error(`a D-Bus ${type === 'g' ? 'signature' : 'string'} was given a value that is not a string`)
      if (type === 'g') {
        // No alignment before a signature, and its length leaves the NUL out.
        const raw = UTF8.encode(`${value}\0`)
        this.uint(raw.length - 1, 1)
        this.raw(raw)
      } else {
        this.string(value)
      }
    } else if (type === 'b') {
      this.uint(value === true ? 1 : 0, 4)
    } else if (type === 'd') {
      if (typeof value !== 'number') throw new Error('a D-Bus real was given a value that is not a number')
      this.align(8)
      const out = new Uint8Array(8)
      new DataView(out.buffer).setFloat64(0, value, true)
      this.raw(out)
    } else if (type === 'a') {
      if (!Array.isArray(value)) throw new Error('a D-Bus array was given a value that is not an array')
      const end = complete(signature)
      const element = signature.slice(1, end)
      this.align(4)
      const length = new Uint8Array(4)
      this.raw(length)
      this.align(alignment(element.charAt(0)))
      const start = this.size
      for (const item of value) this.value(element, item as BusValue)
      new DataView(length.buffer).setUint32(0, this.size - start, true)
      return signature.slice(end)
    } else if (type === 'v') {
      if (typeof value !== 'object' || !('signature' in value)) throw new Error('a D-Bus variant was given a value that is not one')
      this.value('g', value.signature)
      this.value(value.signature, value.value)
    } else if (type === '(' || type === '{') {
      if (!Array.isArray(value)) throw new Error('a D-Bus struct was given a value that is not an array')
      this.align(8)
      const end = complete(signature)
      let rest = signature.slice(1, end - 1)
      for (const field of value) rest = this.value(rest, field as BusValue)
      if (rest.length > 0) throw new Error(`a D-Bus struct has too few fields for ${signature.slice(0, end)}`)
      return signature.slice(end)
    } else {
      const bytes = sizeOf(type)
      if (bytes === undefined) throw new Error(`cannot write a D-Bus value of type ${JSON.stringify(type)}`)
      if (typeof value !== 'number' && typeof value !== 'bigint') throw new Error('a D-Bus integer was given a value that is not a number')
      this.uint(value, bytes)
    }
    return signature.slice(1)
  }
}

/** Reads values from a message body in the wire layout. */
class Reader {
  private at: number

  constructor(private readonly bytes: Uint8Array, start = 0) {
    this.at = start
  }

  /** How far the reader has advanced. */
  get offset(): number {
    return this.at
  }

  /** Pads until the next value sits at a multiple of its size. */
  align(to: number): void {
    this.at += (to - (this.at % to)) % to
  }

  private need(count: number): void {
    if (this.at + count > this.bytes.length) throw new Error('the D-Bus message ends inside a value')
  }

  private view(bytes: number): DataView {
    this.align(bytes)
    this.need(bytes)
    const view = new DataView(this.bytes.buffer, this.bytes.byteOffset + this.at, bytes)
    this.at += bytes
    return view
  }

  private uint(bytes: number): number {
    const view = this.view(bytes)
    if (bytes === 1) return view.getUint8(0)
    if (bytes === 2) return view.getUint16(0, true)
    return view.getUint32(0, true)
  }

  /** An integer of up to 32 bits, read signed or unsigned. */
  private int(bits: number, signed: boolean): number {
    const raw = this.uint(bits / 8)
    return Number(signed ? BigInt.asIntN(bits, BigInt(raw)) : raw)
  }

  /** A 64-bit integer as a plain number while it is a safe one. */
  private wide(signed: boolean): number | bigint {
    const raw = this.view(8).getBigUint64(0, true)
    const value = signed ? BigInt.asIntN(64, raw) : raw
    return value >= SAFE_MIN && value <= SAFE_MAX ? Number(value) : value
  }

  private string(): string {
    const length = this.uint(4)
    this.need(length + 1)
    const start = this.at
    this.at += length + 1
    if (this.bytes[this.at - 1] !== 0) throw new Error('a D-Bus string is not terminated by NUL')
    return DECODER.decode(this.bytes.subarray(start, start + length))
  }

  /**
   * Reads the value of the first complete type of a signature.
   * @param signature - the signature to start at.
   * @returns the value of its first type.
   */
  value(signature: string): BusValue {
    const type = signature[0]
    switch (type) {
      case 'y':
        return this.int(8, false)
      case 'q':
        return this.int(16, false)
      case 'u':
      case 'h':
        return this.int(32, false)
      case 'n':
        return this.int(16, true)
      case 'i':
        return this.int(32, true)
      case 'x':
        return this.wide(true)
      case 't':
        return this.wide(false)
      case 'b':
        return this.uint(4) !== 0
      case 'd':
        return this.view(8).getFloat64(0, true)
      case 's':
      case 'o':
        return this.string()
      case 'g': {
        const length = this.uint(1)
        this.need(length + 1)
        const start = this.at
        this.at += length + 1
        if (this.bytes[this.at - 1] !== 0) throw new Error('a D-Bus signature is not terminated by NUL')
        return String.fromCharCode(...this.bytes.subarray(start, start + length))
      }
      case 'a': {
        const end = complete(signature)
        const element = signature.slice(1, end)
        const length = this.uint(4)
        this.align(alignment(element.charAt(0)))
        const until = this.at + length
        this.need(length)
        const out: BusValue[] = []
        while (this.at < until) out.push(this.value(element))
        if (this.at !== until) throw new Error('D-Bus array elements overrun the declared length')
        return out
      }
      case 'v': {
        // A signature reads back as a string.
        const inner = this.value('g') as string
        return { signature: inner, value: this.value(inner) }
      }
      case '(':
      case '{': {
        this.align(8)
        const out: BusValue[] = []
        let rest = signature.slice(1, complete(signature) - 1)
        while (rest.length > 0) {
          out.push(this.value(rest))
          rest = rest.slice(complete(rest))
        }
        return out
      }
      default:
        throw new Error(`cannot read a D-Bus value of type ${JSON.stringify(type)}`)
    }
  }
}

/**
 * Encodes one message.
 * @param type - the message type.
 * @param serial - the sender's serial for the message.
 * @param fields - the header fields; the signature of the body is added here.
 * @param signature - the body signature; empty for no body.
 * @param args - the body values.
 * @returns the bytes of the message.
 */
export function encodeMessage(
  type: number,
  serial: number,
  fields: readonly HeaderField[],
  signature: string,
  args: readonly BusValue[],
): Uint8Array {
  const body = new Writer()
  let rest = signature
  for (const arg of args) rest = body.value(rest, arg)
  if (rest.length > 0) throw new Error(`too few arguments for the D-Bus signature ${signature}`)
  const payload = body.bytes()

  const head = new Writer()
  head.uint(0x6c, 1) // little endian
  head.uint(type, 1)
  head.uint(0, 1) // flags: a reply is expected
  head.uint(1, 1) // protocol version
  head.uint(payload.length, 4)
  head.uint(serial, 4)
  const header = signature.length > 0 ? [...fields, { code: HEADER.signature, type: 'g', value: signature }] : fields
  head.value('a(yv)', header.map(field => [field.code, { signature: field.type, value: field.value }]))
  head.align(8)
  const bytes = head.bytes()
  const out = new Uint8Array(bytes.length + payload.length)
  out.set(bytes)
  out.set(payload, bytes.length)
  return out
}

/**
 * Decodes one message.
 * @param bytes - exactly one message.
 * @returns the message.
 */
export function decodeMessage(bytes: Uint8Array): Message {
  if (bytes.length < 16 || bytes[0] !== 0x6c) throw new Error('not a little-endian D-Bus message')
  const prefix = new DataView(bytes.buffer, bytes.byteOffset, 16)
  const length = prefix.getUint32(4, true)
  const head = new Reader(bytes, 12)
  const fields = new Map<number, string | number>()
  // The reader built each field for the signature `(yv)`, so each is a code and a variant.
  for (const [code, variant] of head.value('a(yv)') as [number, DBusVariant][]) fields.set(code, variant.value as string | number)
  head.align(8)
  const body = new Reader(bytes.subarray(head.offset, head.offset + length))
  const values: BusValue[] = []
  let rest = String(fields.get(HEADER.signature) ?? '')
  while (rest.length > 0) {
    values.push(body.value(rest))
    rest = rest.slice(complete(rest))
  }
  if (body.offset !== length) throw new Error('the D-Bus body does not match its signature')
  return {
    type: prefix.getUint8(1),
    serial: prefix.getUint32(8, true),
    oneWay: prefix.getUint8(2) === 1,
    fields,
    body: values,
  }
}

/** The length of the first complete message in a buffer; undefined while the buffer holds less than one. */
function frameLength(buffer: Uint8Array): number | undefined {
  if (buffer.length < 16) return undefined
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  const header = 16 + view.getUint32(12, true)
  const total = header + ((8 - (header % 8)) % 8) + view.getUint32(4, true)
  return buffer.length < total ? undefined : total
}

/** A property value inside a variant; a number is a 32-bit unsigned one, which is all the desktop serves. */
function variant(value: BusValue): DBusVariant {
  const signature = typeof value === 'boolean' ? 'b' : typeof value === 'string' ? 's' : 'u'
  return { signature, value }
}

const key = (path: string, iface: string, member: string): string => `${path}\n${iface}\n${member}`

/** The socket path of a bus address; only `unix:path=…` addresses occur here. */
function socketPath(address: string): string {
  const path = /(?:^|,)unix:path=([^,]+)/.exec(address)?.[1]
  if (path === undefined) throw new Error(`unsupported D-Bus address: ${address}`)
  return path
}

/**
 * A D-Bus connection: calls a bus, owns a name, and serves one object.
 * Signals that arrive are ignored; nothing here waits for one.
 */
export class DBus {
  private readonly pending = new Map<number, { resolve: (values: BusValue[]) => void; reject: (error: Error) => void }>()
  private readonly methods = new Map<string, Method>()
  private buffer: Uint8Array = new Uint8Array(0)
  private serial = 1
  private failure: Error | undefined

  private constructor(private readonly socket: Socket) {}

  /**
   * Joins a bus over a connected socket.
   * @param socket - the socket to the bus daemon.
   * @param authTimeoutMs - how long the bus gets to accept the authentication.
   * @returns the connection, introduced to the bus with `Hello`.
   */
  static async open(socket: Socket, authTimeoutMs = AUTH_TIMEOUT_MS): Promise<DBus> {
    const bus = new DBus(socket)
    await bus.authenticate(authTimeoutMs)
    socket.on('data', (chunk) => { bus.receive(chunk) })
    socket.on('error', (error: Error) => { bus.abort(error) })
    socket.on('close', () => { bus.abort(new Error('the D-Bus connection closed')) })
    socket.unref()
    await bus.call(DAEMON, DAEMON_PATH, DAEMON, 'Hello')
    return bus
  }

  /**
   * Connects to a bus by address.
   * @param address - a `unix:path=…` address, as a bus daemon prints it.
   * @param authTimeoutMs - how long the bus gets to accept the authentication.
   * @returns the connection.
   */
  static connect(address: string, authTimeoutMs = AUTH_TIMEOUT_MS): Promise<DBus> {
    return new Promise((resolve, reject) => {
      const socket = createConnection(socketPath(address))
      const fail = (error: Error): void => {
        socket.destroy()
        reject(error)
      }
      socket.once('error', fail)
      socket.once('connect', () => {
        socket.off('error', fail)
        DBus.open(socket, authTimeoutMs).then(resolve, fail)
      })
    })
  }

  /**
   * Authenticates as this process, then switches the socket to the binary protocol.
   * @param timeoutMs - how long the bus gets to accept it.
   */
  private authenticate(timeoutMs: number): Promise<void> {
    const socket = this.socket
    return new Promise((resolve, reject) => {
      let line = Buffer.alloc(0)
      const settle = (error: Error | undefined): void => {
        clearTimeout(timer)
        socket.off('data', onData)
        socket.off('error', gone)
        socket.off('close', gone)
        if (error === undefined) {
          resolve()
          return
        }
        socket.destroy()
        reject(error)
      }
      // Whichever comes first ends the attempt; the error itself says nothing a caller can act on.
      const gone = (): void => { settle(new Error('the bus closed the connection during the authentication')) }
      const onData = (chunk: Buffer): void => {
        line = Buffer.concat([line, chunk])
        const end = line.indexOf(CRLF)
        if (end < 0) return
        const reply = line.toString('ascii', 0, end)
        if (!reply.startsWith('OK ')) {
          settle(new Error(`the bus refused the authentication: ${reply}`))
          return
        }
        settle(undefined)
        socket.write('BEGIN\r\n')
        // What followed the reply is binary protocol already.
        if (end + 2 < line.length) this.receive(line.subarray(end + 2))
      }
      const timer = setTimeout(() => { settle(new Error('the bus did not answer the authentication')) }, timeoutMs)
      socket.write(Buffer.alloc(1)) // the credentials byte
      socket.write(`AUTH EXTERNAL ${Buffer.from(String(userInfo().uid), 'ascii').toString('hex')}\r\n`)
      socket.on('data', onData)
      socket.on('error', gone)
      socket.on('close', gone)
    })
  }

  private receive(chunk: Uint8Array): void {
    try {
      this.buffer = Buffer.concat([Buffer.from(this.buffer), Buffer.from(chunk)])
      for (;;) {
        const length = frameLength(this.buffer)
        if (length === undefined) return
        const message = decodeMessage(this.buffer.subarray(0, length))
        this.buffer = this.buffer.subarray(length)
        this.dispatch(message)
      }
    } catch (error) {
      // Nothing a peer sends may take the host down: a message that does not decode ends the connection.
      this.abort(new Error(`the bus sent something that is not a D-Bus message: ${reasons(error)}`))
      this.socket.destroy()
    }
  }

  private dispatch(message: Message): void {
    const { type, serial, fields } = message
    if (type !== 2 && type !== 3) {
      if (type === 1 && !message.oneWay) void this.reply(message, serial)
      return
    }
    const waiter = this.pending.get(Number(fields.get(HEADER.replySerial)))
    if (waiter === undefined) return
    this.pending.delete(Number(fields.get(HEADER.replySerial)))
    const first = message.body[0]
    if (type === 2) waiter.resolve([...message.body])
    else waiter.reject(new DBusError(String(fields.get(HEADER.error)), typeof first === 'string' ? first : ''))
  }

  /** Answers one method call with what its method returns, or with the error it throws. */
  private async reply(message: Message, serial: number): Promise<void> {
    const { fields } = message
    const path = String(fields.get(HEADER.path))
    const iface = String(fields.get(HEADER.iface))
    const member = String(fields.get(HEADER.member))
    const sender = String(fields.get(HEADER.sender))
    const method = this.methods.get(key(path, iface, member))
    const field = (code: number, type: string, value: string): HeaderField => ({ code, type, value })
    const reply: HeaderField[] = [{ code: HEADER.replySerial, type: 'u', value: serial }, { code: HEADER.destination, type: 's', value: sender }]
    try {
      if (method === undefined) throw new DBusError(`${DAEMON}.Error.UnknownMethod`, `Unknown method ${iface}.${member}`)
      const [signature, values] = await method(message.body, message)
      this.socket.write(encodeMessage(2, this.serial++, reply, signature, values))
    } catch (error) {
      const failure = error instanceof DBusError ? error : new DBusError(`${DAEMON}.Error.Failed`, error instanceof Error ? error.message : String(error))
      this.socket.write(encodeMessage(3, this.serial++, [field(HEADER.error, 's', failure.code), ...reply], 's', [failure.message]))
    }
  }

  private abort(error: Error): void {
    this.failure ??= error
    for (const waiter of this.pending.values()) waiter.reject(this.failure)
    this.pending.clear()
  }

  private send(type: number, fields: readonly HeaderField[], signature: string, args: readonly BusValue[]): number {
    const serial = this.serial++
    this.socket.write(encodeMessage(type, serial, fields, signature, args))
    return serial
  }

  /**
   * Calls a method and waits for its reply.
   * @param destination - the well-known or unique name of the remote.
   * @param path - its object path.
   * @param iface - the interface holding the method.
   * @param member - the method.
   * @param signature - the signature of `args`; empty for none.
   * @param args - the arguments.
   * @param timeoutMs - how long the remote gets to answer.
   * @returns the values of the reply.
   */
  call(destination: string, path: string, iface: string, member: string, signature = '', args: readonly BusValue[] = [], timeoutMs = CALL_TIMEOUT_MS): Promise<BusValue[]> {
    if (this.failure !== undefined) return Promise.reject(this.failure)
    const serial = this.send(1, [
      { code: HEADER.path, type: 'o', value: path }, { code: HEADER.destination, type: 's', value: destination },
      { code: HEADER.iface, type: 's', value: iface }, { code: HEADER.member, type: 's', value: member },
    ], signature, args)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(serial)
        reject(new Error(`${iface}.${member}: no reply within ${timeoutMs} ms`))
      }, timeoutMs)
      this.pending.set(serial, {
        resolve: (values) => { clearTimeout(timer); resolve(values) },
        reject: (error) => { clearTimeout(timer); reject(error) },
      })
    })
  }

  /**
   * Owns a well-known name on the bus.
   * @param name - the name to own.
   */
  async own(name: string): Promise<void> {
    const [result] = await this.call(DAEMON, DAEMON_PATH, DAEMON, 'RequestName', 'su', [name, 0])
    if (result !== 1) throw new Error(`another service already owns ${name} on this bus`)
  }

  /**
   * Serves one object path. Each interface holds its properties — booleans,
   * strings, or 32-bit unsigned numbers — readable through
   * `org.freedesktop.DBus.Properties`, and its methods.
   * @param path - the object path.
   * @param interfaces - the interfaces by name.
   */
  serve(path: string, interfaces: Served): void {
    for (const [iface, members] of Object.entries(interfaces)) {
      for (const [member, method] of Object.entries(members)) {
        if (typeof method === 'function') this.methods.set(key(path, iface, member), method)
      }
    }
    const property = (iface: string, name: string): BusValue => {
      const members = interfaces[iface]
      const member = members?.[name]
      if (members === undefined) throw new DBusError(`${DAEMON}.Error.UnknownInterface`, `Unknown interface ${iface}`)
      if (member === undefined || typeof member === 'function') throw new DBusError(`${DAEMON}.Error.UnknownProperty`, `Unknown property ${name}`)
      return member
    }
    this.methods.set(key(path, PROPERTIES, 'Get'), (args) => {
      const [iface, name] = args as [string, string]
      return ['v', [variant(property(iface, name))]]
    })
    this.methods.set(key(path, PROPERTIES, 'GetAll'), (args) => {
      const iface = typeof args[0] === 'string' ? args[0] : ''
      const members = interfaces[iface]
      if (members === undefined) throw new DBusError(`${DAEMON}.Error.UnknownInterface`, `Unknown interface ${iface}`)
      const entries = Object.entries(members).flatMap(([name, value]) => typeof value === 'function' ? [] : [[name, variant(value)]])
      return ['a{sv}', [entries]]
    })
  }

  /** Closes the connection; what still waits for a reply is told so. */
  close(): void {
    this.abort(new Error('the D-Bus connection is closed'))
    this.socket.destroy()
  }
}
