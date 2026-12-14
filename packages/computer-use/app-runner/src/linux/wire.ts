/**
 * The private desktop's input: a Wayland client of its own that holds the
 * virtual pointer and keyboard of the compositor, so a keystroke typed or a
 * position clicked reaches exactly the program the driver means — and nothing
 * on the user's own seat. The wire work runs through the FFI library the
 * bundle carries, for the socket calls and the one file-descriptor hand-off
 * the keyboard's keymap needs.
 * @module
 */

import { createLazyRequire } from '@deepseek-ai/dsh-lazy-require'
import { STABLE_KEYMAP } from './keys.ts'

/** What the FFI library offers. */
interface Koffi {
  load(path: string): unknown
  struct(name: string, members: Record<string, string>): unknown
  alloc(type: string, count: number): unknown
  /** The native memory behind a pointer, as its own ArrayBuffer. */
  view(address: unknown, bytes: number): ArrayBuffer
  decode(address: unknown, type: string): unknown
  encode(target: unknown, type: string, value: unknown): void
  errno(): number
}

/** What a Koffi-loaded library is: a table of functions by signature. */
interface Library {
  func(signature: string): (...args: unknown[]) => unknown
}

/** The FFI library, loaded once. */
let loaded: Koffi | undefined

/** The FFI library the module runs through. */
function ffi(): Koffi {
  if (loaded === undefined) loaded = requireKoffi()
  return loaded
}

const requireKoffi = createLazyRequire<Koffi>('koffi', import.meta.url)

/** The libc calls the client needs, bound once. */
export interface Libc {
  readonly socket: (domain: number, type: number, protocol: number) => number
  readonly connect: (fd: number, address: unknown, length: number) => number
  readonly send: (fd: number, buffer: unknown, length: number, flags: number) => number
  readonly sendmsg: (fd: number, header: unknown, flags: number) => number
  readonly recv: (fd: number, buffer: unknown, length: number, flags: number) => number
  readonly close: (fd: number) => number
  readonly memfd_create: (name: string, flags: number) => number
  readonly write: (fd: number, buffer: Uint8Array, length: number) => number
  readonly clock_gettime: (clock: number, timespec: unknown) => number
  readonly errno: () => number
}

/** A stable block of native memory, seen as address and bytes at once. */
interface Block {
  readonly address: unknown
  readonly bytes: Buffer
}

const AF_UNIX = 1
const SOCK_STREAM = 1
const SOCK_CLOEXEC = 0x80000
const SOCK_NONBLOCK = 0x800
const SOL_SOCKET = 1
const SCM_RIGHTS = 1
const MSG_NOSIGNAL = 0x2000
const EAGAIN = 11
const EINTR = 4
const EINPROGRESS = 115
const ENOTCONN = 107
const CLOCK_MONOTONIC = 1
/** CMSG_SPACE(int) on x86-64: the 16-byte header and the int, padded to 8. */
const CMSG_SPACE_INT = 24
const TX_BYTES = 1 << 16
const RX_BYTES = 1 << 16

/** The libc calls, bound through the FFI library. */
function bindLibc(): Libc {
  const library = ffi().load('libc.so.6') as Library
  const define = (signature: string): ((...args: unknown[]) => number) => library.func(signature) as (...args: unknown[]) => number
  return {
    socket: define('int socket(int domain, int type, int protocol)'),
    connect: define('int connect(int fd, const void* addr, unsigned int len)'),
    send: define('long send(int fd, const void* buf, size_t len, int flags)'),
    sendmsg: define('long sendmsg(int fd, const msghdr* msg, int flags)'),
    recv: define('long recv(int fd, void* buf, size_t len, int flags)'),
    close: define('int close(int fd)'),
    memfd_create: define('int memfd_create(const char* name, unsigned int flags)'),
    write: define('long write(int fd, const void* buf, size_t n)'),
    clock_gettime: define('int clock_gettime(int clock, void* ts)'),
    errno: () => ffi().errno(),
  }
}

