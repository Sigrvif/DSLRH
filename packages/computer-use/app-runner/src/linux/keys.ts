/**
 * The keyboard layer of the private desktop: the stable US layout every
 * program sees, the keys a combination names, the plan for typing text, and
 * the layout that adds spare keys for characters the stable layout has none
 * for.
 * @module
 */

/** The modifiers a key combination can hold, as the virtual keyboard carries them. */
export interface Modifiers {
  readonly shift: boolean
  readonly ctrl: boolean
  readonly alt: boolean
  readonly logo: boolean
}

/** One tap: a keycode of the stable layout with its shift state, or a character that needs a spare key. */
export type Tap = { readonly code: number; readonly shift: boolean } | { readonly char: string }

/** One key combination, ready to be tapped on the virtual keyboard. */
export interface Combo extends Modifiers {
  readonly tap: Tap
}

/** The xkb keycode of a key, the kernel code plus 8. */
type Code = number

/** The keys the tools name, and the xkb keycodes the stable layout gives them. */
const NAMED: Readonly<Record<string, Code>> = {
  Return: 36, Enter: 36, Tab: 23, Escape: 9, Esc: 9, BackSpace: 22, Delete: 119, Insert: 118, Home: 110, End: 115,
  Page_Up: 112, PageUp: 112, Page_Down: 117, PageDown: 117, Left: 113, ArrowLeft: 113, Up: 111, ArrowUp: 111,
  Right: 114, ArrowRight: 114, Down: 116, ArrowDown: 116, space: 65, Space: 65,
  F1: 67, F2: 68, F3: 69, F4: 70, F5: 71, F6: 72, F7: 73, F8: 74, F9: 75, F10: 76, F11: 95, F12: 96,
  Shift_L: 50, Control_L: 37, Alt_L: 64, Super_L: 133,
}

/** The keycode of every character the stable US layout types without shift, by row. */
const ROWS: readonly (readonly [chars: string, first: Code])[] = [
  ['1234567890-=', 10], ['qwertyuiop[]', 24], ["asdfghjkl;'", 38], ['zxcvbnm,./', 52], ['\\', 51], ['`', 49],
]

/** What a shifted keystroke types instead. */
const SHIFTED: Readonly<Record<string, string>> = {
  '!': '1', '@': '2', '#': '3', '$': '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0', _: '-', '+': '=',
  '{': '[', '}': ']', '|': '\\', ':': ';', '"': "'", '<': ',', '>': '.', '?': '/', '~': '`',
}

/** The stable layout: the ordinary US one, as the virtual keyboard is set up with. */
export const STABLE_KEYMAP = 'xkb_keymap { xkb_keycodes { include "evdev" }; xkb_types { include "complete" }; '
  + 'xkb_compat { include "complete" }; xkb_symbols { include "pc+us" }; };'

/** The first spare keycode the layout may carry, above every key a real keyboard has. */
export const FIRST_SPARE_CODE = 200

/** How many spare keys one layout may carry. */
export const MAX_SPARES = 48

const MODIFIER_WORDS: Readonly<Record<string, keyof Modifiers>> = {
  ctrl: 'ctrl', control: 'ctrl', shift: 'shift', alt: 'alt', logo: 'logo', meta: 'logo', super: 'logo', win: 'logo',
}

/** The keycode that types one character without shift, when the stable layout has it. */
function baseCode(char: string): Code | undefined {
  for (const [chars, first] of ROWS) {
    const at = chars.indexOf(char)
    if (at >= 0) return first + at
  }
  return undefined
}

/** The code point of a character, which every character of a string has. */
function point(char: string): number {
  return Number(char.codePointAt(0))
}

/** The tap of one character of text: a keycode, or the character itself when only a spare can type it. */
function tapOf(char: string): Tap {
  // The space keycode, which the stable layout carries like every named key above.
  if (char === ' ') return { code: 65, shift: false }
  const shiftedFrom = SHIFTED[char]
  const plain = shiftedFrom ?? char.toLowerCase()
  const base = baseCode(plain)
  if (base === undefined) {
    // A character only a spare key can type — unless it controls something, which no key here types.
    if (point(char) < 32 || point(char) === 127) throw new Error(`The keyboard cannot type ${JSON.stringify(char)}.`)
    return { char }
  }
  return { code: base, shift: shiftedFrom !== undefined || char !== plain }
}

