/**
 * The sway IPC client against a scripted compositor: the tree walk with its
 * windows, the commands and their refusals, the wait for a window, and
 * replies that arrive broken or never.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Sway, workspaceName } from '../../src/linux/sway.ts'

let counter = 0

/** A scripted compositor: replies of the same type, in one piece or in parts. */
class FakeSway {
  readonly path = join(tmpdir(), `dsh-sway-${process.pid}-${counter++}.sock`)
  readonly commands: string[] = []
  /** What the next `get_tree` answers. */
  tree: unknown = { type: 'root', nodes: [] }
  /** What the next `get_tree` answers verbatim, instead of `tree`. */
  treeBody: string | undefined
  /** What the next `run_command` answers verbatim, instead of success or `refuse`. */
  commandBody: string | undefined
  /** What the next `run_command` answers instead of success. */
  refuse: string | undefined
  /** Replies in pieces of this size. */
  chunk = 1 << 20
  /** Answers nothing. */
  silent = false
  /** Answers every request with a reply of this wrong type. */
  typeOverride: number | undefined
  private readonly server: Server
  private socket: Socket | undefined
  private received = Buffer.alloc(0)

  constructor() {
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
    this.received = Buffer.concat([this.received, chunk])
    for (;;) {
      if (this.received.length < 14) return
      const length = this.received.readUInt32LE(6)
      const total = 14 + length
      if (this.received.length < total) return
      const type = this.received.readUInt32LE(10)
      const payload = this.received.toString('utf8', 14, total)
      this.received = this.received.subarray(total)
      this.answer(type, payload)
    }
  }

  private answer(type: number, payload: string): void {
    if (this.silent) return
    if (this.typeOverride !== undefined) {
      this.send(this.typeOverride, '{}')
      return
    }
    if (type === 0) {
      this.commands.push(payload)
      const body = this.commandBody
        ?? (this.refuse === undefined ? '[{"success": true}]' : JSON.stringify([{ success: false, error: false, message: this.refuse }]))
      this.send(type, body)
      return
    }
    if (type === 4) this.send(type, this.treeBody ?? JSON.stringify(this.tree))
  }

  /** Sends a reply, in pieces of `chunk` bytes. */
  send(type: number, body: string): void {
    const head = Buffer.alloc(14)
    head.write('i3-ipc', 0, 'ascii')
    head.writeUInt32LE(Buffer.byteLength(body), 6)
    head.writeUInt32LE(type, 10)
    const message = Buffer.concat([head, Buffer.from(body, 'utf8')])
    // A reply that is written in parts exercises what the connection buffers between them.
    for (let at = 0; at < message.length; at += this.chunk) {
      const part = message.subarray(at, at + this.chunk)
      if (at === 0) this.socket?.write(part)
      else setTimeout(() => { this.socket?.write(part) }, 3)
    }
  }

  /** Sends raw bytes. */
  raw(bytes: Buffer): void {
    this.socket?.write(bytes)
  }

  hangUp(): void {
    this.socket?.destroy()
  }

  stop(): void {
    this.socket?.destroy()
    this.server.close()
  }
}