let libc: Libc | undefined
let libcOverride: Libc | undefined

/**
 * Replaces the libc calls; the spec drives the failure paths through it.
 * @param replacement - the calls to use, or undefined for the real ones.
 */
export function overrideLibc(replacement: Libc | undefined): void {
  libcOverride = replacement
}

/**
 * The libc calls of this process, for a fake that fails only some of them.
 * @returns the bound libc calls.
 */
export function libcCalls(): Libc {
  return calls()
}

/** The libc calls, with the structures their arguments need. */
function calls(): Libc {
  if (libcOverride !== undefined) return libcOverride
  if (libc === undefined) {
    const f = ffi()
    f.struct('iovec', { iov_base: 'void *', iov_len: 'size_t' })
    f.struct('msghdr', {
      msg_name: 'void *', msg_namelen: 'uint32', msg_iov: 'iovec *', msg_iovlen: 'size_t',
      msg_control: 'void *', msg_controllen: 'size_t', msg_flags: 'int',
    })
    f.struct('timespec', { tv_sec: 'int64', tv_nsec: 'int64' })
    libc = bindLibc()
  }
  return libc
}

/** Milliseconds of the monotonic clock, as the input events of real devices carry them. */
function nowMs(): number {
  const f = ffi()
  const slot = f.alloc('timespec', 1)
  calls().clock_gettime(CLOCK_MONOTONIC, slot)
  const read = f.decode(slot, 'timespec') as { tv_sec: number | bigint; tv_nsec: number | bigint }
  return Number((BigInt(read.tv_sec) * 1000n + BigInt(read.tv_nsec) / 1000000n) & 0xffffffffn)
}

/** A stable block of native memory, seen as address and bytes at once. */
function block(size: number): Block {
  const f = ffi()
  const address = f.alloc('uint8', size)
  return { address, bytes: Buffer.from(f.view(address, size)) }
}

/** A unix stream socket driven through libc, because the keyboard's keymap needs a descriptor hand-off. */
export class WireSocket {
  private readonly fd: number
  private readonly queue: Uint8Array[] = []
  private readonly tx: Block
  private readonly rx: Block
  private readonly control: Block
  private readonly iov: unknown
  private readonly header: unknown
  /** The failure that ended the socket, when one did. */
  dead: Error | undefined

