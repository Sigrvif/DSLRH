/**
 * The D-Bus connection against a scripted bus daemon: the wire format in both
 * directions, the authentication, calls and their failures, and serving one
 * object. The last suite repeats the essentials against a real `dbus-daemon`.
 */
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  complete,
  DBus,
  DBusError,
  decodeMessage,
  encodeMessage,
  type BusValue,
  type HeaderField,
  type Message,
} from '../../src/linux/dbus.ts'

/** How the fake bus treats the calls a test scripts. */
interface FakeBusOptions {
  /** Answers the authentication with `REJECTED`. */
  readonly refuse?: boolean
  /** Answers the authentication with nothing. */
  readonly silent?: boolean
  /** Hangs up instead of answering the authentication. */
  readonly drop?: boolean
  /** Sends these bytes right after `OK`, in the same write. */
  readonly extra?: Uint8Array
  /** Sends these bytes right before the first reply, after `BEGIN` arrived. */
  readonly after?: Uint8Array
  /** Answers the authentication in two pieces. */
  readonly dribble?: boolean
  /** Answers `RequestName` as another service does when it holds the name. */
  readonly nameTaken?: boolean
}

/** A method call as the bus receives it. */
interface Call {
  readonly destination: string
  readonly path: string
  readonly iface: string
  readonly member: string
  readonly signature: string
  readonly args: readonly BusValue[]
}

/** Sends one message back to the connection under test. */
type Answer = (type: number, signature: string, values: readonly BusValue[], error?: string) => void

let counter = 0

/** A bus daemon's stand-in: the authentication, `Hello`, and what a test scripts. */
class FakeBus {
  readonly path = join(tmpdir(), `dsh-dbus-${process.pid}-${counter++}.sock`)
  readonly address = `unix:path=${this.path}`
  /** Every method call the connection under test sent, `Hello` included. */
  readonly calls: Call[] = []
  /** What the bus does with a call other than `Hello` and `RequestName`; by default nothing. */
  answer: (call: Call, reply: Answer) => void = () => {}
  private readonly server: Server
  private socket: Socket | undefined
  private received = Buffer.alloc(0)
  private stage: 'auth' | 'begin' | 'frames' = 'auth'
  private serial = 1000
  private readonly replyWaiters: ((message: Message) => void)[] = []
  private readonly replies: Promise<Message>[] = []

  constructor(private readonly options: FakeBusOptions) {
    this.server = createServer((socket) => {
      this.socket = socket
      socket.on('data', (chunk) => { this.receive(chunk) })
    })
    this.server.listen(this.path)
  }

  /** When the socket exists. */
  async listening(): Promise<void> {
    if (!this.server.listening) {
      await new Promise<void>((resolve) => { this.server.once('listening', () => { resolve() }) })
    }
  }

  private receive(chunk: Buffer): void {
    this.received = Buffer.concat([this.received, chunk])
    if (this.stage === 'auth' && !this.authenticate()) return
    if (this.stage === 'begin') {
      const begin = this.received.indexOf('BEGIN\r\n')
      if (begin < 0) return
      this.received = this.received.subarray(begin + 7)
      this.stage = 'frames'
      this.socket?.write(this.options.after ?? new Uint8Array(0))
    }
    this.frames()
  }

  /** Handles the authentication line once it is complete; true when the connection moves on to `BEGIN`. */
  private authenticate(): boolean {
    const end = this.received.indexOf('\r\n')
    if (end < 0) return false
    // The first byte is the credentials byte the client sends before its line.
    expect(this.received.toString('ascii', 1, end)).toMatch(/^AUTH EXTERNAL [0-9a-f]+$/)
    this.received = Buffer.alloc(0)
    if (this.options.drop) this.socket?.destroy()
    else if (!this.options.silent) {
      const answer = this.options.refuse ? 'REJECTED EXTERNAL\r\n' : 'OK 0123456789abcdef0123456789abcdef\r\n'
      if (this.options.dribble) {
        this.socket?.write(answer.slice(0, 3))
        setTimeout(() => { this.socket?.write(answer.slice(3)) }, 5)
      } else {
        this.socket?.write(answer)
      }
      this.socket?.write(this.options.extra ?? new Uint8Array(0))
      if (!this.options.refuse) this.stage = 'begin'
    }
    return this.stage === 'begin'
  }

