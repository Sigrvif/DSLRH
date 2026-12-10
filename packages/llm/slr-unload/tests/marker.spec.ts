/** fork(slr-unload): the marker line and its insertion before trailing status markers. */
import { describe, expect, it } from 'vitest'
import { insertBeforeTrailingMarkers, unloadMarkerLine } from '../src/marker.ts'

describe('marker insertion', () => {
  it('inserts before the trailing exit marker so the exit code stays last', () => {
    const text = 'out\n[exit code: 2]'
    expect(insertBeforeTrailingMarkers(text, '[model unloaded]')).toBe('out\n[model unloaded]\n[exit code: 2]')
  })

  it('inserts before the whole trailing marker block', () => {
    const text = 'out\n[stderr]\nerr\n[stopped: someone]\n[exit code: 0]'
    expect(insertBeforeTrailingMarkers(text, '[model unloaded]'))
      .toBe('out\n[stderr]\nerr\n[model unloaded]\n[stopped: someone]\n[exit code: 0]')
  })

  it('inserts into a result with no markers at the very end', () => {
    expect(insertBeforeTrailingMarkers('out', '[model unloaded]')).toBe('out\n[model unloaded]')
    expect(insertBeforeTrailingMarkers('', '[model unloaded]')).toBe('\n[model unloaded]')
  })

  it('does not mistake body text for a marker unless it is the trailing block', () => {
    const text = '[exit code: 9] printed mid-run\nmore output\n[exit code: 0]'
    expect(insertBeforeTrailingMarkers(text, '[model unloaded]'))
      .toBe('[exit code: 9] printed mid-run\nmore output\n[model unloaded]\n[exit code: 0]')
  })

  it('names each reason', () => {
    expect(unloadMarkerLine('flag', '')).toContain('you asked for it')
    expect(unloadMarkerLine('gpu', '')).toContain('GPU')
    expect(unloadMarkerLine('reserve', '')).toContain('reserve')
    expect(unloadMarkerLine('pace', '')).toContain('about to run out')
    expect(unloadMarkerLine('failed', 'the runtime answered 503')).toContain('the runtime answered 503')
  })
})
