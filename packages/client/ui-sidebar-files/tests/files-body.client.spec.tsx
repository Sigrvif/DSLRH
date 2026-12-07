// fork(upstream-port): the search tests of the adapted Files tab search field (2.4.39).
// @vitest-environment jsdom
/** File-tree presentation, with its search, over controlled directory watches, deferred listings, and deferred searches. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { makeTranslate, RemoteError } from '@deepseek-ai/dsh-client-test-runtime'
import type { RemoteFailure } from '@deepseek-ai/dsh-api-remotes/client'
import { fileAddressFor } from '@deepseek-ai/dsh-util-workspace-path'
import { ancestorsOf, failureLine, orderEntries } from '../src/client/FilesBody.tsx'
import { SEARCH_DEBOUNCE_MS, SEARCH_FILTERS } from '../src/client/face.ts'
import type { DirLevel } from '../src/client/store.ts'
import { zh } from '../src/client/locales.ts'
import { mountBody, ROOT, SESSION, TAB } from './mount.client.tsx'
import type { Mounted } from './mount.client.tsx'

const ROOT_LEVEL: DirLevel = {
  entries: [
    { name: 'README.md', type: 'file', size: 12 },
    { name: 'src', type: 'directory' },
    { name: '.env', type: 'file', size: 2 },
    { name: 'pipe', type: 'other' },
  ],
  truncated: false,
}

afterEach(() => { cleanup() })

/** Row labels in document order. */
function names(root: HTMLElement): string[] {
  return [...root.querySelectorAll('[data-files-entry]')].map(li => li.getAttribute('data-files-path')!)
}