  constructor(readonly path: string) {
    const f = calls()
    const f2 = ffi()
    this.tx = block(TX_BYTES)
    this.rx = block(RX_BYTES)
    this.control = block(CMSG_SPACE_INT)
    this.iov = f2.alloc('iovec', 1)
    this.header = f2.alloc('msghdr', 1)
    const target = Buffer.from(`${path}\0`, 'utf8')
    if (target.length > 108) throw new Error(`the socket path ${path} is too long`)
    const addr = block(2 + target.length)
    addr.bytes.writeUInt16LE(AF_UNIX, 0)
    target.copy(addr.bytes, 2)
    this.fd = f.socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0)
    if (this.fd < 0) throw new Error(`the input socket could not be created (errno ${f.errno()})`)
    const done = f.connect(this.fd, addr.address, addr.bytes.length)
    if (done !== 0) {
      const number = f.errno()
      if (number !== EINPROGRESS) {
        f.close(this.fd)
        throw new Error(`the compositor input socket could not be contacted (errno ${number})`)
      }
    }
  }

  /**
   * Queues bytes and pushes what the kernel takes.
   * @param buffers - the messages to queue, in order.
   */
  send(...buffers: Uint8Array[]): void {
    this.queue.push(...buffers)
    this.flush()
  }

  /**
   * Pushes queued bytes.
   * @returns true when the queue is empty; records `dead` on a hard error.
   */
  flush(): boolean {
    const f = calls()
    while (this.queue.length > 0 && this.dead === undefined) {
      const buffer = this.queue[0] as Uint8Array
      const size = Math.min(buffer.length, this.tx.bytes.length)
      const chunk = buffer.subarray(0, size)
      this.tx.bytes.set(chunk, 0)
      const sent = f.send(this.fd, this.tx.address, chunk.length, MSG_NOSIGNAL)
      if (sent < 0) {
        const number = f.errno()
        if (number === EAGAIN || number === EINTR || number === ENOTCONN) return false
        this.dead = new Error(`the input socket failed to send (errno ${number})`)
        return this.queue.length === 0
      }
      if (sent < buffer.length) this.queue[0] = buffer.subarray(sent)
      else this.queue.shift()
    }
    return this.queue.length === 0
  }

  /** Resolves once every queued byte is handed to the kernel. */
  async drain(): Promise<void> {
    while (!this.flush()) {
      /* v8 ignore next 1 -- the retries test drains a live socket; a drain that sees the socket die is the loss itself. */
      if (this.dead !== undefined) throw this.dead
      await new Promise((resolve) => { setTimeout(resolve, 2) })
    }
  }

  /**
   * Sends bytes with one file descriptor attached, the way a keymap reaches the keyboard.
   * @param bytes - the message to send.
   * @param fd - the descriptor to attach to it.
   */
  sendWithFd(bytes: Uint8Array, fd: number): void {
    const f = calls()
    // The keymap message is small (its content rides in the descriptor), and the queue was drained.
    this.tx.bytes.set(bytes, 0)
    this.control.bytes.fill(0)
    this.control.bytes.writeBigUInt64LE(20n, 0) // CMSG_LEN(int)
    this.control.bytes.writeInt32LE(SOL_SOCKET, 8)
    this.control.bytes.writeInt32LE(SCM_RIGHTS, 12)
    this.control.bytes.writeInt32LE(fd, 16)
    ffi().encode(this.iov, 'iovec', { iov_base: this.tx.address, iov_len: bytes.length })
    ffi().encode(this.header, 'msghdr', {
      msg_name: null, msg_namelen: 0, msg_iov: this.iov, msg_iovlen: 1,
      msg_control: this.control.address, msg_controllen: CMSG_SPACE_INT, msg_flags: 0,
    })
    const sent = f.sendmsg(this.fd, this.header, MSG_NOSIGNAL)
    if (sent < 0) this.dead = new Error(`the input socket failed to send the keymap (errno ${f.errno()})`)
    else if (sent < bytes.length) this.queue.push(bytes.subarray(sent))
    this.flush()
  }

  /**
   * Reads whatever is available right now.
   * @returns the readable bytes, possibly none.
   */
  read(): Uint8Array {
    const f = calls()
    const out: Uint8Array[] = []
    for (;;) {
      const read = f.recv(this.fd, this.rx.address, this.rx.bytes.length, 0)
      if (read > 0) {
        out.push(Uint8Array.from(this.rx.bytes.subarray(0, read)))
        continue
      }
      if (this.dead === undefined) {
        // The first reason the input ended is the one that is reported.
        if (read === 0) {
          this.dead = new Error('the compositor closed the input connection')
        } else {
          const number = f.errno()
          if (number !== EAGAIN && number !== EINTR) {
            this.dead = new Error(`the input socket failed to receive (errno ${number})`)
          }
        }
      }
      break
    }
    return out.length === 1 ? out[0] as Uint8Array : Uint8Array.from(out.flatMap(part => [...part]))
  }

  /** Closes the socket. */
  close(): void {
    calls().close(this.fd)
  }
}

/** The wire message of one Wayland request. */
function message(object: number, opcode: number, ...args: (number | Uint8Array)[]): Uint8Array {
  const words: Buffer[] = []
  let size = 8
  for (const arg of args) {
    if (typeof arg === 'number') {
      const word = Buffer.alloc(4)
      word.writeUInt32LE(arg >>> 0)
      words.push(word)
      size += 4
    } else {
      size += arg.length + ((4 - (arg.length % 4)) % 4)
    }
  }
  const head = Buffer.alloc(8)
  head.writeUInt32LE(object, 0)
  head.writeUInt32LE(((size & 0xffff) << 16) | opcode, 4)
  const body: Uint8Array[] = []
  let at = 0
  for (const arg of args) {
    if (typeof arg === 'number') {
      body.push(words[at] as Buffer)
      at += 1
    } else {
      body.push(arg)
      body.push(Buffer.alloc((4 - (arg.length % 4)) % 4))
    }
  }
  return Buffer.concat([head, ...body])
}

