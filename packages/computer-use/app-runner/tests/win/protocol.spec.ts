/**
 * The helper's dialect: lines that tear across chunks and arrive in pieces,
 * replies that carry their request number and the foreground they left
 * behind, and every shape the payload readers refuse.
 */
import { describe, expect, it } from 'vitest'
import {
  LineReader,
  arrayAt,
  booleanAt,
  encodeRequest,
  numberAt,
  parseReply,
  readCapture,
  readTree,
  readVerdicts,
  readWindows,
  recordAt,
  stringAt,
} from '../../src/win/protocol.ts'

/** A focus report, as every reply carries it. */
const CALM = { changed: false, pid: 0, title: '', ours: true }

describe('the lines of a stream', () => {
  it('splits what arrived whole, carries the remainder, and drops the carriage returns', () => {
    const reader = new LineReader()
    expect(reader.push('first\nse')).toEqual(['first'])
    expect(reader.push('cond\r\nthi')).toEqual(['second'])
    expect(reader.push('rd\n\n')).toEqual(['third', ''])
  })

  it('keeps nothing when a line never closes', () => {
    const reader = new LineReader()
    expect(reader.push('no end yet')).toEqual([])
    expect(reader.push('')).toEqual([])
  })

  it('writes a request as one line of JSON', () => {
    expect(encodeRequest(3, 'read', { hwnd: 5 })).toBe('{"id":3,"op":"read","args":{"hwnd":5}}\n')
  })
})

describe('the reply envelope', () => {
  it('reads a reply that happened, with its foreground', () => {
    const parsed = parseReply('{"id":4,"ok":true,"result":{"pid":9},"focus":{"changed":true,"pid":4242,"title":"Notepad","ours":true}}')
    expect(parsed.id).toBe(4)
    expect(parsed.reply).toEqual({
      ok: true,
      result: { pid: 9 },
      focus: { changed: true, pid: 4242, title: 'Notepad', ours: true },
    })
  })

  it('reads a refusal', () => {
    const parsed = parseReply('{"id":5,"ok":false,"error":"The element takes no action.","focus":{"changed":false,"pid":0,"title":"","ours":true}}')
    expect(parsed.reply).toEqual({ ok: false, error: 'The element takes no action.', focus: CALM })
  })

  it('refuses every shape but the two replies', () => {
    expect(parseReplySafe('not JSON at all')).toBe('the line is not JSON')
    expect(parseReplySafe('7')).toBe('the reply is not an object')
    expect(parseReplySafe('[1,2]')).toBe('the reply is not an object')
    expect(parseReplySafe('{"ok":true,"result":{},"focus":{"changed":false,"pid":0,"title":"","ours":true}}')).toBe('the reply carries no request number')
    expect(parseReplySafe('{"id":1.5,"ok":true,"result":{},"focus":{"changed":false,"pid":0,"title":"","ours":true}}')).toBe('the reply carries no request number')
    expect(parseReplySafe('{"id":1,"ok":true,"focus":{"changed":false,"pid":0,"title":"","ours":true}}')).toBe('the reply carries no result object')
    expect(parseReplySafe('{"id":1,"ok":true,"result":[1],"focus":{"changed":false,"pid":0,"title":"","ours":true}}')).toBe('the reply carries no result object')
    expect(parseReplySafe('{"id":1,"ok":false,"focus":{"changed":false,"pid":0,"title":"","ours":true}}')).toBe('the refusal carries no reason')
    expect(parseReplySafe('{"id":1,"result":{},"focus":{"changed":false,"pid":0,"title":"","ours":true}}')).toBe('the reply carries no verdict')
    expect(parseReplySafe('{"id":1,"ok":true,"result":{}}')).toBe('the reply carries no foreground report')
    expect(parseReplySafe('{"id":1,"ok":true,"result":{},"focus":[1]}')).toBe('the reply carries no foreground report')
    expect(parseReplySafe('{"id":1,"ok":true,"result":{},"focus":{"pid":0,"title":"","ours":true}}')).toBe('the foreground report is missing its fields')
    expect(parseReplySafe('{"id":1,"ok":true,"result":{},"focus":{"changed":false,"title":"","ours":true}}')).toBe('the foreground report carries no process id')
  })
})

