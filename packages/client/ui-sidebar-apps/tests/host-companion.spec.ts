/** The host companion: a mount stub for the Client loader. */
import { describe, expect, it } from 'vitest'
import { apply } from '../src/index.ts'

describe('the host companion', () => {
  it('mounts as a no-op', () => {
    // The call returns void by design; the expectation is that it does not throw.
    expect(() => { apply() }).not.toThrow()
  })
})