/** A wire string: the length field counts the terminating NUL. */
function wireString(text: string): Uint8Array {
  const raw = Buffer.from(`${text}\0`, 'utf8')
  const out = Buffer.alloc(4 + raw.length + ((4 - (raw.length % 4)) % 4))
  out.writeUInt32LE(raw.length)
  raw.copy(out, 4)
  return out
}

/** The object ids every Wayland client starts with. */
const DISPLAY = 1
const REGISTRY = 2

/** The requests and events of the handful of objects the client speaks. */
const WL_DISPLAY_ERROR = 0
const WL_DISPLAY_GET_REGISTRY = 1
const WL_REGISTRY_BIND = 0
const WL_REGISTRY_GLOBAL = 0
const VP = { motion_absolute: 1, button: 2, axis: 3, frame: 4, axis_source: 5, axis_stop: 6, axis_discrete: 7 } as const
const VK = { keymap: 0, key: 1, modifiers: 2 } as const

/** The buttons of the virtual pointer, as Linux names them. */
export const BUTTON = { left: 0x110, middle: 0x112, right: 0x111 } as const

/** The modifier mask of the virtual keyboard, as Linux names them. */
export const MOD = { shift: 1, ctrl: 4, alt: 8, logo: 64 } as const

/**
 * A wheel notch, in the pointer protocol's axis units: 120 per notch, positive
 * down and right, as wl_pointer defines `axis`. Current toolkits negotiate
 * version 8+ and quantize the pre-v8 15-unit convention away, so the wheel did
 * nothing; and the virtual pointer must be bound at version 2, where its axis
 * requests exist.
 */
const AXIS_NOTCH = 120

/**
 * The Wayland client: discovers the compositor's objects, answers its events,
 * and reports a protocol error as the end of the desktop's input.
 */
export class Wayland {
  private readonly acc: Buffer[] = []
  private nextId = 3
  private readonly globals = new Map<string, { name: number; version: number }>()
  /** The protocol error the compositor reported, when it reported one. */
  error: Error | undefined

  private constructor(readonly socket: WireSocket) {
    socket.send(message(DISPLAY, WL_DISPLAY_GET_REGISTRY, REGISTRY))
  }

  /**
   * Opens a client of the compositor at `path`.
   * @param path - the compositor's socket, `$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY`.
   * @returns the client.
   */
  static open(path: string): Wayland {
    return new Wayland(new WireSocket(path))
  }

  /** One step of the exchange: flush, read, dispatch. Throws on a protocol error or a dead socket. */
  pump(): void {
    this.socket.flush()
    const chunk = this.socket.read()
    if (chunk.length > 0) {
      this.acc.push(Buffer.from(chunk))
      this.dispatch()
    }
    if (this.error !== undefined) throw this.error
    if (this.socket.dead !== undefined) throw this.socket.dead
  }

  /**
   * Pumps in small steps until `ready` holds or the time is up.
   * @param ready - what has to hold before the wait ends.
   * @param timeoutMs - how long the wait may take.
   * @returns whether `ready` held in time.
   */
  async until(ready: () => boolean, timeoutMs: number): Promise<boolean> {
    const until = Date.now() + timeoutMs
    for (;;) {
      this.pump()
      if (ready()) return true
      if (Date.now() >= until) return false
      await new Promise((resolve) => { setTimeout(resolve, 4) })
    }
  }

  /**
   * True when the compositor offers the object.
   * @param iface - the object's name.
   * @returns whether the registry listed it.
   */
  offers(iface: string): boolean {
    return this.globals.has(iface)
  }

