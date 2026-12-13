/**
 * @vitest-environment jsdom
 * The Apps model: status and frame polling at the two paces, the selection,
 * the user's actions, and the quiet failures.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppsModel, ACTIVE_QUIET_MS, FRAME_ACTIVE_MS, FRAME_IDLE_MS, STATUS_MS, type AppsModelServices } from '../src/client/model.ts'
import type { AppsStatus } from '@deepseek-ai/dsh-app-runner/types'

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10])

/** One status the fake host answers with. */
function statusWith(targets: Partial<{ name: string; kind: 'app' | 'page' }>[] = []): AppsStatus {
  return {
    targets: targets.map(one => ({ name: one.name ?? 'app', title: one.name ?? 'app', kind: one.kind ?? 'app', width: 800, height: 600, canShow: (one.kind ?? 'app') === 'page' })),
    log: [],
  }
}

/** A services fake with recorded calls and scriptable frames. */
function fakeServices(status: AppsStatus = statusWith([{ name: 'notepad' }])): AppsModelServices & {
  asked: string[]
  queue: Array<() => Promise<{ png: Uint8Array; width: number; height: number }>>
  failStatus: boolean
} {
  const asked: string[] = []
  const queue: Array<() => Promise<{ png: Uint8Array; width: number; height: number }>> = []
  const state = { failStatus: false }
  return {
    asked,
    queue,
    get failStatus() { return state.failStatus },
    set failStatus(value: boolean) { state.failStatus = value },
    async status(request) {
      asked.push(`status:${request.sessionId}`)
      if (state.failStatus) throw new Error('dead')
      return status
    },
    async frame(request) {
      asked.push(`frame:${request.app}`)
      const next = queue.shift()
      if (next === undefined) return { png: PNG, width: 800, height: 600 }
      return await next()
    },
    async show(request) { asked.push(`show:${request.app}`) },
    async hide(request) { asked.push(`hide:${request.app}`) },
    async stop(request) { asked.push(`stop:${request.app}`) },
    async input(request) { asked.push(`input:${request.app}:${request.event.type}`) },
  }
}

/** Url bookkeeping fakes, since jsdom has no blob urls. */
function urlFakes(): { created: string[]; revoked: string[]; create: (blob: Blob) => string; revoke: (url: string) => void } {
  const created: string[] = []
  const revoked: string[] = []
  let next = 0
  return {
    created,
    revoked,
    create: (blob: Blob) => {
      const url = `blob:${next++}`
      created.push(url)
      void blob
      return url
    },
    revoke: (url: string) => {
      created.splice(created.indexOf(url), 1)
      revoked.push(url)
    },
  }
}


/** A clock the tests drive, in step with the fake timers. */
function drivenClock(start = 10_000): { now: () => number; advance(ms: number): void } {
  let value = start
  return { now: () => value, advance: (ms) => { value += ms } }
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })


/** Advances the driven clock and the fake timers in lockstep, tick by tick. */
async function tick(clock: { advance(ms: number): void }, ms: number, times: number): Promise<void> {
  for (let at = 0; at < times; at++) {
    clock.advance(ms)
    await vi.advanceTimersByTimeAsync(ms)
  }
}