  /** Dispatches every complete message in what was received. */
  private frames(): void {
    for (;;) {
      if (this.received.length < 16) return
      const header = 16 + this.received.readUInt32LE(12)
      const total = header + ((8 - (header % 8)) % 8) + this.received.readUInt32LE(4)
      if (this.received.length < total) return
      const message = decodeMessage(this.received.subarray(0, total))
      this.received = this.received.subarray(total)
      if (message.type === 1) this.serve(message)
      else {
        const waiter = this.replyWaiters.shift()
        if (waiter !== undefined) waiter(message)
        else this.replies.push(Promise.resolve(message))
      }
    }
  }

  private serve(message: Message): void {
    const call: Call = {
      destination: String(message.fields.get(6)),
      path: String(message.fields.get(1)),
      iface: String(message.fields.get(2)),
      member: String(message.fields.get(3)),
      signature: String(message.fields.get(8) ?? ''),
      args: message.body,
    }
    this.calls.push(call)
    const reply: Answer = (type, signature, values, error) => {
      const fields: HeaderField[] = [{ code: 5, type: 'u', value: message.serial }]
      if (type === 3) fields.unshift({ code: 4, type: 's', value: error ?? 'org.freedesktop.DBus.Error.Failed' })
      this.socket?.write(encodeMessage(type, ++this.serial, fields, signature, values))
    }
    if (call.member === 'Hello') reply(2, 's', [':1.42'])
    else if (call.member === 'RequestName') reply(2, 'u', [this.options.nameTaken === true ? 3 : 1])
    else this.answer(call, reply)
  }

  /** Sends a method call to the connection under test. */
  ask(path: string, iface: string, member: string, signature = '', args: readonly BusValue[] = [], oneWay = false): number {
    const fields: HeaderField[] = [
      { code: 1, type: 'o', value: path }, { code: 2, type: 's', value: iface }, { code: 3, type: 's', value: member },
      { code: 6, type: 's', value: ':1.42' }, { code: 7, type: 's', value: ':1.0' },
    ]
    const bytes = encodeMessage(1, ++this.serial, fields, signature, args)
    bytes[2] = oneWay ? 1 : 0
    this.socket?.write(bytes)
    return this.serial
  }

  /** The next reply the connection under test sends. */
  reply(): Promise<Message> {
    const ready = this.replies.shift()
    if (ready !== undefined) return ready
    return new Promise((resolve) => { this.replyWaiters.push(resolve) })
  }

  /** Puts raw bytes on the wire. */
  raw(bytes: Uint8Array): void {
    this.socket?.write(bytes)
  }

  /** Hangs up on the connection under test. */
  hangUp(): void {
    this.socket?.destroy()
  }

  /** Stops the daemon. */
  stop(): void {
    this.socket?.destroy()
    this.server.close()
  }
}

/** A message whose body is raw bytes, for the cases where a peer sends something malformed. */
function withBody(signature: string, body: Uint8Array): Uint8Array {
  const head = encodeMessage(1, 1, [{ code: 8, type: 'g', value: signature }], '', [])
  const out = new Uint8Array(head.length + body.length)
  out.set(head)
  out.set(body, head.length)
  new DataView(out.buffer).setUint32(4, body.length, true)
  return out
}

/** The string a test sent as the first argument. */
function word(value: BusValue | undefined): string {
  return typeof value === 'string' ? value : ''
}

function roundTrip(signature: string, args: readonly BusValue[]): readonly BusValue[] {
  return decodeMessage(encodeMessage(1, 7, [{ code: 1, type: 'o', value: '/x' }], signature, args)).body
}

