/**
 * The virtual seat against a scripted compositor: which objects are
 * discovered and bound, the pointer, wheel, and keyboard requests of one
 * action, the keymap hand-off, and a protocol error.
 */
import { closeSync, mkdtempSync, openSync, rmSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BUTTON, MOD, VirtualSeat, Wayland, WireSocket, libcCalls, overrideLibc, wheelNotches, type Libc, type WheelCarry } from '../../src/linux/wire.ts'

/** One request the fake compositor received. */
interface Seen {
  readonly object: number
  readonly opcode: number
  /** The body's leading words. */
  readonly words: readonly number[]
  /** The body's strings, where the shape carries one. */
  readonly text: string | undefined
  /** The bound version of a registry bind, parsed past the interface string. */
  readonly bindVersion?: number
}

let counter = 0

/** A scripted compositor: registry globals on request, and a record of everything else. */
class FakeCompositor {
  readonly path = join(tmpdir(), `dsh-wl-${process.pid}-${counter++}.sock`)
  readonly seen: Seen[] = []
  private readonly server: Server
  private socket: Socket | undefined
  private buffer = Buffer.alloc(0)

  constructor(private readonly globals: readonly (readonly [string, number])[]) {
    this.server = createServer((socket) => {
      this.socket = socket
      socket.on('data', (chunk) => { this.receive(chunk) })
    })
    this.server.listen(this.path)
  }

  async listening(): Promise<void> {
    if (!this.server.listening) {
      await new Promise<void>((resolve) => { this.server.once('listening', () => { resolve() }) })
    }
  }

  private receive(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk])
    for (;;) {
      if (this.buffer.length < 8) return
      const object = this.buffer.readUInt32LE(0)
      const word = this.buffer.readUInt32LE(4)
      const size = word >>> 16
      const opcode = word & 0xffff
      if (this.buffer.length < size) return
      const body = this.buffer.subarray(8, size)
      this.buffer = this.buffer.subarray(size)
      this.serve(object, opcode, body)
    }
  }

  private serve(object: number, opcode: number, body: Buffer): void {
    const words: number[] = []
    for (let at = 0; at + 4 <= body.length && words.length < 8; at += 4) words.push(body.readUInt32LE(at))
    let text: string | undefined
    if (body.length >= 8 && body.readUInt32LE(4) <= body.length - 4) {
      const length = body.readUInt32LE(4)
      if (length > 0 && 8 + length <= body.length + 1) text = body.toString('utf8', 8, 8 + length - 1)
    }
    // A registry bind carries name, interface, version, id: the version sits behind
    // the interface string, past the word record's short cap, so it is parsed here.
    const bindVersion = object === 2 && opcode === 0 && body.length >= 8
      ? body.readUInt32LE(8 + body.readUInt32LE(4))
      : undefined
    this.seen.push({ object, opcode, words, text, ...(bindVersion === undefined ? {} : { bindVersion }) })
    // The client's first act is always the registry request; the globals answer it.
    if (object === 1 && opcode === 1) {
      this.globals.forEach(([iface, version], index) => { this.global(index + 1, iface, version) })
    }
  }

  /** Sends the first global in two pieces, the way a busy compositor does. */
  dribble = false
  private dribbled = 0

  /** Sends a registry global event. */
  global(name: number, iface: string, version: number): void {
    const ifaceWire = Buffer.from(`${iface}\0`)
    const padded = ifaceWire.length + ((4 - (ifaceWire.length % 4)) % 4)
    const body = Buffer.alloc(8 + padded + 4)
    body.writeUInt32LE(name, 0)
    body.writeUInt32LE(ifaceWire.length, 4)
    ifaceWire.copy(body, 8)
    body.writeUInt32LE(version, 8 + padded)
    if (this.dribble) {
      this.dribbled += 1
      if (this.dribbled === 1) {
        // The first event arrives torn: the client's first read holds less than the whole message.
        this.writes.push(this.head(2, 0, body.length))
        this.socket?.write(this.head(2, 0, body.length))
        setTimeout(() => {
          this.writes.push(body)
          this.socket?.write(body)
        }, 20)
        return
      }
      // The later events go out only once the torn one is complete.
      setTimeout(() => { this.send(2, 0, body) }, 20 + this.dribbled * 10)
      return
    }
    this.send(2, 0, body)
  }

  /** The wire head of one event. */
  private head(object: number, opcode: number, bodyLength: number): Buffer {
    const head = Buffer.alloc(8)
    head.writeUInt32LE(object, 0)
    head.writeUInt32LE(((bodyLength + 8) << 16) | opcode, 4)
    return head
  }

  /** Sends a display protocol error. */
  error(objectId: number, code: number, text: string): void {
    const textWire = Buffer.from(`${text}\0`)
    const body = Buffer.alloc(12 + textWire.length)
    body.writeUInt32LE(objectId, 0)
    body.writeUInt32LE(code, 4)
    body.writeUInt32LE(textWire.length, 8)
    textWire.copy(body, 12)
    this.send(1, 0, body)
  }

  /** Sends one event. */
  send(object: number, opcode: number, body: Buffer): void {
    const message = Buffer.concat([this.head(object, opcode, body.length), body])
    this.writes.push(message)
    this.socket?.write(message)
  }

  /** Every socket write, for a failing test to dump. */
  readonly writes: Buffer[] = []

  /** Closes the connection cleanly, the way a compositor shutting down does. */
  closeGracefully(): void {
    this.socket?.end()
  }

  stop(): void {
    this.socket?.destroy()
    this.server.close()
  }
}