describe('FilesBody', () => {
  it('displays the effective file-tree refresh accelerator', async () => {
    const { view, script } = mountBody(ROOT, { id: 'page.refresh' as never, label: 'Refresh', aliases: [],
      binding: null, keys: ['Ctrl', 'R'], aria: 'Control+R', modified: true, conflicts: [], issue: null })
    await act(() => script.watches.ready(ROOT))
    await act(() => script.settle({ ok: true, value: ROOT_LEVEL }))
    expect(view.getByRole('button', { name: zh.reload }).getAttribute('aria-keyshortcuts')).toBe('Control+R')
  })
  it('says so when the session has no workspace directory, and asks for nothing', () => {
    const { view, script } = mountBody(null)
    expect(view.container.querySelector('[data-files-state="no-workspace"]')?.textContent).toBe(zh.noWorkspace)
    expect(script.list).not.toHaveBeenCalled()
  })

  it('lists the root on mount, heads it with its path split at the last segment, and draws directories first with dotfiles kept', async () => {
    const { view, script } = mountBody()
    expect(script.list).not.toHaveBeenCalled()
    await act(() => script.watches.ready(ROOT))
    expect(script.list).toHaveBeenCalledWith(SESSION, ROOT, expect.any(AbortSignal))
    expect(view.container.querySelector('[data-files-row="loading"]')).not.toBeNull()
    await act(() => script.settle({ ok: true, value: ROOT_LEVEL }))
    expect(view.container.querySelector('[data-files-state="tree"]')?.getAttribute('data-files-root')).toBe(ROOT)
    const path = view.container.querySelector('[data-files-path]')
    expect(path?.getAttribute('title')).toBe(ROOT)
    expect([...path?.firstElementChild?.children ?? []].map(span => span.textContent)).toEqual(['/work/', 'app'])
    expect(names(view.container)).toEqual([`${ROOT}/src`, `${ROOT}/.env`, `${ROOT}/pipe`, `${ROOT}/README.md`])
    const envIcon = view.container.querySelector(`[data-files-path="${ROOT}/.env"] svg`)?.innerHTML
    const readmeIcon = view.container.querySelector(`[data-files-path="${ROOT}/README.md"] svg`)?.innerHTML
    expect(envIcon).not.toBe(readmeIcon)
  })

  it('heads a separator-only root by the root itself, since it has no final segment', async () => {
    const { view, script } = mountBody('/')
    await act(() => script.watches.ready('/'))
    await act(() => script.settle({ ok: true, value: ROOT_LEVEL }))
    const path = view.container.querySelector('[data-files-path]')
    expect([...path?.firstElementChild?.children ?? []].map(span => span.textContent)).toEqual(['/'])
    expect(names(view.container)).toEqual(['/src', '/.env', '/pipe', '/README.md'])
  })

  // fork(context-editor): the row context menu.
  it('opens a row context menu with open, path copies and a chat reference', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', Object.assign({}, navigator, { clipboard: { writeText } }))
    const insertText = vi.fn()
    const inputActions = { captureInsertion: vi.fn(() => ({ start: 0, end: 0 })), insertText }
    const { view, script } = mountBody(ROOT, undefined, { inputActions } as never)
    await act(() => script.watches.ready(ROOT))
    await act(() => script.settle({ ok: true, value: ROOT_LEVEL }))

    // A file row: Open + both copies + the chat reference.
    fireEvent.contextMenu(view.container.querySelector(`[data-files-path="${ROOT}/README.md"] button`)!)
    const fileItems = screen.getAllByRole('menuitem').map(item => item.textContent)
    expect(fileItems).toEqual([zh['action.open'], zh['action.copyAbsolute'], zh['action.copyRelative'], zh['action.reference']])
    fireEvent.click(screen.getByRole('menuitem', { name: zh['action.copyAbsolute'] }))
    await vi.waitFor(() => { expect(writeText).toHaveBeenCalledWith(`${ROOT}/README.md`) })

    // A directory row: no Open, and the relative form drops the workspace root.
    fireEvent.contextMenu(view.container.querySelector(`[data-files-path="${ROOT}/src"] button`)!)
    const directoryItems = screen.getAllByRole('menuitem').map(item => item.textContent)
    expect(directoryItems).toEqual([zh['action.copyAbsolute'], zh['action.copyRelative'], zh['action.reference']])
    fireEvent.click(screen.getByRole('menuitem', { name: zh['action.copyRelative'] }))
    await vi.waitFor(() => { expect(writeText).toHaveBeenCalledWith('src') })

    // Reference in chat drops an @-mention through the input face.
    fireEvent.contextMenu(view.container.querySelector(`[data-files-path="${ROOT}/README.md"] button`)!)
    fireEvent.click(screen.getByRole('menuitem', { name: zh['action.reference'] }))
    expect(inputActions.captureInsertion).toHaveBeenCalledOnce()
    expect(insertText).toHaveBeenCalledWith('@README.md ', { start: 0, end: 0 })
  })

  // fork(context-editor): the mention text follows the shared file-reference grammar.
  it('quotes a reference whose path has spaces, gives a directory its trailing slash, and omits an unrepresentable path', async () => {
    const insertText = vi.fn()
    const inputActions = { captureInsertion: vi.fn(() => ({ start: 0, end: 0 })), insertText }
    const { view, script } = mountBody(ROOT, undefined, { inputActions } as never)
    await act(() => script.watches.ready(ROOT))
    await act(() => script.settle({ ok: true, value: {
      entries: [
        { name: 'my notes.txt', type: 'file', size: 3 },
        { name: 'my docs', type: 'directory' },
        { name: 'we"ird.md', type: 'file', size: 1 },
      ],
      truncated: false,
    } }))
    const rowByPath = (path: string): HTMLElement =>
      [...view.container.querySelectorAll<HTMLElement>('[data-files-path]')]
        .find(row => row.getAttribute('data-files-path') === path)!

    // Whitespace quotes the path, so the composer reads one whole mention.
    fireEvent.contextMenu(rowByPath(`${ROOT}/my notes.txt`).querySelector('button')!)
    fireEvent.click(screen.getByRole('menuitem', { name: zh['action.reference'] }))
    expect(insertText).toHaveBeenCalledWith('@"my notes.txt" ', { start: 0, end: 0 })

    // A completed directory keeps its trailing slash, closed quotes included.
    fireEvent.contextMenu(rowByPath(`${ROOT}/my docs`).querySelector('button')!)
    fireEvent.click(screen.getByRole('menuitem', { name: zh['action.reference'] }))
    expect(insertText).toHaveBeenCalledWith('@"my docs/" ', { start: 0, end: 0 })
    expect(insertText).toHaveBeenCalledTimes(2)

    // A path the grammar cannot represent offers no reference item at all.
    fireEvent.contextMenu(rowByPath(`${ROOT}/we"ird.md`).querySelector('button')!)
    expect(screen.getAllByRole('menuitem').map(item => item.textContent))
      .toEqual([zh['action.open'], zh['action.copyAbsolute'], zh['action.copyRelative']])
    expect(insertText).toHaveBeenCalledTimes(2)
  })

  it('marks the root path clipped while its text is wider than its box, re-reading on resize', async () => {
    class FakeResizeObserver implements ResizeObserver {
      static latest: FakeResizeObserver | undefined
      readonly observe = vi.fn()
      readonly unobserve = vi.fn()
      readonly disconnect = vi.fn()
      constructor(private readonly callback: ResizeObserverCallback) {
        FakeResizeObserver.latest = this
      }

      fire(): void {
        this.callback([], this)
      }
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    let boxWidth = 300
    const offsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth')
    const clientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 200 })
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => boxWidth })
    try {
      const { view, script } = mountBody()
      await act(() => script.watches.ready(ROOT))
      await act(() => script.settle({ ok: true, value: ROOT_LEVEL }))
      const path = view.container.querySelector<HTMLElement>('[data-files-path]')
      const text = path?.firstElementChild
      expect(path?.hasAttribute('data-path-clipped')).toBe(false)
      const observer = FakeResizeObserver.latest
      if (observer === undefined) throw new Error('expected the path to observe its size')
      expect(observer.observe).toHaveBeenCalledWith(path)
      expect(observer.observe).toHaveBeenCalledWith(text)

      boxWidth = 120
      act(() => { observer.fire() })
      expect(path?.hasAttribute('data-path-clipped')).toBe(true)

      boxWidth = 300
      act(() => { observer.fire() })
      expect(path?.hasAttribute('data-path-clipped')).toBe(false)
      view.unmount()
      expect(observer.disconnect).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllGlobals()
      for (const [name, descriptor] of [['offsetWidth', offsetWidth], ['clientWidth', clientWidth]] as const) {
        if (descriptor === undefined) Reflect.deleteProperty(HTMLElement.prototype, name)
        else Object.defineProperty(HTMLElement.prototype, name, descriptor)
      }
    }
  })

  it('reopening a directory shows its cache and replaces it after the new subscription is ready', async () => {
    const { view, script } = mountBody()
    await act(() => script.watches.ready(ROOT))
    await act(() => script.settle({ ok: true, value: ROOT_LEVEL }))
    const dir = view.container.querySelector(`[data-files-path="${ROOT}/src"] > button`)!
    act(() => { fireEvent.click(dir) })
    expect(script.list).toHaveBeenCalledTimes(1)
    const childStream = await act(() => script.watches.ready(`${ROOT}/src`))
    expect(script.list).toHaveBeenLastCalledWith(SESSION, `${ROOT}/src`, expect.any(AbortSignal))
    expect(dir.getAttribute('aria-expanded')).toBe('true')
    await act(() => script.settle({ ok: true, value: { entries: [{ name: 'a.ts', type: 'file' }], truncated: false } }))
    expect(names(view.container)).toContain(`${ROOT}/src/a.ts`)
    act(() => { fireEvent.click(dir) })
    expect(childStream.signal.aborted).toBe(true)
    await childStream.released.promise
    expect(dir.getAttribute('aria-expanded')).toBe('false')
    expect(names(view.container)).not.toContain(`${ROOT}/src/a.ts`)
    act(() => { fireEvent.click(dir) })
    expect(names(view.container)).toContain(`${ROOT}/src/a.ts`)
    expect(script.list).toHaveBeenCalledTimes(2)
    await act(() => script.watches.ready(`${ROOT}/src`, 1))
    expect(script.list).toHaveBeenCalledTimes(3)
    expect(names(view.container)).toContain(`${ROOT}/src/a.ts`)
    await act(() => script.settle({ ok: true, value: { entries: [{ name: 'b.ts', type: 'file' }], truncated: false } }))
    expect(names(view.container)).toContain(`${ROOT}/src/b.ts`)
    expect(names(view.container)).not.toContain(`${ROOT}/src/a.ts`)
  })

  it('a file click opens its session-scoped file: address through the owner; an other entry offers no button', async () => {
    const { view, script, tabActions } = mountBody()
    await act(() => script.watches.ready(ROOT))
    await act(() => script.settle({ ok: true, value: ROOT_LEVEL }))
    fireEvent.click(view.container.querySelector(`[data-files-path="${ROOT}/README.md"] > button`)!)
    // Every row sits under the tree's root, so the address is the path relative to it.
    expect(tabActions.openResource).toHaveBeenCalledWith(fileAddressFor(SESSION, ROOT, `${ROOT}/README.md`))
    expect(tabActions.openResource).toHaveBeenCalledWith('dsh-resource://file/session/s-test/README.md')
    const other = view.container.querySelector(`[data-files-path="${ROOT}/pipe"]`)!
    expect(other.querySelector('button')).toBeNull()
    expect(other.querySelector('[aria-disabled="true"]')?.getAttribute('title')).toBe(zh['entry.other'])
  })

  it('marks a cut listing and an empty one', async () => {
    const { view, script } = mountBody()
    await act(() => script.watches.ready(ROOT))
    await act(() => script.settle({ ok: true, value: { entries: [{ name: 'd', type: 'directory' }], truncated: true } }))
    expect(view.container.querySelector('[data-files-row="truncated"]')?.textContent).toBe(zh.truncated)
    act(() => { fireEvent.click(view.container.querySelector(`[data-files-path="${ROOT}/d"] > button`)!) })
    await act(() => script.watches.ready(`${ROOT}/d`))
    await act(() => script.settle({ ok: true, value: { entries: [], truncated: false } }))
    expect(view.container.querySelector('[data-files-row="empty"]')?.textContent).toBe(zh.empty)
  })

  it('shows a failed level under its directory with the failure code', async () => {
    const { view, script } = mountBody()
    await act(() => script.watches.ready(ROOT))
    await act(() => script.settle({
      ok: false,
      error: new RemoteError('workspace-file/not-found', 'gone', { path: ROOT }),
    }))
    const failed = view.container.querySelector('[data-files-row="failed"]')
    expect(failed?.getAttribute('data-files-code')).toBe('workspace-file/not-found')
    expect(failed?.textContent).toBe(zh['error.notFound'])
  })

  it('shows a refresh failure beside the existing directory rows and clears it on retry', async () => {
    const { view, script } = mountBody()
    await act(() => script.watches.ready(ROOT))
    await act(() => script.settle({ ok: true, value: ROOT_LEVEL }))
    const rows = names(view.container)
    const reload = view.getByRole('button', { name: zh.reload })
    act(() => { fireEvent.click(reload) })
    await act(() => script.settle({
      ok: false, error: new RemoteError('workspace-file/not-found', 'gone', { path: ROOT }),
    }))
    expect(view.container.querySelector('[data-files-row="failed"]')?.textContent).toBe(zh['error.notFound'])
    expect(names(view.container)).toEqual(rows)
    act(() => { fireEvent.click(reload) })
    await act(() => script.settle({ ok: true, value: ROOT_LEVEL }))
    expect(view.container.querySelector('[data-files-row="failed"]')).toBeNull()
    expect(names(view.container)).toEqual(rows)
  })

  it.each(['button', 'shortcut'])('%s refreshes expanded nodes without clearing cached rows or the scroll position', async (source) => {
    const { view, script, instance, tabActions } = mountBody()
    const child = `${ROOT}/src`
    const collapsed = `${ROOT}/docs`
    const rootStream = await act(() => script.watches.ready(ROOT))
    await act(() => script.settle({ ok: true, value: ROOT_LEVEL }))
    act(() => { fireEvent.click(view.container.querySelector(`[data-files-path="${child}"] > button`)!) })
    await act(() => script.watches.ready(child))
    await act(() => script.settle({ ok: true, value: ROOT_LEVEL }))
    act(() => { instance.actions.loaded(TAB, collapsed, ROOT_LEVEL) })
    const cached = instance.getSnapshot().byTab[TAB]!
    const childRow = view.container.querySelector(`[data-files-path="${child}"]`)
    const body = view.container.querySelector('[data-files-body]')!
    fireEvent.scroll(body, { target: { scrollTop: 120 } })

    act(() => {
      if (source === 'button') fireEvent.click(view.container.querySelector('[data-files-reload]')!)
      else tabActions.bindCommands.mock.calls.at(-1)![0].refresh!()
    })
    expect(script.list.mock.calls.slice(2).map(call => call[1])).toEqual([ROOT])
    expect(script.list).toHaveBeenLastCalledWith(SESSION, ROOT, rootStream.signal)
    expect(instance.getSnapshot().byTab[TAB]!.levels).toEqual(cached.levels)
    expect(view.container.querySelector('[data-files-row="loading"]')).toBeNull()
    await act(async () => {
      await script.settle({ ok: true, value: ROOT_LEVEL })
      await script.waitForList(3)
    })
    expect(script.list.mock.calls.slice(2).map(call => call[1])).toEqual([ROOT, child])
    expect(instance.getSnapshot().byTab[TAB]!.levels).toEqual(cached.levels)
    await act(() => script.settle({ ok: true, value: ROOT_LEVEL }))
    expect(view.container.querySelector(`[data-files-path="${child}"]`)).toBe(childRow)
    expect(body.scrollTop).toBe(120)
    expect(instance.getSnapshot().byTab[TAB]!.expanded).toEqual([ROOT, child])
    expect(script.watches.opened.map(stream => stream.path)).toEqual([ROOT, child])
    expect(view.container.querySelector('[data-files-reload]')?.getAttribute('aria-label')).toBe(zh.reload)
  })

  it('keeps the automatic control hidden and enabled by default, with manual reload independent of its setting', async () => {
    const { view, script, instance } = mountBody()
    const stream = await act(() => script.watches.ready(ROOT))
    await act(() => script.settle({ ok: true, value: ROOT_LEVEL }))
    const automatic = view.container.querySelector('[data-files-auto-refresh]')!
    expect(automatic.closest('span[hidden]')).not.toBeNull()
    expect(automatic.getAttribute('aria-pressed')).toBe('true')
    expect(view.queryByRole('button', { name: zh.autoRefresh })).toBeNull()
    expect(view.getByRole('button', { name: zh.reload })).toBeDefined()
    act(() => { fireEvent.click(automatic) })
    expect(automatic.getAttribute('aria-pressed')).toBe('false')
    await act(() => stream.deliver('change'))
    expect(script.list).toHaveBeenCalledTimes(1)
    act(() => { fireEvent.click(view.getByRole('button', { name: zh.reload })) })
    await act(() => script.settle({ ok: true, value: ROOT_LEVEL }))
    expect(script.list).toHaveBeenCalledTimes(2)
    expect(instance.getSnapshot().byTab[TAB]!.autoRefresh).toBe(false)
    expect(automatic.getAttribute('aria-pressed')).toBe('false')
  })

  it('captures the body scroll offset on unmount and restores it when a tab switch remounts the tree', async () => {
    const { view, script, instance, remount } = mountBody()
    await act(() => script.watches.ready(ROOT))
    await act(() => script.settle({ ok: true, value: ROOT_LEVEL }))
    const body = view.container.querySelector('[data-files-body]')!
    fireEvent.scroll(body, { target: { scrollTop: 120 } })
    // Scrolling writes nothing yet: the store hears the offset once, on unmount.
    expect(instance.getSnapshot().byTab[TAB]!.scrollTop).toBe(0)
    view.unmount()
    expect(instance.getSnapshot().byTab[TAB]!.scrollTop).toBe(120)
    const back = remount()
    expect(back.container.querySelector('[data-files-body]')!.scrollTop).toBe(120)
  })

  it('a scroll before the owner aborts is not written to a forgotten bucket', async () => {
    const { view, script, controller, instance } = mountBody()
    await act(() => script.watches.ready(ROOT))
    await act(() => script.settle({ ok: true, value: ROOT_LEVEL }))
    fireEvent.scroll(view.container.querySelector('[data-files-body]')!, { target: { scrollTop: 80 } })
    act(() => { controller.abort() })
    view.unmount()
    expect(instance.getSnapshot().byTab[TAB]).toBeUndefined()
  })

  it('an aborted record is forgotten and not seeded again while the body is still mounted', async () => {
    const { view, script, controller, instance } = mountBody()
    await act(() => script.watches.ready(ROOT))
    await act(() => script.settle({ ok: true, value: ROOT_LEVEL }))
    act(() => { controller.abort() })
    expect(instance.getSnapshot().byTab[TAB]).toBeUndefined()
    expect(view.container.querySelector('[data-files-state="tree"]')).toBeNull()
    expect(script.list).toHaveBeenCalledTimes(1)
  })
})

