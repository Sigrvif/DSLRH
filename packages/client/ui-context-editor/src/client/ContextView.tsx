/** The Context tab: effective model-bound context (editable), the captured
 * request log, and the session's tools/params overrides. */

import { useCallback, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import type { CapturedRequest, ContextRow, OverridesRecord } from '@deepseek-ai/dsh-context-editor/types'
import type { ContextEditorApi } from './api.ts'
import styles from './ContextView.module.css'

export type PaneId = 'context' | 'requests' | 'tools'

export interface ContextViewProps {
  sessionId: string
  api: ContextEditorApi
  labels: (key: string) => string
}

type Preview = Awaited<ReturnType<ContextEditorApi['preview']>>

function clip(text: string, max = 400): string {
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function ContextPane({ sessionId, api, labels, preview, reload }: {
  sessionId: string
  api: ContextEditorApi
  labels: (key: string) => string
  preview: Preview
  reload: () => void
}): ReactNode {
  const [search, setSearch] = useState('')
  const [editingSeq, setEditingSeq] = useState<number | undefined>(undefined)
  const [draft, setDraft] = useState('')
  const [batch, setBatch] = useState<number[]>([])
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | undefined>(undefined)
  const [showJson, setShowJson] = useState(false)
  // fork(context-editor): fabricate one entry after an existing row.
  const [insertAfterSeq, setInsertAfterSeq] = useState<number | undefined>(undefined)
  const [insertRole, setInsertRole] = useState<'user' | 'assistant' | 'tool'>('user')
  const [insertText, setInsertText] = useState('')
  const [insertToolName, setInsertToolName] = useState('')
  const [insertToolArguments, setInsertToolArguments] = useState('{}')
  const [insertToolError, setInsertToolError] = useState(false)

  const filtered = search === ''
    ? preview.rows
    : preview.rows.filter(row => row.text.toLowerCase().includes(search.toLowerCase()))

  // fork(context-editor): edits made while the session runs queue for the turn's
  // close; while any edit is queued, follow the queue and refresh when it drains.
  const [polling, setPolling] = useState(false)
  useEffect(() => {
    if (!polling) return
    const timer = window.setInterval(() => {
      api.pendingEdits({ sessionId: sessionId as never }).then(
        (report) => {
          if (report.pending > 0) return
          setPolling(false)
          if (report.errors.length > 0) {
            setNotice(labels('state.queuedFailed').replace('{message}', report.errors.at(-1) ?? ''))
          } else {
            setNotice(undefined)
          }
          reload()
        },
        () => { setPolling(false) },
      )
    }, 1500)
    return () => { window.clearInterval(timer) }
  }, [polling, api, sessionId, labels, reload])

  const settled = useCallback((result: unknown): void => {
    const pending = typeof result === 'object' && result !== null
      && typeof (result as { pending?: unknown }).pending === 'number'
      ? (result as { pending: number }).pending
      : 0
    if (pending > 0) {
      setNotice(labels('state.queued'))
      setPolling(true)
    }
  }, [labels])

  const run = useCallback((action: () => Promise<unknown>): void => {
    setBusy(true)
    setNotice(undefined)
    action().then(
      (result) => { setBusy(false); settled(result); reload() },
      (failure: unknown) => {
        setBusy(false)
        setNotice(failure instanceof Error ? failure.message : String(failure))
      },
    )
  }, [reload, settled])

  const saveEdit = (row: ContextRow): void => {
    setEditingSeq(undefined)
    // Whole-row edits of assistant messages target their first text block:
    // reasoning (and its replay signature) then stays untouched instead of
    // being flattened into the replacement.
    const blockIndex = row.role === 'assistant'
      ? row.blocks.findIndex(block => (block as { type?: string }).type === 'text')
      : -1
    run(() => api.editMessage({
      sessionId: sessionId as never,
      targetSeq: row.seq,
      text: draft,
      ...(blockIndex > 0 ? { blockIndex } : {}),
    }))
  }

  const exclude = (startSeq: number, endSeq: number): void => {
    if (!window.confirm(labels('confirm.exclude'))) return
    run(() => api.excludeRange({ sessionId: sessionId as never, startSeq, endSeq }))
  }

  // One confirm covers the whole tail: the "fix a stopped prompt" path needs
  // no confirm-per-row walk.
  const excludeToEnd = (startSeq: number): void => {
    if (!window.confirm(labels('confirm.excludeToEnd'))) return
    run(() => api.excludeFrom({ sessionId: sessionId as never, startSeq }))
  }

  const restore = (row: ContextRow): void => {
    const checkpoint = row.checkpoint === true
    const cited = row.editedFrom ?? row.excludes ?? [row.seq]
    const startSeq = checkpoint ? row.seq : (cited[0] ?? row.seq)
    const endSeq = cited.at(-1) ?? startSeq
    run(async () => {
      try {
        // fork(context-editor): a fresh checkpoint row can lack editedFrom when
        // it folded an earlier checkpoint; expandCheckpoint restores the whole
        // fold through the compaction protocol and leaves Re-fold on the group.
        if (checkpoint) {
          await api.expandCheckpoint({ sessionId: sessionId as never, checkpointSeq: row.seq })
        } else {
          await api.restoreRange({ sessionId: sessionId as never, startSeq, endSeq })
        }
      } catch (error) {
        const code = (error as { code?: string }).code
        if (code === 'context-editor/requires-branch' && window.confirm(labels('confirm.branch'))) {
          const { sessionId: childId } = await api.createRecoveryBranch({ sessionId: sessionId as never, boundarySeq: startSeq - 1 })
          window.alert(labels('confirm.branchCreated').replace('{id}', String(childId)))
          return
        }
        throw error
      }
    })
  }

  // fork(context-editor): one Re-fold per restored group — the first row of
  // each refoldFrom group re-applies the checkpoint over the group's extent.
  const refoldGroups = new Map<number, { start: number; end: number; firstSeq: number }>()
  for (const row of preview.rows) {
    const from = row.refoldFrom
    if (from === undefined) continue
    const group = refoldGroups.get(from)
    if (group === undefined) {
      refoldGroups.set(from, { start: row.seq, end: row.seq, firstSeq: row.seq })
    } else {
      group.start = Math.min(group.start, row.seq)
      group.end = Math.max(group.end, row.seq)
    }
  }

  const refold = (row: ContextRow): void => {
    const from = row.refoldFrom
    const group = from === undefined ? undefined : refoldGroups.get(from)
    if (from === undefined || group === undefined) return
    run(() => api.refoldRange({
      sessionId: sessionId as never,
      startSeq: group.start,
      endSeq: group.end,
      checkpointSeq: from,
    }))
  }

  // fork(context-editor): one fabricated entry per action; the op accepts the
  // structured tool fields for the synthetic call+result pair.
  const openInsert = (seq: number): void => {
    setInsertAfterSeq(seq)
    setInsertRole('user')
    setInsertText('')
    setInsertToolName('')
    setInsertToolArguments('{}')
    setInsertToolError(false)
  }

  const submitInsert = (): void => {
    const afterSeq = insertAfterSeq
    if (afterSeq === undefined) return
    setInsertAfterSeq(undefined)
    run(() => api.insertMessage({
      sessionId: sessionId as never,
      afterSeq,
      entry: insertRole === 'tool'
        ? {
          role: 'tool',
          text: insertText,
          tool: { name: insertToolName, arguments: insertToolArguments, isError: insertToolError },
        }
        : { role: insertRole, text: insertText },
    }))
  }

  const toggleBatch = (seq: number): void => {
    setBatch(current => current.includes(seq) ? current.filter(seq_ => seq_ !== seq) : [...current, seq].sort((a, b) => a - b))
  }

  const batchExclude = (): void => {
    if (!window.confirm(labels('confirm.exclude'))) return
    setBusy(true)
    // Group the selection into contiguous runs; a single min..max range would
    // silently exclude unselected rows in between.
    const runs: Array<[number, number]> = []
    for (const seq of batch) {
      const current = runs.at(-1)
      if (current !== undefined && seq === current[1] + 1) current[1] = seq
      else runs.push([seq, seq])
    }
    const exclusions = runs.reduce<Promise<unknown>>(
      (chain, [start, end]) => chain.then(() => api.excludeRange({ sessionId: sessionId as never, startSeq: start, endSeq: end })),
      Promise.resolve(),
    )
    void exclusions.then(
      (result) => { setBusy(false); setBatch([]); settled(result); reload() },
      (failure: unknown) => { setBusy(false); setNotice(String(failure)) },
    )
  }

  const condense = (): void => {
    const first = batch[0]
    const last = batch.at(-1)
    if (first === undefined || last === undefined) return
    if (!window.confirm(labels('confirm.condense'))) return
    run(async () => {
      await api.condenseRange({ sessionId: sessionId as never, startSeq: first, endSeq: last })
      setBatch([])
    })
  }

  const batchEdit = (text: string): void => {
    if (batch.length === 0 || text === '') return
    setBusy(true)
    const edits = batch.reduce<Promise<unknown>>(
      (chain, seq) => chain.then(() => api.editMessage({ sessionId: sessionId as never, targetSeq: seq, text })),
      Promise.resolve(),
    )
    void edits.then(
      (result) => { setBusy(false); setBatch([]); settled(result); reload() },
      (failure: unknown) => { setBusy(false); setNotice(String(failure)) },
    )
  }

  return (
    <div className={styles.pane} data-testid="context-pane">
      <div className={styles.toolbar}>
        <input
          className={styles.search}
          type="search"
          placeholder={labels('context.search')}
          value={search}
          onChange={(event) => { setSearch(event.target.value) }}
        />
        <span className={styles.total} data-testid="context-total">{labels('context.total').replace('{tokens}', String(preview.totalTokens))}</span>
      </div>
      {batch.length > 0 ? (
        <div className={styles.batchBar} data-testid="batch-bar">
          <span>{batch.length}</span>
          <button type="button" disabled={busy} onClick={batchExclude}>{labels('action.exclude')}</button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              const text = window.prompt(labels('prompt.batchEdit')) ?? ''
              batchEdit(text)
            }}
          >
            {labels('action.edit')}
          </button>
          <button type="button" disabled={busy} onClick={condense}>{labels('action.condense')}</button>
          <button type="button" onClick={() => { setBatch([]) }}>{labels('action.cancel')}</button>
        </div>
      ) : null}
      {notice !== undefined ? <p className={styles.notice} role="alert">{notice}</p> : null}
      {insertAfterSeq !== undefined ? (
        // fork(context-editor): fabricate one entry after the chosen row.
        <div className={styles.insertForm} data-testid="insert-form">
          <span className={styles.stubRange}>{labels('insert.title').replace('{seq}', String(insertAfterSeq))}</span>
          <select
            value={insertRole}
            data-testid="insert-role"
            onChange={(event) => { setInsertRole(event.target.value as 'user' | 'assistant' | 'tool') }}
          >
            <option value="user">{labels('insert.role.user')}</option>
            <option value="assistant">{labels('insert.role.assistant')}</option>
            <option value="tool">{labels('insert.role.tool')}</option>
          </select>
          {insertRole === 'tool' ? (
            <>
              <input
                type="text"
                placeholder={labels('insert.toolName')}
                value={insertToolName}
                data-testid="insert-tool-name"
                onChange={(event) => { setInsertToolName(event.target.value) }}
              />
              <input
                type="text"
                placeholder={labels('insert.toolArguments')}
                value={insertToolArguments}
                data-testid="insert-tool-arguments"
                onChange={(event) => { setInsertToolArguments(event.target.value) }}
              />
              <label className={styles.insertError}>
                <input
                  type="checkbox"
                  checked={insertToolError}
                  onChange={(event) => { setInsertToolError(event.target.checked) }}
                />
                {labels('insert.toolError')}
              </label>
              <textarea
                rows={4}
                placeholder={labels('insert.toolResult')}
                value={insertText}
                data-testid="insert-text"
                onChange={(event) => { setInsertText(event.target.value) }}
              />
            </>
          ) : (
            <textarea
              rows={4}
              placeholder={labels('insert.text')}
              value={insertText}
              data-testid="insert-text"
              onChange={(event) => { setInsertText(event.target.value) }}
            />
          )}
          <span className={styles.actions}>
            <button type="button" disabled={busy} data-testid="insert-submit" onClick={() => { submitInsert() }}>{labels('action.insert')}</button>
            <button type="button" onClick={() => { setInsertAfterSeq(undefined) }}>{labels('action.cancel')}</button>
          </span>
        </div>
      ) : null}
      <ul className={styles.rows} data-testid="context-rows">
        {filtered.map((row) => {
          const editing = editingSeq === row.seq
          const rowClass = row.folded === true
            ? styles.rowFolded
            : editing
              ? styles.rowEditing
              : row.excluded
                ? styles.rowExcluded
                : styles.row
          return (
            <li
              key={row.seq}
              className={rowClass}
              data-testid={`context-row-${row.role}`}
            >
              {row.folded === true ? null : (
                <input
                  type="checkbox"
                  aria-label={labels('action.edit')}
                  checked={batch.includes(row.seq)}
                  onChange={() => { toggleBatch(row.seq) }}
                />
              )}
              <span className={styles.role}>{row.role}</span>
              {editing ? (
                <>
                  <span className={styles.tokens}>{row.estimateTokens}</span>
                  <span className={styles.editing}>
                    <textarea
                      value={draft}
                      rows={4}
                      data-testid={`edit-${String(row.seq)}`}
                      onChange={(event) => { setDraft(event.target.value) }}
                    />
                    <span className={styles.editActions}>
                      <button type="button" disabled={busy} onClick={() => { saveEdit(row) }}>{labels('action.save')}</button>
                      <button type="button" onClick={() => { setEditingSeq(undefined) }}>{labels('action.cancel')}</button>
                    </span>
                  </span>
                </>
              ) : (
                <>
                  {row.excluded ? (
                    // The stub names its coverage so an exclusion is readable at a
                    // glance: the shadowed seq range plus the removed text.
                    <span className={styles.text} data-testid={`excluded-${String(row.seq)}`}>
                      <span className={styles.stubRange}>
                        {labels('stub.range')
                          .replace('{start}', String(row.excludes?.[0] ?? row.seq))
                          .replace('{end}', String(row.excludes?.at(-1) ?? row.seq))}
                      </span>
                      {row.excludesText !== undefined ? <span className={styles.stubText}>{clip(row.excludesText)}</span> : null}
                    </span>
                  ) : (
                    <span className={styles.text}>{clip(row.text)}</span>
                  )}
                  {/* A folded row names its fold first: what it was compressed into
                    is the checkpoint row that follows it. A fabricated entry names
                    itself so its Restore reads as the revert it is. */}
                  {row.folded === true ? <span className={styles.badge}>{labels('badge.folded')}</span>
                    : row.inserted === true ? <span className={styles.badge}>{labels('badge.inserted')}</span>
                      : row.checkpoint === true ? <span className={styles.badge}>{labels('badge.checkpoint')}</span>
                        : row.editedFrom !== undefined ? <span className={styles.badge}>{labels('badge.edited')}</span> : null}
                  {row.excluded ? <span className={styles.badge}>{labels('badge.excluded')}</span> : null}
                  <span className={styles.tokens}>{row.estimateTokens}</span>
                  {row.folded === true ? null : (
                    <span className={styles.actions}>
                      {/* A checkpoint row edits as its summary: the frame is rewrapped
                        server-side, so the summary is the draft's whole subject. Any
                        visible row, including an already-edited replacement, stays editable. */}
                      {!row.excluded && !row.excludes
                        ? <button type="button" disabled={busy} data-testid={`edit-action-${String(row.seq)}`} onClick={() => { setEditingSeq(row.seq); setDraft(row.text) }}>{labels('action.edit')}</button>
                        : null}
                      {row.role !== 'system'
                        ? <button type="button" disabled={busy} data-testid={`insert-after-${String(row.seq)}`} onClick={() => { openInsert(row.seq) }}>{labels('action.insert')}</button>
                        : null}
                      {row.refoldFrom !== undefined && refoldGroups.get(row.refoldFrom)?.firstSeq === row.seq
                        ? <button type="button" disabled={busy} data-testid={`refold-${String(row.seq)}`} onClick={() => { refold(row) }}>{labels('action.refold')}</button>
                        : null}
                      {row.excluded || row.editedFrom !== undefined || row.checkpoint === true
                        ? <button type="button" disabled={busy} data-testid={`restore-${String(row.seq)}`} onClick={() => { restore(row) }}>{labels('action.restore')}</button>
                        : (
                          <>
                            <button type="button" disabled={busy} onClick={() => { exclude(row.seq, row.seq) }}>{labels('action.exclude')}</button>
                            <button type="button" disabled={busy} data-testid={`exclude-to-end-${String(row.seq)}`} onClick={() => { excludeToEnd(row.seq) }}>{labels('action.excludeToEnd')}</button>
                          </>
                        )}
                    </span>
                  )}
                </>
              )}
            </li>
          )
        })}
      </ul>
      <div className={styles.jsonToggle}>
        <button type="button" onClick={() => { setShowJson(current => !current) }}>{labels('action.showJson')}</button>
        {showJson ? (
          <pre className={styles.json} data-testid="next-request-json">{JSON.stringify({ config: preview.config, tools: preview.tools }, null, 2)}</pre>
        ) : null}
      </div>
    </div>
  )
}