describe('the D-Bus wire format', () => {
  it('measures the first complete type of a signature', () => {
    expect(complete('au')).toBe(2)
    expect(complete('(su)i')).toBe(4)
    expect(complete('a{ss}u')).toBe(5)
    expect(complete('s')).toBe(1)
    expect(() => complete('')).toThrow('a D-Bus signature ends inside a type')
    expect(() => complete('(')).toThrow('a D-Bus signature ends inside a type')
    expect(() => complete('a(')).toThrow('a D-Bus signature ends inside a type')
    expect(complete('((u)s)a{sv}')).toBe(6)
  })

  it('carries every basic type', () => {
    expect(roundTrip('b', [false])).toEqual([false])
    expect(roundTrip('ybnqiuxtdh', [255, true, -2, 65535, -5, 4_000_000_000, -8, 8, 1.5, 7]))
      .toEqual([255, true, -2, 65535, -5, 4_000_000_000, -8, 8, 1.5, 7])
    expect(roundTrip('x', [Number.MAX_SAFE_INTEGER + 2])).toEqual([BigInt(Number.MAX_SAFE_INTEGER + 2)])
    expect(roundTrip('x', [Number.MIN_SAFE_INTEGER - 1])).toEqual([BigInt(Number.MIN_SAFE_INTEGER - 1)])
    expect(roundTrip('t', [BigInt(Number.MAX_SAFE_INTEGER) + 2n])).toEqual([BigInt(Number.MAX_SAFE_INTEGER) + 2n])
  })

  it('carries strings, paths, signatures, arrays, structs, and variants', () => {
    const count: BusValue = { signature: 'u', value: 3 }
    const name: BusValue = { signature: 's', value: 'x' }
    expect(roundTrip('sog', ['héllo', '/a/b', '(uu)'])).toEqual(['héllo', '/a/b', '(uu)'])
    expect(roundTrip('ai', [[1, 2, 3]])).toEqual([[1, 2, 3]])
    expect(roundTrip('as', [[]])).toEqual([[]])
    expect(roundTrip('aai', [[[], [1], [2, 3]]])).toEqual([[[], [1], [2, 3]]])
    expect(roundTrip('a(ss)', [[['a', 'b']]])).toEqual([[['a', 'b']]])
    expect(roundTrip('a{sv}', [[['k', count]]])).toEqual([[['k', count]]])
    expect(roundTrip('(iiii)', [[1, 2, 3, 4]])).toEqual([[1, 2, 3, 4]])
    expect(roundTrip('s(ii)s', ['before', [1, 2], 'after'])).toEqual(['before', [1, 2], 'after'])
    expect(roundTrip('v', [count])).toEqual([count])
    expect(roundTrip('av', [[count, name]])).toEqual([[count, name]])
    expect(roundTrip('', [])).toEqual([])
  })

  it('refuses what it cannot write or read', () => {
    const head: HeaderField[] = [{ code: 1, type: 'o', value: '/x' }]
    expect(() => encodeMessage(1, 1, head, 'a', [5])).toThrow('a D-Bus array was given a value that is not an array')
    expect(() => encodeMessage(1, 1, head, 'v', [5])).toThrow('a D-Bus variant was given a value that is not one')
    expect(() => encodeMessage(1, 1, head, '(u)', [5])).toThrow('a D-Bus struct was given a value that is not an array')
    expect(() => encodeMessage(1, 1, head, '(uu)', [[1]])).toThrow('a D-Bus struct has too few fields for (uu)')
    expect(() => encodeMessage(1, 1, head, 'z', [1])).toThrow('cannot write a D-Bus value of type "z"')
    expect(() => encodeMessage(1, 1, head, '', [1])).toThrow('cannot write a D-Bus value of type undefined')
    expect(() => encodeMessage(1, 1, head, 'az', [[1]])).toThrow('cannot handle a D-Bus value of type "z"')
    expect(() => encodeMessage(1, 1, head, 's', [5])).toThrow('a D-Bus string was given a value that is not a string')
    expect(() => encodeMessage(1, 1, head, 'g', [5])).toThrow('a D-Bus signature was given a value that is not a string')
    expect(() => encodeMessage(1, 1, head, 'd', ['x'])).toThrow('a D-Bus real was given a value that is not a number')
    expect(() => encodeMessage(1, 1, head, 'u', ['x'])).toThrow('a D-Bus integer was given a value that is not a number')
    expect(() => encodeMessage(1, 1, head, 'uu', [1])).toThrow('too few arguments for the D-Bus signature uu')
    expect(() => decodeMessage(new Uint8Array(3))).toThrow('not a little-endian D-Bus message')
    const bigEndian = encodeMessage(1, 1, head, '', [])
    bigEndian[0] = 0x42
    expect(() => decodeMessage(bigEndian)).toThrow('not a little-endian D-Bus message')
    expect(() => decodeMessage(withBody('u', new Uint8Array(8)))).toThrow('the D-Bus body does not match its signature')
    expect(() => decodeMessage(withBody('u', Uint8Array.of(1, 0)))).toThrow('the D-Bus message ends inside a value')
    expect(() => decodeMessage(withBody('s', Uint8Array.of(1, 0, 0, 0, 97, 98)))).toThrow('a D-Bus string is not terminated by NUL')
    expect(() => decodeMessage(withBody('g', Uint8Array.of(1, 117, 118)))).toThrow('a D-Bus signature is not terminated by NUL')
    expect(() => decodeMessage(withBody('au', Uint8Array.of(2, 0, 0, 0, 5, 0, 0, 0, 0, 0, 0, 0)))).toThrow('D-Bus array elements overrun the declared length')
    expect(() => decodeMessage(withBody('z', new Uint8Array(0)))).toThrow('cannot read a D-Bus value of type "z"')
    expect(() => decodeMessage(withBody('az', Uint8Array.of(0, 0, 0, 0)))).toThrow('cannot handle a D-Bus value of type "z"')
  })

  it('reads the type and the flags of a message', () => {
    const fields: HeaderField[] = [{ code: 1, type: 'o', value: '/x' }]
    const call = encodeMessage(1, 9, fields, '', [])
    expect(decodeMessage(call)).toMatchObject({ type: 1, serial: 9, oneWay: false })
    call[2] = 1
    expect(decodeMessage(call).oneWay).toBe(true)
    expect(decodeMessage(encodeMessage(4, 10, fields, '', [])).type).toBe(4)
  })
})