describe('orderEntries', () => {
  it('puts directories first and orders each group by name, numbers included', () => {
    const ordered = orderEntries([
      { name: 'file10.txt', type: 'file' },
      { name: 'zeta', type: 'directory' },
      { name: 'file2.txt', type: 'file' },
      { name: '.env', type: 'file' },
      { name: 'Alpha', type: 'directory' },
      { name: 'sock', type: 'other' },
    ])
    expect(ordered.map(entry => entry.name)).toEqual(['Alpha', 'zeta', '.env', 'file2.txt', 'file10.txt', 'sock'])
  })

  it('leaves the endpoint\'s array untouched', () => {
    const entries = [{ name: 'b', type: 'file' as const }, { name: 'a', type: 'file' as const }]
    orderEntries(entries)
    expect(entries.map(entry => entry.name)).toEqual(['b', 'a'])
  })
})

describe('failureLine', () => {
  const t = makeTranslate(zh)

  it('names each directory failure', () => {
    expect(failureLine(t, new RemoteError('workspace-file/not-found', 'x', { path: 'p' }))).toBe(zh['error.notFound'])
    expect(failureLine(t, new RemoteError('workspace-file/outside-workspace', 'x', { path: 'p' })))
      .toBe(zh['error.outsideWorkspace'])
    expect(failureLine(t, new RemoteError('workspace-file/not-directory', 'x', { path: 'p', kind: 'file' })))
      .toBe(zh['error.notDirectory'])
  })

  it('carries an unclassified failure\'s own message', () => {
    const failure = { code: 'remote/transport', message: 'socket closed' } as unknown as RemoteFailure
    expect(failureLine(t, failure)).toBe('读取失败：socket closed')
    expect(failureLine(t, failure, 'search.failed')).toBe('搜索失败：socket closed')
  })
})

