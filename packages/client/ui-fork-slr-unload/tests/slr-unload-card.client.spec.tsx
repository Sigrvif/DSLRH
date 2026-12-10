// @vitest-environment jsdom
/** The model-unload options: keyed-slot registration, the section posture,
 * the SLR-only rendering rule, and the write flows. */

import { Context } from '@deepseek-ai/cordis'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { allowAllAccess, bindSnapshotSelector } from '@deepseek-ai/dsh-client-test-runtime'
import { afterEach, describe, expect, it, vi, onTestFinished } from 'vitest'
import { SlrUnloadCard } from '../src/client/SlrUnloadCard.tsx'
import type { SlrUnloadSection } from '../src/client/SlrUnloadCard.tsx'
import { apply, inject, NS, SLOT_KEY } from '../src/client/index.ts'
import { en, zh } from '../src/client/locales.ts'

afterEach(cleanup)

const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined, reload: () => {} })) as GlobalStandardProps['useResource']
const usePanelInfo: GlobalStandardProps['usePanelInfo'] = selector => selector({ activePanelId: null })
const unusedHook = (() => { throw new Error('unused by the unload options') }) as never
const kit = {
  useSessions: unusedHook,
  useSessionStatus: unusedHook,
  usePanelInfo,
  useSessionRetainInfo: () => undefined,
  useResource,
  useWorkspaces: unusedHook,
  ...allowAllAccess,
}

const t = (key: string) => (en as Record<string, string>)[key] ?? key

/** The card's base props over one provider row. */
function cardProps(overrides: {
  provider?: string
  configured?: boolean
  form?: { value?: SlrUnloadSection; base?: unknown }
  loadModels?: () => Promise<readonly { id: string; name: string }[]>
  setField?: (field: string, value: unknown) => Promise<boolean>
}) {
  const formStore = createSnapshotStore({
    status: 'ready' as const,
    value: overrides.form?.value,
    base: overrides.form?.base,
    user: overrides.form?.value,
    revision: 1,
    writable: true,
  })
  return {
    provider: {
      provider: overrides.provider ?? 'slr-runtime',
      displayName: 'slr-runtime',
      settingsNs: 'llm-pi-ai',
      settingsPath: ['providers', 'slr-runtime'],
      active: true,
    },
    configured: overrides.configured ?? true,
    keyConfigured: true,
    ...kit,
    t,
    useForm: bindSnapshotSelector(formStore),
    loadModels: overrides.loadModels ?? (async () => [{ id: 'm.gguf', name: 'Model M' }]),
    setField: overrides.setField ?? (async () => true),
  }
}

describe('ui-fork-slr-unload browser plugin', () => {
  it('declares the services the options need', () => {
    expect(inject).toEqual(['slots', 'locale', 'configForms', 'remote.session'])
  })

  it('registers one keyed entry under the pi-ai namespace and unregisters with the fiber', async () => {
    const ctx = new Context()
    onTestFinished(async () => { await ctx.fiber.dispose() })
    await ctx.plugin(SlotRegistry).await()
    const locale = new LocaleRuntime(ctx)
    ctx.provide('locale', locale)
    ctx.provide('configForms', {
      get: () => ({
        getSnapshot: () => ({ status: 'ready' as const, value: undefined, base: undefined, user: undefined, revision: 1, writable: true }),
        subscribe: () => () => {},
        set: async () => true,
      }),
    })
    ctx.provide('remote.session', { modelCatalog: async () => ({ ok: true as const, value: { groups: [], default: { provider: 'slr-runtime', model: 'x' }, routableProviders: [], failures: [] } }) })
    const slots = ctx.get('slots') as SlotRegistry
    slots.register({
      name: 'root',
      children: { 'settings.models.provider-card': { kind: 'keyed', scope: 'root' } },
    } as never, () => null)

    const fiber = await ctx.plugin({ inject: [...inject], apply })
    await fiber.await()
    const entries = slots.entries('settings.models.provider-card')
    expect(entries).toHaveLength(1)
    const entry = entries[0]!
    expect(entry.options.key).toBe(SLOT_KEY)
    expect(entry.component).toBe(SlrUnloadCard)
    expect(entry.locale).toBe(NS)
    expect(locale.bind(NS)('slrUnload.title')).toBe(en['slrUnload.title'])
    expect(zh['slrUnload.title']).not.toBe(en['slrUnload.title'])
    await fiber.dispose()
    expect(slots.entries('settings.models.provider-card')).toHaveLength(0)
  })
})

