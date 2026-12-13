/**
 * The outline of a web page: a small script runs in the page itself, walks
 * the interactive elements in document order, tags each one so a later
 * action can find it again, and returns what the model would want to know.
 * The same numbers answer for clicks and typing, because they address the
 * tags the outline left behind.
 * @module
 */

import { arrayAt, booleanAt, numberAt, stringAt, fieldOf } from '../values.ts'

/** What the page reports about one element of the outline. */
export interface PageElement {
  readonly ref: string
  readonly role: string
  readonly name: string
  readonly value?: string
  readonly states: readonly string[]
  readonly depth: number
  /** The element's box in document pixels: the capture's own coordinates. */
  readonly box?: readonly [number, number, number, number]
  readonly clickable: boolean
  readonly editable: boolean
}

/** What one look at a page reads. */
export interface PageOutline {
  readonly title: string
  readonly location: string
  readonly elements: readonly PageElement[]
  readonly truncated: boolean
}

/**
 * The outline collector, as one expression the page evaluates. Tags are
 * kept from an earlier look when they are still there, so an element's
 * reference does not move between observations.
 * @param limit - the most elements the collector may report.
 * @returns the collector expression, ready for `script.evaluate`.
 */
export function outlineScript(limit: number): string {
  return String.raw`(() => {
  const MAX = ${limit}, MAXDEPTH = 40
  const SELECTOR = 'a, button, input, select, textarea, label, [role], [tabindex], h1, h2, h3, h4, li'
  const ROLES = { A: 'link', BUTTON: 'button', SELECT: 'combobox', TEXTAREA: 'textbox', IMG: 'img', LABEL: 'label',
    H1: 'heading', H2: 'heading', H3: 'heading', H4: 'heading', LI: 'listitem', OPTION: 'option', OUTPUT: 'status' }
  const CLICKABLE = new Set(['a', 'button', 'select', 'label', 'summary'])
  const matched = new Set(document.querySelectorAll(SELECTOR))
  let top = 0
  for (const e of matched) {
    const n = Number((e.getAttribute('data-dsh') || '').slice(1))
    if (Number.isFinite(n)) top = Math.max(top, n + 1)
  }
  for (const e of matched) {
    if (!e.hasAttribute('data-dsh')) { e.setAttribute('data-dsh', 'd' + top); top += 1 }
  }
  const roleOf = (e) => (e.getAttribute('role') || ROLES[e.tagName] ||
    (e.tagName === 'INPUT' ? (e.type === 'checkbox' ? 'checkbox' : e.type === 'radio' ? 'radio' : 'textbox') : ''))
  const nameOf = (e) => (e.labels && e.labels[0] && e.tagName !== 'LABEL' ? e.labels[0].textContent + ' ' : '') +
    (e.getAttribute('aria-label') || e.getAttribute('placeholder') || e.getAttribute('title') || e.getAttribute('alt') ||
      (e.tagName === 'INPUT' || e.tagName === 'SELECT' ? '' : e.textContent) || e.value || '')
  const text = (v) => v === null || v === undefined ? '' : String(v).trim().replace(/\s+/g, ' ')
  const depthOf = (e) => { let d = 0; for (let p = e.parentElement; p !== null && d < MAXDEPTH; p = p.parentElement) if (matched.has(p)) d++; return d }
  const shown = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
  const scroll = [window.scrollX, window.scrollY]
  const lines = []
  let truncated = false
  for (const e of matched) {
    if (lines.length >= MAX) { truncated = true; break }
    if (!shown(e)) continue
    const r = e.getBoundingClientRect()
    const value = 'value' in e && e.tagName !== 'BUTTON' ? text(e.value) : ''
    const interactive = CLICKABLE.has(e.tagName.toLowerCase()) || (e.tagName === 'INPUT' && e.type !== 'hidden' && e.type !== 'checkbox' && e.type !== 'radio') ||
      (e.hasAttribute('role') && ['button', 'link', 'tab', 'menuitem', 'checkbox', 'radio', 'option', 'switch', 'treeitem'].includes(e.getAttribute('role')))
    const editable = ((e.tagName === 'INPUT' && !['hidden', 'checkbox', 'radio', 'button', 'submit', 'file', 'image', 'reset'].includes(e.type)) || e.tagName === 'TEXTAREA' || e.isContentEditable) &&
      !e.matches(':disabled') && e.readOnly !== true
    const states = []
    if (e.matches(':disabled') || e.getAttribute('aria-disabled') === 'true') states.push('disabled')
    if (e.matches(':checked') || e.getAttribute('aria-checked') === 'true') states.push('checked')
    if (e.getAttribute('aria-expanded') === 'true') states.push('expanded')
    if (e.getAttribute('aria-selected') === 'true' || (e.tagName === 'OPTION' && e.selected)) states.push('selected')
    lines.push({ r: e.getAttribute('data-dsh') || '', role: roleOf(e), n: text(nameOf(e)).slice(0, 200), v: value.slice(0, 2000),
      s: states, b: [Math.round(r.x + scroll[0]), Math.round(r.y + scroll[1]), Math.round(r.width), Math.round(r.height)], c: interactive, e: editable, d: depthOf(e) })
  }
  return JSON.stringify({ title: document.title, location: location.href, truncated, lines })
})()`
}

