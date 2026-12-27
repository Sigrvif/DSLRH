/**
 * The chat-side prompt edit-and-resend (fork context-editor): a pencil action
 * on every durable user/steering bubble and an inline editor that replaces
 * the bubble. Saving excludes the message and its whole tail from model
 * context (restorable in the Context tab) and resubmits the edited content
 * through the conversation's normal prompt admission, so a stopped turn with a
 * typo or a changed attachment needs no Context-tab round trip.
 * @module @deepseek-ai/dsh-client-ui-context-editor/client/chat-edit
 */

import { memo, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ClipboardEvent, ReactNode } from 'react'
import type { ChatNode, ChatNodeViewProps } from '@deepseek-ai/dsh-client-ui-chat/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { IconEditOutlineRegular, readClipboardFiles, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  ComposerAttachment, DraftAttachmentId, DraftFileUploads, IConversation, PromptAttachmentItem, UserMessageNode,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ContextEditorApi } from './api.ts'
import css from './ChatEdit.module.css'

/** Message ids with the inline editor open (message ids are globally unique; the roster stays tiny). */
const editing = createSnapshotStore<string[]>([])

/** Stable useSyncExternalStore adapters over the editor roster (keeps referential identity across renders). */
const subscribeEditing = (onStoreChange: () => void): (() => void) => editing.subscribe(onStoreChange)
const editingSnapshot = (): string[] => editing.getSnapshot()

/** Open/close the inline editor for one message. */
export const chatEdit = {
  open: (messageId: string): void => { editing.update((draft) => { if (!draft.includes(messageId)) draft.push(messageId) }) },
  // In-place splice: the snapshot store's update discards the mutator's
  // return value, so a filter-return would silently keep the editor open.
  close: (messageId: string): void => {
    editing.update((draft) => {
      const index = draft.indexOf(messageId)
      if (index >= 0) draft.splice(index, 1)
    })
  },
}

/** The shared remote face and copy seat, provisioned once at plugin apply. */
let shared: {
  api: ContextEditorApi
  labels: (key: string) => string
  /** The standard user/steering bubble renderer, resolved from the chat node seat. */
  bubble: unknown
} | undefined

/**
 * Wire the chat components to the mounted `contextEditor` remote, the plugin's
 * own dictionary, and the chat slot registry. `locale.bind` returns the stable
 * per-namespace translate, so the seat stays live across dictionary switches.
 * @param api - the camelCase-adapted remote face.
 * @param labels - the `contextEditor` translate seat.
 * @param bubble - the standard user/steering bubble renderer, read from the
 *   chat node seat's ui-chat registration (the module graph forbids a runtime
 *   import between client feature packages).
 */
export function provideChatEditFace(api: ContextEditorApi, labels: (key: string) => string, bubble: unknown): void {
  shared = { api, labels, bubble }
}

function face(): { api: ContextEditorApi; labels: (key: string) => string; bubble: unknown } {
  if (shared === undefined) throw new Error('context-editor: chat edit face provisioned after use')
  return shared
}

/**
 * The standard user/steering bubble renderer ui-chat keeps registered beside
 * this package's replacement (the fallback entry on the shared node seat).
 * Undefined only before ui-chat's registration — the transcript rendering it
 * serves cannot exist then either.
 */
function userBubble(): ((props: ContextEditUserViewProps & { promptActions?: ReactNode }) => ReactNode) | undefined {
  const component = face().bubble
  return component === undefined ? undefined : component as (props: ContextEditUserViewProps & { promptActions?: ReactNode }) => ReactNode
}

/** Plain text of a message's content blocks (the editor edits text only). */
function textOf(content: readonly unknown[]): string {
  return content
    .map(block => (block as { type?: string }).type === 'text' ? ((block as { text?: string }).text ?? '') : '')
    .filter(text => text !== '')
    .join('\n')
}

/** A durable prompt content array accepted by the conversation prompt admission. */
type PromptContent = Parameters<IConversation['sendPromptContent']>[1]