/**
 * The keys that type one text, left to right, and the characters that need a spare key each.
 * @param text - the text, as on a keyboard.
 * @returns one tap per character, and the characters without a stable key, in first-use order.
 */
export function planType(text: string): { steps: readonly Tap[]; spares: readonly string[] } {
  const steps: Tap[] = []
  const spares: string[] = []
  for (const char of text) {
    const tap = tapOf(char)
    steps.push(tap)
    if ('char' in tap && !spares.includes(tap.char)) spares.push(tap.char)
  }
  return { steps, spares }
}

/**
 * The keycode of a modifier named on its own — `ctrl`, `shift`, `alt`, `logo` — when it is one.
 * @param name - the name the panel sent.
 * @returns the modifier key's xkb keycode, or undefined when the name is not a bare modifier.
 */
export function modifierKey(name: string): number | undefined {
  const bare = MODIFIER_WORDS[name.toLowerCase()]
  if (bare === undefined) return undefined
  const held: Readonly<Record<string, number>> = { ctrl: 37, shift: 50, alt: 64, logo: 133 }
  return held[bare]
}

/**
 * One key combination, written as the tools take it: `Return`, `ctrl+s`, `alt+F4`, `shift+Page_Up`.
 * @param key - the combination to press.
 * @returns the combination with its modifiers and its tap.
 */
export function planKey(key: string): Combo {
  const modifiers: { shift: boolean; ctrl: boolean; alt: boolean; logo: boolean } = {
    shift: false, ctrl: false, alt: false, logo: false,
  }
  let name: string | undefined
  // A one-code-unit key stands alone: the separator would swallow a literal plus.
  if (key.length === 1) {
    name = key
  } else {
    for (const part of key.split('+').filter(part => part.length > 0)) {
      const word = MODIFIER_WORDS[part.toLowerCase()]
      if (word !== undefined) {
        modifiers[word] = true
        continue
      }
      if (name !== undefined) throw new Error(`"${key}" is more than one key.`)
      name = part
    }
  }
  if (name === undefined) throw new Error('A key combination needs a key.')
  const named = NAMED[name]
  if (named !== undefined) return { ...modifiers, tap: { code: named, shift: modifiers.shift } }
  if (name.length <= 2) {
    const tap = tapOf(name)
    return { ...modifiers, tap: 'char' in tap ? tap : { ...tap, shift: tap.shift || modifiers.shift } }
  }
  throw new Error(`There is no key named "${name}".`)
}

/** The Unicode keysym of one character, as an xkb symbols line takes it. */
function keysym(char: string): string {
  return `U${point(char).toString(16).toUpperCase().padStart(4, '0')}`
}

/**
 * The layout that adds one spare key per character, on top of the stable one.
 * @param spares - the characters, one spare key each, in keycode order.
 * @returns the keymap text, as the virtual keyboard takes it.
 */
export function keymapWith(spares: readonly string[]): string {
  if (spares.length > MAX_SPARES) throw new Error(`At most ${MAX_SPARES} characters without a stable key can be typed in one go.`)
  const codes = spares.map((_, index) => `<S${index}> = ${FIRST_SPARE_CODE + index};`).join(' ')
  const symbols = spares
    .map((char, index) => `key <S${index}> { [ ${keysym(char)}, ${keysym(char)} ] };`)
    .join(' ')
  if (spares.length === 0) return STABLE_KEYMAP
  return 'xkb_keymap { xkb_keycodes { include "evdev" '
    + `${codes} }; xkb_types { include "complete" }; xkb_compat { include "complete" }; `
    + `xkb_symbols { include "pc+us" ${symbols} }; };`
}

/**
 * The keycode that taps one spare character.
 * @param spares - the characters the layout carries, in keycode order.
 * @param char - the character to tap.
 * @returns the spare key's xkb keycode, or undefined when the layout carries none for it.
 */
export function spareCode(spares: readonly string[], char: string): number | undefined {
  const at = spares.indexOf(char)
  return at < 0 ? undefined : FIRST_SPARE_CODE + at
}