describe('a D-Bus connection', () => {
  const buses: FakeBus[] = []
  const connections: DBus[] = []
  const directories: string[] = []
  let dir: string

  afterEach(() => {
    for (const connection of connections.splice(0)) connection.close()
    for (const fake of buses.splice(0)) fake.stop()
    for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true })
  })

  /** A fake bus that listens already. */
  async function bus(options: FakeBusOptions = {}): Promise<FakeBus> {
    dir = mkdtempSync(join(tmpdir(), 'dsh-dbus-'))
    directories.push(dir)
    const fake = new FakeBus(options)
    buses.push(fake)
    await fake.listening()
    return fake
  }

  /** Joins a fake bus, and keeps the connection for the cleanup. */
  async function joined(options: FakeBusOptions = {}): Promise<{ fake: FakeBus; connection: DBus }> {
    const fake = await bus(options)
    const connection = await DBus.connect(fake.address)
    connections.push(connection)
    return { fake, connection }
  }

  it('joins a bus with Hello and calls a method', async () => {
    const { fake, connection } = await joined()
    fake.answer = (call, reply) => { reply(2, 's', [`pong ${word(call.args[0])}`]) }
    await expect(connection.call('org.a.I', '/a/b', 'org.a.I', 'Ping', 's', ['x'], 5_000)).resolves.toEqual(['pong x'])
    expect(fake.calls).toEqual([
      { destination: 'org.freedesktop.DBus', path: '/org/freedesktop/DBus', iface: 'org.freedesktop.DBus', member: 'Hello', signature: '', args: [] },
      { destination: 'org.a.I', path: '/a/b', iface: 'org.a.I', member: 'Ping', signature: 's', args: ['x'] },
    ])
  })

  it('refuses an address it cannot reach', async () => {
    await expect(DBus.connect('tcp:host=127.0.0.1,port=0')).rejects.toThrow('unsupported D-Bus address: tcp:host=127.0.0.1,port=0')
    dir = mkdtempSync(join(tmpdir(), 'dsh-dbus-'))
    directories.push(dir)
    await expect(DBus.connect(`unix:path=${join(dir, 'missing')}`)).rejects.toThrow()
  })

  it('reports a refused authentication', async () => {
    const fake = await bus({ refuse: true })
    await expect(DBus.connect(fake.address)).rejects.toThrow('the bus refused the authentication: REJECTED EXTERNAL')
  })

  it('gives up when the bus does not answer the authentication', async () => {
    const fake = await bus({ silent: true })
    await expect(DBus.connect(fake.address, 40)).rejects.toThrow('the bus did not answer the authentication')
  })

  it('reports a bus that hangs up during the authentication', async () => {
    const fake = await bus({ drop: true })
    await expect(DBus.connect(fake.address)).rejects.toThrow('the bus closed the connection during the authentication')
  })

  it('joins a bus that answers the authentication in pieces', async () => {
    const { fake, connection } = await joined({ dribble: true })
    fake.answer = (_call, reply) => { reply(2, 'u', [1]) }
    await expect(connection.call('org.a.I', '/', 'org.a.I', 'Ask', '', [], 5_000)).resolves.toEqual([1])
  })

  it('reads what followed the authentication reply as protocol', async () => {
    const signal = encodeMessage(4, 3, [{ code: 2, type: 's', value: 'org.x' }, { code: 3, type: 's', value: 'Changed' }], '', [])
    const { fake, connection } = await joined({ extra: new Uint8Array([...signal, ...signal.subarray(0, 20)]), after: signal.subarray(20) })
    fake.answer = (_call, reply) => { reply(2, 'u', [5]) }
    // A reply nobody waits for is dropped, and the next one still arrives.
    fake.raw(encodeMessage(2, 99, [{ code: 5, type: 'u', value: 999 }], '', []))
    await expect(connection.call('org.a.I', '/', 'org.a.I', 'Ask', '', [], 5_000)).resolves.toEqual([5])
  })

  it('gives up on a call the remote never answers', async () => {
    const { connection } = await joined()
    await expect(connection.call('org.a.I', '/', 'org.a.I', 'Ask', '', [], 30)).rejects.toThrow('org.a.I.Ask: no reply within 30 ms')
  })

  it('rejects a call with the error the remote chose', async () => {
    const { fake, connection } = await joined()
    fake.answer = (_call, reply) => { reply(3, 's', ['it broke'], 'org.a.Error.Broken') }
    const failure = await connection.call('org.a.I', '/', 'org.a.I', 'Ask', '', [], 5_000).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(DBusError)
    expect(failure).toMatchObject({ code: 'org.a.Error.Broken', message: 'it broke' })
    fake.answer = (_call, reply) => { reply(3, 'u', [5]) }
    await expect(connection.call('org.a.I', '/', 'org.a.I', 'Ask', '', [], 5_000)).rejects.toMatchObject({ message: '' })
  })

  it('fails what waits when the bus hangs up, and refuses to call again', async () => {
    const { fake, connection } = await joined()
    const waiting = connection.call('org.a.I', '/', 'org.a.I', 'Ask', '', [], 5_000)
    const failure = expect(waiting).rejects.toThrow('the D-Bus connection closed')
    await new Promise<void>((resolve) => { setTimeout(resolve, 20) })
    fake.hangUp()
    await failure
    await expect(connection.call('org.a.I', '/', 'org.a.I', 'Ask', '', [], 5_000)).rejects.toThrow('the D-Bus connection closed')
  })

  it('ends the connection on a message that does not decode', async () => {
    const { fake, connection } = await joined()
    const waiting = connection.call('org.a.I', '/', 'org.a.I', 'Ask', '', [], 5_000)
    const failure = expect(waiting).rejects.toThrow('the bus sent something that is not a D-Bus message: cannot read a D-Bus value of type "z"')
    await new Promise<void>((resolve) => { setTimeout(resolve, 20) })
    fake.raw(withBody('z', Uint8Array.of(0)))
    await failure
    await expect(connection.call('org.a.I', '/', 'org.a.I', 'Ask', '', [], 5_000)).rejects.toThrow('the bus sent something that is not a D-Bus message')
  })

  it('fails what waits when the socket raises an error', async () => {
    const fake = await bus()
    const socket = createConnection(fake.path)
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject)
      socket.once('connect', () => { socket.off('error', reject); resolve() })
    })
    const connection = await DBus.open(socket)
    connections.push(connection)
    const waiting = connection.call('org.a.I', '/', 'org.a.I', 'Ask', '', [], 5_000)
    socket.destroy(new Error('boom'))
    await expect(waiting).rejects.toThrow('boom')
  })

  it('owns a name, and says when another service holds it', async () => {
    const free = await joined()
    await expect(free.connection.own('org.a.Name')).resolves.toBeUndefined()
    expect(free.fake.calls[1]).toEqual({
      destination: 'org.freedesktop.DBus', path: '/org/freedesktop/DBus', iface: 'org.freedesktop.DBus', member: 'RequestName', signature: 'su', args: ['org.a.Name', 0],
    })
    const taken = await joined({ nameTaken: true })
    await expect(taken.connection.own('org.a.Name')).rejects.toThrow('another service already owns org.a.Name on this bus')
  })

  it('serves properties through org.freedesktop.DBus.Properties', async () => {
    const { fake, connection } = await joined()
    connection.serve('/org/a', { 'org.a.Status': { IsEnabled: true, Name: 'on', Count: 7 } })
    const properties = 'org.freedesktop.DBus.Properties'
    fake.ask('/org/a', properties, 'Get', 'ss', ['org.a.Status', 'IsEnabled'])
    expect((await fake.reply()).body).toEqual([{ signature: 'b', value: true }])
    fake.ask('/org/a', properties, 'Get', 'ss', ['org.a.Status', 'Name'])
    expect((await fake.reply()).body).toEqual([{ signature: 's', value: 'on' }])
    fake.ask('/org/a', properties, 'Get', 'ss', ['org.a.Status', 'Count'])
    expect((await fake.reply()).body).toEqual([{ signature: 'u', value: 7 }])
    fake.ask('/org/a', properties, 'GetAll', 's', ['org.a.Status'])
    expect((await fake.reply()).body).toEqual([
      [['IsEnabled', { signature: 'b', value: true }], ['Name', { signature: 's', value: 'on' }], ['Count', { signature: 'u', value: 7 }]],
    ])
  })

  it('refuses a property it does not have, on an interface it does not have', async () => {
    const { fake, connection } = await joined()
    connection.serve('/org/a', { 'org.a.Status': { IsEnabled: true, Poke: () => ['', []] } })
    const properties = 'org.freedesktop.DBus.Properties'
    const unknown = 'org.freedesktop.DBus.Error.'
    fake.ask('/org/a', properties, 'Get', 'ss', ['org.a.Status', 'Missing'])
    const missing = await fake.reply()
    expect([missing.type, missing.fields.get(4), missing.fields.get(8), missing.body]).toEqual([3, `${unknown}UnknownProperty`, 's', ['Unknown property Missing']])
    fake.ask('/org/a', properties, 'Get', 'ss', ['org.a.Status', 'Poke'])
    expect((await fake.reply()).fields.get(4)).toBe(`${unknown}UnknownProperty`)
    fake.ask('/org/a', properties, 'Get', 'ss', ['org.nope.I', 'IsEnabled'])
    expect((await fake.reply()).fields.get(4)).toBe(`${unknown}UnknownInterface`)
    fake.ask('/org/a', properties, 'GetAll', 's', ['org.nope.I'])
    expect(await fake.reply()).toMatchObject({ type: 3, body: ['Unknown interface org.nope.I'] })
    fake.ask('/org/a', properties, 'GetAll', 'u', [7])
    expect(await fake.reply()).toMatchObject({ type: 3, body: ['Unknown interface '] })
  })

  it('answers a method, with and without a body', async () => {
    const { fake, connection } = await joined()
    connection.serve('/org/a', {
      'org.a.I': {
        Flag: true,
        Get: args => ['s', [word(args[0])]],
        None: () => ['', []],
        Later: async args => ['u', [Number(args[0]) + 1]],
      },
    })
    const serial = fake.ask('/org/a', 'org.a.I', 'Get', 's', ['x'])
    const first = await fake.reply()
    expect([first.type, first.body, first.fields.get(8), first.fields.get(5), first.fields.get(6)]).toEqual([2, ['x'], 's', serial, ':1.0'])
    fake.ask('/org/a', 'org.a.I', 'None', '', [])
    const second = await fake.reply()
    expect([second.type, second.body, second.fields.has(8)]).toEqual([2, [], false])
    fake.ask('/org/a', 'org.a.I', 'Later', 'u', [4])
    expect((await fake.reply()).body).toEqual([5])
    fake.ask('/org/a', 'org.freedesktop.DBus.Properties', 'GetAll', 's', ['org.a.I'])
    expect((await fake.reply()).body).toEqual([[['Flag', { signature: 'b', value: true }]]])
  })

  it('answers an unknown method, a failure, and a named error', async () => {
    const { fake, connection } = await joined()
    connection.serve('/org/a', {
      'org.a.I': {
        Boom: () => { throw new Error('no') },
        // A rejection that is not an Error is the case under test: the failure reply stringifies it.
        Wordless: () => Promise.reject('bad'), // oxlint-disable-line typescript/prefer-promise-reject-errors
        Nope: () => { throw new DBusError('org.a.Custom', 'custom') },
      },
    })
    const unknown = 'org.freedesktop.DBus.Error.'
    fake.ask('/org/a', 'org.a.I', 'Missing', '', [])
    const missing = await fake.reply()
    expect([missing.type, missing.fields.get(4), missing.body]).toEqual([3, `${unknown}UnknownMethod`, ['Unknown method org.a.I.Missing']])
    fake.ask('/org/a', 'org.a.I', 'Boom', '', [])
    const boom = await fake.reply()
    expect([boom.type, boom.fields.get(4), boom.body]).toEqual([3, `${unknown}Failed`, ['no']])
    fake.ask('/org/a', 'org.a.I', 'Wordless', '', [])
    expect((await fake.reply()).body).toEqual(['bad'])
    fake.ask('/org/a', 'org.a.I', 'Nope', '', [])
    const nope = await fake.reply()
    expect([nope.fields.get(4), nope.body]).toEqual(['org.a.Custom', ['custom']])
  })

  it('does not answer a call that expects no reply', async () => {
    const { fake, connection } = await joined()
    connection.serve('/org/a', { 'org.a.I': { None: () => ['', []] } })
    fake.ask('/org/a', 'org.a.I', 'None', '', [], true)
    const answered = fake.ask('/org/a', 'org.a.I', 'None', '', [])
    expect((await fake.reply()).fields.get(5)).toBe(answered)
  })

  it('closes, and tells what still waits', async () => {
    const { connection } = await joined()
    const waiting = connection.call('org.a.I', '/', 'org.a.I', 'Ask', '', [], 5_000)
    const failure = expect(waiting).rejects.toThrow('the D-Bus connection is closed')
    await new Promise<void>((resolve) => { setTimeout(resolve, 10) })
    connection.close()
    await failure
    await expect(connection.call('org.a.I', '/', 'org.a.I', 'Ask', '', [], 5_000)).rejects.toThrow('the D-Bus connection is closed')
  })
})

