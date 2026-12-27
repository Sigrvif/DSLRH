// @vitest-environment jsdom
/** fork(context-editor): the chat prompt edit-and-resend components. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import type { PromptAttachmentsOwnerProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { en } from '../src/client/locales.ts'
import { provideChatEditFace, chatEdit, ChatPromptEditAction, ContextEditUserNodeView } from '../src/client/chat-edit.tsx'
import type { ContextEditorApi } from '../src/client/api.ts'

/** The stubbed standard bubble: the fallback branch the editor delegates to. */
function StandardBubble(): object {
  return <div data-testid="standard-user-view" />
}

/** The stubbed bubble is passed to the face directly (the seat-scan result). */
function bubbleOf(): unknown {
  return StandardBubble
}

afterEach(() => {
  cleanup()
  chatEdit.close('m-1')
})

function labelsOf(): (key: string) => string {
  return (key: string) => (en as Record<string, string>)[key] ?? key
}

/** The empty effective preview the mocks answer with. */
function emptyPreview() {
  return { sessionId: 's', rows: [], totalTokens: 0, config: {} }
}

function mockApi(): ContextEditorApi & {
  excludeFrom: ReturnType<typeof vi.fn>
} {
  return {
    excludeFrom: vi.fn(() => Promise.resolve({ preview: emptyPreview(), pending: 0 })),
    preview: () => Promise.resolve(emptyPreview()),
    editMessage: () => { throw new Error('unused') },
    excludeRange: () => { throw new Error('unused') },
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
  } satisfies ContextEditorApi & { excludeFrom: ReturnType<typeof vi.fn> }
}

/** A durable user node carrying one text block. */
function userNode() {
  return {
    target: 'chat',
    kind: 'user',
    anchorSeq: 5,
    location: { kind: 'step', turn: { turn: 1 }, step: { turn: 1, step: 1 } },
    visibility: 'visible',
    data: {
      messageId: 'm-1',
      seq: 5,
      time: 0,
      content: [{ type: 'text', text: 'typo text' }] as unknown[],
      source: { kind: 'user' },
    },
  }
}

function PromptAttachmentsStub({ items, canAdd, onAddFiles, onRemove }: PromptAttachmentsOwnerProps) {
  return (
    <div data-prompt-attachments="">
      {items.map(item => (
        <span key={item.key} data-attachment-key={item.key} data-attachment-source={item.source}>
          {item.source === 'stored'
            ? item.kind === 'image' ? item.attachment.attachmentId : item.attachment.name
            : item.file.name}
          <button type="button" aria-label={`移除附件 ${item.key}`} onClick={() => { onRemove(item.key) }}>remove</button>
        </span>
      ))}
      {canAdd
        ? <button type="button" onClick={() => { onAddFiles([new File(['new'], 'added.png', { type: 'image/png' })]) }}>添加附件</button>
        : null}
    </div>
  )
}

function editorKit(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: 's-1',
    loadImage: vi.fn(() => Promise.resolve('blob:durable')),
    renderFactorySlot: (name: string, owner: unknown) => name === 'conversation.promptAttachments'
      ? createElement(PromptAttachmentsStub, owner as PromptAttachmentsOwnerProps)
      : null,
    useProjection: (() => undefined) as never,
    useFileUploads: ((selector: (value: Record<string, never>) => unknown) => selector({})) as never,
    useSession: ((selector: (value: { subagent: null }) => unknown) => selector({ subagent: null })) as never,
    useAccess: (() => true) as never,
    createDrafts: vi.fn(() => []),
    releaseDraft: vi.fn(),
    retryDraft: vi.fn(),
    serializeDrafts: vi.fn(() => Promise.resolve({ attachments: [] })),
    sendPrompt: vi.fn(() => Promise.resolve()),
    ...overrides,
  }
}