describe('ancestorsOf', () => {
  it('lists the directories between the root and a path, outermost first', () => {
    expect(ancestorsOf('/work/app', '/work/app/src/components/client')).toEqual(['/work/app/src', '/work/app/src/components'])
    expect(ancestorsOf('/work/app/', '/work/app/src')).toEqual([])
    expect(ancestorsOf('/', '/usr/lib/system')).toEqual(['/usr', '/usr/lib'])
    // Outside the root, or the root itself: nothing to open.
    expect(ancestorsOf('/work/app', '/work/other/src')).toEqual([])
    expect(ancestorsOf('/work/app', '/work/app')).toEqual([])
  })
})

describe('FilesBody search', () => {
  const scrollIntoView = vi.fn()
  beforeEach(() => {
    vi.useFakeTimers()
    Element.prototype.scrollIntoView = scrollIntoView
    scrollIntoView.mockClear()
  })
  afterEach(() => { vi.useRealTimers() })
  /** Let the field rest: the debounce elapses and the search is asked. */
  const rest = async (): Promise<void> => { await act(async () => { await vi.advanceTimersByTimeAsync(SEARCH_DEBOUNCE_MS) }) }
  /** Bring a mounted body to its listed root. */
  const listed = async (h: Mounted): Promise<void> => {
    await act(() => h.script.watches.ready(ROOT))
    await act(() => h.script.settle({ ok: true, value: ROOT_LEVEL }))
  }
  const type = (h: Mounted, value: string): void => {
    fireEvent.change(h.view.getByRole('searchbox'), { target: { value } })
  }
  const stateOf = (h: Mounted): string | null => h.view.container.querySelector('[data-files-state]')?.getAttribute('data-files-state') ?? null

  it('draws the field under the header; text replaces the tree with flat matches, a file opening as in the tree', async () => {
    const h = mountBody()
    await listed(h)
    const field = h.view.getByRole('searchbox')
    expect(field.getAttribute('placeholder')).toBe(zh['search.placeholder'])
    expect(h.view.container.querySelector('[data-files-search-clear]')).toBeNull()
    type(h, 'app.ts')
    // The tree stays drawn until the field rests and the search is asked.
    expect(stateOf(h)).toBe('tree')
    await rest()
    expect(h.searches.search).toHaveBeenCalledTimes(1)
    expect(h.searches.search.mock.calls[0]!.slice(0, 2)).toEqual([SESSION, { query: 'app.ts', ...SEARCH_FILTERS }])
    expect(stateOf(h)).toBe('search')
    expect(h.view.container.querySelector('[data-files-row="searching"]')?.textContent).toBe(zh['search.searching'])
    await act(() => h.searches.settle({ ok: true, value: {
      matches: [{ path: 'docs', type: 'directory' }, { path: 'src/app.ts', type: 'file' }], truncated: false, incomplete: false,
    } }))
    expect(names(h.view.container)).toEqual([`${ROOT}/docs`, `${ROOT}/src/app.ts`])
    expect(h.view.container.querySelector('[data-files-row="count"]')?.textContent).toBe('2 个结果')
    // The directory part of a match's path rides the dimmed ink, ahead of the name.
    const row = h.view.container.querySelector(`[data-files-path="${ROOT}/src/app.ts"]`)!
    expect(row.querySelector('button')!.textContent).toBe('src/app.ts')
    expect(row.querySelector('span span')!.className).toMatch(/\S/)
    fireEvent.click(row.querySelector('button')!)
    expect(h.tabActions.openResource).toHaveBeenCalledWith(fileAddressFor(SESSION, ROOT, `${ROOT}/src/app.ts`))
    expect(h.view.getByRole('button', { name: zh['search.clear'] })).not.toBeNull()
  })

  it('returns to the tree when the field is cleared, by its control or by Escape', async () => {
    const h = mountBody()
    await listed(h)
    type(h, 'app')
    await rest()
    await act(() => h.searches.settle({ ok: true, value: { matches: [], truncated: false, incomplete: false } }))
    expect(stateOf(h)).toBe('search')
    expect(h.view.container.querySelector('[data-files-row="search-empty"]')?.textContent).toBe(`${zh['search.empty']} ${zh['search.emptyHint']}`)
    fireEvent.click(h.view.getByRole('button', { name: zh['search.clear'] }))
    expect((h.view.getByRole('searchbox') as HTMLInputElement).value).toBe('')
    expect(names(h.view.container)).toEqual([`${ROOT}/src`, `${ROOT}/.env`, `${ROOT}/pipe`, `${ROOT}/README.md`])
    expect(h.view.container.querySelector('[data-files-search-clear]')).toBeNull()

    type(h, 'app')
    await rest()
    expect(stateOf(h)).toBe('search')
    fireEvent.keyDown(h.view.getByRole('searchbox'), { key: 'Escape' })
    expect((h.view.getByRole('searchbox') as HTMLInputElement).value).toBe('')
    expect(stateOf(h)).toBe('tree')
    // The second search was under way when Escape landed: it is retired.
    expect(h.searches.search.mock.calls.at(-1)![2].aborted).toBe(true)
  })

  it('shows a matched directory in the tree, opening its ancestors one listed level at a time', async () => {
    const h = mountBody()
    await listed(h)
    type(h, 'client')
    await rest()
    await act(() => h.searches.settle({ ok: true, value: {
      matches: [{ path: 'src/components/client', type: 'directory' }], truncated: false, incomplete: false,
    } }))
    const target = `${ROOT}/src/components/client`
    const button = h.view.container.querySelector(`[data-files-path="${target}"] button`)!
    expect(button.getAttribute('title')).toBe(zh['search.reveal'])
    fireEvent.click(button)
    // Back in the tree at once, the search ended; the first closed ancestor opens.
    expect(stateOf(h)).toBe('tree')
    expect(h.view.getByRole('searchbox') as HTMLInputElement).toHaveProperty('value', '')
    expect(h.searches.search).toHaveBeenCalledTimes(1)
    expect(h.instance.getSnapshot().byTab[TAB]!.expanded).toEqual([ROOT, `${ROOT}/src`])
    // Each further ancestor opens once the level above it is listed.
    await act(() => h.script.watches.ready(`${ROOT}/src`))
    await act(() => h.script.settle({ ok: true, value: { entries: [{ name: 'components', type: 'directory' }], truncated: false } }))
    expect(h.instance.getSnapshot().byTab[TAB]!.expanded).toEqual([ROOT, `${ROOT}/src`, `${ROOT}/src/components`])
    await act(() => h.script.watches.ready(`${ROOT}/src/components`))
    await act(() => h.script.settle({ ok: true, value: { entries: [{ name: 'client', type: 'directory' }], truncated: false } }))
    // The matched directory itself stays collapsed: its row is what the reader was shown.
    expect(h.instance.getSnapshot().byTab[TAB]!.expanded).toEqual([ROOT, `${ROOT}/src`, `${ROOT}/src/components`])
    expect(h.script.list).toHaveBeenCalledTimes(3)
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' })
    expect(scrollIntoView.mock.instances.at(-1)).toBe(h.view.container.querySelector(`[data-files-path="${target}"]`))
  })

  it('gives a match the row context menu of a tree row', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', Object.assign({}, navigator, { clipboard: { writeText } }))
    const h = mountBody()
    await listed(h)
    type(h, 'readme')
    await rest()
    await act(() => h.searches.settle({ ok: true, value: { matches: [{ path: 'README.md', type: 'file' }], truncated: false, incomplete: false } }))
    fireEvent.contextMenu(h.view.container.querySelector(`[data-files-path="${ROOT}/README.md"] button`)!)
    // Without the session's input face the chat reference is absent, as for a tree row.
    expect(screen.getAllByRole('menuitem').map(item => item.textContent))
      .toEqual([zh['action.open'], zh['action.copyAbsolute'], zh['action.copyRelative']])
    fireEvent.click(screen.getByRole('menuitem', { name: zh['action.copyRelative'] }))
    await vi.waitFor(() => { expect(writeText).toHaveBeenCalledWith('README.md') })
  })

  it('notes truncated and incomplete results, and offers a failed search a retry that asks again', async () => {
    const h = mountBody()
    await listed(h)
    type(h, 'a')
    await rest()
    await act(() => h.searches.settle({ ok: true, value: {
      matches: [{ path: 'README.md', type: 'file' }], truncated: true, incomplete: true,
    } }))
    expect(h.view.container.querySelector('[data-files-row="search-truncated"]')?.textContent).toBe('只显示前 1 个结果，请缩小搜索范围。')
    expect(h.view.container.querySelector('[data-files-row="search-incomplete"]')?.textContent).toBe(zh['search.incomplete'])

    type(h, 'zz')
    await rest()
    await act(() => h.searches.settle({ ok: false, error: new RemoteError('workspace-file/search-failed', 'rg missing', {}) }))
    expect(names(h.view.container)).toEqual([])
    expect(h.view.container.querySelector('[data-files-row="search-failed"]')?.textContent).toContain('搜索失败：rg missing')
    fireEvent.click(h.view.getByRole('button', { name: zh['search.retry'] }))
    await rest()
    expect(h.searches.search).toHaveBeenCalledTimes(3)
    expect(h.searches.outstanding()).toEqual(['zz'])
    expect(stateOf(h)).toBe('search')
  })
})