function RequestsPane({ sessionId, api, labels }: {
  sessionId: string
  api: ContextEditorApi
  labels: (key: string) => string
}): ReactNode {
  const [entries, setEntries] = useState<CapturedRequest[]>([])
  const [hasMore, setHasMore] = useState(false)
  const [degraded, setDegraded] = useState(false)
  const [openSeq, setOpenSeq] = useState<number | undefined>(undefined)

  const load = useCallback((before?: number): void => {
    api.listRequests({ sessionId: sessionId as never, ...(before === undefined ? {} : { before }) }).then(
      (page) => {
        setEntries(current => before === undefined ? page.entries : [...current, ...page.entries])
        setHasMore(page.hasMore)
        setDegraded(page.captureDegraded)
      },
      () => { setDegraded(true) },
    )
  }, [api, sessionId])

  useEffect(() => { load() }, [load])

  return (
    <div className={styles.pane} data-testid="requests-pane">
      {degraded ? <p className={styles.notice} data-testid="degraded-notice">{labels('state.captureDegraded')}</p> : null}
      <ul className={styles.rows}>
        {entries.map(entry => (
          <li key={entry.seq} className={styles.row} data-testid={`request-${String(entry.seq)}`}>
            <span className={styles.tokens}>#{entry.seq}</span>
            <span className={styles.role}>{entry.purpose ?? labels('requests.agent')}</span>
            <span className={styles.text}>{entry.model} · {new Date(entry.time).toLocaleTimeString()} · {entry.status}</span>
            <button type="button" onClick={() => { setOpenSeq(current => current === entry.seq ? undefined : entry.seq) }}>
              {openSeq === entry.seq ? '▾' : '▸'}
            </button>
            {openSeq === entry.seq ? (
              <pre className={styles.json} data-testid={`request-json-${String(entry.seq)}`}>{JSON.stringify(entry, null, 2)}</pre>
            ) : null}
          </li>
        ))}
      </ul>
      {hasMore ? <button type="button" onClick={() => { load(entries.at(-1)?.seq) }}>{labels('action.loadMore')}</button> : null}
    </div>
  )
}