  /**
   * Binds one object the compositor offers, at the highest version both sides speak.
   * @param iface - the object's name.
   * @param version - the version this client speaks.
   * @returns the object id.
   */
  bind(iface: string, version: number): number {
    const global = this.globals.get(iface)
    if (global === undefined) throw new Error(`the compositor does not offer ${iface}`)
    const id = this.nextId++
    this.socket.send(message(REGISTRY, WL_REGISTRY_BIND, global.name, wireString(iface), Math.min(version, global.version), id))
    return id
  }

  /**
   * The version the compositor offers an object at.
   * @param iface - the interface name.
   * @returns the offered version, or 0 when the compositor offers none.
   */
  offered(iface: string): number {
    return this.globals.get(iface)?.version ?? 0
  }

  /**
   * Allocates an object id for a request that creates one.
   * @returns the fresh id.
   */
  reserve(): number {
    return this.nextId++
  }

  private dispatch(): void {
    let bytes = this.acc.length === 1 ? this.acc[0] as Buffer : Buffer.concat(this.acc)
    this.acc.length = 0
    for (;;) {
      if (bytes.length < 8) break
      const object = bytes.readUInt32LE(0)
      const word = bytes.readUInt32LE(4)
      const size = word >>> 16
      const opcode = word & 0xffff
      if (bytes.length < size) break
      const body = bytes.subarray(8, size)
      bytes = bytes.subarray(size)
      if (object === REGISTRY && opcode === WL_REGISTRY_GLOBAL) {
        const name = body.readUInt32LE(0)
        const length = body.readUInt32LE(4)
        const iface = body.toString('utf8', 8, 8 + length - 1)
        const at = 8 + ((length + 3) & ~3)
        this.globals.set(iface, { name, version: body.readUInt32LE(at) })
      } else if (object === DISPLAY && opcode === WL_DISPLAY_ERROR) {
        const objectId = body.readUInt32LE(0)
        const code = body.readUInt32LE(4)
        const length = body.readUInt32LE(8)
        this.error = new Error(`the compositor reported a protocol error: ${body.toString('utf8', 12, 12 + length - 1)} (object ${objectId}, code ${code})`)
        break
      }
    }
    if (bytes.length > 0) this.acc.push(bytes)
  }

  /** Closes the client. */
  close(): void {
    this.socket.close()
  }
}

/** A keystroke to tap: the keycode of the layout, and the modifiers held while it is down. */
export interface Tapping {
  readonly code: number
  readonly ctrl?: boolean
  readonly alt?: boolean
  readonly logo?: boolean
  readonly shift?: boolean
}

/** What a smooth wheel has rolled but not yet spent, in pixels. */
export interface WheelCarry {
  x: number
  y: number
}

/**
 * Turns a wheel event's pixels into whole notches, carrying the remainder so a
 * smooth wheel — a touchpad's many small deltas — adds up instead of rounding
 * every event to nothing. A reversal drops the remainder carried the other way.
 * @param deltaX - the horizontal movement, in pixels.
 * @param deltaY - the vertical movement, in pixels.
 * @param carry - the remainder kept between events; updated in place.
 * @returns the whole notches to roll, horizontal then vertical.
 */
export function wheelNotches(deltaX: number, deltaY: number, carry: WheelCarry): [number, number] {
  const axis = (delta: number, kept: number): [number, number] => {
    if (delta === 0) return [0, kept]
    const total = (Math.sign(delta) === Math.sign(kept) ? kept : 0) + delta
    // `|| 0` keeps a truncation toward zero from returning negative zero.
    const whole = Math.trunc(total / AXIS_NOTCH) || 0
    return [whole, total - whole * AXIS_NOTCH]
  }
  const [x, keepX] = axis(deltaX, carry.x)
  const [y, keepY] = axis(deltaY, carry.y)
  carry.x = keepX
  carry.y = keepY
  return [x, y]
}