describe('ChatPromptEditor', () => {
  it('opens with the message text, and cancel restores the standard view without calls', async () => {
    const api = mockApi()
    provideChatEditFace(api, labelsOf(), bubbleOf())
    chatEdit.open('m-1')
    const kit = editorKit()
    const view = render(createElement(ContextEditUserNodeView, {
      node: userNode(), ...kit,
    } as never))
    const editor = await waitFor(() => view.container.querySelector('[data-testid="prompt-editor"]')!)
    expect(editor.querySelector('textarea')!.value).toBe('typo text')
    fireEvent.click(screen.getByText('Cancel'))
    await waitFor(() => { expect(view.container.querySelector('[data-testid="standard-user-view"]')).not.toBeNull() })
    expect(api.excludeFrom).not.toHaveBeenCalled()
    expect(kit.sendPrompt).not.toHaveBeenCalled()
  })

  it('save & resend excludes from the message seq and sends the edited text', async () => {
    const api = mockApi()
    provideChatEditFace(api, labelsOf(), bubbleOf())
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    chatEdit.open('m-1')
    const kit = editorKit()
    const view = render(createElement(ContextEditUserNodeView, {
      node: userNode(), ...kit,
    } as never))
    await waitFor(() => { expect(view.container.querySelector('[data-testid="prompt-editor"]')).not.toBeNull() })
    fireEvent.change(view.container.querySelector('[data-testid="prompt-editor"] textarea')!, { target: { value: 'fixed text' } })
    fireEvent.click(screen.getByText('Save & resend'))
    await waitFor(() => { expect(api.excludeFrom).toHaveBeenCalledTimes(1) })
    expect(api.excludeFrom).toHaveBeenCalledWith({ sessionId: 's-1', startSeq: 5 })
    expect(kit.sendPrompt).toHaveBeenCalledWith([{ type: 'text', text: 'fixed text' }])
    await waitFor(() => { expect(view.container.querySelector('[data-testid="standard-user-view"]')).not.toBeNull() })
    confirm.mockRestore()
  })

  it('preserves durable attachments and adds and removes browser attachments on save', async () => {
    const api = mockApi()
    api.preview = () => Promise.resolve(emptyPreview())
    provideChatEditFace(api, labelsOf(), bubbleOf())
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    chatEdit.open('m-1')
    const node = userNode()
    node.data.content = [
      { type: 'text', text: 'with attachments' },
      { type: 'image', attachment: { attachmentId: 'att-image', mediaType: 'image/png', bytes: 1, width: 1, height: 1 } },
      { type: 'file', attachment: { attachmentId: 'att-file', name: 'notes.txt', bytes: 10 } },
    ]
    const descriptor = {
      kind: 'image' as const,
      id: 'draft-image' as never,
      file: new File(['x'], 'added.png', { type: 'image/png' }),
      previewUrl: 'blob:draft',
    }
    const kit = editorKit({
      createDrafts: vi.fn(() => [descriptor]),
      serializeDrafts: vi.fn(() => Promise.resolve({
        attachments: [{ type: 'image', mediaType: 'image/png', data: 'AA==' }],
      })),
    })
    const view = render(createElement(ContextEditUserNodeView, { node, ...kit } as never))
    const editor = await waitFor(() => view.container.querySelector('[data-testid="prompt-editor"]')!)
    expect(editor.querySelector('[data-attachment-key="stored:1"]')?.textContent).toContain('att-image')
    expect(editor.querySelector('[data-attachment-key="stored:2"]')?.textContent).toContain('notes.txt')
    fireEvent.click(screen.getByRole('button', { name: '添加附件' }))
    expect(editor.querySelector('[data-attachment-key="stored:1"]')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '移除附件 stored:2' }))
    expect(editor.querySelector('[data-attachment-key="stored:2"]')).toBeNull()
    fireEvent.click(screen.getByText('Save & resend'))
    await waitFor(() => {
      expect(kit.sendPrompt).toHaveBeenCalledWith([
        { type: 'image', attachment: { attachmentId: 'att-image', mediaType: 'image/png', bytes: 1, width: 1, height: 1 } },
        { type: 'image', mediaType: 'image/png', data: 'AA==' },
        { type: 'text', text: 'with attachments' },
      ])
    })
    expect(kit.serializeDrafts).toHaveBeenCalledWith(['draft-image'])
    expect(kit.releaseDraft).toHaveBeenCalledWith('draft-image')
    confirm.mockRestore()
  })

  it('cancel releases added draft attachments without sending', async () => {
    const api = mockApi()
    provideChatEditFace(api, labelsOf(), bubbleOf())
    chatEdit.open('m-1')
    const descriptor = {
      kind: 'image' as const,
      id: 'draft-cancel' as never,
      file: new File(['x'], 'cancel.png', { type: 'image/png' }),
      previewUrl: 'blob:cancel',
    }
    const kit = editorKit({ createDrafts: vi.fn(() => [descriptor]) })
    const view = render(createElement(ContextEditUserNodeView, { node: userNode(), ...kit } as never))
    await waitFor(() => { expect(view.container.querySelector('[data-testid="prompt-editor"]')).not.toBeNull() })
    fireEvent.click(screen.getByRole('button', { name: '添加附件' }))
    fireEvent.click(screen.getByText('Cancel'))
    await waitFor(() => { expect(kit.releaseDraft).toHaveBeenCalledWith('draft-cancel') })
    expect(kit.sendPrompt).not.toHaveBeenCalled()
  })

  it('adds clipboard images pasted into the inline editor', async () => {
    const api = mockApi()
    provideChatEditFace(api, labelsOf(), bubbleOf())
    chatEdit.open('m-1')
    const descriptor = {
      kind: 'image' as const,
      id: 'draft-pasted' as never,
      file: new File(['p'], 'pasted.png', { type: 'image/png' }),
      previewUrl: 'blob:pasted',
    }
    const createDrafts = vi.fn(() => [descriptor])
    const kit = editorKit({ createDrafts })
    const view = render(createElement(ContextEditUserNodeView, { node: userNode(), ...kit } as never))
    const editor = await waitFor(() => view.container.querySelector('[data-testid="prompt-editor"]')!)
    const textarea = editor.querySelector('textarea')!
    const image = new File(['x'], 'pasted.png', { type: 'image/png' })
    const folder = new File([], 'folder')
    expect(fireEvent.paste(textarea, { clipboardData: {
      items: [
        { kind: 'string', getAsFile: () => null },
        { kind: 'file', getAsFile: () => image },
        { kind: 'file', getAsFile: () => folder, webkitGetAsEntry: () => ({ isDirectory: true }) },
      ],
      getData: () => '',
    } })).toBe(false)
    expect(kit.createDrafts).toHaveBeenCalledWith([image], true)
    expect(editor.querySelector('[data-attachment-key="draft-pasted"]')).not.toBeNull()

    const mixed = new File(['m'], 'mixed.png', { type: 'image/png' })
    createDrafts.mockImplementationOnce(() => [{
      ...descriptor,
      id: 'draft-mixed' as never,
      file: mixed,
      previewUrl: 'blob:mixed',
    }])
    expect(fireEvent.paste(textarea, { clipboardData: {
      items: [{ kind: 'file', getAsFile: () => mixed }],
      getData: () => 'pasted text',
    } })).toBe(true)
    expect(kit.createDrafts).toHaveBeenLastCalledWith([mixed], true)
  })

  it('keeps the editor open with the error when the exclusion fails', async () => {
    const api = mockApi()
    api.excludeFrom = vi.fn(() => Promise.reject(new Error('session has an open turn')))
    provideChatEditFace(api, labelsOf(), bubbleOf())
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    chatEdit.open('m-1')
    const kit = editorKit()
    const view = render(createElement(ContextEditUserNodeView, {
      node: userNode(), ...kit,
    } as never))
    await waitFor(() => { expect(view.container.querySelector('[data-testid="prompt-editor"]')).not.toBeNull() })
    fireEvent.click(screen.getByText('Save & resend'))
    await waitFor(() => { expect(screen.getByText('session has an open turn')).not.toBeNull() })
    expect(view.container.querySelector('[data-testid="prompt-editor"]')).not.toBeNull()
    expect(kit.sendPrompt).not.toHaveBeenCalled()
    confirm.mockRestore()
  })
})

