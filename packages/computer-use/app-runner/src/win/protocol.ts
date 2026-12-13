/**
 * The dialect the Windows helper speaks: one JSON line per request over
 * stdin, one JSON line per reply over stdout. Every reply carries the state
 * of the foreground window, so an operation that moved the user's focus is
 * never silent. The payload readers here give the driver the reply shapes,
 * and refuse the ones the helper does not take.
 * @module
 */

/** Where the foreground window was left after one operation. */
export interface HelperFocus {
  /** True when the foreground window changed during the operation. */
  readonly changed: boolean
  /** Process id of the window now in the foreground; 0 when none is. */
  readonly pid: number
  /** The foreground window's title. */
  readonly title: string
  /** True when the foreground belongs to a program the helper launched. */
  readonly ours: boolean
}

/** A reply that says the operation happened, with what it found. */
export interface HelperOk {
  readonly ok: true
  readonly result: Record<string, unknown>
  readonly focus: HelperFocus
}

/** A reply that says the operation did not happen, with why. */
export interface HelperFail {
  readonly ok: false
  readonly error: string
  readonly focus: HelperFocus
}

/** One reply of the helper. */
export type HelperReply = HelperOk | HelperFail

/**
 * One line of a request: its number, its operation, and its arguments.
 * @param id - the request's number, which the reply names.
 * @param op - the operation's name.
 * @param args - the operation's arguments.
 * @returns the line to write, newline included.
 */
export function encodeRequest(id: number, op: string, args: Record<string, unknown>): string {
  return `${JSON.stringify({ id, op, args })}\n`
}

/** The complete lines produced so far, split off the carried remainder. */
export class LineReader {
  private carry = ''

  /**
   * Feeds one chunk in and takes the complete lines it completes.
   * @param chunk - the next piece of the stream's text.
   * @returns the lines that ended inside this chunk, in order.
   */
  push(chunk: string): string[] {
    const lines: string[] = []
    let at = 0
    for (;;) {
      const end = chunk.indexOf('\n', at)
      if (end < 0) break
      lines.push(this.carry + chunk.slice(at, end).replace(/\r$/, ''))
      this.carry = ''
      at = end + 1
    }
    this.carry += chunk.slice(at)
    return lines
  }
}

/** The parts of one parsed reply line. */
export interface ParsedReply {
  /** The request the reply answers. */
  readonly id: number
  readonly reply: HelperReply
}

/**
 * Parses one reply line into its number and its content.
 * @param line - the line, as the stream produced it.
 * @returns the request the reply answers and the reply itself.
 * @throws when the line is not a reply the protocol describes.
 */
