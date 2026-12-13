/**
 * @vitest-environment jsdom
 * The mount: the tab type, the locale, the body and title slots, the remote
 * mount, the auto-open on apps/changed, and the close-suppression.
 */
import { Context } from '@deepseek-ai/cordis'
import { cleanup } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { APPS_ID, APPS_KIND, apply, inject } from '../src/client/index.ts'
import { en, zh } from '../src/client/locales.ts'

afterEach(cleanup)

/** The client services the mount needs, as fakes with their own recordings. */
interface Definition {
  id: string
  kind: string
  title: () => string
  guide: { title: () => string; description: () => string }[]
}
function fakeServices() {
  const recordings = {
    registered: false,
    definition: undefined as Definition | undefined,
    closeHandler: undefined as ((sessionId: string) => void) | undefined,
    bodyInject: undefined as { inject: (sessionId: string) => unknown } | undefined,
    titleInject: undefined as { inject: () => unknown } | undefined,
    mounted: false,
    unmounted: false,
    disposers: [] as Array<() => void>,
    changeHandlers: [] as ((sessionId: unknown) => void)[],
    opened: 0,
    localeRegistered: false,
  }
  const slotRegistry = { slots: new Map<string, unknown>() }
  const ctx = {
    locale: {
      bind: () => (key: string) => (en as Record<string, string>)[key] ?? key,
      register: () => { recordings.localeRegistered = true },
    },
    sidebarRightTabs: {
      register: (definition: Definition) => { recordings.registered = true; recordings.definition = definition },
    },
    sidebarRight: {
      mounted: { getSnapshot: () => 's9' },
      openTabs: { getSnapshot: () => [] as { sessionId: string; kind: string }[] },
      registerCloseHandler: (kind: string, handler: (sessionId: string) => void) => {
        void kind
        recordings.closeHandler = handler
      },
      openTab: () => { recordings.opened += 1 },
    },
    slots: {
      inject: (_name: string, make: () => unknown) => {
        const made = make() as { name?: string; inject?: (sessionId: string) => unknown }
        if (made?.name === 'sidebar.right.pane.tab') recordings.bodyInject = made as { inject: (sessionId: string) => unknown }
        if (made?.name === 'sidebar.right.pane.tab.title') recordings.titleInject = made as { inject: () => unknown }
        return () => {}
      },
      register: (slot: { name: string }) => {
        slotRegistry.slots.set(slot.name, slot)
        return slot
      },
    },
    remote: {
      appRunner: {},
      $mount: async () => { recordings.mounted = true; return () => { recordings.unmounted = true } },
      $on: (_event: string, handler: (sessionId: unknown) => void) => {
        recordings.changeHandlers.push(handler)
        return () => {}
      },
    },
    effect: (run: () => () => void) => { const disposer = run(); if (typeof disposer === 'function') recordings.disposers.push(disposer) },
  }
  const context = new Context()
  context.provide('locale', ctx.locale as never)
  context.provide('sidebarRightTabs', ctx.sidebarRightTabs as never)
  context.provide('sidebarRight', ctx.sidebarRight as never)
  context.provide('slots', ctx.slots as never)
  context.provide('remote', ctx.remote as never)
  // The gateway client installs each mounted namespace as its own cordis
  // service (`remote.appRunner`); the body's declaring child scope parks on
  // that name.
  context.provide('remote.appRunner', {} as never)
  return { ctx: context, recordings }
}