/**
 * Reads one outline the page answered.
 * @param value - the script's value: the collector's JSON string.
 * @returns the page's title, address, and elements, in document order.
 */
export function readOutline(value: unknown): PageOutline {
  if (typeof value !== 'string') throw new Error('the page answered the outline with something else')
  let parsed: unknown
  try {
    parsed = JSON.parse(value) as unknown
  } catch {
    throw new Error('the page answered the outline with something that is not JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('the outline is not an object')
  const outline = parsed as Record<string, unknown>
  const elements: PageElement[] = []
  for (const one of arrayAt(outline, 'lines', 'outline')) {
    if (one === null || typeof one !== 'object' || Array.isArray(one)) throw new Error('the outline carries an entry that is not an element')
    const entry = one as Record<string, unknown>
    const rawBox = 'b' in entry ? fieldOf(entry, 'b', 'element') : undefined
    let box: readonly [number, number, number, number] | undefined
    if (rawBox !== undefined) {
      if (!Array.isArray(rawBox) || rawBox.length !== 4) throw new Error('an element carries a box that is not four numbers')
      const edges = rawBox.map(edge => typeof edge === 'number' && Number.isFinite(edge) ? Math.round(edge) : Number.NaN)
      if (edges.some(edge => Number.isNaN(edge))) throw new Error('an element carries a box that is not four numbers')
      box = edges as [number, number, number, number]
    }
    const states: string[] = []
    for (const state of arrayAt(entry, 's', 'element')) {
      if (typeof state !== 'string') throw new Error('an element carries a state that is not a word')
      states.push(state)
    }
    const value = 'v' in entry ? stringAt(entry, 'v', 'element') : ''
    const element: PageElement = {
      ref: stringAt(entry, 'r', 'element'),
      role: stringAt(entry, 'role', 'element'),
      name: stringAt(entry, 'n', 'element'),
      states,
      depth: numberAt(entry, 'd', 'element'),
      clickable: booleanAt(entry, 'c', 'element'),
      editable: booleanAt(entry, 'e', 'element'),
    }
    if (value !== '') {
      ;(element as { value?: string }).value = value
    }
    if (box !== undefined) {
      ;(element as { box?: readonly [number, number, number, number] }).box = box
    }
    elements.push(element)
  }
  return {
    title: stringAt(outline, 'title', 'outline'),
    location: stringAt(outline, 'location', 'outline'),
    elements,
    truncated: booleanAt(outline, 'truncated', 'outline'),
  }
}