describe('the polling loops', () => {
  it('refreshes the status every couple of seconds and the frame at the quiet pace', async () => {
    const services = fakeServices()
    const urls = urlFakes()
    const clock = drivenClock()
    const model = new AppsModel('s1', services, urls.revoke, urls.create, clock.now)
    const stop = model.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(model.getSnapshot().selected).toBe('notepad')
    expect(model.getSnapshot().frame?.url).toBe('blob:0')
    expect(services.asked.filter(one => one.startsWith('status')).length).toBe(1)
    await vi.advanceTimersByTimeAsync(STATUS_MS)
    expect(services.asked.filter(one => one.startsWith('status')).length).toBe(2)
    const framesQuiet = services.asked.filter(one => one.startsWith('frame')).length
    clock.advance(FRAME_IDLE_MS)
    await vi.advanceTimersByTimeAsync(FRAME_IDLE_MS)
    expect(services.asked.filter(one => one.startsWith('frame')).length).toBe(framesQuiet + 1)
    stop()
    const after = services.asked.length
    clock.advance(STATUS_MS * 2)
    await vi.advanceTimersByTimeAsync(STATUS_MS * 2)
    expect(services.asked.length).toBe(after)
  })

  it('speeds the frames up while the user interacts, and settles back after the quiet window', async () => {
    const services = fakeServices()
    const urls = urlFakes()
    const clock = drivenClock()
    const model = new AppsModel('s1', services, urls.revoke, urls.create, clock.now)
    const stop = model.start()
    await vi.advanceTimersByTimeAsync(0)
    const count = () => services.asked.filter(one => one.startsWith('frame')).length
    // Quiet: one frame per idle window.
    const quietA = count()
    clock.advance(FRAME_IDLE_MS)
    await vi.advanceTimersByTimeAsync(FRAME_IDLE_MS)
    expect(count() - quietA).toBe(1)
    // Interacting: every active tick fetches.
    model.interact()
    const afterInteract = count()
    await tick(clock, FRAME_ACTIVE_MS, 4)
    expect(count() - afterInteract).toBeGreaterThanOrEqual(3)
    // Long after the last interaction, the pace has fallen back to quiet.
    clock.advance(ACTIVE_QUIET_MS)
    await vi.advanceTimersByTimeAsync(ACTIVE_QUIET_MS)
    const settledA = count()
    clock.advance(FRAME_IDLE_MS)
    await vi.advanceTimersByTimeAsync(FRAME_IDLE_MS)
    expect(count() - settledA).toBeLessThanOrEqual(1)
    stop()
  })

  it('drops the frame and marks itself offline when the browser stops answering', async () => {
    let fail = false
    const services = fakeServices()
    services.frame = async (request) => {
      void request
      if (fail) throw new Error('gone')
      return { png: PNG, width: 800, height: 600 }
    }
    const urls = urlFakes()
    const clock = drivenClock()
    const model = new AppsModel('s1', services, urls.revoke, urls.create, clock.now)
    const stop = model.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(model.getSnapshot().offline).toBe(false)
    expect(model.getSnapshot().frame?.url).toBe('blob:0')
    clock.advance(FRAME_IDLE_MS)
    await vi.advanceTimersByTimeAsync(FRAME_IDLE_MS)
    expect(model.getSnapshot().frame?.url).toBe('blob:1')
    fail = true
    await tick(clock, FRAME_IDLE_MS, 2)
    expect(model.getSnapshot().offline).toBe(true)
    expect(model.getSnapshot().frame).toBeUndefined()
    // Both replaced and dropped urls were revoked.
    expect(urls.revoked).toEqual(['blob:0', 'blob:1'])
    fail = false
    await tick(clock, FRAME_IDLE_MS, 1)
    expect(model.getSnapshot().offline).toBe(false)
    expect(model.getSnapshot().frame?.url).toBe('blob:2')
    stop()
  })

  it('keeps the last status when the status call fails', async () => {
    const services = fakeServices()
    const urls = urlFakes()
    const model = new AppsModel('s1', services, urls.revoke, urls.create)
    const stop = model.start()
    await vi.advanceTimersByTimeAsync(0)
    const before = model.getSnapshot().status
    services.failStatus = true
    await vi.advanceTimersByTimeAsync(STATUS_MS)
    expect(model.getSnapshot().status).toBe(before)
    stop()
  })

  it('shows nothing when the session has no targets', async () => {
    const services = fakeServices(statusWith([]))
    const model = new AppsModel('s1', services, urlFakes().revoke, urlFakes().create)
    const stop = model.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(model.getSnapshot().selected).toBeUndefined()
    expect(model.getSnapshot().frame).toBeUndefined()
    expect(services.asked.filter(one => one.startsWith('frame'))).toHaveLength(0)
    stop()
  })
})

describe('the selection and the actions', () => {
  it('selects a target, keeps it across refreshes, and falls back to the first', async () => {
    const services = fakeServices(statusWith([{ name: 'notepad' }, { name: 'page', kind: 'page' }]))
    const model = new AppsModel('s1', services, urlFakes().revoke, urlFakes().create)
    const stop = model.start()
    await vi.advanceTimersByTimeAsync(0)
    model.select('page')
    expect(model.getSnapshot().selected).toBe('page')
    expect(model.selected).toBe('page')
    await vi.advanceTimersByTimeAsync(STATUS_MS)
    expect(model.getSnapshot().selected).toBe('page')
    model.select('gone')
    await vi.advanceTimersByTimeAsync(STATUS_MS)
    expect(model.getSnapshot().selected).toBe('notepad')
    stop()
  })

  it('runs the user\'s actions against the named target and refreshes afterwards', async () => {
    const services = fakeServices()
    const model = new AppsModel('s1', services, urlFakes().revoke, urlFakes().create)
    const stop = model.start()
    await vi.advanceTimersByTimeAsync(0)
    await model.show('notepad')
    await model.hide('notepad')
    await model.showTab('notepad')
    await model.stopTarget('notepad')
    await model.input('notepad', { type: 'pointerMove', x: 3, y: 4 })
    expect(services.asked).toContain('show:notepad')
    expect(services.asked).toContain('hide:notepad')
    expect(services.asked).toContain('show:notepad')
    expect(services.asked).toContain('stop:notepad')
    expect(services.asked).toContain('input:notepad:pointerMove')
    stop()
  })

  it('pokes out of band, and a second stop is quiet', async () => {
    const services = fakeServices()
    const model = new AppsModel('s1', services, urlFakes().revoke, urlFakes().create)
    const stop = model.start()
    await vi.advanceTimersByTimeAsync(0)
    const before = services.asked.length
    model.poke()
    await vi.advanceTimersByTimeAsync(0)
    expect(services.asked.length).toBeGreaterThan(before)
    stop()
    stop()
    // After the stop, a poke does nothing.
    const after = services.asked.length
    model.poke()
    await vi.advanceTimersByTimeAsync(0)
    expect(services.asked.length).toBe(after)
    // A second start after a stop restarts the loops cleanly.
    const restart = model.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(services.asked.length).toBeGreaterThan(after)
    restart()
    // stop() before the first flush leaves nothing ticking.
    const fresh = new AppsModel('s1', services, () => {}, () => 'u')
    fresh.start()()
    await vi.advanceTimersByTimeAsync(STATUS_MS * 3)
    expect(services.asked.filter(one => one.startsWith('status')).length).toBeLessThan(6)
  })
})