/** Serialized draft attachment payloads returned by the conversation service. */
type SerializedDrafts = Awaited<ReturnType<IConversation['serializeDraftAttachments']>>

/** fork(edit-attachments): conversation-owned attachment editing operations injected into the chat node renderer. */
export interface ChatEditInjected {
  hooks: {
    /** Live upload state for browser-owned draft attachments. */
    fileUploads: ObservableSnapshot<DraftFileUploads>
  }
  createDrafts: (files: readonly File[], uploadImages: boolean) => readonly ComposerAttachment[]
  releaseDraft: (id: DraftAttachmentId) => void
  retryDraft: (id: DraftAttachmentId) => void
  serializeDrafts: (ids: readonly DraftAttachmentId[]) => Promise<SerializedDrafts>
  sendPrompt: (content: PromptContent) => Promise<void>
}

/** One durable attachment carried by the edited message. */
type StoredEditItem = Extract<PromptAttachmentItem, { readonly source: 'stored' }>

/** One browser-owned draft attachment added in the editor. */
interface DraftEditItem {
  readonly key: string
  readonly source: 'draft'
  readonly draftId: DraftAttachmentId
  readonly descriptor: ComposerAttachment
}

type EditItem = StoredEditItem | DraftEditItem

/** fork(edit-attachments): durable image and file blocks from the original message, in message order. */
function storedAttachmentsOf(content: UserMessageNode['content']): StoredEditItem[] {
  const items: StoredEditItem[] = []
  content.forEach((block, index) => {
    if (block.type === 'image') {
      items.push({ key: `stored:${String(index)}`, kind: 'image', source: 'stored', attachment: block.attachment })
    } else if (block.type === 'file') {
      items.push({ key: `stored:${String(index)}`, kind: 'file', source: 'stored', attachment: block.attachment })
    }
  })
  return items
}

/** Props of the pencil button, narrowed from the wrapper's standard face. */
export interface ChatPromptEditActionProps {
  messageId: string
  useSession: ContextEditUserViewProps['useSession']
  useAccess: ContextEditUserViewProps['useAccess']
}

/**
 * The pencil in the user bubble's action strip. Hidden while the Session runs
 * (the tail must be settled before an exclusion is admitted) or without
 * prompt access.
 * @param props - owner message id and the session selectors.
 * @returns the icon button, or nothing while gated.
 */
export const ChatPromptEditAction = memo(function ChatPromptEditAction({
  messageId, useSession, useAccess,
}: ChatPromptEditActionProps): ReactNode {
  const settled = useSession(snapshot => !snapshot.running && !snapshot.removed)
  const allowed = useAccess('session/prompt')
  if (!settled || !allowed) return null
  return (
    <Tooltip label={face().labels('edit.action')} side="bottom">
      <button
        type="button"
        className={css.action}
        aria-label={face().labels('edit.action')}
        onClick={() => { chatEdit.open(messageId) }}
      >
        <IconEditOutlineRegular />
      </button>
    </Tooltip>
  )
})

/** Full props of the keyed user/steering replacement renderer. */
type ContextEditUserViewProps = ChatNodeViewProps<'user' | 'steering'> & {
  /** Bound by the replacement registration's declared seat. */
  renderSlotChain: PropsRenderSlots<'conversation.chat.user.before'>['renderSlotChain']
} & InjectFace<ChatEditInjected>

/**
 * The fork's replacement for the standard user/steering Chat renderers: the
 * standard bubble until this message's editor is open, then the inline
 * editor in its place.
 * @param props - the standard node-view face plus the declared seat.
 * @returns the bubble or the editor.
 */
