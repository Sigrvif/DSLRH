// @vitest-environment jsdom
/** Global default retry-policy card on the Models settings page. */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import Schema from '@deepseek-ai/schemastery'
import type { SettingsNamespaceView } from '@deepseek-ai/dsh-api-remotes/client'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { DefaultRetryPolicyCard } from '../src/client/DefaultRetryPolicyCard.tsx'
import type { ModelsOperations } from '../src/client/operations.ts'
import { en } from '../src/client/locales.ts'
import { settingsSchema } from './settings-schema.client.ts'

afterEach(cleanup)

const backoff = Schema.object({
  initialDelayMs: Schema.number().min(Number.MIN_VALUE).max(2_147_483_647).default(500),
  maxDelayMs: Schema.number().min(Number.MIN_VALUE).max(2_147_483_647).default(10_000),
  jitterRatio: Schema.number().min(0).max(1).default(0.1),
})
const RetryPolicy = Schema.union([
  Schema.object({
    mode: Schema.const('normal').required(),
    maxRetries: Schema.number().step(1).min(0).max(Number.MAX_SAFE_INTEGER).default(5),
    retryableCodes: Schema.array(Schema.union([
      ...['EMPTY_RESPONSE', 'INVALID_REQUEST', 'INVALID_TOOL_ARGUMENTS', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'STREAM_CLOSED', 'MALFORMED_RESPONSE', 'QUOTA']
        .map(code => Schema.const(code)),
      Schema.string().min(1),
    ])).min(1).default(['EMPTY_RESPONSE', 'INVALID_REQUEST', 'INVALID_TOOL_ARGUMENTS', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT']),
    backoff,
  }),
  Schema.object({ mode: Schema.const('always').required(), backoff }),
])
const json = (schema: Schema): JsonValue => JSON.parse(JSON.stringify(schema.toJSON())) as JsonValue

function llmNamespace(layers: { base?: JsonValue; user?: JsonValue; revision?: number } = {}): SettingsNamespaceView {
  return {
    ns: 'llm',
    schema: json(Schema.object({ defaultRetryPolicy: RetryPolicy })),
    value: {},
    base: layers.base ?? {},
    user: layers.user ?? {},
    autoGenerate: false, applies: 'live', secrets: [], revision: layers.revision ?? 4,
  }
}

function setup(
  layers: { base?: JsonValue; user?: JsonValue; revision?: number } = {},
  options: {
    readOnly?: boolean
    outcome?: Awaited<ReturnType<ModelsOperations['writeSettings']>>
      | (() => Promise<Awaited<ReturnType<ModelsOperations['writeSettings']>>>)
  } = {},
) {
  const namespace = llmNamespace(layers)
  const written = {
    ...namespace,
    user: { defaultRetryPolicy: { mode: 'normal', maxRetries: 2 } },
    revision: 5,
  } satisfies SettingsNamespaceView
  const writeSettings = vi.fn<ModelsOperations['writeSettings']>(async () =>
    typeof options.outcome === 'function'
      ? options.outcome()
      : options.outcome ?? { kind: 'written', view: written })
  const operations: ModelsOperations = {
    storeCredential: vi.fn(() => Promise.resolve(undefined)),
    removeCredential: vi.fn(() => Promise.resolve(undefined)),
    writeSettings,
    discoverModels: vi.fn<ModelsOperations['discoverModels']>(() => Promise.resolve({ kind: 'found', models: [] })),
  }
  const onSaved = vi.fn()
  render(<DefaultRetryPolicyCard
    namespace={namespace}
    schema={settingsSchema}
    operations={operations}
    t={key => en[key]}
    readOnly={options.readOnly === true}
    onSaved={onSaved}
  />)
  const card = screen.getByRole('region', { name: en.defaultRetryPolicy })
  return { card, writeSettings, onSaved }
}

const mode = (card: HTMLElement) =>
  within(card).getByRole<HTMLSelectElement>('combobox', { name: en.retryPolicy })
const input = (card: HTMLElement, label: string) => within(card).getByLabelText<HTMLInputElement>(label)
const apply = (card: HTMLElement) => within(card).getByRole<HTMLButtonElement>('button', { name: en.apply })

describe('default retry policy card', () => {
  it('renders its heading and hint and commits a normal policy to the llm namespace', async () => {
    const { card, writeSettings, onSaved } = setup()
    expect(within(card).getByText(en.defaultRetryPolicyHint)).toBeTruthy()
    expect(mode(card).value).toBe('')
    expect(apply(card).disabled).toBe(true)

    fireEvent.change(mode(card), { target: { value: 'normal' } })
    fireEvent.change(input(card, en.retryMaxRetries), { target: { value: '2' } })
    expect(apply(card).disabled).toBe(false)
    fireEvent.click(apply(card))

    await waitFor(() => { expect(onSaved).toHaveBeenCalledOnce() })
    expect(writeSettings).toHaveBeenCalledWith('llm', [
      { op: 'set', path: ['defaultRetryPolicy', 'mode'], value: 'normal' },
      { op: 'set', path: ['defaultRetryPolicy', 'maxRetries'], value: 2 },
    ], 4)
    await waitFor(() => { expect(apply(card).disabled).toBe(true) })
  })

  it('shows a stored policy and unsets it when Default is chosen', async () => {
    const { card, writeSettings, onSaved } = setup({ user: { defaultRetryPolicy: { mode: 'always' } } })
    expect(mode(card).value).toBe('always')
    fireEvent.change(mode(card), { target: { value: '' } })
    fireEvent.click(apply(card))

    await waitFor(() => { expect(onSaved).toHaveBeenCalledOnce() })
    expect(writeSettings).toHaveBeenCalledWith('llm', [
      { op: 'unset', path: ['defaultRetryPolicy'] },
    ], 4)
  })

  it('refuses an invalid policy and disables Apply', () => {
    const { card } = setup()
    fireEvent.change(mode(card), { target: { value: 'normal' } })
    fireEvent.change(input(card, en.retryInitialDelay), { target: { value: '20000' } })
    expect(within(card).getByText(en.retryDelayOrder)).toBeTruthy()
    expect(apply(card).disabled).toBe(true)
  })

  it('reports a conflict and keeps the draft for retry', async () => {
    const { card, onSaved } = setup({}, { outcome: { kind: 'conflict', message: 'stale' } })
    fireEvent.change(mode(card), { target: { value: 'always' } })
    fireEvent.click(apply(card))
    await waitFor(() => { expect(within(card).getByText(en.conflict)).toBeTruthy() })
    expect(onSaved).not.toHaveBeenCalled()
    expect(apply(card).disabled).toBe(false)
  })

  it('reports a refused write and an unexpected rejection', async () => {
    const refused = setup({}, { outcome: { kind: 'refused', message: 'no write' } })
    fireEvent.change(mode(refused.card), { target: { value: 'always' } })
    fireEvent.click(apply(refused.card))
    await waitFor(() => { expect(within(refused.card).getByText('no write')).toBeTruthy() })
    cleanup()

    const failed = setup({}, { outcome: () => Promise.reject(new Error('boom')) })
    fireEvent.change(mode(failed.card), { target: { value: 'always' } })
    fireEvent.click(apply(failed.card))
    await waitFor(() => { expect(within(failed.card).getByText(en.auxiliaryUnconfirmed)).toBeTruthy() })
  })

  it('disables editing when read-only and explains why', () => {
    const { card } = setup({}, { readOnly: true })
    expect(mode(card).disabled).toBe(true)
    expect(apply(card).disabled).toBe(true)
    expect(within(card).getByText(en.readOnly)).toBeTruthy()
  })

  it('restores the stored draft on Cancel', () => {
    const { card, writeSettings } = setup({ user: { defaultRetryPolicy: { mode: 'always' } } })
    fireEvent.click(within(card).getByRole('button', { name: en.cancel }))
    expect(mode(card).value).toBe('always')
    expect(apply(card).disabled).toBe(true)
    expect(writeSettings).not.toHaveBeenCalled()
  })

  it('normalizes a stored policy without a mode and writes the inherited mode', async () => {
    const { card, writeSettings } = setup({ user: { defaultRetryPolicy: { backoff: { maxDelayMs: 2_000 } } } })
    expect(mode(card).value).toBe('normal')
    fireEvent.click(apply(card))
    await waitFor(() => { expect(writeSettings).toHaveBeenCalled() })
    expect(writeSettings.mock.calls[0]?.[1]).toEqual([
      { op: 'set', path: ['defaultRetryPolicy', 'mode'], value: 'normal' },
    ])
  })

  it('replaces a corrupt stored policy with a valid object and refuses it before editing', async () => {
    const { card, writeSettings } = setup({ user: { defaultRetryPolicy: 'sometimes' } })
    expect(apply(card).disabled).toBe(true)
    fireEvent.change(mode(card), { target: { value: 'normal' } })
    expect(apply(card).disabled).toBe(false)
    fireEvent.click(apply(card))
    await waitFor(() => { expect(writeSettings).toHaveBeenCalled() })
    expect(writeSettings.mock.calls[0]?.[1]).toEqual([
      { op: 'set', path: ['defaultRetryPolicy'], value: { mode: 'normal' } },
    ])
  })

  it('renders nothing when the schema has no default retry policy', () => {
    render(<DefaultRetryPolicyCard
      namespace={{ ...llmNamespace({ user: { defaultRetryPolicy: { mode: 'always' } } }), schema: json(Schema.object({ other: Schema.string() })) }}
      schema={settingsSchema}
      operations={{
        storeCredential: vi.fn(() => Promise.resolve(undefined)),
        removeCredential: vi.fn(() => Promise.resolve(undefined)),
        writeSettings: vi.fn(() => Promise.resolve({ kind: 'refused' as const, message: 'unused' })),
        discoverModels: vi.fn(() => Promise.resolve({ kind: 'found' as const, models: [] })),
      }}
      t={key => en[key]}
      readOnly={false}
    />)
    expect(screen.queryByRole('region', { name: en.defaultRetryPolicy })).toBeNull()
  })
})