describe('SlrUnloadCard', () => {
  it('renders nothing for other providers and for unconfigured rows', () => {
    const { container: other } = render(<SlrUnloadCard {...(cardProps({ provider: 'openrouter' }) as Parameters<typeof SlrUnloadCard>[0])} />)
    expect(other.textContent).toBe('')
    const unconfiguredProps = cardProps({ configured: false }) as Parameters<typeof SlrUnloadCard>[0]
    const { container: unconfigured } = render(<SlrUnloadCard {...unconfiguredProps} />)
    expect(unconfigured.textContent).toBe('')
  })

  it('renders the switch, the GPU list, and the per-model toggle for a configured SLR row', async () => {
    render(<SlrUnloadCard {...(cardProps({
      form: { value: { enabled: true, gpuPatterns: ['blender'], flagModels: [] }, base: { gpuPatterns: ['blender', 'cuda'] } },
    }) as Parameters<typeof SlrUnloadCard>[0])} />)
    expect(screen.getByText(en['slrUnload.title'])).toBeTruthy()
    const master = screen.getByRole('switch', { name: en['slrUnload.title'] })
    expect(master.getAttribute('aria-checked')).toBe('true')
    const patterns = screen.getByLabelText(en['slrUnload.gpu.title']) as HTMLTextAreaElement
    expect(patterns.value).toBe('blender')
    await waitFor(() => { expect(screen.getByRole('switch', { name: 'Model M' })).toBeTruthy() })
  })

  it('writes the master switch through setField', async () => {
    const setField = vi.fn(async () => true)
    render(<SlrUnloadCard {...(cardProps({ form: { value: { enabled: true } }, setField }) as Parameters<typeof SlrUnloadCard>[0])} />)
    fireEvent.click(screen.getByRole('switch', { name: en['slrUnload.title'] }))
    await waitFor(() => { expect(setField).toHaveBeenCalledWith('enabled', false) })
  })

  it('restores the inherited GPU list', async () => {
    const setField = vi.fn(async () => true)
    render(<SlrUnloadCard {...(cardProps({
      form: { value: { gpuPatterns: ['blender'] }, base: { gpuPatterns: ['blender', 'cuda'] } },
      setField,
    }) as Parameters<typeof SlrUnloadCard>[0])} />)
    fireEvent.click(screen.getByText(en['slrUnload.gpu.restore']))
    await waitFor(() => { expect(setField).toHaveBeenCalledWith('gpuPatterns', ['blender', 'cuda']) })
  })

  it('toggles one model in the flag list', async () => {
    const setField = vi.fn(async () => true)
    const toggleProps = cardProps({
      form: { value: { flagModels: ['a.gguf'] }, base: {} },
      loadModels: async () => [{ id: 'a.gguf', name: 'A' }, { id: 'b.gguf', name: 'B' }],
      setField,
    }) as Parameters<typeof SlrUnloadCard>[0]
    render(<SlrUnloadCard {...toggleProps} />)
    await waitFor(() => { expect(screen.getByRole('switch', { name: 'B' }).getAttribute('aria-checked')).toBe('false') })
    fireEvent.click(screen.getByRole('switch', { name: 'B' }))
    await waitFor(() => { expect(setField).toHaveBeenCalledWith('flagModels', ['a.gguf', 'b.gguf']) })
  })

  it('alerts when the host refuses a write', async () => {
    const setField = vi.fn(async () => false)
    render(<SlrUnloadCard {...(cardProps({ form: { value: { enabled: true } }, setField }) as Parameters<typeof SlrUnloadCard>[0])} />)
    fireEvent.click(screen.getByRole('switch', { name: en['slrUnload.title'] }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe(en['slrUnload.error']) })
  })
})