export const ContextEditUserNodeView = memo(function ContextEditUserNodeView(props: ContextEditUserViewProps): ReactNode {
  const open = useSyncExternalStore(subscribeEditing, editingSnapshot)
  const Bubble = userBubble()
  const messageId = props.node.data.messageId
  if (Bubble === undefined) return null
  if (messageId === undefined) return <Bubble {...props} />
  if (open.includes(messageId)) {
    return (
      <ChatPromptEditor
        node={props.node}
        messageId={messageId}
        sessionId={props.sessionId}
        renderFactorySlot={props.renderFactorySlot}
        loadImage={props.loadImage}
        useSession={props.useSession}
        useProjection={props.useProjection}
        useFileUploads={props.useFileUploads}
        createDrafts={props.createDrafts}
        releaseDraft={props.releaseDraft}
        retryDraft={props.retryDraft}
        serializeDrafts={props.serializeDrafts}
        sendPrompt={props.sendPrompt}
      />
    )
  }
  return (
    <Bubble
      {...props}
      promptActions={(
        <ChatPromptEditAction
          messageId={messageId}
          useSession={props.useSession}
          useAccess={props.useAccess}
        />
      )}
    />
  )
})

/** Props of the inline editor, narrowed from the wrapper's face. */
interface ChatPromptEditorProps {
  node: ChatNode<'user'> | ChatNode<'steering'>
  /** The opened message's durable id (the wrapper only opens for defined ids). */
  messageId: string
  sessionId: ContextEditUserViewProps['sessionId']
  renderFactorySlot: ContextEditUserViewProps['renderFactorySlot']
  loadImage: ContextEditUserViewProps['loadImage']
  useSession: ContextEditUserViewProps['useSession']
  useProjection: ContextEditUserViewProps['useProjection']
  useFileUploads: ContextEditUserViewProps['useFileUploads']
  createDrafts: ChatEditInjected['createDrafts']
  releaseDraft: ChatEditInjected['releaseDraft']
  retryDraft: ChatEditInjected['retryDraft']
  serializeDrafts: ChatEditInjected['serializeDrafts']
  sendPrompt: ChatEditInjected['sendPrompt']
}

/**
 * The inline prompt editor: the message's text and attachments in a resizable
 * box; Save & resend excludes the message and its whole tail (one confirm) and
 * submits the edited content through the conversation's prompt admission path.
 * @param props - the message, its session, and the injected attachment face.
 * @returns the editor box.
 */
