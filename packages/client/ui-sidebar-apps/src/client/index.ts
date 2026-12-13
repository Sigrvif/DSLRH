/**
 * The Apps tab: the user's window on what the model runs. The tab opens by
 * itself the first time the model starts something in the session on screen,
 * and stays closed once the user closes it; the live view, the action log,
 * and the user's own buttons — Take over, Hand back, Show tab, Stop — live
 * in the body. Nothing here is the model's to touch.
 * @module
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import { PluginArtworkLoop } from '@deepseek-ai/dsh-client-ui-primitives'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import appRunnerRemote from '@deepseek-ai/dsh-app-runner/remote'
import { AppsBody, type AppsBodyProps } from './AppsBody.tsx'
import { AppsTitle } from './AppsTitle.tsx'
import type { AppsModelServices } from './model.ts'
import { en, ja, es, fr, de, ru, pt, zh } from './locales.ts'

/** The tab kind, and what the guide entry opens. */
export const APPS_KIND = 'apps'

/** The implementation identity and the slot dispatch key. */
export const APPS_ID = '@deepseek-ai/dsh-client-ui-sidebar-apps'

/** Required Apps services. */
export const inject = ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs', 'remote']

/** The mount's visible surface, for the tests. */
export interface AppsMount {
  /** The body's injected services for one session. */
  readonly body: (sessionId: string) => Omit<AppsBodyProps, 'sessionId'>
  /** The sessions whose panel the user closed, and stays closed in. */
  readonly closed: Set<string>
}

/**
 * Register the Apps type, its body and title, the mounted remote, and the
 * auto-open on the model's first target.
 * @param ctx - the client context.
 * @returns the mount's surface, for the tests.
 */
export function apply(ctx: Context): AppsMount {
  const closed = new Set<string>()
  const namespace = 'sidebarApps'
  const t = ctx.locale.bind(namespace)

  ctx.effect(() => ctx.locale.register(namespace, { zh, en, ja, es, fr, de, ru, pt }), 'ui-sidebar-apps.copy')
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: APPS_ID,
    kind: APPS_KIND,
    priority: 'builtin',
    title: () => t('type.label'),
    guide: [{ id: 'watch', order: 40, title: () => t('guide.title'), description: () => t('guide.description'), icon: PluginArtworkLoop }],
  }), 'ui-sidebar-apps.type')
  ctx.effect(() => ctx.sidebarRight.registerCloseHandler(APPS_KIND, (sessionId) => {
    // Once closed by the user, the tab stays closed for this session.
    closed.add(sessionId)
  }), 'ui-sidebar-apps.close')

  ctx.effect(() => {
    const mounted = ctx.remote.$mount(appRunnerRemote)
    return () => {
      void Promise.resolve(mounted).then((disposer) => {
        /* v8 ignore next 1 -- the contribution's disposer is always a function; the guard is the contract's. */
        if (typeof disposer === 'function') { void disposer() }
      })
    }
  }, 'ui-sidebar-apps.remote')

  const services = (): AppsModelServices => {
    const appRunner = ctx.remote.appRunner
    const unwrap = async <T>(call: Promise<{ ok: true; value: T } | { ok: false; error: { message?: string } }>): Promise<T> => {
      const result = await call
      if (!result.ok) throw new Error(result.error.message ?? 'appRunner call failed')
      return result.value
    }
    return {
      status: async request => await unwrap(appRunner.status(request)),
      frame: async request => await unwrap(appRunner.frame(request)),
      show: async (request) => { await unwrap(appRunner.show(request)) },
      hide: async (request) => { await unwrap(appRunner.hide(request)) },
      stop: async (request) => { await unwrap(appRunner.stop(request)) },
      input: async (request) => { await unwrap(appRunner.input(request)) },
    }
  }

  const body = (sessionId: string): Omit<AppsBodyProps, 'sessionId'> => ({
    services: services(),
    t,
    changed: handler => ctx.remote.$on('apps/changed', (changedSession: string) => {
      if (changedSession === sessionId) handler(changedSession)
    }),
  })

  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab', key: APPS_ID, locale: namespace,
    inject: (sessionId: string): Omit<AppsBodyProps, 'sessionId'> => body(sessionId),
  }, AppsBody)), 'ui-sidebar-apps.body')
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab.title', key: APPS_ID, locale: namespace, inject: () => ({ label: () => t('type.label') }),
  }, AppsTitle)), 'ui-sidebar-apps.title')

  // The tab opens by itself the first time the model starts something in the
  // session on screen — and stays closed once the user closed it.
  ctx.effect(() => ctx.remote.$on('apps/changed', (changed: unknown) => {
    /* v8 ignore next 1 -- a carrier that mangles the payload is not this panel's session. */
    if (typeof changed !== 'string') return
    const onScreen = ctx.sidebarRight.mounted.getSnapshot()
    if (onScreen === undefined || changed !== onScreen) return
    if (closed.has(changed)) return
    const open = ctx.sidebarRight.openTabs.getSnapshot().some(tab => tab.sessionId === changed && tab.kind === APPS_KIND)
    if (open) return
    ctx.sidebarRight.openTab(APPS_KIND)
  }), 'ui-sidebar-apps.changed')

  return { body, closed }
}
