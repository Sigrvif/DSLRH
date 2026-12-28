/**
 * The sway IPC client: the window tree by process, and the commands that keep
 * every program on a workspace of its own — switch, focus, float, resize, and
 * close. The private desktop's one compositor is addressed through it.
 * @module
 */

import { createConnection, type Socket } from 'node:net'

/** The magic every i3/sway IPC message begins with. */
const MAGIC = 'i3-ipc'

/** The sway IPC message types the driver uses. */
const TYPE = { runCommand: 0, getTree: 4 } as const

/** A window of the private desktop, in workspace pixels. */
export interface SwayWindow {
  /** The compositor's id of the window; stable while it lives. */
  readonly id: number
  /** The process behind the window. */
  readonly pid: number
  /** The program's name as the toolkit reports it; a window without one is unnamed. */
  readonly appId: string
  /** The window title. */
  readonly name: string
  /** The window's content, counted from the workspace's top-left corner. */
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  /** The name of the workspace the window is on. */
  readonly workspace: string
  /** True for a window that is not tiled. */
  readonly floating: boolean
}

/** What one command answered. */
interface CommandResult {
  readonly success?: boolean
  readonly error?: boolean
  readonly message?: string
}

/** A node of the tree as sway reports it. */
interface TreeNode {
  readonly id?: number
  readonly type?: string
  readonly name?: string
  readonly app_id?: string | null
  readonly pid?: number
  readonly focused?: boolean
  readonly rect?: { readonly x?: number; readonly y?: number; readonly width?: number; readonly height?: number }
  readonly window_rect?: { readonly x?: number; readonly y?: number; readonly width?: number; readonly height?: number }
  readonly window_properties?: { readonly class?: string }
  readonly nodes?: readonly TreeNode[]
  readonly floating_nodes?: readonly TreeNode[]
}

/** How long a command or a tree read may take (ms). */
const CALL_TIMEOUT_MS = 5_000

/** How often the tree is polled while a window is waited for (ms). */
const POLL_MS = 60

const malformed = (what: string): Error => new Error(`the compositor answered ${what}`)

/** Decodes a JSON reply, refusing what is not JSON. */
function json(payload: string, what: string): unknown {
  let parsed: unknown
  try {
    parsed = JSON.parse(payload)
  } catch {
    throw malformed(what)
  }
  return parsed
}

/**
 * The connection to the private desktop's compositor. Calls are one at a
 * time; the driver serializes what it asks of the window tree.
 */
export class Sway {
  private readonly pending = new Map<number, { resolve: (payload: string) => void; reject: (error: Error) => void }>()
  private buffer = Buffer.alloc(0)
  /** The requests keep their order: the protocol has no request id, so one is in flight at a time. */
  private queue: Promise<unknown> = Promise.resolve()
  private failure: Error | undefined

  private constructor(
    private readonly socket: Socket,
    private readonly timeoutMs: number,
  ) {}

  /**
   * Joins the compositor's IPC socket.
   * @param path - the socket's path, as `SWAYSOCK` names it.
   * @param timeoutMs - how long one request may take; tests shorten this.
   * @returns the connection.
   */
  static connect(path: string, timeoutMs = CALL_TIMEOUT_MS): Promise<Sway> {
    return new Promise((resolve, reject) => {
      const socket = createConnection(path)
      const fail = (error: Error): void => {
        socket.destroy()
        reject(error)
      }
      socket.once('error', fail)
      socket.once('connect', () => {
        socket.off('error', fail)
        const sway = new Sway(socket, timeoutMs)
        socket.on('data', (chunk) => { sway.receive(chunk) })
        socket.on('error', (error: Error) => { sway.abort(error) })
        socket.on('close', () => { sway.abort(new Error('the compositor closed the connection')) })
        socket.unref()
        resolve(sway)
      })
    })
  }

