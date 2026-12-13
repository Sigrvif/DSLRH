#!/usr/bin/env node
/**
 * A fake browser for the spawn path: takes `--remote-debugging-port N` like
 * the real one, serves a minimal WebDriver BiDi endpoint on that port,
 * prints the line the driver waits for, and answers from a script the test
 * hands it — `{ byMethod: { [method]: [steps] }, evaluate(expression, params) }`.
 * Exits when stdin closes, like a browser whose parent hung up.
 * Usage: fake-browser.mjs (the driver spawns it like a browser; the script comes in FAKE_BROWSER_SCRIPT)
 */
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'

const script = JSON.parse(process.env.FAKE_BROWSER_SCRIPT ?? '{}')
const byMethod = script.byMethod ?? {}
const used = new Map()
const port = (() => {
  const at = process.argv.indexOf('--remote-debugging-port')
  return at >= 0 ? Number(process.argv[at + 1]) : 0
})()

// The failure shapes: gone before it was ready, up but silent, or speaking
// a port that nothing serves.
if (script.exitImmediately) { process.exit(3) }
if (script.silent) {
  process.stdin.on('end', () => { process.exit(0) })
  process.stdin.resume()
} else if (script.portOnly) {
  process.stderr.write(`WebDriver BiDi listening on ws://127.0.0.1:${port}\n`)
  process.stdin.on('end', () => { process.exit(0) })
  process.stdin.resume()
}

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const server = createServer()
const sockets = new Set()
server.on('upgrade', (request, socket) => {
  const key = request.headers['sec-websocket-key']
  if (typeof key !== 'string') { socket.destroy(); return }
  const accept = createHash('sha1').update(key + GUID).digest('base64')
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
  sockets.add(socket)
  let carry = Buffer.alloc(0)
  socket.on('data', (chunk) => {
    carry = Buffer.concat([carry, chunk])
    for (;;) {
      if (carry.length < 2) break
      const opcode = carry[0] & 0x0f
      const masked = (carry[1] & 0x80) !== 0
      let length = carry[1] & 0x7f
      let at = 2
      if (length === 126) { if (carry.length < 4) break; length = carry.readUInt16BE(2); at = 4 }
      const mask = masked ? carry.subarray(at, at + 4) : undefined
      if (mask !== undefined) at += 4
      if (carry.length < at + length) break
      const payload = Buffer.from(carry.subarray(at, at + length))
      if (mask !== undefined) for (let i = 0; i < payload.length; i++) payload[i] = payload[i] ^ mask[i % 4]
      carry = carry.subarray(at + length)
      if (opcode === 0x8) { socket.end(Buffer.from([0x88, 0])); sockets.delete(socket); return }
      if (opcode === 0x1) serve(payload.toString('utf8'), socket)
    }
  })
  socket.on('error', () => sockets.delete(socket))
})
if (script.portOnly) {
  // The line without the listener behind it.
  process.stderr.write(`WebDriver BiDi listening on ws://127.0.0.1:${port}\n`)
} else if (!script.silent) {
  server.listen(port, '127.0.0.1', () => {
    process.stderr.write(`WebDriver BiDi listening on ws://127.0.0.1:${server.address().port}\n`)
  })
}

function frame(text) {
  const payload = Buffer.from(text, 'utf8')
  if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload])
  const long = Buffer.alloc(2)
  long.writeUInt16BE(payload.length, 0)
  return Buffer.concat([Buffer.from([0x81, 126]), long, payload])
}

function send(socket, message) {
  socket.write(frame(JSON.stringify(message)))
}

const OUTLINE = JSON.stringify({
  title: 'Fake page',
  location: 'file:///fixture/home',
  truncated: false,
  lines: [
    { r: 'd1', role: 'textbox', n: 'name', v: '', s: [], b: [10, 20, 200, 30], c: true, e: true, d: 1 },
    { r: 'd2', role: 'button', n: 'Apply', s: [], b: [10, 60, 80, 30], c: true, e: false, d: 1 },
  ],
})

// `fallback: "page"` answers the driver's evaluate calls the way a small page would.
function builtin(method, params) {
  if (method === 'session.new') return { result: { sessionId: 's1', capabilities: {} } }
  if (method === 'browsingContext.getTree') return { result: { contexts: [{ context: 'user', url: 'about:blank' }] } }
  if (method === 'browsingContext.create') return { result: { context: 'tab-1' } }
  if (method === 'browsingContext.navigate') return { result: { url: String(params.url ?? '') } }
  if (method !== 'script.evaluate') return { result: {} }
  const expression = String(params.expression ?? '')
  if (expression.includes("querySelector('[data-dsh=") || expression.includes('elementFromPoint') || expression.includes('scrollBy')) return { result: { type: 'string', value: 'ok' } }
  if (expression.includes('scrollWidth')) return { result: { type: 'string', value: JSON.stringify([1200, 800]) } }
  if (expression.includes('data-dsh')) return { result: { type: 'string', value: OUTLINE } }
  return { result: { type: 'string', value: 'ok' } }
}

async function serve(text, socket) {
  let request
  try { request = JSON.parse(text) } catch { return }
  const { id, method, params } = request
  const steps = byMethod[method] ?? []
  const at = used.get(method) ?? 0
  used.set(method, at + 1)
  const step = steps[at] ?? (script.fallback === 'page' ? builtin(method, params ?? {}) : { result: {} })
  const reply = () => {
    if (step.exit !== undefined) { process.exit(step.exit) }
    if (step.error !== undefined) send(socket, { type: 'error', id, error: step.error, message: step.message ?? 'refused' })
    else send(socket, { type: 'success', id, result: step.result ?? {} })
  }
  if (step.delayMs !== undefined) setTimeout(reply, step.delayMs)
  else reply()
}

process.stdin.on('end', () => { process.exit(0) })
// Keep stdin flowing so the process lives until the driver hangs up.
process.stdin.resume()
