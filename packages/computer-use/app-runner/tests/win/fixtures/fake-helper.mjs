/**
 * A fake Windows helper: the same JSON-lines protocol over stdin and stdout,
 * answering from a script the test hands it. The script maps an operation to
 * a list of steps, consumed in order; a step is `{ result }`, `{ error }`,
 * `{ raw }` (an arbitrary line), `{ delayMs }` (a slow answer), or
 * `{ exit, stderr }` (the helper dies). An operation without steps answers
 * `{}`, except `quit`, which answers and exits. Every request line is
 * appended to the log file the second argument names.
 * Usage: node fake-helper.mjs '<script json>' '<request log>'
 */
import { appendFileSync } from 'node:fs'

const script = JSON.parse(process.argv[2] ?? '{}')
const log = process.argv[3]
const byOp = script.byOp ?? {}
const used = new Map()

process.stdin.setEncoding('utf8')
let carry = ''
process.stdin.on('data', (chunk) => {
  carry += chunk
  for (;;) {
    const at = carry.indexOf('\n')
    if (at < 0) break
    const line = carry.slice(0, at)
    carry = carry.slice(at + 1)
    if (line.trim().length > 0) serve(line)
  }
})
process.stdin.on('end', () => { process.exit(script.exitOnEnd ?? 0) })

function send(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

function serve(line) {
  if (log !== undefined) appendFileSync(log, `${line}\n`)
  let request
  try {
    request = JSON.parse(line)
  } catch {
    return
  }
  const op = request.op
  if (op === 'quit') {
    send({ id: request.id, ok: true, result: {}, focus: { changed: false, pid: 0, title: '', ours: true } })
    setTimeout(() => { process.exit(0) }, 20)
    return
  }
  const steps = byOp[op] ?? []
  const at = used.get(op) ?? 0
  used.set(op, at + 1)
  const step = steps[at] ?? script.fallback ?? { result: {} }
  const run = () => {
    // A step may carry raw lines first (one string, or a list of them) and a reply after them.
    const raws = Array.isArray(step.raw) ? step.raw : step.raw === undefined ? [] : [step.raw]
    for (const line of raws) process.stdout.write(`${line}\n`)
    if (step.exit !== undefined) {
      if (step.stderr !== undefined) process.stderr.write(step.stderr)
      process.exit(step.exit)
    }
    const focus = step.focus ?? { changed: false, pid: 0, title: '', ours: true }
    if (step.error !== undefined) send({ id: request.id, ok: false, error: step.error, focus })
    else send({ id: request.id, ok: true, result: step.result ?? {}, focus })
  }
  if (step.delayMs !== undefined) setTimeout(run, step.delayMs)
  else run()
}