export function parseReply(line: string): ParsedReply {
  let parsed: unknown
  try {
    parsed = JSON.parse(line) as unknown
  } catch {
    throw new Error('the line is not JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('the reply is not an object')
  const record = parsed as Record<string, unknown>
  const id = record['id']
  if (typeof id !== 'number' || !Number.isInteger(id)) throw new Error('the reply carries no request number')
  return { id, reply: replyOf(record) }
}

/** Reads the reply envelope of one record. */
function replyOf(record: Record<string, unknown>): HelperReply {
  const focus = focusOf(record)
  if (record['ok'] === true) {
    const result: unknown = record['result']
    if (result === null || typeof result !== 'object' || Array.isArray(result)) throw new Error('the reply carries no result object')
    return { ok: true, result: result as Record<string, unknown>, focus }
  }
  if (record['ok'] === false) {
    if (typeof record['error'] !== 'string') throw new Error('the refusal carries no reason')
    return { ok: false, error: record['error'], focus }
  }
  throw new Error('the reply carries no verdict')
}

/** Reads the foreground report of one reply. */
function focusOf(record: Record<string, unknown>): HelperFocus {
  const focus = record['focus']
  if (focus === null || typeof focus !== 'object' || Array.isArray(focus)) throw new Error('the reply carries no foreground report')
  const fields = focus as Record<string, unknown>
  if (typeof fields['changed'] !== 'boolean' || typeof fields['title'] !== 'string' || typeof fields['ours'] !== 'boolean') {
    throw new Error('the foreground report is missing its fields')
  }
  const pid = fields['pid']
  if (typeof pid !== 'number' || !Number.isFinite(pid)) throw new Error('the foreground report carries no process id')
  return { changed: fields['changed'], pid, title: fields['title'], ours: fields['ours'] }
}

/** The members one record is read with; every refusal names what was wrong. */
function field(record: Record<string, unknown>, name: string, what: string): unknown {
  if (!(name in record)) throw new Error(`the ${what} carries no ${name}`)
  return record[name]
}

/**
 * Reads one member that must be a record.
 * @param record - the reply's result.
 * @param name - the member to read.
 * @param what - what the caller was reading, for the refusal.
 * @returns the member's record.
 */
export function recordAt(record: Record<string, unknown>, name: string, what: string): Record<string, unknown> {
  const value: unknown = field(record, name, what)
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`the ${what} carries no ${name} object`)
  return value as Record<string, unknown>
}

/**
 * Reads one member that must be an array.
 * @param record - the reply's result.
 * @param name - the member to read.
 * @param what - what the caller was reading, for the refusal.
 * @returns the member's array.
 */
export function arrayAt(record: Record<string, unknown>, name: string, what: string): readonly unknown[] {
  const value = field(record, name, what)
  if (!Array.isArray(value)) throw new Error(`the ${what} carries no ${name} list`)
  return value
}

/**
 * Reads one member that must be text.
 * @param record - the reply's result.
 * @param name - the member to read.
 * @param what - what the caller was reading, for the refusal.
 * @returns the member's text.
 */
export function stringAt(record: Record<string, unknown>, name: string, what: string): string {
  const value = field(record, name, what)
  if (typeof value !== 'string') throw new Error(`the ${what} carries a ${name} that is not a text`)
  return value
}

/**
 * Reads one member that must be a finite number.
 * @param record - the reply's result.
 * @param name - the member to read.
 * @param what - what the caller was reading, for the refusal.
 * @returns the member's number.
 */
export function numberAt(record: Record<string, unknown>, name: string, what: string): number {
  const value = field(record, name, what)
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`the ${what} carries a ${name} that is not a number`)
  return value
}

/**
 * Reads one member that must be a boolean.
 * @param record - the reply's result.
 * @param name - the member to read.
 * @param what - what the caller was reading, for the refusal.
 * @returns the member's truth.
 */
export function booleanAt(record: Record<string, unknown>, name: string, what: string): boolean {
  const value = field(record, name, what)
  if (typeof value !== 'boolean') throw new Error(`the ${what} carries a ${name} that is not a truth`)
  return value
}

/** One top-level window of a program, as the helper lists it. */
export interface HelperWindow {
  readonly hwnd: number
  readonly title: string
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly visible: boolean
}

/**
 * Reads a `windows` reply.
 * @param result - the reply's result.
 * @returns the program's windows, in the system's own order.
 */
export function readWindows(result: Record<string, unknown>): readonly HelperWindow[] {
  const windows: HelperWindow[] = []
  for (const one of arrayAt(result, 'windows', 'window list')) {
    if (one === null || typeof one !== 'object' || Array.isArray(one)) throw new Error('the window list carries an entry that is not a window')
    const entry = one as Record<string, unknown>
    windows.push({
      hwnd: numberAt(entry, 'hwnd', 'window'),
      title: stringAt(entry, 'title', 'window'),
      x: numberAt(entry, 'x', 'window'),
      y: numberAt(entry, 'y', 'window'),
      width: numberAt(entry, 'w', 'window'),
      height: numberAt(entry, 'h', 'window'),
      visible: booleanAt(entry, 'visible', 'window'),
    })
  }
  return windows
}

/** One element of a program's UI, as the helper read it. */
export interface HelperElement {
  readonly ref: string
  readonly role: string
  readonly name: string
  readonly value?: string
  readonly states: readonly string[]
  readonly depth: number
  /** The element's box in screen pixels, when the program reports one. */
  readonly box?: readonly [number, number, number, number]
  readonly clickable: boolean
  readonly editable: boolean
}