function ToolsPane({ sessionId, api, labels, preview, reload }: {
  sessionId: string
  api: ContextEditorApi
  labels: (key: string) => string
  preview: Preview
  reload: () => void
}): ReactNode {
  const tools = preview.tools ?? []
  const [record, setRecord] = useState<OverridesRecord | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    api.getOverrides({ sessionId: sessionId as never }).then(
      (result) => { setRecord(result.record) },
      () => { setRecord(null) },
    )
  }, [api, sessionId])

  const commit = (next: OverridesRecord): void => {
    setBusy(true)
    api.setTools({ sessionId: sessionId as never, removedTools: next.removedTools, toolEdits: next.toolEdits }).then(
      (saved) => { setBusy(false); setRecord(saved); reload() },
      (failure: unknown) => { setBusy(false); window.alert(String(failure)) },
    )
  }

  const removeTool = (name: string): void => {
    const current = record ?? { removedTools: [], toolEdits: {}, params: {} }
    if (current.removedTools.includes(name)) {
      commit({ ...current, removedTools: current.removedTools.filter((name_: string) => name_ !== name) })
      return
    }
    commit({ ...current, removedTools: [...current.removedTools, name] })
  }

  const setStop = (raw: string): void => {
    const current = record ?? { removedTools: [], toolEdits: {}, params: {} }
    const list = raw.split(',').map(entry => entry.trim()).filter(entry => entry !== '')
    const params: OverridesRecord['params'] = { ...current.params }
    if (list.length === 0) delete params['stop']
    else params['stop'] = list
    setBusy(true)
    api.setParams({ sessionId: sessionId as never, params }).then(
      (saved) => { setBusy(false); setRecord(saved); reload() },
      (failure: unknown) => { setBusy(false); window.alert(String(failure)) },
    )
  }

  const setParam = (field: string, raw: string): void => {
    const current = record ?? { removedTools: [], toolEdits: {}, params: {} }
    const value = raw === '' ? undefined : Number(raw)
    const params: OverridesRecord['params'] = { ...current.params }
    if (value === undefined || Number.isNaN(value)) {
      const rest: OverridesRecord['params'] = {}
      for (const [key, existing] of Object.entries(params)) {
        if (key !== field) rest[key as 'temperature'] = existing as never
      }
      setBusy(true)
      api.setParams({ sessionId: sessionId as never, params: rest }).then(
        (saved) => { setBusy(false); setRecord(saved); reload() },
        (failure: unknown) => { setBusy(false); window.alert(String(failure)) },
      )
      return
    }
    params[field as 'temperature'] = value
    setBusy(true)
    api.setParams({ sessionId: sessionId as never, params }).then(
      (saved) => { setBusy(false); setRecord(saved); reload() },
      (failure: unknown) => { setBusy(false); window.alert(String(failure)) },
    )
  }

  const removed = record?.removedTools ?? []
  const params = record?.params ?? {}

  return (
    <div className={styles.pane} data-testid="tools-pane">
      <p className={styles.total}>{labels('tools.note')}</p>
      <ul className={styles.rows} data-testid="tools-list">
        {tools.map((tool) => {
          const name = (tool as { name?: string }).name ?? ''
          return (
            <li key={name} className={styles.row} data-testid={`tool-${name}`}>
              <span className={styles.role}>{name}</span>
              <span className={styles.text}>{(tool as { description?: string }).description}</span>
              <button type="button" disabled={busy} onClick={() => { removeTool(name) }}>
                {removed.includes(name) ? labels('action.includeTool') : labels('action.removeTool')}
              </button>
            </li>
          )
        })}
      </ul>
      <div className={styles.toolbar} data-testid="params-form">
        {(['temperature', 'maxTokens'] as const).map(field => (
          <label key={field} className={styles.paramRow}>
            <span>{field}</span>
            <input
              type="number"
              step="any"
              defaultValue={params[field] === undefined ? '' : String(params[field])}
              data-testid={`param-${field}`}
              onBlur={(event) => { setParam(field, event.target.value) }}
            />
          </label>
        ))}
        <label className={styles.paramRow}>
          <span>{labels('params.stop')}</span>
          <input
            type="text"
            placeholder={labels('params.stopPlaceholder')}
            defaultValue={params['stop']?.join(', ') ?? ''}
            data-testid="param-stop"
            onBlur={(event) => { setStop(event.target.value) }}
          />
        </label>
      </div>
    </div>
  )
}

