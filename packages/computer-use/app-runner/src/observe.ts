/**
 * The observation text the model reads, and the check that keeps element
 * numbers honest between one look and the next.
 * @module
 */

import type { Element, Observation } from './types.ts'

/** Longest name or value shown for one element. */
export const MAX_TEXT = 160

/** Most characters one observation's text may have. */
export const MAX_OBSERVATION_CHARS = 24_000

/** States that change what the model should do; the rest is toolkit detail. */
const STATES: ReadonlySet<string> = new Set([
  'checked', 'disabled', 'editable', 'expanded', 'focused', 'modal', 'pressed', 'read-only', 'selected',
])

/**
 * Whitespace-collapsed text, cut to `max` characters with an ellipsis.
 * @param text - the text as the program reports it.
 * @param max - the most characters the result may have.
 * @returns the cleaned text: whole when it fits, cut and ending in `…` when it does not.
 */
export function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`
}

/**
 * One element as the model reads it, without its number.
 * @param element - the element to describe.
 * @returns its role, name, value, the states that matter, and its box when it has one.
 */
export function describe(element: Element): string {
  const name = element.name ? ` ${JSON.stringify(clip(element.name, MAX_TEXT))}` : ''
  const value = element.value !== undefined && element.value !== element.name
    ? ` = ${JSON.stringify(clip(element.value, MAX_TEXT))}`
    : ''
  const states = element.states.filter(state => STATES.has(state))
  const box = element.box ? ` @ ${element.box.x},${element.box.y} ${element.box.width}x${element.box.height}` : ''
  return `${element.role}${name}${value}${states.length > 0 ? ` (${states.join(' ')})` : ''}${box}`
}

/**
 * The first line of an observation.
 * @param observation - the observation to head.
 * @returns the kind and name of the target, its title, and for a web page its address.
 */
export function header(observation: Observation): string {
  const scope = observation.scope === undefined ? '' : ` — inside ${observation.scope}`
  const location = observation.location === undefined ? '' : ` — ${observation.location}`
  const title = `${observation.kind === 'page' ? '' : 'window '}${JSON.stringify(clip(observation.title, MAX_TEXT))}`
  return `${observation.kind} ${JSON.stringify(observation.app)} — ${title}${location}${scope}`
}

/**
 * The text of an observation: a header, then one numbered line per element in
 * document order, then a note when elements were left out.
 * @param observation - the observation to render.
 * @returns the header, one numbered line per element, and a note when elements were left out.
 */
export function render(observation: Observation): string {
  const first = header(observation)
  const lines: string[] = [first]
  if (observation.elements.length === 0) {
    lines.push(observation.scope === undefined
      ? 'It shows nothing that can be described as elements.'
      : 'Nothing is inside this element.')
  }
  let size = first.length
  let cut = false
  for (const [index, element] of observation.elements.entries()) {
    const line = `[${index + 1}] ${'  '.repeat(Math.min(element.depth, 12))}${describe(element)}`
    if (size + line.length > MAX_OBSERVATION_CHARS) {
      cut = true
      break
    }
    lines.push(line)
    size += line.length + 1
  }
  const left = observation.elements.length - (lines.length - 1)
  if (cut || observation.truncated) {
    lines.push(`… ${left > 0 && !observation.truncated ? `${left} more elements not shown. ` : ''}The list is incomplete: look inside one element above with app_look { element }.`)
  }
  return lines.join('\n')
}

/**
 * Whether `index` names the same element in both observations.
 * @param seen - the element as the model last saw it.
 * @param now - the element at the same number now.
 * @returns whether reference, role, and name all still match.
 */
export function sameElement(seen: Element, now: Element): boolean {
  return seen.ref === now.ref && seen.role === now.role && seen.name === now.name
}