describe('the compositor connection', () => {
  const fakes: FakeSway[] = []
  const connections: Sway[] = []
  const directories: string[] = []
  let dir: string

  afterEach(() => {
    for (const connection of connections.splice(0)) connection.dispose()
    for (const fake of fakes.splice(0)) fake.stop()
    for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true })
  })

  async function fake(): Promise<FakeSway> {
    dir = mkdtempSync(join(tmpdir(), 'dsh-sway-'))
    directories.push(dir)
    const scripted = new FakeSway()
    fakes.push(scripted)
    await scripted.listening()
    return scripted
  }

  async function joined(): Promise<{ scripted: FakeSway; sway: Sway }> {
    const scripted = await fake()
    const sway = await Sway.connect(scripted.path)
    connections.push(sway)
    return { scripted, sway }
  }

  it('names the workspace of a target', () => {
    expect(workspaceName('et-1')).toBe('dsh:et-1')
  })

  it('reads the windows of the tree, tiled and floating, with their workspace and content box', async () => {
    const { scripted, sway } = await joined()
    scripted.tree = {
      type: 'root',
      name: 'the root',
      nodes: [{
        type: 'output',
        name: 'HEADLESS-1',
        nodes: [{
          type: 'workspace',
          name: 'dsh:one',
          nodes: [{
            type: 'con',
            id: 21,
            app_id: 'spike-gtk',
            pid: 4242,
            name: 'Spike GTK',
            focused: true,
            rect: { x: 0, y: 25, width: 1280, height: 775 },
            window_rect: { x: 2, y: 0, width: 1276, height: 773 },
          }],
          floating_nodes: [{
            type: 'floating_con',
            id: 22,
            pid: 4243,
            name: 'Dialog',
            rect: { x: 428, y: 270, width: 424, height: 262 },
            window_rect: { x: 2, y: 0, width: 420, height: 260 },
          }],
        }],
      }],
      floating_nodes: [],
    }
    await expect(sway.windows()).resolves.toEqual([
      { id: 21, pid: 4242, appId: 'spike-gtk', name: 'Spike GTK', x: 2, y: 25, width: 1276, height: 773, workspace: 'dsh:one', floating: false },
      { id: 22, pid: 4243, appId: '', name: 'Dialog', x: 430, y: 270, width: 420, height: 260, workspace: 'dsh:one', floating: true },
    ])
  })

  it('reads an X11 window through its window class, and skips windows without a process', async () => {
    const { scripted, sway } = await joined()
    scripted.tree = {
      type: 'root',
      nodes: [{
        type: 'workspace',
        name: 'dsh:one',
        nodes: [
          { type: 'con', id: 5, pid: 7, window_properties: { class: 'SpikeGtk' }, name: 'spike', rect: { x: 0, y: 0, width: 100, height: 50 }, window_rect: { x: 0, y: 0, width: 100, height: 50 } },
          { type: 'con', id: 6, name: 'no process here', rect: { x: 0, y: 0, width: 9, height: 9 } },
          { type: 'con', id: 7, pid: 9, app_id: null, name: '', rect: { x: 1, y: 1, width: 3, height: 4 }, window_rect: { x: 0, y: 0, width: 0, height: 0 } },
        ],
      }],
    }
    await expect(sway.windows()).resolves.toEqual([
      { id: 5, pid: 7, appId: 'SpikeGtk', name: 'spike', x: 0, y: 0, width: 100, height: 50, workspace: 'dsh:one', floating: false },
      { id: 7, pid: 9, appId: '', name: '', x: 1, y: 1, width: 3, height: 4, workspace: 'dsh:one', floating: false },
    ])
  })

  it('runs commands, and reports a refusal', async () => {
    const { scripted, sway } = await joined()
    await expect(sway.run('workspace dsh:one')).resolves.toBeUndefined()
    await expect(sway.run('[con_id=21] floating enable')).resolves.toBeUndefined()
    expect(scripted.commands).toEqual(['workspace dsh:one', '[con_id=21] floating enable'])
    scripted.refuse = 'No matching node.'
    await expect(sway.run('[con_id=99] kill')).rejects.toThrow('No matching node.')
    scripted.refuse = 'one\nsecond'
    await expect(sway.run('two commands at once')).rejects.toThrow('one\nsecond')
    scripted.refuse = undefined
    scripted.commandBody = '[{"success": false, "message": "first"}, {"success": false, "message": "second"}]'
    await expect(sway.run('two commands at once')).rejects.toThrow('first; second')
  })

  it('keeps commands and tree reads in order', async () => {
    const { scripted, sway } = await joined()
    scripted.tree = { type: 'root' }
    await Promise.all([sway.run('workspace dsh:one'), sway.windows()])
    expect(scripted.commands).toEqual(['workspace dsh:one'])
  })

  it('waits for the window of a process, and gives up in time', async () => {
    const { scripted, sway } = await joined()
    scripted.tree = { type: 'root', nodes: [] }
    const late = sway.window(4242, 250)
    setTimeout(() => {
      scripted.tree = { type: 'root', nodes: [{ type: 'con', id: 9, pid: 4242, app_id: 'spike', rect: { x: 0, y: 0, width: 10, height: 10 }, window_rect: { x: 0, y: 0, width: 10, height: 10 } }] }
    }, 80)
    await expect(late).resolves.toMatchObject({ pid: 4242 })
    await expect(sway.window(5, 130)).resolves.toBeUndefined()
  })

  it('waits for the window on a workspace, whoever process behind it starts', async () => {
    const { scripted, sway } = await joined()
    scripted.tree = { type: 'root', nodes: [] }
    const late = sway.windowIn('dsh:prog', 250)
    setTimeout(() => {
      scripted.tree = {
        type: 'root',
        nodes: [{ type: 'workspace', name: 'dsh:prog', nodes: [{ type: 'con', id: 9, pid: 5555, app_id: 'spike', rect: { x: 0, y: 0, width: 10, height: 10 }, window_rect: { x: 0, y: 0, width: 10, height: 10 } }] }],
      }
    }, 80)
    await expect(late).resolves.toMatchObject({ pid: 5555, workspace: 'dsh:prog' })
    await expect(sway.windowIn('dsh:missing', 130)).resolves.toBeUndefined()
  })

  it('refuses a reply that is not the promised shape', async () => {
    const { scripted, sway } = await joined()
    scripted.tree = { type: 'root' }
    await expect(sway.windows()).resolves.toEqual([])
    scripted.tree = 'not a tree'
    await expect(sway.windows()).rejects.toThrow('the compositor answered something that is not a tree')
    scripted.tree = undefined
    scripted.treeBody = 'not json at all'
    await expect(sway.windows()).rejects.toThrow('the compositor answered something that is not a tree')
    scripted.treeBody = '{"type":"root"}'
    await expect(sway.windows()).resolves.toEqual([])
    scripted.treeBody = undefined
    scripted.tree = { type: 'root' }
    scripted.commandBody = '{"success": true}'
    await expect(sway.run('x')).rejects.toThrow('the compositor answered something that is not a command result')
    scripted.commandBody = '[{"success": false, "message": "no reason"}]'
    await expect(sway.run('x')).rejects.toThrow('no reason')
  })

  it('answers in pieces', async () => {
    const { scripted, sway } = await joined()
    scripted.tree = {
      type: 'root',
      nodes: [{ type: 'con', id: 3, pid: 8, app_id: 'spike', name: 'Spike', rect: { x: 0, y: 0, width: 20, height: 20 }, window_rect: { x: 0, y: 0, width: 20, height: 20 } }],
    }
    scripted.chunk = 3
    await expect(sway.windows()).resolves.toMatchObject([{ pid: 8 }])
  })

  it('fails what waits when the compositor hangs up, and refuses to ask again', async () => {
    const { scripted, sway } = await joined()
    scripted.silent = true
    const waiting = sway.windows()
    const failure = expect(waiting).rejects.toThrow()
    await new Promise((resolve) => { setTimeout(resolve, 30) })
    scripted.hangUp()
    await failure
    await expect(sway.windows()).rejects.toThrow('the compositor closed the connection')
  })

  it('ends the connection on a reply that is not an IPC message', async () => {
    const { scripted, sway } = await joined()
    scripted.silent = true
    const waiting = sway.windows()
    const failure = expect(waiting).rejects.toThrow('the compositor answered something that is not an IPC message')
    await new Promise((resolve) => { setTimeout(resolve, 30) })
    scripted.raw(Buffer.alloc(20, 0x78))
    await failure
  })

  it('refuses an address it cannot reach', async () => {
    dir = mkdtempSync(join(tmpdir(), 'dsh-sway-'))
    directories.push(dir)
    await expect(Sway.connect(join(dir, 'missing'))).rejects.toThrow()
  })

  it('drops a reply of a type nobody waits for, and gives up', async () => {
    const scripted = await fake()
    scripted.typeOverride = 99
    const sway = await Sway.connect(scripted.path, 60)
    connections.push(sway)
    await expect(sway.windows()).rejects.toThrow('the compositor did not answer in time')
  })

  it('fails what waits when writing to the compositor fails', async () => {
    const scripted = await fake()
    const sway = await Sway.connect(scripted.path)
    connections.push(sway)
    const waiting = sway.windows()
    scripted.hangUp()
    await expect(waiting).rejects.toThrow('write EPIPE')
  })

  it('refuses a command that answers nothing, and one without a reason', async () => {
    const { scripted, sway } = await joined()
    scripted.commandBody = '[{"success": false}]'
    await expect(sway.run('nothing')).rejects.toThrow('the command was refused')
    scripted.commandBody = '[]'
    await expect(sway.run('nothing')).rejects.toThrow('the command was refused')
  })

  it('buffers a reply until it is complete', async () => {
    const scripted = await fake()
    const sway = await Sway.connect(scripted.path)
    connections.push(sway)
    scripted.silent = true
    const waiting = sway.windows()
    const body = JSON.stringify({ type: 'root' })
    const head = Buffer.alloc(14)
    head.write('i3-ipc', 0, 'ascii')
    head.writeUInt32LE(Buffer.byteLength(body), 6)
    head.writeUInt32LE(4, 10)
    const message = Buffer.concat([head, Buffer.from(body, 'utf8')])
    scripted.raw(message.subarray(0, 18))
    setTimeout(() => { scripted.raw(message.subarray(18)) }, 20)
    await expect(waiting).resolves.toEqual([])
  })

  it('gives up on a compositor that never answers', async () => {
    const scripted = await fake()
    scripted.silent = true
    const sway = await Sway.connect(scripted.path, 60)
    connections.push(sway)
    await expect(sway.windows()).rejects.toThrow('the compositor did not answer in time')
  })

  it('fills in what a minimal tree omits', async () => {
    const { scripted, sway } = await joined()
    scripted.tree = {
      nodes: [{ nodes: [{ type: 'workspace', nodes: [{ type: 'con', pid: 3 }, { type: 'floating_con', pid: 4, rect: { x: 1, y: 2, width: 5, height: 6 } }] }, { type: 'workspace', name: 'empty' }] }],
    }
    await expect(sway.windows()).resolves.toEqual([
      { id: 0, pid: 3, appId: '', name: '', x: 0, y: 0, width: 0, height: 0, workspace: '', floating: false },
      { id: 0, pid: 4, appId: '', name: '', x: 1, y: 2, width: 5, height: 6, workspace: '', floating: true },
    ])
  })
})
