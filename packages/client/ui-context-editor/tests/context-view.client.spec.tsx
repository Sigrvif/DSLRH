// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { vi } from 'vitest'
import { ContextView } from '../src/client/ContextView.tsx'
import type { ContextEditorApi } from '../src/client/api.ts'
import type { ContextPreview } from '@deepseek-ai/dsh-context-editor/types'
import { en } from '../src/client/locales.ts'

let rendered = false
afterEach(() => {
  if (rendered) cleanup()
  rendered = false
})

function labelsOf(dictionary: Record<string, string>): (key: string) => string {
  return (key: string) => dictionary[key] ?? key
}

function fixturePreview(): ContextPreview {
  return {
    sessionId: 'ctx-view',
    rows: [
      { seq: 1, role: 'user', text: 'the question', blocks: [], excluded: false, estimateTokens: 6 },
      {
        seq: 4, role: 'assistant', text: 'the answer', blocks: [], excluded: false,
        editedFrom: [4], estimateTokens: 9,
      },
    ],
    totalTokens: 15,
    config: { temperature: 0.7 },
  }
}

function mockApi(preview: Promise<ContextPreview>): ContextEditorApi {
  return {
    preview: () => preview,
    editMessage: () => { throw new Error('unused') },
    excludeRange: () => { throw new Error('unused') },
    excludeFrom: () => { throw new Error('unused') },
    restoreRange: () => { throw new Error('unused') },
    expandCheckpoint: () => { throw new Error('unused') },
    refoldRange: () => { throw new Error('unused') },
    insertMessage: () => { throw new Error('unused') },
    pendingEdits: () => Promise.resolve({ pending: 0, errors: [] }),
    createRecoveryBranch: () => { throw new Error('unused') },
    condenseRange: () => { throw new Error('unused') },
    listRequests: () => Promise.resolve({ entries: [], hasMore: false, captureDegraded: false }),
    getRequest: () => { throw new Error('unused') },
    setTools: () => { throw new Error('unused') },
    setParams: () => { throw new Error('unused') },
    getOverrides: () => Promise.resolve({ record: null, inheritedByForks: false }),
  } satisfies ContextEditorApi
}