/** The window a tree was read from, as the helper saw it. */
export interface HelperRead {
  readonly title: string
  /** The window's rectangle in screen pixels. */
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly elements: readonly HelperElement[]
  readonly truncated: boolean
}

/**
 * Reads a `read` reply.
 * @param result - the reply's result.
 * @returns the window and its elements, in the order the walk found them.
 */
export function readTree(result: Record<string, unknown>): HelperRead {
  const window = recordAt(result, 'window', 'tree')
  const elements: HelperElement[] = []
  for (const one of arrayAt(result, 'elements', 'tree')) {
    if (one === null || typeof one !== 'object' || Array.isArray(one)) throw new Error('the tree carries an entry that is not an element')
    const entry = one as Record<string, unknown>
    const states: string[] = []
    for (const state of arrayAt(entry, 'states', 'element')) {
      if (typeof state !== 'string') throw new Error('an element carries a state that is not a word')
      states.push(state)
    }
    const rawBox = 'box' in entry ? field(entry, 'box', 'element') : undefined
    let box: readonly [number, number, number, number] | undefined
    if (rawBox !== undefined) {
      if (!Array.isArray(rawBox) || rawBox.length !== 4) throw new Error('an element carries a box that is not four numbers')
      box = rawBox.map(edge => typeof edge === 'number' && Number.isFinite(edge) ? Math.round(edge) : Number.NaN) as [number, number, number, number]
      if (box.some(edge => Number.isNaN(edge))) throw new Error('an element carries a box that is not four numbers')
    }
    const value = 'value' in entry ? stringAt(entry, 'value', 'element') : undefined
    elements.push({
      ref: stringAt(entry, 'ref', 'element'),
      role: stringAt(entry, 'role', 'element'),
      name: stringAt(entry, 'name', 'element'),
      ...(value === undefined ? {} : { value }),
      states,
      depth: numberAt(entry, 'depth', 'element'),
      ...(box === undefined ? {} : { box }),
      clickable: booleanAt(entry, 'clickable', 'element'),
      editable: booleanAt(entry, 'editable', 'element'),
    })
  }
  return {
    title: stringAt(window, 'title', 'tree'),
    x: numberAt(window, 'x', 'tree'),
    y: numberAt(window, 'y', 'tree'),
    width: numberAt(window, 'w', 'tree'),
    height: numberAt(window, 'h', 'tree'),
    elements,
    truncated: booleanAt(result, 'truncated', 'tree'),
  }
}

/** A window's raw pixels, as the helper captured them. */
export interface HelperCapture {
  readonly width: number
  readonly height: number
  readonly bgra: Uint8Array
}

/**
 * Reads a `capture` reply.
 * @param result - the reply's result.
 * @returns the window's size and its blue-first pixels.
 */
export function readCapture(result: Record<string, unknown>): HelperCapture {
  return {
    width: numberAt(result, 'width', 'capture'),
    height: numberAt(result, 'height', 'capture'),
    bgra: Buffer.from(stringAt(result, 'bgra', 'capture'), 'base64'),
  }
}

/** One verdict of the helper's self-test. */
export interface HelperVerdict {
  readonly op: string
  readonly ok: boolean
  readonly note: string
}

/**
 * Reads a `selftest` reply.
 * @param result - the reply's result.
 * @returns one verdict per primitive.
 */
export function readVerdicts(result: Record<string, unknown>): readonly HelperVerdict[] {
  const verdicts: HelperVerdict[] = []
  for (const one of arrayAt(result, 'verdicts', 'self-test')) {
    if (one === null || typeof one !== 'object' || Array.isArray(one)) throw new Error('the self-test carries a verdict that is not a verdict')
    const entry = one as Record<string, unknown>
    verdicts.push({
      op: stringAt(entry, 'op', 'verdict'),
      ok: booleanAt(entry, 'ok', 'verdict'),
      note: stringAt(entry, 'note', 'verdict'),
    })
  }
  return verdicts
}