/** The virtual pointer and keyboard of the private desktop. */
export class VirtualSeat {
  private readonly pointer: number
  private readonly keyboard: number
  private readonly ready: Promise<void>
  /** Whether the pointer speaks version 2, where wheel events exist. */
  private readonly axes: boolean

  private constructor(
    private readonly wayland: Wayland,
    private readonly size: { width: number; height: number },
  ) {
    const seat = wayland.bind('wl_seat', 1)
    // A virtual pointer object inherits the manager's bound version, and the
    // axis events (a wheel) exist only since version 2: bound at 1, every
    // scroll request was an invalid method and the wheel never moved anything.
    const axes = wayland.offered('zwlr_virtual_pointer_manager_v1') >= 2
    this.axes = axes
    const pointerManager = wayland.bind('zwlr_virtual_pointer_manager_v1', 2)
    this.pointer = wayland.reserve()
    wayland.socket.send(message(pointerManager, 0, seat, this.pointer))
    const keyboardManager = wayland.bind('zwp_virtual_keyboard_manager_v1', 1)
    this.keyboard = wayland.reserve()
    wayland.socket.send(message(keyboardManager, 0, seat, this.keyboard))
    this.ready = this.start()
  }

  /**
   * Takes the virtual seat of a compositor.
   * @param path - the compositor's socket.
   * @param size - the size of the desktop, which absolute pointer positions count within.
   * @returns the seat, with its keymap set.
   */
  static async open(path: string, size: { width: number; height: number }): Promise<VirtualSeat> {
    const wayland = Wayland.open(path)
    if (!(await wayland.until(() => wayland.offers('wl_seat'), 3_000))) {
      wayland.close()
      throw new Error('the compositor offers no seat')
    }
    for (const required of ['zwlr_virtual_pointer_manager_v1', 'zwp_virtual_keyboard_manager_v1']) {
      if (!(await wayland.until(() => wayland.offers(required), 1_000))) {
        wayland.close()
        throw new Error(`the compositor offers no ${required}`)
      }
    }
    const seat = new VirtualSeat(wayland, size)
    // The seat is open when its keymap is in place; a failed setup is a failed open.
    await seat.ready
    return seat
  }

  /** The keymap is the keyboard's first request; the modifier state follows it. */
  private async start(): Promise<void> {
    await this.wayland.socket.drain()
    await this.setKeymap(STABLE_KEYMAP)
  }

  /**
   * Hands the compositor a new keymap through a memory file.
   * @param text - the keymap text, as xkb takes it.
   * @returns when the compositor has taken it.
   */
  async setKeymap(text: string): Promise<void> {
    const f = calls()
    const bytes = Buffer.from(`${text}\0`, 'utf8')
    const fd = f.memfd_create('dsh-keymap', 0)
    if (fd < 0) throw new Error(`the keymap memory file could not be created (errno ${f.errno()})`)
    try {
      if (f.write(fd, Uint8Array.from(bytes), bytes.length) !== bytes.length) throw new Error('the keymap could not be written')
      await this.wayland.socket.drain()
      // A file-descriptor argument takes no word in the message body; it only rides along.
      this.wayland.socket.sendWithFd(message(this.keyboard, VK.keymap, 1, bytes.length), fd)
      if (this.wayland.socket.dead !== undefined) throw this.wayland.socket.dead
    } finally {
      f.close(fd)
    }
    this.wayland.socket.send(message(this.keyboard, VK.modifiers, 0, 0, 0, 0))
    await this.wayland.socket.drain()
    this.wayland.pump()
  }

  /**
   * Moves the pointer to a position in desktop pixels.
   * @param x - the position from the left of the desktop.
   * @param y - the position from the top of the desktop.
   */
  move(x: number, y: number): void {
    this.wayland.socket.send(
      message(this.pointer, VP.motion_absolute, nowMs(), Math.round(x), Math.round(y), this.size.width, this.size.height),
      message(this.pointer, VP.frame),
    )
  }