describe('ContextView', () => {
  it('renders preview rows with badges and totals', async () => {
    rendered = true
    render(<ContextView sessionId="ctx-view" api={mockApi(Promise.resolve(fixturePreview()))} labels={(key: string) => (en as Record<string, string>)[key] ?? key} />)
    await waitFor(() => { expect(screen.getByTestId('context-rows')).toBeDefined() })
    expect(screen.getAllByTestId('context-row-user')).toHaveLength(1)
    expect(screen.getAllByTestId('context-row-assistant')).toHaveLength(1)
    expect(screen.getByText('edited').textContent).toBeTruthy()
    expect(screen.getByTestId('context-total').textContent).toContain('15')
  })

  it('renders the error state when the remote rejects', async () => {
    rendered = true
    render(<ContextView sessionId="ctx-view" api={mockApi(Promise.reject(new Error('remote down')))} labels={(key: string) => (en as Record<string, string>)[key] ?? key} />)
    await waitFor(() => { expect(screen.getByTestId('context-error').textContent).toContain('remote down') })
  })

  it('wires the edit flow: save calls editMessage and reloads', async () => {
    rendered = true
    const calls: unknown[] = []
    const edited = fixturePreview()
    const rows = [{ ...edited.rows[0]!, text: 'new text' }, ...edited.rows.slice(1)]
    const previews = [edited, { ...edited, rows }]
    let reloads = 0
    const api = {
      ...mockApi(Promise.resolve(edited)),
      preview: () => { const next = previews[Math.min(reloads, previews.length - 1)]!; reloads += 1; return Promise.resolve(next) },
      editMessage: (args: { text: string }) => { calls.push(args); return Promise.resolve({ preview: previews[1]!, pending: 0 }) },
      listRequests: () => Promise.resolve({ entries: [], hasMore: false, captureDegraded: false }),
      getOverrides: () => Promise.resolve({ record: null, inheritedByForks: false }),
    } satisfies ContextEditorApi
    render(<ContextView sessionId="ctx-view" api={api} labels={labelsOf(en)} />)
    await waitFor(() => { expect(screen.getAllByTestId('context-row-user')).toHaveLength(1) })
    fireEvent.click(screen.getByTestId('edit-action-1'))
    // Editing replaces the row's normal actions with the editor and its Save/Cancel controls.
    expect(screen.queryByTestId('edit-action-1')).toBeNull()
    expect(screen.queryByTestId('exclude-to-end-1')).toBeNull()
    fireEvent.change(screen.getByTestId('edit-1'), { target: { value: 'new text' } })
    fireEvent.click(screen.getByText('Save'))
    await waitFor(() => { expect(calls).toHaveLength(1) })
    expect((calls[0] as { text: string }).text).toBe('new text')
    await waitFor(() => { expect(screen.getAllByText('new text').length).toBeGreaterThan(0) })
  })

  it('keeps an already-edited row editable', async () => {
    rendered = true
    const calls: unknown[] = []
    const base = fixturePreview()
    const api = {
      ...mockApi(Promise.resolve(base)),
      editMessage: (args: unknown) => { calls.push(args); return Promise.resolve({ preview: base, pending: 0 }) },
      listRequests: () => Promise.resolve({ entries: [], hasMore: false, captureDegraded: false }),
      getOverrides: () => Promise.resolve({ record: null, inheritedByForks: false }),
    } satisfies ContextEditorApi
    render(<ContextView sessionId="ctx-view" api={api} labels={labelsOf(en)} />)
    await waitFor(() => { expect(screen.getByTestId('context-rows')).toBeDefined() })
    expect(screen.getByText('edited')).toBeDefined()
    fireEvent.click(screen.getByTestId('edit-action-4'))
    expect(screen.getByTestId<HTMLTextAreaElement>('edit-4').value).toBe('the answer')
    fireEvent.change(screen.getByTestId('edit-4'), { target: { value: 'edited again' } })
    fireEvent.click(screen.getByText('Save'))
    await waitFor(() => { expect(calls).toHaveLength(1) })
    expect(calls[0]).toMatchObject({ targetSeq: 4, text: 'edited again' })
  })

  // fork(context-editor): a compressed (checkpoint) row reads and edits as its
  // summary — the frame is rewrapped server-side — while restore still undoes the fold.
  it('edits a compressed checkpoint row as its summary while keeping restore', async () => {
    rendered = true
    const calls: unknown[] = []
    const checkpointRow = {
      seq: 2, role: 'user' as const, text: 'summary of the folded span', blocks: [], excluded: false,
      editedFrom: [1, 2], checkpoint: true, estimateTokens: 12,
    }
    const base: ContextPreview = { sessionId: 'ctx-view', rows: [checkpointRow], totalTokens: 12, config: {} }
    const api = {
      ...mockApi(Promise.resolve(base)),
      editMessage: (args: { text: string }) => { calls.push(args); return Promise.resolve({ preview: base, pending: 0 }) },
      expandCheckpoint: (args: { checkpointSeq: number }) => { calls.push(args); return Promise.resolve({ preview: base, pending: 0 }) },
      listRequests: () => Promise.resolve({ entries: [], hasMore: false, captureDegraded: false }),
      getOverrides: () => Promise.resolve({ record: null, inheritedByForks: false }),
    } satisfies ContextEditorApi
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(<ContextView sessionId="ctx-view" api={api} labels={labelsOf(en)} />)
    await waitFor(() => { expect(screen.getByText('summary of the folded span')).toBeDefined() })
    expect(screen.getByText('compressed')).toBeDefined()
    // Edit opens the summary as the draft and saves it back as the row text.
    fireEvent.click(screen.getByTestId('edit-action-2'))
    expect(screen.getByTestId<HTMLTextAreaElement>('edit-2').value).toBe('summary of the folded span')
    fireEvent.change(screen.getByTestId('edit-2'), { target: { value: 'fixed summary' } })
    fireEvent.click(screen.getByText('Save'))
    await waitFor(() => { expect(calls).toHaveLength(1) })
    expect((calls[0] as { text: string }).text).toBe('fixed summary')
    // Restore still undoes the fold over the shadowed range.
    expect(screen.getByText('Restore original')).toBeDefined()
    fireEvent.click(screen.getByText('Restore original'))
    await waitFor(() => { expect(calls).toHaveLength(2) })
    expect(calls[1]).toMatchObject({ checkpointSeq: 2 })
    confirm.mockRestore()
  })

  it('restores a chained checkpoint row that carries no editedFrom', async () => {
    rendered = true
    const calls: unknown[] = []
    const checkpointRow = {
      seq: 9, role: 'user' as const, text: 'second fold summary', blocks: [], excluded: false,
      checkpoint: true, estimateTokens: 12,
    }
    const base: ContextPreview = { sessionId: 'ctx-view', rows: [checkpointRow], totalTokens: 12, config: {} }
    const api = {
      ...mockApi(Promise.resolve(base)),
      expandCheckpoint: (args: { checkpointSeq: number }) => { calls.push(args); return Promise.resolve({ preview: base, pending: 0 }) },
      restoreRange: () => { throw new Error('unused') },
      listRequests: () => Promise.resolve({ entries: [], hasMore: false, captureDegraded: false }),
      getOverrides: () => Promise.resolve({ record: null, inheritedByForks: false }),
    } satisfies ContextEditorApi
    render(<ContextView sessionId="ctx-view" api={api} labels={labelsOf(en)} />)
    await waitFor(() => { expect(screen.getByText('second fold summary')).toBeDefined() })
    fireEvent.click(screen.getByText('Restore original'))
    await waitFor(() => { expect(calls).toHaveLength(1) })
    expect(calls[0]).toMatchObject({ checkpointSeq: 9 })
  })

  it('renders folded originals dimmed without affordances beneath their checkpoint', async () => {
    rendered = true
    const foldedUser = {
      seq: 1, role: 'user' as const, text: 'the folded question', blocks: [], excluded: false,
      folded: true, estimateTokens: 6,
    }
    const checkpointRow = {
      seq: 3, role: 'user' as const, text: 'summary of the folded span', blocks: [], excluded: false,
      editedFrom: [1, 2], checkpoint: true, estimateTokens: 12,
    }
    const base: ContextPreview = { sessionId: 'ctx-view', rows: [foldedUser, checkpointRow], totalTokens: 18, config: {} }
    render(<ContextView sessionId="ctx-view" api={mockApi(Promise.resolve(base))} labels={labelsOf(en)} />)
    await waitFor(() => { expect(screen.getByText('the folded question')).toBeDefined() })
    expect(screen.getByText('folded')).toBeDefined()
    // No checkbox, no edit, no exclude: a folded row is display-only.
    expect(screen.queryByTestId('edit-1')).toBeNull()
    expect(screen.queryByTestId('exclude-to-end-1')).toBeNull()
    expect(screen.queryByText('Re-fold')).toBeNull()
    // The checkpoint keeps its own affordances.
    expect(screen.getByText('Edit')).toBeDefined()
    expect(screen.getByText('Restore original')).toBeDefined()
  })

  it('inserts a fabricated entry after a chosen row (fork context-editor)', async () => {
    rendered = true
    const calls: unknown[] = []
    const base: ContextPreview = {
      sessionId: 'ctx-view',
      rows: [{ seq: 1, role: 'user', text: 'the question', blocks: [], excluded: false, estimateTokens: 6 }],
      totalTokens: 6,
      config: {},
    }
    const api = {
      ...mockApi(Promise.resolve(base)),
      insertMessage: (args: { afterSeq: number; entry: { role: string; text: string } }) => {
        calls.push(args)
        return Promise.resolve({ preview: base, pending: 0 })
      },
      listRequests: () => Promise.resolve({ entries: [], hasMore: false, captureDegraded: false }),
      getOverrides: () => Promise.resolve({ record: null, inheritedByForks: false }),
    } satisfies ContextEditorApi
    render(<ContextView sessionId="ctx-view" api={api} labels={labelsOf(en)} />)
    await waitFor(() => { expect(screen.getByText('the question')).toBeDefined() })
    fireEvent.click(screen.getByText('Insert after'))
    fireEvent.change(screen.getByTestId('insert-text'), { target: { value: 'the fabricated entry' } })
    fireEvent.click(screen.getByTestId('insert-submit'))
    await waitFor(() => { expect(calls).toHaveLength(1) })
    expect(calls[0]).toMatchObject({ afterSeq: 1, entry: { role: 'user', text: 'the fabricated entry' } })
  })

  it('renders an inserted row with its own badge (fork context-editor)', async () => {
    rendered = true
    const insertedRow = {
      seq: 2, role: 'user' as const, text: 'the fabricated entry', blocks: [], excluded: false,
      inserted: true, editedFrom: [1], estimateTokens: 5,
    }
    const base: ContextPreview = {
      sessionId: 'ctx-view',
      rows: [{ seq: 1, role: 'user', text: 'the question', blocks: [], excluded: false, estimateTokens: 6 }, insertedRow],
      totalTokens: 11,
      config: {},
    }
    render(<ContextView sessionId="ctx-view" api={mockApi(Promise.resolve(base))} labels={labelsOf(en)} />)
    await waitFor(() => { expect(screen.getByText('the fabricated entry')).toBeDefined() })
    expect(screen.getByText('inserted')).toBeDefined()
    // Its Restore reverts the whole insert over the cited range.
    expect(screen.getByTestId('restore-2')).toBeDefined()
    // Fabricated entries edit like any message of their role.
    expect(screen.getAllByText('Edit').length).toBeGreaterThan(0)
  })

  it('re-folds a restored group back into its checkpoint', async () => {
    rendered = true
    const calls: unknown[] = []
    const restoredA = {
      seq: 5, role: 'user' as const, text: 'restored question', blocks: [], excluded: false,
      refoldFrom: 3, estimateTokens: 6,
    }
    const restoredB = {
      seq: 6, role: 'assistant' as const, text: 'restored answer', blocks: [], excluded: false,
      refoldFrom: 3, estimateTokens: 9,
    }
    const plain = {
      seq: 8, role: 'user' as const, text: 'later question', blocks: [], excluded: false, estimateTokens: 4,
    }
    const base: ContextPreview = { sessionId: 'ctx-view', rows: [restoredA, restoredB, plain], totalTokens: 19, config: {} }
    const api = {
      ...mockApi(Promise.resolve(base)),
      refoldRange: (args: { startSeq: number; endSeq: number; checkpointSeq: number }) => {
        calls.push(args)
        return Promise.resolve({ preview: base, pending: 0 })
      },
      listRequests: () => Promise.resolve({ entries: [], hasMore: false, captureDegraded: false }),
      getOverrides: () => Promise.resolve({ record: null, inheritedByForks: false }),
    } satisfies ContextEditorApi
    render(<ContextView sessionId="ctx-view" api={api} labels={labelsOf(en)} />)
    await waitFor(() => { expect(screen.getByText('restored question')).toBeDefined() })
    // One button for the group: on its first row, spanning the group's extent.
    expect(screen.getAllByText('Re-fold')).toHaveLength(1)
    fireEvent.click(screen.getByText('Re-fold'))
    await waitFor(() => { expect(calls).toHaveLength(1) })
    expect(calls[0]).toMatchObject({ startSeq: 5, endSeq: 6, checkpointSeq: 3 })
  })

  it('excludes a row through the confirm dialog', async () => {
    rendered = true
    const calls: unknown[] = []
    const api = {
      ...mockApi(Promise.resolve(fixturePreview())),
      excludeRange: (args: { startSeq: number }) => { calls.push(args); return Promise.resolve({ preview: fixturePreview(), pending: 0 }) },
      listRequests: () => Promise.resolve({ entries: [], hasMore: false, captureDegraded: false }),
      getOverrides: () => Promise.resolve({ record: null, inheritedByForks: false }),
    } satisfies ContextEditorApi
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(<ContextView sessionId="ctx-view" api={api} labels={labelsOf(en)} />)
    await waitFor(() => { expect(screen.getAllByTestId('context-rows')).toHaveLength(1) })
    fireEvent.click(screen.getAllByText('Exclude')[0]!)
    await waitFor(() => { expect(calls).toHaveLength(1) })
    expect((calls[0] as { startSeq: number }).startSeq).toBe(1)
    confirm.mockRestore()
  })

  // fork(context-editor): a busy edit queues; the view follows the queue and
  // refreshes when it drains.
  it('follows a queued edit until the queue drains', async () => {
    rendered = true
    const edited = fixturePreview()
    const rows = [{ ...edited.rows[0]!, text: 'new text' }, ...edited.rows.slice(1)]
    const previews = [edited, { ...edited, rows }]
    let reloads = 0
    let pending = 1
    const api = {
      ...mockApi(Promise.resolve(edited)),
      preview: () => { const next = previews[Math.min(reloads, previews.length - 1)]!; reloads += 1; return Promise.resolve(next) },
      editMessage: () => Promise.resolve({ preview: edited, pending: 1 }),
      pendingEdits: () => {
        const current = pending
        pending = 0
        return Promise.resolve({ pending: current, errors: current > 0 ? [] : ['queued edit failed'] })
      },
      listRequests: () => Promise.resolve({ entries: [], hasMore: false, captureDegraded: false }),
      getOverrides: () => Promise.resolve({ record: null, inheritedByForks: false }),
    } satisfies ContextEditorApi
    render(<ContextView sessionId="ctx-view" api={api} labels={labelsOf(en)} />)
    await waitFor(() => { expect(screen.getAllByTestId('context-row-user')).toHaveLength(1) })
    fireEvent.click(screen.getByTestId('edit-action-1'))
    fireEvent.change(screen.getByTestId('edit-1'), { target: { value: 'new text' } })
    fireEvent.click(screen.getByText('Save'))
    // The queued notice shows while the queue holds the edit...
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toContain('queued') }, { timeout: 5_000 })
    // ...and the drained queue reloads into the failure notice.
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toContain('queued edit failed') }, { timeout: 10_000 })
  })

  it('renders an excluded stub with its coverage and restore affordance', async () => {
    rendered = true
    const preview = fixturePreview()
    const rows = [{
      seq: 6, role: 'user' as const, text: '', blocks: [], excluded: true,
      excludes: [1, 4], excludesText: 'the question\nthe answer', estimateTokens: 0,
    }]
    const api = {
      ...mockApi(Promise.resolve({ ...preview, rows })),
      restoreRange: () => Promise.resolve({ preview, pending: 0 }),
      listRequests: () => Promise.resolve({ entries: [], hasMore: false, captureDegraded: false }),
      getOverrides: () => Promise.resolve({ record: null, inheritedByForks: false }),
    } satisfies ContextEditorApi
    render(<ContextView sessionId="ctx-view" api={api} labels={labelsOf(en)} />)
    await waitFor(() => { expect(screen.getByTestId('excluded-6')).toBeDefined() })
    expect(screen.getByTestId('excluded-6').textContent).toContain('Excludes #1–#4')
    expect(screen.getByTestId('excluded-6').textContent).toContain('the question')
    expect(screen.getByTestId('restore-6')).toBeDefined()
  })

  it('excludes a row and its tail through one confirm', async () => {
    rendered = true
    const calls: unknown[] = []
    const api = {
      ...mockApi(Promise.resolve(fixturePreview())),
      excludeFrom: (args: { startSeq: number }) => { calls.push(args); return Promise.resolve({ preview: fixturePreview(), pending: 0 }) },
      listRequests: () => Promise.resolve({ entries: [], hasMore: false, captureDegraded: false }),
      getOverrides: () => Promise.resolve({ record: null, inheritedByForks: false }),
    } satisfies ContextEditorApi
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(<ContextView sessionId="ctx-view" api={api} labels={labelsOf(en)} />)
    await waitFor(() => { expect(screen.getAllByTestId('context-rows')).toHaveLength(1) })
    fireEvent.click(screen.getByTestId('exclude-to-end-1'))
    await waitFor(() => { expect(calls).toHaveLength(1) })
    expect((calls[0] as { startSeq: number }).startSeq).toBe(1)
    expect(confirm).toHaveBeenCalledTimes(1)
    confirm.mockRestore()
  })

  it('lists captured requests and exposes their JSON', async () => {
    rendered = true
    const api = {
      ...mockApi(Promise.resolve(fixturePreview())),
      listRequests: () => Promise.resolve({
        entries: [{
          seq: 1, time: '2026-10-29T00:00:00.000Z', purpose: 'compaction' as const,
          provider: 'actual', model: 'm.gguf', config: {}, messages: [], status: 'error' as const, error: 'boom',
        }],
        hasMore: false, captureDegraded: true,
      }),
      getOverrides: () => Promise.resolve({ record: null, inheritedByForks: false }),
    } satisfies ContextEditorApi
    render(<ContextView sessionId="ctx-view" api={api} labels={labelsOf(en)} />)
    fireEvent.click(screen.getByText('Requests'))
    await waitFor(() => { expect(screen.getByTestId('request-1')).toBeDefined() })
    expect(screen.getByTestId('degraded-notice').textContent).toContain('failing')
    fireEvent.click(screen.getByTestId('request-1').querySelector('button')!)
    expect(screen.getByTestId('request-json-1').textContent).toContain('boom')
  })

  it('edits params from the tools pane', async () => {
    rendered = true
    const calls: unknown[] = []
    const api = {
      ...mockApi(Promise.resolve(fixturePreview())),
      getOverrides: () => Promise.resolve({
        record: { removedTools: [], toolEdits: {}, params: { temperature: 0.5 } }, inheritedByForks: false,
      }),
      setParams: (args: { params: { temperature?: number } }) => {
        calls.push(args)
        return Promise.resolve({ removedTools: [], toolEdits: {}, params: args.params })
      },
      listRequests: () => Promise.resolve({ entries: [], hasMore: false, captureDegraded: false }),
    } satisfies ContextEditorApi
    render(<ContextView sessionId="ctx-view" api={api} labels={labelsOf(en)} />)
    fireEvent.click(screen.getByText('Tools & params'))
    await waitFor(() => { expect(screen.getByTestId('param-temperature')).toBeDefined() })
    fireEvent.change(screen.getByTestId('param-temperature'), { target: { value: '0.3' } })
    fireEvent.blur(screen.getByTestId('param-temperature'))
    await waitFor(() => { expect(calls).toHaveLength(1) })
    expect((calls[0] as { params: { temperature?: number } }).params.temperature).toBe(0.3)
  })
})