describe('ChatPromptEditAction', () => {
  const access = (allowed: boolean) => () => allowed
  const session = (running: boolean) => (selector: (snapshot: { running: boolean }) => boolean) => selector({ running })
  const base = { messageId: 'm-1' }

  it('renders nothing while the session runs', () => {
    provideChatEditFace(mockApi(), labelsOf(), bubbleOf())
    const view = render(createElement(ChatPromptEditAction, {
      ...base, useSession: session(true), useAccess: access(true),
    } as never))
    expect(view.container.querySelector('button')).toBeNull()
  })

  it('renders nothing without prompt access', () => {
    provideChatEditFace(mockApi(), labelsOf(), bubbleOf())
    const view = render(createElement(ChatPromptEditAction, {
      ...base, useSession: session(false), useAccess: access(false),
    } as never))
    expect(view.container.querySelector('button')).toBeNull()
  })

  it('opens the editor for the clicked message on a settled session', () => {
    provideChatEditFace(mockApi(), labelsOf(), bubbleOf())
    const view = render(createElement(ContextEditUserNodeView, {
      node: userNode(), ...editorKit(),
    } as never))
    expect(view.container.querySelector('[data-testid="standard-user-view"]')).not.toBeNull()
    const action = render(createElement(ChatPromptEditAction, {
      ...base, useSession: session(false), useAccess: access(true),
    } as never))
    fireEvent.click(action.container.querySelector('button')!)
    return waitFor(() => { expect(view.container.querySelector('[data-testid="prompt-editor"]')).not.toBeNull() })
  })
})
