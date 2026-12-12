/** fork(apps): the observation text the model reads, and the check behind a
 * stale element number. */
import { describe, expect, it } from 'vitest'
import { clip, describe as describeElement, header, MAX_OBSERVATION_CHARS, MAX_TEXT, render, sameElement } from '../src/observe.ts'
import type { Element, Observation } from '../src/types.ts'
import { el } from './fake-driver.ts'

function observation(elements: Element[], extra: Partial<Observation> = {}): Observation {
  return { seq: 1, app: 'notes', kind: 'app', title: 'Untitled', elements, truncated: false, ...extra }
}

const INCOMPLETE = 'The list is incomplete: look inside one element above with app_look { element }.'

describe('clip', () => {
  it('collapses whitespace and cuts long text with an ellipsis', () => {
    expect(clip('  a \n\t b  ', 10)).toBe('a b')
    expect(clip('abcdef', 6)).toBe('abcdef')
    expect(clip('abcdefg', 6)).toBe('abcde…')
  })
})

describe('describe', () => {
  it('names the role, name, value, states, and box of an element', () => {
    expect(describeElement(el('button', 'OK'))).toBe('button "OK"')
    expect(describeElement(el('text'))).toBe('text')
    expect(describeElement(el('entry', 'Search', {
      value: 'cats', states: ['editable', 'focused', 'single-line', 'opaque'], box: { x: 1, y: 2, width: 30, height: 20 },
    }))).toBe('entry "Search" = "cats" (editable focused) @ 1,2 30x20')
    // A value that repeats the name says nothing new.
    expect(describeElement(el('label', 'Name', { value: 'Name' }))).toBe('label "Name"')
    const long = `n${'x'.repeat(MAX_TEXT)}`
    expect(describeElement(el('button', long, { value: `v${'y'.repeat(MAX_TEXT)}` }))).toBe(`button "n${'x'.repeat(MAX_TEXT - 2)}…" = "v${'y'.repeat(MAX_TEXT - 2)}…"`)
  })
})

describe('render', () => {
  it('renders the header and one numbered line per element, indented by depth', () => {
    const text = render(observation([
      el('menu', 'File'),
      el('menu item', 'Open', { depth: 1 }),
      el('menu item', 'Save', { depth: 1 }),
      el('menu item', 'Recent', { depth: 1 }),
      el('menu item', 'a.png', { depth: 2 }),
      el('dialog'),
      el('button', 'deep', { depth: 40 }),
    ]))
    expect(text).toEqual([
      'app "notes" — window "Untitled"',
      '[1] menu "File"',
      '[2]   menu item "Open"',
      '[3]   menu item "Save"',
      '[4]   menu item "Recent"',
      '[5]     menu item "a.png"',
      '[6] dialog',
      `[7] ${'  '.repeat(12)}button "deep"`,
    ].join('\n'))
  })

  it('names a page by its address, and a narrowed look by its element', () => {
    expect(header(observation([], { kind: 'page', location: 'https://example.com/a' }))).toBe('page "notes" — "Untitled" — https://example.com/a')
    expect(header(observation([], { scope: '[3] dialog' }))).toBe('app "notes" — window "Untitled" — inside [3] dialog')
  })

  it('says when nothing can be described', () => {
    expect(render(observation([]))).toBe('app "notes" — window "Untitled"\nIt shows nothing that can be described as elements.')
    expect(render(observation([], { scope: '[1] panel' }))).toBe('app "notes" — window "Untitled" — inside [1] panel\nNothing is inside this element.')
  })

  it('says when the list is incomplete', () => {
    expect(render(observation([el('button', 'OK')], { truncated: true }))).toBe(`app "notes" — window "Untitled"\n[1] button "OK"\n… ${INCOMPLETE}`)
  })

  it('stops at the character limit and counts what it left out', () => {
    const many = Array.from({ length: 400 }, (_, index) => el('item', `${index} ${'x'.repeat(150)}`))
    const lines = render(observation(many)).split('\n')
    expect(lines.join('\n').length).toBeLessThanOrEqual(MAX_OBSERVATION_CHARS)
    const shown = lines.length - 2
    expect(shown).toBeGreaterThan(100)
    expect(lines.at(-1)).toBe(`… ${400 - shown} more elements not shown. ${INCOMPLETE}`)
    // Cut and already incomplete: the count is not known, so none is given.
    expect(render(observation(many, { truncated: true })).split('\n').at(-1)).toBe(`… ${INCOMPLETE}`)
  })
})

describe('sameElement', () => {
  it('is the same element while its reference, role, and name hold', () => {
    const seen = el('button', 'OK')
    expect(sameElement(seen, el('button', 'OK', { value: 'changed', box: { x: 0, y: 0, width: 1, height: 1 } }))).toBe(true)
    expect(sameElement(seen, el('button', 'Cancel'))).toBe(false)
    expect(sameElement(seen, el('menu item', 'OK'))).toBe(false)
    expect(sameElement(seen, { ...seen, ref: 'other' })).toBe(false)
  })
})