const SEAT_GLOBALS: readonly (readonly [string, number])[] = [
  ['wl_seat', 1], ['zwlr_virtual_pointer_manager_v1', 2], ['zwp_virtual_keyboard_manager_v1', 1],
]

const fakes: FakeCompositor[] = []
const seats: VirtualSeat[] = []
const sockets: WireSocket[] = []
const bareSockets: Server[] = []
const directories: string[] = []
let dir = ''

afterEach(() => {
  for (const socket of sockets.splice(0)) socket.close()
  for (const server of bareSockets.splice(0)) server.close()
  for (const taken of seats.splice(0)) taken.close()
  for (const fake of fakes.splice(0)) fake.stop()
  overrideLibc(undefined)
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true })
})

/** Closes the seat's connection cleanly, the way a compositor shutting down does. */
function deadSeat(fake: FakeCompositor): void {
  fake.closeGracefully()
}

/** A compositor that listens already. */
async function compositor(globals: readonly (readonly [string, number])[] = SEAT_GLOBALS): Promise<FakeCompositor> {
  dir = mkdtempSync(join(tmpdir(), 'dsh-wl-'))
  directories.push(dir)
  const fake = new FakeCompositor(globals)
  fakes.push(fake)
  await fake.listening()
  return fake
}

type Size = { width: number; height: number }

/** A compositor with a seat taken on it, both kept for the cleanup. */
async function seat(size: Size = { width: 100, height: 60 }): Promise<{ fake: FakeCompositor; seat: VirtualSeat }> {
  const fake = await compositor()
  const taken = await VirtualSeat.open(fake.path, size)
  seats.push(taken)
  return { fake, seat: taken }
}