/** What parsing one line refuses, as the message. */
function parseReplySafe(line: string): string {
  try {
    parseReply(line)
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  return 'no refusal'
}

describe('the payload readers', () => {
  it('reads a window list', () => {
    const windows = readWindows({ windows: [{ hwnd: 1, title: 'a', x: 0, y: 0, w: 10, h: 20, visible: true }] })
    expect(windows).toEqual([{ hwnd: 1, title: 'a', x: 0, y: 0, width: 10, height: 20, visible: true }])
    const console = readWindows({ windows: [{ hwnd: 2, title: 'cmd', x: 0, y: 0, w: 80, h: 25, visible: true, console: true }] })
    expect(console).toEqual([{ hwnd: 2, title: 'cmd', x: 0, y: 0, width: 80, height: 25, visible: true, console: true }])
    expect(readerSafe(() => readWindows({ windows: [7] }))).toBe('the window list carries an entry that is not a window')
    expect(readerSafe(() => readWindows({ windows: [{ hwnd: 1 }] }))).toBe('the window carries no title')
    expect(readerSafe(() => readWindows({}))).toBe('the window list carries no windows')
  })

  it('reads a tree, rounding the boxes', () => {
    const tree = readTree({
      window: { title: 'w', x: 1, y: 2, w: 3, h: 4 },
      truncated: true,
      elements: [{ ref: 'uia-1', role: 'button', name: 'n', value: 'v', states: ['disabled'], depth: 2, box: [10.4, 20.6, 30.5, 40], clickable: true, editable: false }],
    })
    expect(tree.title).toBe('w')
    expect(tree.truncated).toBe(true)
    expect(tree.elements[0]).toEqual({
      ref: 'uia-1', role: 'button', name: 'n', value: 'v', states: ['disabled'], depth: 2,
      box: [10, 21, 31, 40], clickable: true, editable: false,
    })
    expect(readerSafe(() => readTree({ elements: [7], truncated: false, window: { title: 'w', x: 1, y: 2, w: 3, h: 4 } }))).toBe('the tree carries an entry that is not an element')
    expect(readerSafe(() => readTree({ elements: [{ ref: 'r' }], truncated: false, window: { title: 'w', x: 1, y: 2, w: 3, h: 4 } }))).toBe('the element carries no states')
    expect(readerSafe(() => readTree({
      window: { title: 'w', x: 1, y: 2, w: 3, h: 4 }, truncated: false,
      elements: [{ ref: 'r', role: 'b', name: '', states: 'no', depth: 0, clickable: true, editable: false }],
    }))).toBe('the element carries no states list')
    expect(readerSafe(() => readTree({
      window: { title: 'w', x: 1, y: 2, w: 3, h: 4 }, truncated: false,
      elements: [{ ref: 'r', role: 'b', name: '', states: [7], depth: 0, clickable: true, editable: false }],
    }))).toBe('an element carries a state that is not a word')
    expect(readerSafe(() => readTree({
      window: { title: 'w', x: 1, y: 2, w: 3, h: 4 }, truncated: false,
      elements: [{ ref: 'r', role: 'b', name: '', states: [], depth: 0, box: [1, 2, 3], clickable: true, editable: false }],
    }))).toBe('an element carries a box that is not four numbers')
    expect(readerSafe(() => readTree({
      window: { title: 'w', x: 1, y: 2, w: 3, h: 4 }, truncated: false,
      elements: [{ ref: 'r', role: 'b', name: '', states: [], depth: 0, box: [1, 2, 3, 'x'], clickable: true, editable: false }],
    }))).toBe('an element carries a box that is not four numbers')
    expect(readerSafe(() => readTree({
      window: { title: 'w', x: 1, y: 2, w: 3, h: 4 }, truncated: false,
      elements: [{ ref: 'r', role: 'b', name: '', states: [], depth: 0, box: [1, 2, 3, 4, 5], clickable: true, editable: false }],
    }))).toBe('an element carries a box that is not four numbers')
    expect(readerSafe(() => readTree({
      window: { title: 'w', x: 1, y: 2, w: 3, h: 4 }, truncated: false,
      elements: [{ ref: 'r', role: 'b', name: '', states: [], depth: 0, value: 7, clickable: true, editable: false }],
    }))).toBe('the element carries a value that is not a text')
    expect(readerSafe(() => readTree({ elements: [], truncated: false, window: { title: 'w', x: 1, y: 2 } }))).toBe('the tree carries no w')
    expect(readerSafe(() => readTree({ elements: [], window: { title: 'w', x: 1, y: 2, w: 3, h: 4 } }))).toBe('the tree carries no truncated')
  })

  it('reads a capture', () => {
    const taken = readCapture({ width: 4, height: 2, bgra: Buffer.alloc(32, 1).toString('base64') })
    expect(taken.width).toBe(4)
    expect(taken.height).toBe(2)
    expect(taken.bgra).toHaveLength(32)
    expect(readerSafe(() => readCapture({ height: 2, bgra: '' }))).toBe('the capture carries no width')
  })

  it('reads verdicts', () => {
    expect(readVerdicts({ verdicts: [{ op: 'launch', ok: true, note: 'went' }] })).toEqual([{ op: 'launch', ok: true, note: 'went' }])
    expect(readerSafe(() => readVerdicts({ verdicts: ['no'] }))).toBe('the self-test carries a verdict that is not a verdict')
    expect(readerSafe(() => readVerdicts({ verdicts: [{ op: 'launch', ok: true }] }))).toBe('the verdict carries no note')
  })

  it('reads single members by their kind', () => {
    const record = { a: { b: 1 }, list: [1], text: 'x', count: 2, flag: true }
    expect(recordAt(record, 'a', 'thing')).toEqual({ b: 1 })
    expect(arrayAt(record, 'list', 'thing')).toEqual([1])
    expect(stringAt(record, 'text', 'thing')).toBe('x')
    expect(numberAt(record, 'count', 'thing')).toBe(2)
    expect(booleanAt(record, 'flag', 'thing')).toBe(true)
    expect(readerSafe(() => recordAt(record, 'list', 'thing'))).toBe('the thing carries no list object')
    expect(readerSafe(() => arrayAt(record, 'text', 'thing'))).toBe('the thing carries no text list')
    expect(readerSafe(() => stringAt(record, 'count', 'thing'))).toBe('the thing carries a count that is not a text')
    expect(readerSafe(() => numberAt(record, 'text', 'thing'))).toBe('the thing carries a text that is not a number')
    expect(readerSafe(() => booleanAt(record, 'text', 'thing'))).toBe('the thing carries a text that is not a truth')
    expect(readerSafe(() => stringAt({}, 'text', 'thing'))).toBe('the thing carries no text')
  })
})

/** What a reader refuses, as the message. */
function readerSafe(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  return 'no refusal'
}
