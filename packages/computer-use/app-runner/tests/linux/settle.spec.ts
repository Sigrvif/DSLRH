/**
 * The wait after typing: the poll stops as soon as the value lands, gives up
 * at the deadline without failing, and swallows an unreadable tree.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TYPE_SETTLE_MS, TYPE_SETTLE_POLL_MS, waitForTypedValue, type TypedNode } from '../../src/linux/settle.ts'

describe('the wait after typing', () => {
  afterEach(() => { vi.useRealTimers() })

  it('returns as soon as an editable element carries the text', async () => {
    const reads: TypedNode[][] = [
      [{ editable: true, value: '' }],
      [{ editable: true, value: '12' }],
      [{ editable: true, value: '128' }],
    ]
    const read = vi.fn(async () => reads.shift() ?? [])
    await expect(waitForTypedValue(read, '128')).resolves.toBe(true)
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('ignores elements that are not editable, or whose value does not carry the text', async () => {
    const read = vi.fn(async () => ([
      { editable: false, value: '128' },
      { editable: true, value: '12' },
      { editable: true },
    ]))
    vi.useFakeTimers()
    const pending = waitForTypedValue(read, '128', 100, 10)
    await vi.advanceTimersByTimeAsync(100)
    await expect(pending).resolves.toBe(false)
    expect(read.mock.calls.length).toBeGreaterThan(1)
  })

  it('settles at once for empty text and never reads', async () => {
    const read = vi.fn(async () => [] as TypedNode[])
    await expect(waitForTypedValue(read, '')).resolves.toBe(true)
    expect(read).not.toHaveBeenCalled()
  })

  it('gives up at the deadline without failing the action', async () => {
    vi.useFakeTimers()
    const read = vi.fn(async () => ([{ editable: true, value: 'other' }]))
    const pending = waitForTypedValue(read, '128', 60, 20)
    await vi.advanceTimersByTimeAsync(200)
    await expect(pending).resolves.toBe(false)
  })

  it('ends on an unreadable tree instead of throwing', async () => {
    const read = vi.fn(async (): Promise<TypedNode[]> => { throw new Error('the tree is gone') })
    await expect(waitForTypedValue(read, '128')).resolves.toBe(false)
  })

  it('carries the production bounds as its defaults', async () => {
    vi.useFakeTimers()
    const read = vi.fn(async (): Promise<TypedNode[]> => { throw new Error('read once') })
    await waitForTypedValue(read, '128')
    expect(read).toHaveBeenCalledTimes(1)
    expect(TYPE_SETTLE_MS).toBe(800)
    expect(TYPE_SETTLE_POLL_MS).toBe(50)
  })
})
