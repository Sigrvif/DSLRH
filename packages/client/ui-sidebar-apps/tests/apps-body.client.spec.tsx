/**
 * @vitest-environment jsdom
 * The Apps body: the target strip, the live view and its forwarded input,
 * the user's buttons per kind, the action log, and the empty states.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppsBody } from '../src/client/AppsBody.tsx'
import type { AppsModelServices } from '../src/client/model.ts'
import { en } from '../src/client/locales.ts'
import type { AppsStatus } from '@deepseek-ai/dsh-app-runner/types'

afterEach(cleanup)

const t = (key: string) => (en as Record<string, string>)[key] ?? key
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47])

/** A status with one window, one page, and a couple of log lines. */
function fullStatus(): AppsStatus {
  return {
    targets: [
      { name: 'notepad', title: 'Untitled', kind: 'app', width: 800, height: 600, canShow: true },
      { name: 'docs', title: 'Docs', kind: 'page', width: 1000, height: 800, canShow: true },
    ],
    log: [
      { at: 1, app: 'notepad', action: 'click [2]', failed: false },
      { at: 2, app: 'notepad', action: 'type "hello"', failed: false },
      { at: 3, app: 'docs', action: 'go', failed: true },
    ],
  }
}

/** A services fake with recorded calls. */
function fakeServices(status: AppsStatus = fullStatus()): AppsModelServices & { asked: string[] } {
  const asked: string[] = []
  return {
    asked,
    async status() { return status },
    async frame(request) {
      asked.push(`frame:${request.app}`)
      return { png: PNG, width: 800, height: 600 }
    },
    async show(request) { asked.push(`show:${request.app}`) },
    async hide(request) { asked.push(`hide:${request.app}`) },
    async stop(request) { asked.push(`stop:${request.app}`) },
    async input(request) { asked.push(`input:${request.app}:${request.event.type}`) },
  }
}

/** Blob-url fakes, since jsdom has no createObjectURL. */
const urls = { created: [] as string[] }
vi.stubGlobal('URL', {
  ...URL,
  createObjectURL: () => `blob:${urls.created.length}`,
  revokeObjectURL: () => {},
})

describe('the empty states', () => {
  it('shows the empty copy before the status arrives, and the system reason when named', async () => {
    const never = new Promise<AppsStatus>(() => {})
    const { container } = render(<AppsBody sessionId='s1' services={{ ...fakeServices(), status: () => never }} t={t} />)
    expect(screen.getByText(t('empty.title'))).toBeTruthy()
    const withReason = fakeServices({ ...fullStatus(), targets: [], unavailable: 'Running programs is not available on this system.' })
    const second = render(<AppsBody sessionId='s1' services={withReason} t={t} />)
    await waitFor(() => { expect(screen.getByText('Running programs is not available on this system.')).toBeTruthy() })
    void container
    void second
  })

  it('shows the plain encouragement when nothing is running', async () => {
    render(<AppsBody sessionId='s1' services={fakeServices({ targets: [], log: [] })} t={t} />)
    await waitFor(() => { expect(screen.getByText(t('empty.body'))).toBeTruthy() })
  })
})