const hasDaemon = process.platform === 'linux' && spawnSync('dbus-daemon', ['--version']).status === 0

describe.skipIf(!hasDaemon)('a D-Bus connection against a real bus daemon', () => {
  let daemon: ReturnType<typeof spawn> | undefined
  const connections: DBus[] = []
  let dir: string

  afterEach(() => {
    for (const connection of connections.splice(0)) connection.close()
    daemon?.kill()
    rmSync(dir, { recursive: true, force: true })
  })

  it('calls, owns a name, and serves through the daemon', async () => {
    dir = mkdtempSync(join(tmpdir(), 'dsh-dbus-real-'))
    const path = join(dir, 'bus')
    const address = await new Promise<string>((resolve, reject) => {
      daemon = spawn('dbus-daemon', ['--session', `--address=unix:path=${path}`, '--print-address', '--nofork', '--nopidfile'], { stdio: ['ignore', 'pipe', 'pipe'] })
      let printed = ''
      daemon.stdout?.on('data', (chunk) => {
        printed += String(chunk)
        const line = printed.split('\n')[0]
        if (line?.startsWith('unix:path=') === true) resolve(line.trim())
      })
      daemon.once('error', reject)
      daemon.once('exit', (code) => { reject(new Error(`dbus-daemon exited at once (${code})`)) })
    })
    const served = await DBus.connect(address)
    connections.push(served)
    served.serve('/org/dsh', { 'org.dsh.Test': { Echo: args => ['s', [word(args[0])]], Flag: true, GetAddress: () => ['s', ['unix:path=/nowhere']] } })
    await served.own('org.dsh.Test')
    const [name] = await served.call('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'GetNameOwner', 's', ['org.dsh.Test'])
    expect(name).toMatch(/^:1\.\d+$/)

    const caller = await DBus.connect(address)
    connections.push(caller)
    await expect(caller.call('org.dsh.Test', '/org/dsh', 'org.dsh.Test', 'Echo', 's', ['through the daemon'])).resolves.toEqual(['through the daemon'])
    await expect(caller.call('org.dsh.Test', '/org/dsh', 'org.dsh.Test', 'GetAddress', '', [])).resolves.toEqual(['unix:path=/nowhere'])
    const [flag] = await caller.call('org.dsh.Test', '/org/dsh', 'org.freedesktop.DBus.Properties', 'Get', 'ss', ['org.dsh.Test', 'Flag'])
    expect(flag).toEqual({ signature: 'b', value: true })
    await expect(caller.call('org.dsh.Test', '/org/dsh', 'org.dsh.Test', 'Missing', '', [])).rejects.toMatchObject({
      code: 'org.freedesktop.DBus.Error.UnknownMethod',
      message: 'Unknown method org.dsh.Test.Missing',
    })
  })
})
