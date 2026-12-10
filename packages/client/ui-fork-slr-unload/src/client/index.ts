/**
 * Model-unload options, browser half: registers the keyed
 * `settings.models.provider-card` slot entry under the pi-ai namespace, so
 * the SLR Runtime provider card carries the unload options — the master
 * switch, the GPU command list with restore, the per-model unload flag, and
 * the reserve/horizon numbers. All reads and writes ride the shared
 * configForms service against the host plugin's `slr-unload` namespace.
 * @module @deepseek-ai/dsh-client-ui-fork-slr-unload/client
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: pulls the session remote's Context merge (ctx.remote.session).
import type {} from '@deepseek-ai/dsh-api-remotes/client'
// Type-only: pulls the SlotRegistry service merge (ctx.slots).
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
// Type-only: pulls the configForms Context merge and the models page's
// settings SlotMap merge ('settings.models.provider-card').
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
// Type-only: pulls ProviderDirectoryEntry and the slot contract's owner props.
import type {} from '@deepseek-ai/dsh-client-ui-settings-models/client'
// Type-only: pulls this package's LocaleNamespaceMap merge ('forkSlrUnload').
import type {} from './locales.ts'
import { SlrUnloadCard } from './SlrUnloadCard.tsx'
import type { SlrUnloadSection } from './SlrUnloadCard.tsx'
import { en, ja, es, fr, de, ru, pt, zh } from './locales.ts'

export type { ForkSlrUnloadKey } from './locales.ts'
export type { SlrUnloadCardInjected, SlrUnloadSection } from './SlrUnloadCard.tsx'
export { SlrUnloadCard } from './SlrUnloadCard.tsx'
export { en, zh } from './locales.ts'

/** Dictionary namespace owned by this plugin. */
export const NS = 'forkSlrUnload'

/** The host plugin entry whose Config schema the options edit. */
export const NAMESPACE = 'slr-unload'

/** The keyed slot entry: every pi-ai provider card dispatches; ours renders. */
export const SLOT_KEY = 'llm-pi-ai'

/** Required services to mount: slots, locale, the shared forms, and the session catalog. */
export const inject = ['slots', 'locale', 'configForms', 'remote.session']

/** Register the options area on the Models page's provider cards. */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-fork-slr-unload: dictionaries')

  const form = ctx.configForms.get<SlrUnloadSection>(NAMESPACE)
  ctx.slots.inject('settings.models.provider-card', () => ctx.slots.register({
    name: 'settings.models.provider-card',
    key: SLOT_KEY,
    locale: NS,
    inject: () => ({
      hooks: {
        form: {
          getSnapshot: () => form.getSnapshot(),
          subscribe: (listener: () => void) => form.subscribe(listener),
        },
      },
      loadModels: async () => {
        const catalog = await ctx.remote.session.modelCatalog()
        if (!catalog.ok) return []
        const group = catalog.value.groups.find(candidate => candidate.id === 'slr-runtime')
        return group === undefined ? [] : group.models.map(model => ({ id: model.id, name: model.name }))
      },
      setField: async <Field extends keyof SlrUnloadSection>(field: Field, value: SlrUnloadSection[Field]): Promise<boolean> =>
        form.set(field, value),
    }),
  }, SlrUnloadCard))
}