const ChatPromptEditor = memo(function ChatPromptEditor({
  node, messageId, sessionId, renderFactorySlot, loadImage, useSession, useProjection, useFileUploads,
  createDrafts, releaseDraft, retryDraft, serializeDrafts, sendPrompt,
}: ChatPromptEditorProps): ReactNode {
  const { api, labels } = face()
  // fork(edit-attachments): editor carries the message text plus its stored and added attachments.
  const [draft, setDraft] = useState(() => textOf(node.data.content))
  const [items, setItems] = useState<EditItem[]>(() => storedAttachmentsOf(node.data.content))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const uploads = useFileUploads(snapshot => snapshot)
  const imageLimits = useProjection('imageLimits')
  const ordinarySession = useSession(snapshot => snapshot.subagent === null)
  const itemsRef = useRef(items)
  itemsRef.current = items
  const releaseRef = useRef(releaseDraft)
  releaseRef.current = releaseDraft

  useEffect(() => () => {
    for (const item of itemsRef.current) {
      if (item.source === 'draft') releaseRef.current(item.draftId)
    }
  }, [])

  const releaseDrafts = (list: readonly EditItem[]): void => {
    for (const item of list) {
      if (item.source === 'draft') releaseDraft(item.draftId)
    }
  }

  const close = (): void => {
    releaseDrafts(itemsRef.current)
    itemsRef.current = []
    chatEdit.close(messageId)
  }

  const addFiles = (files: readonly File[]): void => {
    if (busy || files.length === 0) return
    try {
      const created = createDrafts(files, ordinarySession)
      if (created.length === 0) return
      setError(undefined)
      setItems(current => [
        ...current,
        ...created.map((descriptor): DraftEditItem => ({
          key: descriptor.id,
          source: 'draft',
          draftId: descriptor.id,
          descriptor,
        })),
      ])
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    }
  }

  const pasteFiles = (event: ClipboardEvent<HTMLDivElement>): void => {
    if (busy) return
    const clipboard = readClipboardFiles(event.clipboardData)
    const files = clipboard.files.filter(file => !clipboard.directories.has(file))
    if (files.length === 0) return
    if (event.clipboardData.getData('text/plain') === '') event.preventDefault()
    addFiles(files)
  }

  const removeItem = (key: string): void => {
    const found = itemsRef.current.find(item => item.key === key)
    if (found === undefined) return
    if (found.source === 'draft') releaseDraft(found.draftId)
    setItems(current => current.filter(item => item.key !== key))
  }

  const retryItem = (key: string): void => {
    const found = itemsRef.current.find(item => item.key === key)
    if (found?.source === 'draft') retryDraft(found.draftId)
  }

  const uploadReady = items.every((item) => {
    if (item.source === 'stored') return true
    const upload = uploads[item.draftId]
    return item.descriptor.kind === 'image'
      ? upload === undefined || upload.status === 'ready'
      : upload?.status === 'ready'
  })

  const hasContent = draft.trim() !== '' || items.length > 0

  const buildContent = async (): Promise<PromptContent> => {
    const drafts = items.filter((item): item is DraftEditItem => item.source === 'draft')
    const serialized = drafts.length === 0
      ? { attachments: [] as const }
      : await serializeDrafts(drafts.map(item => item.draftId))
    let draftIndex = 0
    const content: PromptContent[number][] = []
    for (const item of items) {
      if (item.source === 'stored') {
        content.push(item.kind === 'image'
          ? { type: 'image', attachment: item.attachment }
          : { type: 'file', attachment: item.attachment })
      } else {
        const serializedPart = serialized.attachments[draftIndex++]
        if (serializedPart !== undefined) content.push(serializedPart)
      }
    }
    if (draft.trim() !== '') content.push({ type: 'text', text: draft })
    return content
  }

  const save = (): void => {
    if (busy || !uploadReady || !hasContent) return
    if (!window.confirm(labels('edit.confirm'))) return
    setBusy(true)
    setError(undefined)
    void (async () => {
      try {
        const content = await buildContent()
        await api.excludeFrom({ sessionId, startSeq: node.data.seq })
        await sendPrompt(content)
        releaseDrafts(itemsRef.current)
        itemsRef.current = []
        chatEdit.close(messageId)
      } catch (failure) {
        setBusy(false)
        setError(failure instanceof Error ? failure.message : String(failure))
      }
    })()
  }

  const viewItems = items.flatMap((item): PromptAttachmentItem[] => {
    if (item.source === 'stored') return [item]
    const upload = uploads[item.draftId]
    if (item.descriptor.kind === 'image') {
      return [{
        key: item.key,
        kind: 'image',
        source: 'draft',
        file: item.descriptor.file,
        previewUrl: item.descriptor.previewUrl,
        ...(upload === undefined ? {} : { upload }),
      }]
    }
    return [{
      key: item.key,
      kind: 'file',
      source: 'draft',
      file: item.descriptor.file,
      ...(upload === undefined ? {} : { upload }),
    }]
  })

  return (
    <div className={css.editor} data-testid="prompt-editor" onPaste={pasteFiles}>
      {renderFactorySlot('conversation.promptAttachments', {
        items: viewItems,
        canAdd: !busy,
        onAddFiles: addFiles,
        onRemove: removeItem,
        onRetry: retryItem,
        loadImage,
        imageLimits,
      })}
      <textarea
        className={css.text}
        value={draft}
        autoFocus
        onChange={(event) => { setDraft(event.target.value) }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') close()
        }}
      />
      {error !== undefined ? <p className={css.error} role="alert">{error}</p> : null}
      <div className={css.editorActions}>
        <button type="button" className={css.button} onClick={close}>
          {labels('action.cancel')}
        </button>
        <button
          type="button"
          className={`${css.button} ${css.primary}`}
          disabled={busy || !uploadReady || !hasContent}
          onClick={save}
        >
          {labels('edit.save')}
        </button>
      </div>
    </div>
  )
})
