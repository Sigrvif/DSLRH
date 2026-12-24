/**
 * fork(retry-default): global default retry-policy card on the Models page.
 *
 * Global default retry policy card on the Models settings page. It edits the
 * `llm` service's `defaultRetryPolicy`, which every provider without its own
 * policy inherits.
 *
 * @module dsh-client-ui-settings-models/client/DefaultRetryPolicyCard
 */

import { useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import type { SettingsNamespaceView, SettingsPathOpView } from '@deepseek-ai/dsh-api-remotes/client'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { EditorFooter } from './EditorFooter.tsx'
import { RetryPolicyEditor, retryPolicyDefaults, retryPolicyFailure } from './RetryPolicyEditor.tsx'
import type { RetryPolicyDefaults } from './RetryPolicyEditor.tsx'
import { pathOps } from './ProviderEditor.tsx'
import type { ModelsOperations } from './operations.ts'
import type { SettingsSchemaOperations } from './schema-operations.ts'
import type { en } from './locales.ts'
import styles from './ModelsSection.module.css'

const PATH = ['defaultRetryPolicy'] as const

/** Props of {@link DefaultRetryPolicyCard}. */
export interface DefaultRetryPolicyCardProps {
  /** The `llm` settings namespace view. */
  namespace: SettingsNamespaceView
  /** Settings-owned synchronous schema and immutable path operations. */
  schema: SettingsSchemaOperations
  /** The Host operations the card writes through. */
  operations: ModelsOperations
  /** Section copy. */
  t: (key: keyof typeof en) => string
  /** Disable writes (read-only settings provider). */
  readOnly: boolean
  /** Refresh the page after a committed write. */
  onSaved?: () => void | Promise<void>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeStored(value: unknown, defaults: RetryPolicyDefaults | undefined): unknown {
  if (!isRecord(value) || value['mode'] !== undefined || defaults === undefined) return value
  return { ...value, mode: defaults.mode }
}

function policyOps(before: unknown, after: unknown): SettingsPathOpView[] {
  if (after === undefined) return before === undefined ? [] : [{ op: 'unset', path: [...PATH] }]
  if (isRecord(after) && (before === undefined || isRecord(before))) return pathOps(PATH, before, after)
  return [{ op: 'set', path: [...PATH], value: after as JsonValue }]
}

/**
 * Render the global default retry-policy editor.
 * @param props - namespace view, schema callbacks, Host operations, copy, and save callback.
 * @returns the card, or null when the namespace schema declares no default policy.
 */
export function DefaultRetryPolicyCard(props: DefaultRetryPolicyCardProps): ReactNode {
  const { namespace, schema, operations, t, readOnly, onSaved } = props
  const root = useMemo(() => schema.rehydrate(namespace.schema), [namespace.schema, schema])
  const node = useMemo(() => schema.nodeAtPath(root, PATH), [root, schema])
  const defaults = useMemo(
    () => node === undefined ? undefined : retryPolicyDefaults(schema, node, schema.getPath(namespace.base, PATH)),
    [namespace.base, node, schema],
  )
  const stored = (): unknown => schema.getPath(namespace.user, PATH)
  const [draft, setDraft] = useState<unknown>(() => normalizeStored(stored(), defaults))
  const [committed, setCommitted] = useState<unknown>(stored)
  const [expectedRevision, setExpectedRevision] = useState(namespace.revision)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | undefined>(undefined)

  if (node === undefined || defaults === undefined) return null

  const policyFailure = retryPolicyFailure(schema, node, draft, defaults, t)
  const ops = policyOps(committed, draft)
  const disabled = readOnly || busy

  const apply = async (): Promise<void> => {
    if (policyFailure !== undefined || ops.length === 0) return
    setBusy(true)
    setFailure(undefined)
    try {
      const outcome = await operations.writeSettings(namespace.ns, ops, expectedRevision)
      if (outcome.kind !== 'written') {
        setFailure(outcome.kind === 'conflict' ? t('conflict') : outcome.message)
        return
      }
      const nextStored = schema.getPath(outcome.view.user, PATH)
      setCommitted(nextStored)
      setDraft(normalizeStored(nextStored, defaults))
      setExpectedRevision(outcome.view.revision)
      void onSaved?.()
    } catch {
      setFailure(t('auxiliaryUnconfirmed'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className={`${styles['rowCard']} ${styles['auxiliary']}`} aria-label={t('defaultRetryPolicy')}>
      <div className={styles['sectionHeader']}>
        <h3 className={styles['rowName']}>{t('defaultRetryPolicy')}</h3>
        <p className={styles['advancedHint']}>{t('defaultRetryPolicyHint')}</p>
      </div>
      <RetryPolicyEditor
        policy={draft}
        defaults={defaults}
        failure={policyFailure}
        failureId="default-retry-failure"
        showFailure
        t={t}
        disabled={disabled}
        onChange={(next) => {
          setDraft(next)
          setFailure(undefined)
        }}
      />
      {readOnly ? <p className={styles['notice']}>{t('readOnly')}</p> : null}
      {failure === undefined ? null : <p role="alert" className={styles['error']}>{failure}</p>}
      <EditorFooter
        t={t}
        busy={busy}
        submitDisabled={disabled || policyFailure !== undefined || ops.length === 0}
        submitLabelKey="apply"
        submitBusyLabelKey="applying"
        onCancel={() => {
          setDraft(normalizeStored(committed, defaults))
          setFailure(undefined)
        }}
        onSubmit={() => { void apply() }}
      />
    </section>
  )
}
