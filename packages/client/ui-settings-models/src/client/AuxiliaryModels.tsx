// fork(upstream-port): adapted model selectors for this base's older Models page store and model catalog.
/** Auxiliary model and reasoning choices for the active tasks in Settings. */
import { useState, type ReactNode } from 'react'
import type { ModelCatalog, ModelCatalogModel } from '@deepseek-ai/dsh-api-session-controller/types'
import type { SettingsNamespaceView, SettingsPathOpView } from '@deepseek-ai/dsh-api-remotes/client'
import type { SettingsSchemaOperations } from './schema-operations.ts'
import type { ModelsOperations } from './operations.ts'
import type { ModelsSettingsStore } from './store.ts'
import type { ModelsSectionInjected } from './ModelsSection.tsx'
import styles from './ModelsSection.module.css'

type Route = { provider: string; model: string }
type Choice = Route | 'automatic' | 'auxiliary' | 'primary'
type Task = NonNullable<ModelCatalog['auxiliarySlots']>[number]
type Selection = { id?: undefined; model: Route | 'automatic' } | { id: string; model: Route | 'auxiliary' | 'primary' }
type Preference = Selection & { reasoningEffort?: string | undefined }

function preference(schema: SettingsSchemaOperations, namespace: SettingsNamespaceView, task?: Task): Preference {
  const { value } = namespace
  const saved = schema.getPath(value, ['model'])
  const effort = schema.getPath(value, ['reasoningEffort'])
  const provider = schema.getPath(saved, ['provider'])
  const model = schema.getPath(saved, ['model'])
  const route = typeof provider === 'string' && typeof model === 'string' ? { provider, model } : undefined
  const level = typeof effort === 'string' ? { reasoningEffort: effort } : {}
  if (!task) return { model: route ?? 'automatic', ...level }
  const policy = saved === 'auxiliary' || saved === 'primary' ? saved : task.defaultModel
  return { id: task.id, model: route ?? policy, ...level }
}

/** A model change clears the row's explicit effort; an effort-only edit preserves the model. */
function edits(model: Choice, effort?: string): SettingsPathOpView[] {
  const clear: SettingsPathOpView = { op: 'unset', path: ['reasoningEffort'] }
  if (effort === undefined) return [{ op: 'set', path: ['model'], value: model }, clear]
  if (effort === '') return [clear]
  return [{ op: 'set', path: ['reasoningEffort'], value: effort }]
}

function keyOf(model: Choice): string { return typeof model === 'string' ? model : JSON.stringify([model.provider, model.model]) }

function preview(catalog: ModelCatalog, model: Choice): Route | undefined {
  if (typeof model !== 'string') return model
  if (model === 'primary') return catalog.default
  const target = catalog.auxiliaryAutomatic
  if (target === 'primary') return catalog.default
  return target ?? undefined
}

function routeOptions(catalog: ModelCatalog, routes: Map<string, { route: Route; model: ModelCatalogModel }>): { options: ReactNode[] } {
  const options: ReactNode[] = []
  for (const group of catalog.groups) {
    options.push(<optgroup key={`group:${group.id}`} label={group.name}>
      {group.models.map((model) => {
        const route = { provider: group.id, model: model.id }
        const key = keyOf(route)
        if (!routes.has(key)) routes.set(key, { route, model })
        return <option key={key} value={key}>{`${model.name} · ${group.name}`}</option>
      })}
    </optgroup>)
  }
  return { options }
}

type Props = {
  controller: ModelsSettingsStore
  operations: ModelsOperations
  schema: SettingsSchemaOperations
  t: ModelsSectionInjected['t']
  readOnly: boolean
  loading: boolean
}