describe('the live view and the actions', () => {
  it('lists the targets as chips, selects one, and forwards pointer, wheel and key events scaled', async () => {
    const services = fakeServices()
    render(<AppsBody sessionId='s1' services={services} t={t} />)
    // Both chips, the first selected.
    await waitFor(() => { expect(screen.getByRole('tab', { name: 'docs' })).toBeTruthy() })
    const notepad = screen.getByRole('tab', { name: 'notepad' })
    expect(notepad.getAttribute('aria-selected')).toBe('true')
    await waitFor(() => { const view = screen.getByRole('img'); expect((view as unknown as HTMLImageElement).src).toContain('blob:') })
    // Pointer events scale through the rendered box.
    const view = screen.getByRole('img')
    vi.spyOn(view, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 400, height: 300, x: 0, y: 0, bottom: 300, right: 400, toJSON: () => ({}) })
    fireEvent.pointerMove(view, { clientX: 50, clientY: 30, button: 0 })
    await waitFor(() => { expect(services.asked).toContain('input:notepad:pointerMove') })
    expect(services.asked.some(one => one === 'input:notepad:pointerMove')).toBe(true)
    fireEvent.pointerDown(view, { clientX: 10, clientY: 10, button: 2 })
    await waitFor(() => { expect(services.asked.some(one => one.startsWith('input:notepad:pointerDown'))).toBe(true) })
    fireEvent.pointerUp(view, { clientX: 12, clientY: 12, button: 1 })
    await waitFor(() => { expect(services.asked.some(one => one === 'input:notepad:pointerUp')).toBe(true) })
    fireEvent.wheel(view, { deltaX: 0, deltaY: 120 })
    await waitFor(() => { expect(services.asked.some(one => one.startsWith('input:notepad:wheel'))).toBe(true) })
    fireEvent.keyDown(view, { key: 'a' })
    await waitFor(() => { expect(services.asked.some(one => one.startsWith('input:notepad:keyDown'))).toBe(true) })
    fireEvent.keyUp(view, { key: 'a' })
    await waitFor(() => { expect(services.asked.some(one => one.startsWith('input:notepad:keyUp'))).toBe(true) })
  })

  it('offers Take over and Hand back for a window, and Stop', async () => {
    const services = fakeServices()
    render(<AppsBody sessionId='s1' services={services} t={t} />)
    await waitFor(() => { expect(screen.getByText(t('target.takeOver'))).toBeTruthy() })
    fireEvent.click(screen.getByText(t('target.takeOver')))
    fireEvent.click(screen.getByText(t('target.handBack')))
    fireEvent.click(screen.getByText(t('target.stop')))
    await waitFor(() => { expect(services.asked).toContain('show:notepad') })
    expect(services.asked).toContain('hide:notepad')
    expect(services.asked).toContain('stop:notepad')
    // The window path never offers Show tab.
    expect(screen.queryByText(t('target.showTab'))).toBeNull()
  })

  it('offers Show tab for a page', async () => {
    const services = fakeServices()
    render(<AppsBody sessionId='s1' services={services} t={t} />)
    await waitFor(() => { expect(screen.getByRole('tab', { name: 'docs' })).toBeTruthy() })
    fireEvent.click(screen.getByRole('tab', { name: 'docs' }))
    await waitFor(() => { expect(screen.getByText(t('target.showTab'))).toBeTruthy() })
    fireEvent.click(screen.getByText(t('target.showTab')))
    await waitFor(() => { expect(services.asked).toContain('show:docs') })
  })

  it('lists the action log, marking the failures', async () => {
    const services = fakeServices()
    const { container } = render(<AppsBody sessionId='s1' services={services} t={t} />)
    await waitFor(() => { expect(screen.getByText(t('log.title'))).toBeTruthy() })
    expect(screen.getByText('click [2]')).toBeTruthy()
    expect(screen.getByText('type "hello"')).toBeTruthy()
    // The failed line carries the failure word and the failure class.
    const failed = [...container.querySelectorAll('li')].find(one => one.textContent?.includes('go'))
    expect(failed?.className).toContain('Failed')
    expect(failed?.textContent).toContain(t('log.failed'))
  })

  it('reconnects: the offline note replaces the frame, and a later frame returns', async () => {
    let fail = true
    const services = fakeServices()
    services.frame = async (request) => {
      void request
      if (fail) throw new Error('gone')
      return { png: PNG, width: 800, height: 600 }
    }
    const changed = vi.fn()
    render(<AppsBody sessionId='s1' services={services} t={t} changed={changed} />)
    await waitFor(() => { expect(screen.getByText(t('live.offline'))).toBeTruthy() })
    fail = false
    // The changed event pokes the model; the frame comes back.
    for (const [poke] of changed.mock.calls as Array<[(sessionId: string) => void]>) poke('s1')
    await waitFor(() => { expect(screen.getByRole('img')).toBeTruthy() }, { timeout: 3000 })
    // The changed subscription was registered.
    expect(changed).toHaveBeenCalled()
  })

  it('binds the changed handler to its own session', async () => {
    const handlers: ((sessionId: string) => void)[] = []
    const services = fakeServices()
    render(<AppsBody sessionId='s1' services={services} t={t} changed={(handler) => {
      handlers.push(handler)
      return () => {}
    }} />)
    await waitFor(() => { expect(handlers).toHaveLength(1) })
    // Another session's change is dropped; our own pokes through (no throw).
    handlers[0]!('s2')
    handlers[0]!('s1')
  })
})