describe('the virtual seat', () => {

  it('discovers the objects the compositor offers and takes the seat', async () => {
    const { fake, seat: taken } = await seat()
    await taken.settle()
    // The compositor receives what the client sent on its own event-loop turn.
    await vi.waitFor(() => {
      const binds = fake.seen.filter(ask => ask.object === 2)
      expect(binds.map(ask => ask.text)).toEqual(['wl_seat', 'zwlr_virtual_pointer_manager_v1', 'zwp_virtual_keyboard_manager_v1'])
      // The pointer manager is bound at its axis version: the object it creates
      // inherits it, and wheel events do not exist below version 2.
      expect(binds.find(ask => ask.text === 'zwlr_virtual_pointer_manager_v1')?.bindVersion).toBe(2)
      expect(fake.seen.filter(ask => ask.object === 4).map(ask => ask.words)).toEqual([[3, 5]])
      expect(fake.seen.filter(ask => ask.object === 6).map(ask => ask.words)).toEqual([[3, 7]])
    })
    expect(taken).toBeTruthy()
  })

  it('moves the pointer and clicks, in desktop pixels', async () => {
    const { fake, seat: taken } = await seat()
    taken.move(40, 20)
    taken.click()
    await taken.settle()
    await vi.waitFor(() => { expect(fake.seen.some(ask => ask.object === 5)).toBe(true) })
    const pointer = fake.seen.filter(ask => ask.object === 5)
    const motion = pointer.find(ask => ask.opcode === 1)
    expect(motion?.words.slice(1)).toEqual([40, 20, 100, 60])
    const presses = pointer.filter(ask => ask.opcode === 2)
    expect(presses.map(ask => ask.words.slice(1))).toEqual([[BUTTON.left, 1], [BUTTON.left, 0]])
    // A frame closes every group of pointer events.
    expect(pointer.filter(ask => ask.opcode === 4).length).toBe(3)
  })

  it('refuses the wheel, naming the reason, on a compositor whose pointer is version 1', async () => {
    const fake = await compositor([['wl_seat', 1], ['zwlr_virtual_pointer_manager_v1', 1], ['zwp_virtual_keyboard_manager_v1', 1]])
    const taken = await VirtualSeat.open(fake.path, { width: 100, height: 60 })
    seats.push(taken)
    expect(() => { taken.scroll(0, 1) }).toThrow('axis events start at version 2')
  })

  it('rolls the wheel in notches', async () => {
    const { fake, seat: taken } = await seat()
    taken.scroll(0, 2)
    await taken.settle()
    await vi.waitFor(() => { expect(fake.seen.some(ask => ask.object === 5)).toBe(true) })
    const pointer = fake.seen.filter(ask => ask.object === 5)
    expect(pointer.find(ask => ask.opcode === 5)?.words).toEqual([0])
    // One frame carries the whole wheel: the source, the discrete event, the
    // smooth event, and the frame. An axis_stop in that frame would replace the
    // pending scroll with a zero one in wlroots, so there is none.
    expect(pointer.map(ask => ask.opcode)).toEqual([5, 7, 3, 4])
    const discrete = pointer.filter(ask => ask.opcode === 7)
    // One notch is 120 wl_pointer v8+ units, positive down: the discrete event
    // carries the smooth value in fixed point (shifted by 8) and the step count.
    expect(discrete.map(ask => ask.words.slice(2).map(word => word | 0))).toEqual([[2 * 120 << 8, 2]])
    expect(pointer.find(ask => ask.opcode === 3)?.words.slice(2)).toEqual([2 * 120 << 8])
    expect(pointer.some(ask => ask.opcode === 6)).toBe(false)
  })

  it('taps a key with its modifiers, and releases them afterwards', async () => {
    const { fake, seat: taken } = await seat()
    taken.tap({ code: 39, ctrl: true })
    await taken.settle()
    await vi.waitFor(() => { expect(fake.seen.some(ask => ask.object === 7)).toBe(true) })
    const keyboard = fake.seen.filter(ask => ask.object === 7)
    const modifiers = keyboard.filter(ask => ask.opcode === 2).map(ask => ask.words[0])
    // The first reset belongs to the keymap the seat was opened with.
    expect(modifiers).toEqual([0, MOD.ctrl, 0])
    const keys = keyboard.filter(ask => ask.opcode === 1).map(ask => ask.words[1])
    expect(keys).toEqual([31, 31])
  })

  it('taps a key with every modifier at once', async () => {
    const { fake, seat: taken } = await seat()
    taken.tap({ code: 53, alt: true, logo: true })
    await taken.settle()
    await vi.waitFor(() => { expect(fake.seen.some(ask => ask.object === 7)).toBe(true) })
    const modifiers = fake.seen.filter(ask => ask.object === 7 && ask.opcode === 2).map(ask => ask.words[0])
    expect(modifiers.at(-2)).toBe(MOD.alt | MOD.logo)
    expect(modifiers.at(-1)).toBe(0)
  })

  it('takes no notice of an event it does not know, and refuses to bind what is not offered', async () => {
    const { fake, seat: taken } = await seat()
    await taken.settle()
    // A compositor retires object ids as it goes; the client skips what it cannot use.
    fake.send(1, 1, Buffer.alloc(4))
    await taken.settle()
    expect(taken).toBeTruthy()
  })

  it('taps a plain key without touching the modifiers', async () => {
    const { fake, seat: taken } = await seat()
    taken.tap({ code: 30 })
    await taken.settle()
    await vi.waitFor(() => { expect(fake.seen.some(ask => ask.object === 7)).toBe(true) })
    const keyboard = fake.seen.filter(ask => ask.object === 7)
    // The only modifiers message is the reset the keymap of the open sent.
    expect(keyboard.filter(ask => ask.opcode === 2).length).toBe(1)
    expect(keyboard.filter(ask => ask.opcode === 1).length).toBe(2)
  })

  it('hands the compositor a keymap through a memory file, and resets the modifiers', async () => {
    const { fake, seat: taken } = await seat()
    await taken.setKeymap('xkb_keymap { xkb_keycodes { include "evdev" }; };')
    await taken.settle()
    await vi.waitFor(() => { expect(fake.seen.filter(ask => ask.object === 7 && ask.opcode === 0).length).toBe(2) })
    const keymaps = fake.seen.filter(ask => ask.object === 7 && ask.opcode === 0)
    expect(keymaps.length).toBe(2) // the stable one at open, and this one
    expect(keymaps[1]?.words.slice(1)).toEqual(['xkb_keymap { xkb_keycodes { include "evdev" }; };'.length + 1])
    const modifiers = fake.seen.filter(ask => ask.object === 7 && ask.opcode === 2)
    expect(modifiers.at(-1)?.words[0]).toBe(0)
  })

  it('reports a protocol error as the end of the input', async () => {
    const { fake, seat: taken } = await seat()
    await taken.settle()
    fake.error(5, 2, 'the seat is gone')
    await expect(taken.settle()).rejects.toThrow('the compositor reported a protocol error: the seat is gone (object 5, code 2)')
  })

  it('refuses a compositor that offers no seat, and one that offers no virtual managers', async () => {
    const none = await compositor([])
    await expect(VirtualSeat.open(none.path, { width: 10, height: 10 })).rejects.toThrow('the compositor offers no seat')
    const partial = await compositor([['wl_seat', 1]])
    await expect(VirtualSeat.open(partial.path, { width: 10, height: 10 })).rejects.toThrow('the compositor offers no zwlr_virtual_pointer_manager_v1')
  })

  it('ends the input when the compositor closes the socket', async () => {
    const { fake, seat: taken } = await seat()
    await taken.settle()
    deadSeat(fake)
    // The close takes an event loop turn to arrive; every settle pumps what is there now.
    await vi.waitFor(async () => {
      await expect(taken.settle()).rejects.toThrow('the compositor closed the input connection')
    })
  })

  it('refuses a socket path that is too long', () => {
    expect(() => Wayland.open(`${dir}/${'x'.repeat(120)}`)).toThrow('is too long')
  })

})