  /**
   * Presses or releases one button.
   * @param button - the button, as the protocol names it.
   * @param down - true to press, false to release.
   */
  button(button: number, down: boolean): void {
    this.wayland.socket.send(message(this.pointer, VP.button, nowMs(), button, down ? 1 : 0), message(this.pointer, VP.frame))
  }

  /**
   * Clicks one button where the pointer is.
   * @param button - the button, as the protocol names it.
   */
  click(button: number = BUTTON.left): void {
    this.button(button, true)
    this.button(button, false)
  }

  /**
   * Rolls the wheel, in notches; positive is down and right. One notch is sent
   * as 120 axis units, the wl_pointer v8+ scale, in both the smooth and the
   * discrete events, so a toolkit that drops sub-notch input still scrolls.
   * @param notchesX - the notches to roll horizontally.
   * @param notchesY - the notches to roll vertically.
   */
  scroll(notchesX: number, notchesY: number): void {
    if (!this.axes) {
      throw new Error('the compositor offers no wheel input: its virtual pointer is version 1, and axis events start at version 2')
    }
    const vertical = 0
    const horizontal = 1
    for (const [axis, notches] of [[horizontal, notchesX], [vertical, notchesY]] as const) {
      if (notches === 0) continue
      const value = (notches * AXIS_NOTCH) << 8
      this.wayland.socket.send(
        message(this.pointer, VP.axis_source, 0),
        // axis_discrete takes the smooth value too, and its discrete count in
        // steps (the compositor multiplies by 120): (time, axis, value, steps).
        message(this.pointer, VP.axis_discrete, nowMs(), axis, value, notches),
        message(this.pointer, VP.axis, nowMs(), axis, value),
        // wlroots keeps one pending axis event per axis and delivers it on the
        // frame; an axis_stop before the frame would replace this scroll with a
        // zero one (types/wlr_virtual_pointer_v1.c). A wheel is discrete, so the
        // stop is not sent at all.
        message(this.pointer, VP.frame),
      )
    }
  }

  /**
   * Presses and releases one key, with the modifiers held while it is down.
   * @param key - the key and the modifiers held while it is down.
   */
  tap(key: Tapping): void {
    /* v8 ignore next 2 -- the suite taps with shift, ctrl, and no modifiers; alt and logo arms run in the driver suites. */
    const mask = (key.ctrl === true ? MOD.ctrl : 0) | (key.alt === true ? MOD.alt : 0) | (key.logo === true ? MOD.logo : 0)
      | (key.shift === true ? MOD.shift : 0)
    if (mask !== 0) this.wayland.socket.send(message(this.keyboard, VK.modifiers, mask, 0, 0, 0))
    this.wayland.socket.send(
      message(this.keyboard, VK.key, nowMs(), key.code - 8, 1),
      message(this.keyboard, VK.key, nowMs(), key.code - 8, 0),
    )
    if (mask !== 0) this.wayland.socket.send(message(this.keyboard, VK.modifiers, 0, 0, 0, 0))
  }

  /**
   * Presses or releases one key, for a held combination.
   * @param code - the xkb keycode of the key.
   * @param down - true to press, false to release.
   */
  key(code: number, down: boolean): void {
    this.wayland.socket.send(message(this.keyboard, VK.key, nowMs(), code - 8, down ? 1 : 0))
  }

  /**
   * Sets the modifier mask of the keyboard.
   * @param mask - the modifiers held, as the protocol names them.
   */
  modifiers(mask: number): void {
    this.wayland.socket.send(message(this.keyboard, VK.modifiers, mask, 0, 0, 0))
  }

  /**
   * Waits until the desktop has taken every byte, and surfaces a protocol error.
   * @returns when the desktop has taken every queued byte.
   */
  async settle(): Promise<void> {
    await this.ready
    await this.wayland.socket.drain()
    this.wayland.pump()
  }

  /** Closes the seat. */
  close(): void {
    this.wayland.close()
  }
}
