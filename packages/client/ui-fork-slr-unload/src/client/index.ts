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

/** Required services to mount: slots, locale, and the shared settings forms —
 * the model list reads the provider's own profile through the same mirror the
 * writes ride, with no gateway namespace involved. */
export const inject = ['slots', 'locale', 'configForms']

/** Register the options area on the Models page's provider cards. */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-fork-slr-unload: dictionaries')

  const form = ctx.configForms.get<SlrUnloadSection>(NAMESPACE)
  // Stable identities: the card's model-list effect keys on `loadModels`, so a
  // per-dispatch closure would re-run it on every render.
  const loadModels = (): Promise<readonly { id: string; name: string }[]> => {
    // The served-model list for the flag toggle is the provider's own profile
    // — the ids the model selection carries — read through the settings mirror
    // the writes use (the session catalog answers for the composer, not for a
    // configuration list, and needs the gateway namespace for it).
    const view = ctx.configForms.describe().getSnapshot().view
    const section = view?.namespaces.find(row => row.ns === 'llm-pi-ai')
    const providers = typeof section?.value === 'object' && section.value !== null
      ? (section.value as { providers?: unknown }).providers
      : undefined
    const profile = typeof providers === 'object' && providers !== null
      ? (providers as Record<string, unknown>)['slr-runtime']
      : undefined
    const models = typeof profile === 'object' && profile !== null
      ? (profile as { models?: unknown }).models
      : undefined
    if (!Array.isArray(models)) return Promise.resolve([])
    return Promise.resolve(models.flatMap(model =>
      typeof model === 'object' && model !== null && typeof (model as { id?: unknown }).id === 'string'
        ? [{ id: (model as { id: string }).id, name: typeof (model as { name?: unknown }).name === 'string' ? (model as { name: string }).name : (model as { id: string }).id }]
        : []))
  }
  const setField = async <Field extends keyof SlrUnloadSection>(field: Field, value: SlrUnloadSection[Field]): Promise<boolean> =>
    form.set(field, value)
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
      loadModels,
      setField,
    }),
  }, SlrUnloadCard))
}