function AuxiliaryModels({ controller, operations, schema, t, readOnly, loading }: Props): ReactNode {
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const state = controller.store.getSnapshot()
  const data = state.auxiliary
  const routes = new Map<string, { route: Route; model: ModelCatalogModel }>()
  if (data === undefined || 'error' in data) {
    if (data === undefined) return null
    return <p role="alert" className={styles['error']}>{t('auxiliaryModels')} · {data.error}</p>
  }
  const { catalog, namespace } = data
  const tasks = catalog.auxiliarySlots ?? []
  const shared = preference(schema, namespace)
  const groups = routeOptions(catalog, routes)
  const write = async (setting: SettingsNamespaceView, model: Choice, effort?: string): Promise<void> => {
    setBusy(true)
    setFailure(null)
    try {
      const outcome = await operations.writeSettings(setting.ns, edits(model, effort), setting.revision)
      if (outcome.kind !== 'written') {
        setFailure(outcome.kind === 'conflict' ? t('auxiliaryConflict') : outcome.message)
        return
      }
      await controller.reloadAuxiliary()
    } catch {
      setFailure(t('auxiliaryUnconfirmed'))
    } finally {
      setBusy(false)
    }
  }
  const renderRow = (setting: SettingsNamespaceView, task: Task | undefined, label: string) => {
    const selection = preference(schema, setting, task)
    const current = keyOf(selection.model)
    const target = selection.model === 'auxiliary' ? shared.model : selection.model
    const route = preview(catalog, target)
    const reasoning = route === undefined ? undefined : routes.get(keyOf(route))?.model.reasoning
    const efforts = reasoning?.efforts ?? []
    const inherited = task?.defaultEffort === 'inherit' && selection.model === 'auxiliary' ? shared.reasoningEffort : undefined
    const level = task?.defaultEffort === 'lowest' ? efforts[0] : efforts.find(item => item.id === inherited)
    let defaultLabel: string = t('auxiliaryDefault')
    if (level !== undefined) defaultLabel = t('retryModeDefault').replace('{mode}', () => level.name)
    else if (inherited !== undefined) defaultLabel = `${t('auxiliaryUnavailable')} · ${inherited}`
    const disabled = readOnly || loading || busy
    return (
      <div key={setting.ns} className={styles['auxiliaryRow']} data-auxiliary-slot={task?.id}>
        <span>{label}</span>
        <select className={styles['selectInput']} value={current} disabled={disabled} aria-label={label} onChange={(event) => {
          const key = event.currentTarget.value
          if (task === undefined) {
            if (key === 'automatic') void write(setting, 'automatic')
            else { const selected = routes.get(key); if (selected !== undefined) void write(setting, selected.route) }
          } else if (key === 'primary' || key === 'auxiliary') void write(setting, key)
          else { const selected = routes.get(key); if (selected !== undefined) void write(setting, selected.route) }
        }}>
          {task === undefined
            ? <option value="automatic">{t('auxiliaryAutomatic')}</option>
            : <>
              <option value="auxiliary">{t('auxiliaryUseDefault')}</option>
              <option value="primary">{t('auxiliaryPrimary')}</option>
            </>}
          {typeof selection.model === 'object' && !routes.has(current)
            ? <option value={current}>{`${t('auxiliaryUnavailable')} · ${selection.model.provider}/${selection.model.model}`}</option>
            : null}
          {groups.options}
        </select>
        <span>{`${label} · ${t('modelReasoning')}`}</span>
        <select className={styles['selectInput']} value={selection.reasoningEffort ?? ''} disabled={disabled || (efforts.length === 0 && selection.reasoningEffort === undefined)}
          aria-label={`${label} · ${t('modelReasoning')}`} onChange={(event) => { void write(setting, selection.model, event.currentTarget.value) }}>
          <option value="">{defaultLabel}</option>
          {selection.reasoningEffort !== undefined && !efforts.some(item => item.id === selection.reasoningEffort)
            ? <option value={selection.reasoningEffort}>{`${t('auxiliaryUnavailable')} · ${selection.reasoningEffort}`}</option>
            : null}
          {efforts.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </div>
    )
  }
  const rows = [
    renderRow(namespace, undefined, t('auxiliaryDefaultModel')),
    ...tasks.flatMap((task) => {
      const setting = state.namespaces.get(task.settingsNs)
      if (setting === undefined) return []
      return [renderRow(setting, task, task.id === 'session-title' ? t('sessionTitleModel') : controller.slotLabel(task.label))]
    }),
  ]
  return (
    <section className={`${styles['rowCard']} ${styles['auxiliary']}`} aria-label={t('auxiliaryModels')} aria-busy={busy || loading}>
      <div className={styles['sectionHeader']}>
        <h3 className={styles['rowName']}>{t('auxiliaryModels')}</h3>
        <p className={styles['advancedHint']}>{t('auxiliaryHint')}</p>
      </div>
      {rows}
      {readOnly && <p className={styles['notice']}>{t('readOnly')}</p>}
      {failure !== null && <p className={styles['error']} role="alert">{failure}</p>}
    </section>
  )
}

/** Render the shared auxiliary selector only when the Host serves auxiliary preferences. */
export function AuxiliaryModelSettings(props: Props): ReactNode {
  return <AuxiliaryModels {...props} />
}

export type { Task }