describe('the mount', () => {
  it('registers the type, the locale, the slots, and mounts the remote', async () => {
    expect(inject).toContain('remote')
    const { ctx, recordings } = fakeServices()
    const mount = apply(ctx)
    // The body slot docks through the declaring child scope, which cordis
    // activates off the microtask queue even when the namespace is present.
    await vi.waitFor(() => { expect(recordings.bodyInject).toBeTruthy() })
    expect(recordings.registered).toBe(true)
    expect(recordings.localeRegistered).toBe(true)
    expect(recordings.mounted).toBe(true)
    const definition = recordings.definition
    expect(definition?.id).toBe(APPS_ID)
    expect(definition?.kind).toBe(APPS_KIND)
    expect(recordings.titleInject).toBeTruthy()
    // The body's services answer through the mounted namespace's envelopes.
    const services = mount.body('s1').services
    expect(services).toBeTruthy()
    expect(zh['type.label']).toBeTruthy()
  })

  it('refuses a body call that arrives before the mounted remote does', () => {
    const { ctx } = fakeServices()
    const mount = apply(ctx)
    // The declaring child scope activates off the microtask queue, so the
    // very first call lands while the body factory is still unset.
    expect(() => mount.body('s1')).toThrow('the Apps body arrives with the mounted remote')
  })

  it('names the namespace when the mounted face lost it', async () => {
    const { ctx, recordings } = fakeServices()
    const mount = apply(ctx)
    await vi.waitFor(() => { expect(recordings.bodyInject).toBeTruthy() })
    delete (ctx.remote as { appRunner?: unknown }).appRunner
    expect(() => mount.body('s1')).toThrow('the appRunner remote is not mounted')
  })

  it('opens the tab on a change of the on-screen session, once, and not when closed', () => {
    const { ctx, recordings } = fakeServices()
    const mount = apply(ctx)
    expect(recordings.changeHandlers).toHaveLength(1)
    const changed = recordings.changeHandlers[0]!
    // Another session's change does nothing.
    changed('s2')
    changed(undefined)
    expect(recordings.opened).toBe(0)
    // Our session's first change opens the tab.
    changed('s9')
    expect(recordings.opened).toBe(1)
    // An open panel is not opened again.
    ctx.sidebarRight.openTabs.getSnapshot = () => [{ sessionId: SessionId('s9'), kind: APPS_KIND, tabId: 'apps:s9' as never, contentId: 'apps:s9' }]
    changed('s9')
    expect(recordings.opened).toBe(1)
    // The user closes the panel: changes keep it closed.
    const close = recordings.closeHandler as (sessionId: string) => void
    close('s9')
    ctx.sidebarRight.openTabs.getSnapshot = () => []
    changed('s9')
    expect(recordings.opened).toBe(1)
    // The suppression is per session: another session's tab still opens.
    ctx.sidebarRight.mounted.getSnapshot = () => SessionId('s3')
    changed('s3')
    expect(recordings.opened).toBe(2)
    void mount
  })

  it('forwards a session\'s own changes into the body\'s poke, and drops the rest', async () => {
    const { ctx, recordings } = fakeServices()
    const mount = apply(ctx)
    await vi.waitFor(() => { expect(recordings.bodyInject).toBeTruthy() })
    let poked: string | undefined
    const props = mount.body('s1')
    const off = props.changed?.((sessionId) => { poked = sessionId })
    // The changed subscription is a $on on the forwarded event.
    expect(poked).toBeUndefined()
    off?.()
    // The body receives the closing disposer; the model owns the filtering.
    expect(typeof props.t).toBe('function')
  })

  it('drives the mounted namespace through the envelope adapter', async () => {
    const calls: Array<[string, unknown]> = []
    const { ctx, recordings } = fakeServices()
    // A namespace with an index signature: the refusals and the delete below are the test's own.
    const namespace: Record<string, (request?: unknown) => Promise<unknown>> = {
      status: async (request: unknown) => { calls.push(['status', request]); return { ok: true, value: { targets: [], log: [] } } },
      frame: async (request: unknown) => { calls.push(['frame', request]); return { ok: true, value: { png: new Uint8Array([1]), width: 2, height: 2 } } },
      show: async (request: unknown) => { calls.push(['show', request]); return { ok: true, value: undefined } },
      hide: async (request: unknown) => { calls.push(['hide', request]); return { ok: true, value: undefined } },
      stop: async (request: unknown) => { calls.push(['stop', request]); return { ok: true, value: undefined } },
      input: async (request: unknown) => { calls.push(['input', request]); return { ok: true, value: undefined } },
    }
    ctx.remote.appRunner = namespace as never
    const mount = apply(ctx)
    await vi.waitFor(() => { expect(recordings.bodyInject).toBeTruthy() })
    const services = mount.body('s1').services
    await services.status({ sessionId: 's1' })
    await services.frame({ sessionId: 's1', app: 'n' })
    await services.show({ sessionId: 's1', app: 'n' })
    await services.hide({ sessionId: 's1', app: 'n' })
    await services.stop({ sessionId: 's1', app: 'n' })
    await services.input({ sessionId: 's1', app: 'n', event: { type: 'pointerMove', x: 1, y: 2 } })
    expect(calls.map(([name]) => name)).toEqual(['status', 'frame', 'show', 'hide', 'stop', 'input'])
    expect(calls[0]![1]).toEqual({ sessionId: 's1' })
    // A refused envelope throws with the host's message.
    namespace.status = async () => ({ ok: false, error: { message: 'the window is gone', code: 'appRunner/gone' } })
    await expect(services.status({ sessionId: 's1' })).rejects.toThrow('the window is gone')
    // A refusal without a reason names the method.
    namespace.status = async () => ({ ok: false, error: { code: 'appRunner/failed' } })
    await expect(services.status({ sessionId: 's1' })).rejects.toThrow('appRunner call failed')
    // An unmounted method says so.
    delete namespace.frame
    await expect(services.frame({ sessionId: 's1', app: 'n' })).rejects.toThrow()

    // The changed subscription forwards only its own session.
    let poked: string | undefined
    const off = mount.body('s1').changed?.((sessionId) => { poked = sessionId })
    // The first $on handler is the mount's auto-open; the rest are body subscriptions.
    for (const handler of recordings.changeHandlers.slice(1)) {
      handler('s2')
      handler('s1')
    }
    expect(poked).toBe('s1')
    off?.()
  })

  it('runs the registered faces: titles, the close handler, the disposer, and the slot injects', async () => {
    const { ctx, recordings } = fakeServices()
    const mount = apply(ctx)
    await vi.waitFor(() => { expect(recordings.bodyInject).toBeTruthy() })
    // The definition's own copy arrows.
    const definition = recordings.definition
    expect(definition?.title()).toBe('Apps')
    expect(definition?.guide[0]?.title()).toBe('Watch apps')
    expect(definition?.guide[0]?.description()).toBe('See and step in on the programs and pages the model runs.')
    // The close handler suppresses by session.
    const close = recordings.closeHandler
    close?.('s1')
    expect(mount.closed.has('s1')).toBe(true)
    // The slot injects produce the body and title props.
    const bodyProps = recordings.bodyInject?.inject('s1') as { t: (key: string) => string; changed?: unknown } | undefined
    expect(bodyProps?.t('type.label')).toBe('Apps')
    const titleProps = recordings.titleInject?.inject() as { label: () => string } | undefined
    expect(titleProps?.label()).toBe('Apps')
    // Disposing the context runs the mount effect's cleanup, which releases
    // the mounted namespace through its own disposer.
    await ctx.fiber.dispose()
    await vi.waitFor(() => { expect(recordings.unmounted).toBe(true) })
  })
})