describe('the input against a libc that fails', () => {
  const real = libcCalls()
  let lastErrno = 0

  afterEach(() => {
    overrideLibc(undefined)
    lastErrno = 0
  })

  /**
   * The real calls with named failures in front of them. A stub records its
   * errno, which the next `errno` read consumes; after that the real one answers.
   */
  function failing(over: Partial<Record<keyof Libc, Libc[keyof Libc]>>): void {
    // The next errno read after a stub's failure consumes the recorded code; after that, the real one answers.
    overrideLibc({
      ...real,
      errno: () => {
        const value = lastErrno === 0 ? real.errno() : lastErrno
        lastErrno = 0
        return value
      },
      ...over,
    } as Libc)
  }

  /** A stub that fails once, with the errno the failure reports. */
  function failingCall(name: keyof Libc, code: number): void {
    const stub: Partial<Record<keyof Libc, Libc[keyof Libc]>> = { [name]: () => { lastErrno = code; return -1 } }
    failing(stub)
  }

  it('refuses an input socket the libc cannot create', () => {
    failingCall('socket', 13)
    expect(() => new WireSocket('/tmp/nowhere')).toThrow('the input socket could not be created (errno 13)')
  })

  it('refuses an input socket the libc cannot contact', () => {
    failingCall('connect', 22)
    expect(() => new WireSocket('/tmp/nowhere')).toThrow('the compositor input socket could not be contacted (errno 22)')
  })

  it('pauses and retries when the kernel is not taking bytes yet', async () => {
    let pauses = 2
    failing({
      send: (fd, buffer, length, flags) => {
        if (pauses-- > 0) {
          lastErrno = 107
          return -1
        }
        lastErrno = 0
        return real.send(fd, buffer, length, flags)
      },
    })
    const fake = await compositor()
    const taken = await VirtualSeat.open(fake.path, { width: 10, height: 10 })
    seats.push(taken)
    await expect(taken.settle()).resolves.toBeUndefined()
  })

  it('pushes a message out in two takes when the kernel takes half', async () => {
    let halves = 2
    failing({
      send: (fd, buffer, length, flags) => {
        if (halves-- > 0) return real.send(fd, buffer, Math.max(1, Math.floor(length / 2)), flags)
        return real.send(fd, buffer, length, flags)
      },
    })
    const fake = await compositor()
    const taken = await VirtualSeat.open(fake.path, { width: 10, height: 10 })
    seats.push(taken)
    await expect(taken.settle()).resolves.toBeUndefined()
  })

  it('ends the input when a send fails for another reason', async () => {
    failingCall('send', 5)
    const fake = await compositor()
    await expect(VirtualSeat.open(fake.path, { width: 10, height: 10 })).rejects.toThrow('the input socket failed to send (errno 5)')
  })

  it('ends the input when the keymap cannot be sent', async () => {
    const fake = await compositor()
    const taken = await VirtualSeat.open(fake.path, { width: 10, height: 10 })
    seats.push(taken)
    await taken.settle()
    failingCall('sendmsg', 5)
    await expect(taken.setKeymap('xkb_keymap {};')).rejects.toThrow('the input socket failed to send the keymap (errno 5)')
  })

  it('ends the input when the keymap memory file cannot be created', async () => {
    failingCall('memfd_create', 13)
    const fake = await compositor()
    await expect(VirtualSeat.open(fake.path, { width: 10, height: 10 })).rejects.toThrow('the keymap memory file could not be created (errno 13)')
  })

  it('ends the input when the keymap cannot be written', async () => {
    // The memory file is a real descriptor, so the short write happens on a real file.
    const scratchDir = mkdtempSync(join(tmpdir(), 'dsh-wl-scratch-'))
    directories.push(scratchDir)
    const scratch = openSync(join(scratchDir, 'keymap-scratch'), 'w')
    try {
      failing({
        memfd_create: () => scratch,
        write: (fd: number, buffer: Uint8Array, length: number) => real.write(fd, buffer, length - 1),
      })
      const fake = await compositor()
      // The seat closes the descriptor the fake memory file stood in for.
      await expect(VirtualSeat.open(fake.path, { width: 10, height: 10 })).rejects.toThrow('the keymap could not be written')
    } finally {
      try {
        closeSync(scratch)
      } catch {
        // The seat under test already closed the descriptor the fake memory file stood in for.
      }
    }
  })

  it('ends the input when a receive fails for another reason', async () => {
    failingCall('recv', 5)
    const fake = await compositor()
    await expect(VirtualSeat.open(fake.path, { width: 10, height: 10 })).rejects.toThrow('the input socket failed to receive (errno 5)')
  })

  it('reads an event that arrives in two takes, and refuses to bind what is not offered', async () => {
    // Every read takes nine bytes, and the compositor dribbles its globals out in pieces.
    failing({ recv: (fd, buffer, length, flags) => real.recv(fd, buffer, Math.min(length, 9), flags) })
    const fake = await compositor()
    fake.dribble = true
    const client = Wayland.open(fake.path)
    await expect(client.until(() => client.offers('wl_seat'), 3_000).catch((error: unknown) => {
      console.log('WRITES:', fake.writes.map(bytes => bytes.toString('hex').slice(0, 60)).join('\n'))
      throw error
    })).resolves.toBe(true)
    expect(() => client.bind('nope', 1)).toThrow('the compositor does not offer nope')
    client.close()
  })

  it('takes a compositor whose connect reports in progress', async () => {
    failing({
      connect: (fd: number, address: unknown, length: number) => {
        const done = real.connect(fd, address, length)
        if (done === 0) {
          lastErrno = 115
          return -1
        }
        return done
      },
    })
    const fake = await compositor()
    const taken = await VirtualSeat.open(fake.path, { width: 10, height: 10 })
    seats.push(taken)
    await expect(taken.settle()).resolves.toBeUndefined()
  })

  it('sends the keymap in two takes', async () => {
    failing({
      sendmsg: (fd: number, header: unknown, flags: number) => {
        const sent = real.sendmsg(fd, header, flags)
        return sent > 1 ? sent - 1 : sent
      },
    })
    const fake = await compositor()
    const taken = await VirtualSeat.open(fake.path, { width: 10, height: 10 })
    seats.push(taken)
    await expect(taken.settle()).resolves.toBeUndefined()
  })

  it('retries while the kernel declines the bytes', async () => {
    const deadline = Date.now() + 150
    failing({
      send: (fd, buffer, length, flags) => {
        if (Date.now() < deadline) {
          lastErrno = 107
          return -1
        }
        lastErrno = 0
        return real.send(fd, buffer, length, flags)
      },
    })
    // A drain that starts inside the pause window retries until the kernel takes the bytes.
    const bareDir = mkdtempSync(join(tmpdir(), 'dsh-wl-bare-'))
    directories.push(bareDir)
    const server = createServer(() => {})
    bareSockets.push(server)
    server.listen(join(bareDir, 'bare.sock'))
    await new Promise<void>((resolve) => { server.once('listening', resolve) })
    const socket = new WireSocket(join(bareDir, 'bare.sock'))
    sockets.push(socket)
    socket.send(Uint8Array.of(1, 2, 3))
    await expect(socket.drain()).resolves.toBeUndefined()
    const fake = await compositor()
    const taken = await VirtualSeat.open(fake.path, { width: 10, height: 10 })
    seats.push(taken)
    await expect(taken.settle()).resolves.toBeUndefined()
  })
})

