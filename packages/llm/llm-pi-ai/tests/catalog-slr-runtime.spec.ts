import { describe, expect, it } from 'vitest'
// fork(slr-unload): the shipped SLR Runtime provider type — its catalog
// presence, its default endpoint, and the route resolution that lets a
// profile name only its model list.
import {
  SLR_RUNTIME_API,
  SLR_RUNTIME_BASE_URL,
  SLR_RUNTIME_PROVIDER_ID,
  catalogModels,
  catalogProvider,
  catalogProviderIds,
} from '../src/catalog.ts'
import { resolveProfiles } from '../src/config.ts'
import { providerDefaultsOf } from '../src/provider-data.ts'

describe('shipped slr-runtime catalog provider', () => {
  it('leads the catalog index and carries the shipped endpoint and protocol', () => {
    expect(catalogProviderIds()[0]).toBe(SLR_RUNTIME_PROVIDER_ID)
    const provider = catalogProvider(SLR_RUNTIME_PROVIDER_ID)!
    expect(provider.baseUrl).toBe(SLR_RUNTIME_BASE_URL)
    expect(provider.getModels()).toEqual([])
    // Its catalog lists no models: the route's models come from configuration
    // or endpoint discovery, never from an installed catalog.
    expect(catalogModels(SLR_RUNTIME_PROVIDER_ID).size).toBe(0)
  })

  it('reports the shipped endpoint as the directory default without native auth', () => {
    expect(providerDefaultsOf(catalogProvider(SLR_RUNTIME_PROVIDER_ID)!)).toEqual({
      defaultBaseURL: SLR_RUNTIME_BASE_URL,
    })
  })

  it('resolves a profile that names only its models, over the shipped endpoint and protocol', () => {
    const profile = resolveProfiles({
      [SLR_RUNTIME_PROVIDER_ID]: { models: [{ id: 'm.gguf', contextWindow: 262144 }] },
    }).get(SLR_RUNTIME_PROVIDER_ID)!
    expect(profile.catalogError).toBeUndefined()
    expect(profile.modelErrors.size).toBe(0)
    const model = profile.piProvider!.getModels()[0]!
    expect(model.id).toBe('m.gguf')
    expect(model.api).toBe(SLR_RUNTIME_API)
    expect(model.baseUrl).toBe(SLR_RUNTIME_BASE_URL)
    expect(model.contextWindow).toBe(262144)
  })

  it('lets an explicit endpoint and protocol win over the shipped defaults', () => {
    const profile = resolveProfiles({
      [SLR_RUNTIME_PROVIDER_ID]: {
        api: 'openai-completions',
        baseURL: 'http://127.0.0.1:8123/v1',
        models: [{ id: 'other.gguf' }],
      },
    }).get(SLR_RUNTIME_PROVIDER_ID)!
    expect(profile.catalogError).toBeUndefined()
    const model = profile.piProvider!.getModels()[0]!
    expect(model.baseUrl).toBe('http://127.0.0.1:8123/v1')
    expect(model.api).toBe(SLR_RUNTIME_API)
  })

  it('names the Fetch walk in the diagnostic when the shipped route lists no models', () => {
    try {
      resolveProfiles({ [SLR_RUNTIME_PROVIDER_ID]: {} })
      expect.unreachable('an empty model list must not resolve')
    } catch (error) {
      expect((error as Error).message).toContain('Fetch available models')
    }
    // A route no catalog describes keeps the generic refusal.
    try {
      resolveProfiles({ 'other-local': {} })
      expect.unreachable('an empty model list must not resolve')
    } catch (error) {
      expect((error as Error).message).toContain('resolves no models')
    }
  })

  it('keeps the protocol fallback scoped to the shipped route', () => {
    // A route no catalog describes still has to name its protocol itself.
    expect(() => resolveProfiles({ 'other-local': { models: [{ id: 'x.gguf' }] } }))
      .toThrow(/needs an api/)
  })
})