  private receive(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk])
    for (;;) {
      if (this.buffer.length < 14) return
      if (!this.buffer.subarray(0, 6).toString('ascii').startsWith(MAGIC)) {
        this.abort(malformed('something that is not an IPC message'))
        this.socket.destroy()
        return
      }
      const length = this.buffer.readUInt32LE(6)
      const total = 14 + length
      if (this.buffer.length < total) return
      const type = this.buffer.readUInt32LE(10)
      const payload = this.buffer.toString('utf8', 14, total)
      this.buffer = this.buffer.subarray(total)
      const waiter = this.pending.get(type)
      if (waiter !== undefined) {
        this.pending.delete(type)
        waiter.resolve(payload)
      }
    }
  }

  private abort(error: Error): void {
    this.failure ??= error
    for (const waiter of this.pending.values()) waiter.reject(this.failure)
    this.pending.clear()
  }

  /** Sends one request and waits for the reply with the same type; requests keep their order. */
  private ask(type: number, payload = ''): Promise<string> {
    const next = this.queue.then(() => this.exchange(type, payload))
    this.queue = next.then(() => undefined, () => undefined)
    return next
  }

  /** One request in flight. */
  private exchange(type: number, payload: string): Promise<string> {
    if (this.failure !== undefined) return Promise.reject(this.failure)
    const head = Buffer.alloc(14)
    head.write(MAGIC, 0, 'ascii')
    head.writeUInt32LE(Buffer.byteLength(payload), 6)
    head.writeUInt32LE(type, 10)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(type)
        reject(new Error('the compositor did not answer in time'))
      }, this.timeoutMs)
      this.pending.set(type, {
        resolve: (answered) => { clearTimeout(timer); resolve(answered) },
        reject: (error) => { clearTimeout(timer); reject(error) },
      })
      this.socket.write(Buffer.concat([head, Buffer.from(payload, 'utf8')]))
    })
  }

  /**
   * Runs one or more commands, written as sway takes them.
   * @param command - the command line, as `swaymsg` takes it.
   */
  async run(command: string): Promise<void> {
    const results = json(await this.ask(TYPE.runCommand, command), 'something that is not a command result')
    if (!Array.isArray(results)) throw malformed('something that is not a command result')
    const failed = (results as CommandResult[]).filter(result => result.success !== true)
    if (failed.length > 0) {
      throw new Error(failed.map(result => result.message ?? 'the command was refused').join('; '))
    }
    if (results.length === 0) throw new Error('the command was refused')
  }

  /**
   * The window tree.
   * @returns the root node as sway reports it.
   */
  async tree(): Promise<TreeNode> {
    const root = json(await this.ask(TYPE.getTree), 'something that is not a tree')
    if (typeof root !== 'object' || root === null) throw malformed('something that is not a tree')
    return root
  }

  /**
   * The windows that belong to processes, with the workspace each is on.
   * @returns the windows, tiled and floating, in tree order.
   */
  async windows(): Promise<SwayWindow[]> {
    const found: SwayWindow[] = []
    const visit = (node: TreeNode, workspace: string): void => {
      const type = node.type ?? ''
      if ((type === 'workspace' || type === 'output' || type === 'root') && typeof node.name === 'string') {
        for (const child of [...node.nodes ?? [], ...node.floating_nodes ?? []]) visit(child, type === 'workspace' ? node.name : workspace)
        return
      }
      if ((type === 'con' || type === 'floating_con') && typeof node.pid === 'number' && node.pid > 0) {
        const frame = node.rect ?? {}
        const content = node.window_rect ?? {}
        // A window whose content is not reported is taken at its frame size.
        const width = content.width !== undefined && content.width > 0 ? content.width : frame.width ?? 0
        const height = content.height !== undefined && content.height > 0 ? content.height : frame.height ?? 0
        found.push({
          id: node.id ?? 0,
          pid: node.pid,
          appId: node.app_id ?? node.window_properties?.class ?? '',
          name: node.name ?? '',
          x: (frame.x ?? 0) + (content.x ?? 0),
          y: (frame.y ?? 0) + (content.y ?? 0),
          width,
          height,
          workspace,
          floating: type === 'floating_con',
        })
      }
      for (const child of [...node.nodes ?? [], ...node.floating_nodes ?? []]) visit(child, workspace)
    }
    visit(await this.tree(), '')
    return found
  }

  /**
   * Polls the tree until a process has a window.
   * @param pid - the process to wait for.
   * @param timeoutMs - how long the program gets to show a window.
   * @returns the window; undefined when none appeared in time.
   */
  async window(pid: number, timeoutMs: number): Promise<SwayWindow | undefined> {
    return await this.waitWindow(candidate => candidate.pid === pid, timeoutMs)
  }

  /**
   * Polls the tree until a workspace has a window, whoever process behind it started.
   * @param workspace - the workspace to wait on.
   * @param timeoutMs - how long the program gets to show a window.
   * @returns the window; undefined when none appeared in time.
   */
  async windowIn(workspace: string, timeoutMs: number): Promise<SwayWindow | undefined> {
    return await this.waitWindow(candidate => candidate.workspace === workspace, timeoutMs)
  }

  /** Polls the tree until one window matches. */
  private async waitWindow(match: (candidate: SwayWindow) => boolean, timeoutMs: number): Promise<SwayWindow | undefined> {
    const until = Date.now() + timeoutMs
    for (;;) {
      const window = (await this.windows()).find(match)
      if (window !== undefined) return window
      if (Date.now() >= until) return undefined
      await new Promise((resolve) => { setTimeout(resolve, POLL_MS) })
    }
  }

  /** Closes the connection; what still waits is told so. */
  dispose(): void {
    this.abort(new Error('the compositor connection is closed'))
    this.socket.destroy()
  }
}

/**
 * The workspace every program of the private desktop gets for itself.
 * @param target - the tag that names the workspace inside the prefix.
 * @returns the workspace's name.
 */
export function workspaceName(target: string): string {
  return `dsh:${target}`
}
