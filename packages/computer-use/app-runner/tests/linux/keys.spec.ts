/**
 * The keyboard layer: which keys a combination names, what typing a text
 * taps, which characters need a spare key, and the layout that carries them.
 */
import { describe, expect, it } from 'vitest'
import {
  FIRST_SPARE_CODE,
  MAX_SPARES,
  STABLE_KEYMAP,
  keymapWith,
  planKey,
  planType,
  spareCode,
} from '../../src/linux/keys.ts'

describe('the keys of a combination', () => {
  it('names the keys of the stable layout', () => {
    expect(planKey('Return')).toEqual({ shift: false, ctrl: false, alt: false, logo: false, tap: { code: 36, shift: false } })
    expect(planKey('Enter')).toEqual(planKey('Return'))
    expect(planKey('Esc')).toEqual(planKey('Escape'))
    expect(planKey('PageUp')).toEqual(planKey('Page_Up'))
    expect(planKey('Left')).toMatchObject({ tap: { code: 113 } })
    expect(planKey('ArrowDown')).toMatchObject({ tap: { code: 116 } })
    expect(planKey('space')).toMatchObject({ tap: { code: 65 } })
    expect(planKey('F12')).toMatchObject({ tap: { code: 96 } })
    expect(planKey('BackSpace')).toMatchObject({ tap: { code: 22 } })
    expect(planKey('Delete')).toMatchObject({ tap: { code: 119 } })
    expect(planKey('Insert')).toMatchObject({ tap: { code: 118 } })
    expect(planKey('Home')).toMatchObject({ tap: { code: 110 } })
    expect(planKey('End')).toMatchObject({ tap: { code: 115 } })
  })

  it('reads the modifiers of a combination, in any spelling', () => {
    expect(planKey('ctrl+s')).toEqual({ shift: false, ctrl: true, alt: false, logo: false, tap: { code: 39, shift: false } })
    expect(planKey('Control+s')).toEqual(planKey('ctrl+s'))
    expect(planKey('shift+Tab')).toMatchObject({ shift: true, tap: { code: 23, shift: true } })
    expect(planKey('alt+F4')).toMatchObject({ alt: true, tap: { code: 70 } })
    expect(planKey('logo+l')).toMatchObject({ logo: true })
    expect(planKey('meta+l')).toEqual(planKey('logo+l'))
    expect(planKey('super+l')).toEqual(planKey('logo+l'))
    expect(planKey('win+l')).toEqual(planKey('logo+l'))
    expect(planKey('ctrl+shift+Escape')).toEqual({ shift: true, ctrl: true, alt: false, logo: false, tap: { code: 9, shift: true } })
    expect(planKey('A')).toEqual({ shift: false, ctrl: false, alt: false, logo: false, tap: { code: 38, shift: true } })
    expect(planKey('5')).toMatchObject({ tap: { code: 14, shift: false } })
    expect(planKey(':')).toEqual({ shift: false, ctrl: false, alt: false, logo: false, tap: { code: 47, shift: true } })
    expect(planKey('+')).toMatchObject({ tap: { code: 21, shift: true } })
  })

  it('refuses what is not one key', () => {
    expect(() => planKey('ctrl+alt+Delete+x')).toThrow('"ctrl+alt+Delete+x" is more than one key.')
    expect(() => planKey('')).toThrow('A key combination needs a key.')
    expect(() => planKey('ctrl+')).toThrow('A key combination needs a key.')
    expect(() => planKey('Pause')).toThrow('There is no key named "Pause".')
    expect(() => planKey('\n')).toThrow('The keyboard cannot type "\\n".')
    expect(planKey('é')).toMatchObject({ tap: { char: 'é' } })
  })

  it('sends an unstated key as itself', () => {
    // A bare Shift_L is a key like any other, not a modifier of nothing.
    expect(planKey('Shift_L')).toEqual({ shift: false, ctrl: false, alt: false, logo: false, tap: { code: 50, shift: false } })
  })
})

describe('the plan for typing a text', () => {
  it('taps what the stable layout has, and marks the rest as spares', () => {
    const { steps, spares } = planType('Hi!')
    expect(steps).toEqual([
      { code: 43, shift: true }, { code: 31, shift: false }, { code: 10, shift: true },
    ])
    expect(spares).toEqual([])
    const unicode = planType('héllo 中文!')
    expect(unicode.steps[1]).toEqual({ char: 'é' })
    expect(unicode.steps[6]).toEqual({ char: '中' })
    expect(unicode.spares).toEqual(['é', '中', '文'])
    const repeats = planType('ééé')
    expect(repeats.spares).toEqual(['é'])
  })

  it('types every shifted character the layout carries', () => {
    const { steps } = planType('~!@#$%^&*()_+{}|:"<>?`\\[]\',./-=')
    expect(steps.every(step => 'code' in step)).toBe(true)
  })

  it('refuses a character nothing can type', () => {
    expect(() => planType('\t')).toThrow('The keyboard cannot type "\\t".')
    expect(() => planKey('\t')).toThrow('The keyboard cannot type "\\t".')
  })
})

describe('the layout with spare keys', () => {
  it('is the stable one when nothing needs a spare', () => {
    expect(keymapWith([])).toBe(STABLE_KEYMAP)
  })

  it('adds one spare key per character, typed with or without shift', () => {
    const keymap = keymapWith(['é', '中'])
    expect(keymap).toContain('<S0> = 200; <S1> = 201;')
    expect(keymap).toContain('key <S0> { [ U00E9, U00E9 ] };')
    expect(keymap).toContain('key <S1> { [ U4E2D, U4E2D ] };')
    expect(spareCode(['é', '中'], '中')).toBe(FIRST_SPARE_CODE + 1)
    expect(spareCode(['é'], '中')).toBeUndefined()
  })

  it('carries an astral character as its code point', () => {
    expect(keymapWith(['𝕏'])).toContain('U1D54F')
  })

  it('refuses to carry more spares than keys exist', () => {
    const many = Array.from({ length: MAX_SPARES + 1 }, (_, index) => String.fromCharCode(0x0300 + index))
    expect(() => keymapWith(many)).toThrow('At most 48 characters without a stable key can be typed in one go.')
  })
})