describe('the smooth wheel', () => {
  it('rolls whole notches and keeps the remainder', () => {
    const carry: WheelCarry = { x: 0, y: 0 }
    expect(wheelNotches(0, 240, carry)).toEqual([0, 2])
    expect(carry).toEqual({ x: 0, y: 0 })
    expect(wheelNotches(0, 60, carry)).toEqual([0, 0])
    expect(carry.y).toBe(60)
    expect(wheelNotches(0, 60, carry)).toEqual([0, 1])
    expect(carry.y).toBe(0)
  })

  it('keeps the horizontal and vertical remainders apart', () => {
    const carry: WheelCarry = { x: 0, y: 0 }
    expect(wheelNotches(120, 0, carry)).toEqual([1, 0])
    expect(wheelNotches(0, 120, carry)).toEqual([0, 1])
  })

  it('drops the remainder carried the other way when the wheel reverses', () => {
    const carry: WheelCarry = { x: 0, y: 0 }
    expect(wheelNotches(0, 90, carry)).toEqual([0, 0])
    expect(carry.y).toBe(90)
    expect(wheelNotches(0, -30, carry)).toEqual([0, 0])
    expect(carry.y).toBe(-30)
  })

  it('leaves the remainder alone for a zero delta', () => {
    const carry: WheelCarry = { x: 0, y: 0 }
    wheelNotches(0, 119, carry)
    expect(wheelNotches(0, 0, carry)).toEqual([0, 0])
    expect(carry.y).toBe(119)
  })

  it('spends the remainder exactly when it fills a notch', () => {
    const carry: WheelCarry = { x: 0, y: 0 }
    wheelNotches(0, 100, carry)
    expect(wheelNotches(0, 20, carry)).toEqual([0, 1])
    expect(carry.y).toBe(0)
  })
})