export function ContextView({ sessionId, api, labels }: ContextViewProps): ReactNode {
  const [pane, setPane] = useState<PaneId>('context')
  const [preview, setPreview] = useState<Preview | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [degraded, setDegraded] = useState(false)

  const reload = useCallback((): void => {
    setError(undefined)
    api.preview({ sessionId: sessionId as never }).then(
      (next) => { setPreview(next) },
      (failure: unknown) => {
        setError(failure instanceof Error ? failure.message : String(failure))
      },
    )
  }, [api, sessionId])

  useEffect(() => { reload() }, [reload])
  useEffect(() => {
    api.listRequests({ sessionId: sessionId as never }).then(
      (page) => { setDegraded(page.captureDegraded) },
      () => { setDegraded(false) },
    )
  }, [api, sessionId])

  return (
    <div className={styles.view} data-testid="context-editor-view">
      <div className={styles.tabs} role="tablist">
        {(['context', 'requests', 'tools'] as const).map(id => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={pane === id}
            className={pane === id ? styles.tabActive : styles.tab}
            onClick={() => { setPane(id) }}
          >
            {labels(`pane.${id}`)}
          </button>
        ))}
      </div>
      {error !== undefined ? (
        <p className={styles.error} data-testid="context-error">
          {labels('state.error').replace('{message}', error)}
        </p>
      ) : preview === undefined ? (
        <p>{labels('state.loading')}</p>
      ) : pane === 'context' ? (
        <>
          {degraded ? <p className={styles.notice} data-testid="degraded-notice">{labels('state.captureDegraded')}</p> : null}
          <ContextPane sessionId={sessionId} api={api} labels={labels} preview={preview} reload={reload} />
        </>
      ) : pane === 'requests' ? (
        <RequestsPane sessionId={sessionId} api={api} labels={labels} />
      ) : (
        <ToolsPane sessionId={sessionId} api={api} labels={labels} preview={preview} reload={reload} />
      )}
    </div>
  )
}
