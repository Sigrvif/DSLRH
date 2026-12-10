/** The model-unload options inside the SLR Runtime provider card. */
import { useEffect, useState } from 'react'
import { Switch } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
// Type-only: the shared form snapshot the options read and restore from.
import type { ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import css from './SlrUnloadCard.module.css'

/** The section fields this card edits, as the schema materializes them. */
export interface SlrUnloadSection {
  enabled?: boolean
  gpuPatterns?: string[]
  flagModels?: string[]
  reserveMb?: number
  horizonMs?: number
}

/** One model of the provider's catalog, as the host session catalog reports it. */
export interface SlrUnloadModel {
  readonly id: string
  readonly name: string
}

/** Accepted snapshot and writers supplied by the registering plugin. */
export interface SlrUnloadCardInjected {
  hooks: { form: ObservableSnapshot<ConfigFormSnapshot<SlrUnloadSection>> }
  loadModels(): Promise<readonly SlrUnloadModel[]>
  setField<Field extends keyof SlrUnloadSection>(field: Field, value: SlrUnloadSection[Field]): Promise<boolean>
}

/** The host-side GPU-list defaults, mirrored for the restore affordance's
 * label only when the inherited layer names none (the host schema default is
 * authoritative; this list matches `DEFAULT_GPU_PATTERNS`). */
const FALLBACK_GPU_PATTERNS = [
  'blender', 'clinfo', 'cuda', 'cudnn', 'glmark', 'hashcat', 'hipcc', 'nvcc',
  'nvidia-smi', 'rocminfo', 'rocm-smi', 'unigine', 'vkcube', 'vulkaninfo',
]

/**
 * Whether an unknown form-layer value is a section this card reads.
 * @param value - the layer value (`base` is `unknown` by design).
 * @returns whether the array fields hold the section's shape.
 */
function isSection(value: unknown): value is SlrUnloadSection {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Partial<SlrUnloadSection>
  return (candidate.gpuPatterns === undefined || Array.isArray(candidate.gpuPatterns))
    && (candidate.flagModels === undefined || Array.isArray(candidate.flagModels))
}

/**
 * Render the model-unload options for one provider card.
 * @param props - the card's provider row, writers, and localized copy.
 * @returns the options area, or nothing for any provider but `slr-runtime`.
 */
export function SlrUnloadCard({ provider, configured, useForm, loadModels, setField, t }:
  PropsRuntime<'settings.models.provider-card'> & PropsLocale<'forkSlrUnload'> & InjectFace<SlrUnloadCardInjected>) {
  const snapshot = useForm(snapshot => snapshot)
  const values = snapshot.value ?? {}
  const base = isSection(snapshot.base) ? snapshot.base : {}
  const basePatterns = base.gpuPatterns ?? FALLBACK_GPU_PATTERNS
  const gpuText = (values.gpuPatterns ?? basePatterns).join('\n')
  const flagModels = values.flagModels ?? []
  const [failed, setFailed] = useState(false)
  const [models, setModels] = useState<readonly SlrUnloadModel[]>([])

  useEffect(() => {
    let cancelled = false
    void loadModels().then((listed) => { if (!cancelled) setModels(listed) }).catch(() => {})
    return () => { cancelled = true }
  }, [loadModels])

  // The options make sense only on a configured SLR Runtime row; every other
  // card renders nothing.
  if (provider.provider !== 'slr-runtime' || !configured) return null

  const write = async <Field extends keyof SlrUnloadSection>(field: Field, value: SlrUnloadSection[Field]): Promise<void> => {
    setFailed(false)
    if (!await setField(field, value)) setFailed(true)
  }

  return (
    <div className={css['area']}>
      <div className={css['row']}>
        <div>
          <div className={css['title']}>{t('slrUnload.title')}</div>
          <div className={css['description']}>{t('slrUnload.description')}</div>
        </div>
        <Switch
          checked={values.enabled ?? true}
          label={t('slrUnload.title')}
          onChange={(next) => { void write('enabled', next) }}
        />
      </div>
      <div className={css['field']}>
        <div className={css['title']}>{t('slrUnload.gpu.title')}</div>
        <div className={css['description']}>{t('slrUnload.gpu.description')}</div>
        <textarea
          className={css['patterns']}
          aria-label={t('slrUnload.gpu.title')}
          spellCheck={false}
          rows={6}
          value={gpuText}
          onChange={(event) => {
            const lines = event.target.value.split('\n').map(line => line.trim()).filter(line => line.length > 0)
            void write('gpuPatterns', lines)
          }}
        />
        <button
          type="button"
          className={css['restore']}
          onClick={() => { void write('gpuPatterns', [...basePatterns]) }}
        >
          {t('slrUnload.gpu.restore')}
        </button>
      </div>
      <div className={css['field']}>
        <div className={css['title']}>{t('slrUnload.flag.title')}</div>
        <div className={css['description']}>{t('slrUnload.flag.description')}</div>
        <Switch
          checked={models.length > 0 && models.every(model => flagModels.includes(model.id))}
          disabled={models.length === 0}
          label={t('slrUnload.flag.title')}
          onChange={(next) => {
            const ids = models.map(model => model.id)
            void write('flagModels', next
              ? [...new Set([...flagModels, ...ids])]
              : flagModels.filter(id => !ids.includes(id)))
          }}
        />
        <div className={css['models']}>
          <div className={css['modelsTitle']}>{t('slrUnload.models.title')}</div>
          {models.length === 0
            ? <div className={css['description']}>{t('slrUnload.models.none')}</div>
            : models.map(model => (
              <div key={model.id} className={css['modelRow']}>
                <span className={css['modelName']}>{model.name}</span>
                <Switch
                  checked={flagModels.includes(model.id)}
                  label={model.name}
                  onChange={(next) => {
                    void write('flagModels', next
                      ? [...new Set([...flagModels, model.id])]
                      : flagModels.filter(id => id !== model.id))
                  }}
                />
              </div>
            ))}
        </div>
      </div>
      <details className={css['advanced']}>
        <summary>{t('slrUnload.advanced')}</summary>
        <div className={css['advancedBody']}>
          <label className={css['number']}>
            <span>{t('slrUnload.reserve.label')}</span>
            <input
              type="number"
              min={64}
              value={values.reserveMb ?? 1536}
              onChange={(event) => {
                const parsed = Number(event.target.value)
                if (Number.isFinite(parsed) && parsed >= 64) void write('reserveMb', Math.floor(parsed))
              }}
            />
            <span className={css['hint']}>{t('slrUnload.reserve.hint')}</span>
          </label>
          <label className={css['number']}>
            <span>{t('slrUnload.horizon.label')}</span>
            <input
              type="number"
              min={100}
              step={100}
              value={values.horizonMs ?? 3000}
              onChange={(event) => {
                const parsed = Number(event.target.value)
                if (Number.isFinite(parsed) && parsed >= 100) void write('horizonMs', Math.floor(parsed))
              }}
            />
          </label>
        </div>
      </details>
      {failed && <div role="alert" className={css['error']}>{t('slrUnload.error')}</div>}
    </div>
  )
}
