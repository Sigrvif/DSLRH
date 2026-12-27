import type { Context } from '@deepseek-ai/cordis'
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ClipboardEvent } from 'react'
import type { FileAttachmentRef, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
// fork(edit-attachments): queue row edits carry stored and newly added attachments.
import type { InjectFace, PropsLocale, PropsRenderFactories, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  IconCheckOutlineRegular, IconChevronDownOutlineRegular, IconChevronUpOutlineRegular, IconCloseOutlineRegular,
  FileTypeIcon, fileSizeText, IconEditOutlineRegular, InlineEditor, IconQueueOutlineRegular, IconSendOutlineRegular,
  IconTrashOutlineRegular, readClipboardFiles, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { InboxState } from '@deepseek-ai/dsh-agent/types'
import type { QueueAction } from '@deepseek-ai/dsh-api-session-controller/types'
import type { MessageId } from '@deepseek-ai/dsh-llm/brand'
import type { UserTextFacts } from '../index.ts'
import type { ComposerAttachment, DraftAttachmentId, DraftFileUploads, PromptAttachmentItem } from '../index.ts'
import type { IConversation } from '../service.ts'
import { NS } from '../locales.ts'
import css from './QueueDock.module.css'

const EMPTY_QUEUE = [] as const
const QUEUE_TEXT_FACTS: Readonly<Partial<UserTextFacts>> = {
  collapseWhitespace: true,
  trimWhitespace: true,
}

function textOf(content: InboxState['next-turn'][number]['content']): string | null {
  if (!content.every(block => block.type === 'text' || block.type === 'image' || block.type === 'file')) return null
  return content.filter(block => block.type === 'text').map(block => block.text).join('')
}

// fork(edit-attachments): queue edit attachment state and serialization.
type StoredQueueItem = Extract<PromptAttachmentItem, { readonly source: 'stored' }>

interface DraftQueueItem {
  readonly key: string
  readonly source: 'draft'
  readonly draftId: DraftAttachmentId
  readonly descriptor: ComposerAttachment
}

type QueueEditItem = StoredQueueItem | DraftQueueItem

type SerializedDrafts = Awaited<ReturnType<IConversation['serializeDraftAttachments']>>

/** Durable image and file blocks from one queued row; null when a block cannot be preserved. */
function storedEditItems(content: InboxState['next-turn'][number]['content']): StoredQueueItem[] | null {
  const items: StoredQueueItem[] = []
  for (const [index, block] of content.entries()) {
    if (block.type === 'text') continue
    if (block.type === 'image') {
      const attachment = (block as { attachment?: ImageAttachmentRef }).attachment
      if (attachment === undefined) return null
      items.push({ key: `stored:${String(index)}`, source: 'stored', kind: 'image', attachment })
      continue
    }
    if (block.type === 'file') {
      const attachment = (block as { attachment?: FileAttachmentRef }).attachment
      if (attachment === undefined) return null
      items.push({ key: `stored:${String(index)}`, source: 'stored', kind: 'file', attachment })
      continue
    }
    return null
  }
  return items
}

function viewItemsOf(items: readonly QueueEditItem[], uploads: DraftFileUploads): PromptAttachmentItem[] {
  return items.flatMap((item): PromptAttachmentItem[] => {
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
}

function uploadsReadyOf(items: readonly QueueEditItem[], uploads: DraftFileUploads): boolean {
  return items.every((item) => {
    if (item.source === 'stored') return true
    const upload = uploads[item.draftId]
    return item.descriptor.kind === 'image'
      ? upload === undefined || upload.status === 'ready'
      : upload?.status === 'ready'
  })
}

/** Queue operations injected by the session-scoped registration. */
export interface QueueDockInjected {
  updateQueue: (itemId: MessageId, action: QueueAction) => Promise<void>
  notify: (level: 'info' | 'error', text: string) => void
  /** Resolve one durable queued image into a session-scoped browser URL. */
  loadImage: (attachment: ImageAttachmentRef) => Promise<string>
  // fork(upstream-port): #10194's unsent-edit recovery on this base's hook layout.
  /**
   * Add text as new paragraphs after the Session composer's draft.
   * @returns false when the composer refused it: it is sending a message, or the Session was released.
   */
  appendToDraft: (text: string) => boolean
  // fork(edit-attachments): inline queue editor attachment controls.
  hooks: {
    /** Live upload state for browser-owned draft attachments. */
    fileUploads: ObservableSnapshot<DraftFileUploads>
  }
  createDrafts: (files: readonly File[], uploadImages: boolean) => readonly ComposerAttachment[]
  releaseDraft: (id: DraftAttachmentId) => void
  retryDraft: (id: DraftAttachmentId) => void
  serializeDrafts: (ids: readonly DraftAttachmentId[]) => Promise<SerializedDrafts>
}

/**
 * Durable references carried by one queued row. Inbox projections are wire data
 * despite their typed face, so an image block without a reference is skipped
 * rather than trusted.
 * @param content - the row's wire content blocks.
 * @returns the row's durable image references in block order.
 */
function queueAttachments(content: InboxState['next-turn'][number]['content']): Array<
  | { readonly type: 'image'; readonly attachment: ImageAttachmentRef }
  | { readonly type: 'file'; readonly attachment: FileAttachmentRef }
> {
  const attachments: Array<
    | { readonly type: 'image'; readonly attachment: ImageAttachmentRef }
    | { readonly type: 'file'; readonly attachment: FileAttachmentRef }
  > = []
  for (const block of content) {
    if (block.type === 'image') {
      const { attachment } = block as { attachment?: ImageAttachmentRef }
      if (attachment !== undefined) attachments.push({ type: 'image', attachment })
    }
    if (block.type === 'file') {
      const { attachment } = block as { attachment?: FileAttachmentRef }
      if (attachment !== undefined) attachments.push({ type: 'file', attachment })
    }
  }
  return attachments
}

/** Compact file identity used beside queue thumbnails. */
function QueueFile({ attachment, label }: { attachment: FileAttachmentRef; label: string }) {
  return (
    <span className={css.file} aria-label={label} title={attachment.name}>
      <span className={css.fileIcon} aria-hidden><FileTypeIcon path={attachment.name} size={16} /></span>
      <span className={css.fileName}>{attachment.name}</span>
      <span className={css.fileSize}>{fileSizeText(attachment.bytes)}</span>
    </span>
  )
}

/** One durable queued image as a fixed-size thumbnail; a load failure keeps the empty placeholder. */
function QueueThumb({ attachment, loadImage, label }: {
  attachment: ImageAttachmentRef
  loadImage: QueueDockInjected['loadImage']
  label: string
}) {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    loadImage(attachment).then(
      (resolved) => { if (alive) setUrl(resolved) },
      () => { /* placeholder retained; the durable transcript surfaces read errors */ },
    )
    return () => { alive = false }
  }, [attachment, loadImage])
  return url === null
    ? <span className={css.thumb} aria-hidden />
    : <img className={css.thumb} src={url} alt={label} />
}

/** Full props of a dock entry: InputZone owner share + session standard kit + global seat + the locale seat. */
export type QueueDockProps = PropsRuntime<'conversation.input.dock'> & InjectFace<QueueDockInjected> & PropsLocale<'conversation'>
  & PropsRenderFactories

/**
 * Queue strip: one item renders directly; multiple items default to a
 * collapsible count header; an empty queue renders nothing. Local queued submissions
 * show sending status and disabled actions until their Host queue rows arrive.
 */
export function QueueDock({
  useSession, useProjection, updateQueue, notify, loadImage, appendToDraft, renderFactorySlot, t,
  createDrafts, releaseDraft, retryDraft, serializeDrafts, useFileUploads,
}: QueueDockProps) {
  const inbox = useProjection('inbox') as unknown as InboxState | undefined
  const imageLimits = useProjection('imageLimits')
  const uploads = useFileUploads(snapshot => snapshot)
  const pendingSubmissions = useSession(s => s.pendingSubmissions)
  const queue = useMemo(() => {
    const rows = inbox?.['next-turn'] ?? EMPTY_QUEUE
    const inChat = new Set(pendingSubmissions.filter(item => item.placement === 'transcript').map(item => item.requestId))
    return inChat.size === 0 ? rows : rows.filter(({ source }) => (
      source.kind !== 'user' || !('rpcId' in source) || !inChat.has(source.rpcId)
    ))
  }, [inbox, pendingSubmissions])
  const pendingQueue = useMemo(() => {
    const admitted = new Set(queue.flatMap(({ source }) => (
      source.kind === 'user' && 'rpcId' in source ? [source.rpcId] : []
    )))
    return pendingSubmissions.filter(submission => (
      submission.placement === 'queued' && !admitted.has(submission.requestId)
    ))
  }, [pendingSubmissions, queue])
  const rowCount = queue.length + pendingQueue.length
  const running = useSession(s => s.running)
  const queueMutable = useSession(s => s.subagent === null || s.subagent.address.mode === 'continuable')
  const ordinarySession = useSession(s => s.subagent === null)
  // fork(edit-attachments): editing carries durable row attachments and browser drafts.
  const [editing, setEditing] = useState<{
    id: MessageId
    text: string
    original: string
    attachments: QueueEditItem[]
  } | null>(null)
  const [busy, setBusy] = useState<MessageId | null>(null)
  const [collapsed, setCollapsed] = useState(true)
  const listId = useId()
  const editingRef = useRef(editing)
  editingRef.current = editing
  const releaseRef = useRef(releaseDraft)
  releaseRef.current = releaseDraft
  const releaseEditItems = useCallback((items: readonly QueueEditItem[]): void => {
    for (const item of items) {
      if (item.source === 'draft') releaseDraft(item.draftId)
    }
  }, [releaseDraft])
  const cancelEdit = useCallback((): void => {
    const current = editingRef.current
    if (current !== null) releaseEditItems(current.attachments)
    setEditing(null)
  }, [releaseEditItems])
  const changeEdit = useCallback((text: string): void => {
    setEditing(current => current === null ? null : { ...current, text })
  }, [])
  // fork(edit-attachments): add/remove/retry/edit attachment callbacks.
  const addEditFiles = useCallback((files: readonly File[]): void => {
    const current = editingRef.current
    if (current === null || files.length === 0) return
    try {
      const created = createDrafts(files, ordinarySession)
      if (created.length === 0) return
      setEditing(previous => previous === null
        ? null
        : {
          ...previous,
          attachments: [
            ...previous.attachments,
            ...created.map((descriptor): DraftQueueItem => ({
              key: descriptor.id,
              source: 'draft',
              draftId: descriptor.id,
              descriptor,
            })),
          ],
        })
    } catch (failure) {
      notify('error', failure instanceof Error ? failure.message : String(failure))
    }
  }, [createDrafts, notify, ordinarySession])
  const pasteEditFiles = useCallback((event: ClipboardEvent<HTMLDivElement>): void => {
    if (busy !== null) return
    const clipboard = readClipboardFiles(event.clipboardData)
    const files = clipboard.files.filter(file => !clipboard.directories.has(file))
    if (files.length === 0) return
    if (event.clipboardData.getData('text/plain') === '') event.preventDefault()
    addEditFiles(files)
  }, [addEditFiles, busy])
  const removeEditItem = useCallback((key: string): void => {
    const current = editingRef.current
    if (current === null) return
    const found = current.attachments.find(item => item.key === key)
    if (found?.source === 'draft') releaseDraft(found.draftId)
    setEditing(previous => previous === null
      ? null
      : { ...previous, attachments: previous.attachments.filter(item => item.key !== key) })
  }, [releaseDraft])
  const retryEditItem = useCallback((key: string): void => {
    const found = editingRef.current?.attachments.find(item => item.key === key)
    if (found?.source === 'draft') retryDraft(found.draftId)
  }, [retryDraft])

  useEffect(() => {
    if (rowCount === 0 && !collapsed) setCollapsed(true)
    // A save in flight decides its own edit.
    if (editing === null || busy === editing.id || (queueMutable && queue.some(row => row.id === editing.id))) return
    // The row left the queue unsaved: the agent took it, it was steered, or another
    // Client removed it. Changed text moves to the composer instead of being dropped.
    if (queueMutable && editing.text.trim() !== '' && editing.text !== editing.original && !appendToDraft(editing.text)) {
      notify('error', t('queue.editFailed'))
    }
    releaseEditItems(editing.attachments)
    setEditing(null)
  }, [appendToDraft, busy, collapsed, editing, notify, queue, queueMutable, releaseEditItems, rowCount, t])

  useEffect(() => () => {
    const current = editingRef.current
    if (current === null) return
    for (const item of current.attachments) {
      if (item.source === 'draft') releaseRef.current(item.draftId)
    }
  }, [])

  if (rowCount === 0) return null

  const interactionActive = queueMutable && (editing !== null || busy !== null)
  const expanded = !collapsed || interactionActive
  const listVisible = rowCount === 1 || expanded

  const applyAction = async (
    itemId: MessageId,
    action: QueueAction,
    failure: string,
    succeeded?: () => void,
  ): Promise<void> => {
    setBusy(itemId)
    try {
      await updateQueue(itemId, action)
      // Batched with clearing busy, so a saved edit never looks unsaved once its row leaves.
      succeeded?.()
    } catch {
      notify('error', failure)
    } finally {
      setBusy(current => current === itemId ? null : current)
    }
  }

  const saveEdit = async (): Promise<void> => {
    const current = editingRef.current
    if (current === null || !uploadsReadyOf(current.attachments, uploads)) return
    if (current.text.trim() === '' && current.attachments.length === 0) return
    const itemId = current.id
    setBusy(itemId)
    try {
      // fork(edit-attachments): serialize drafts and send durable + new parts in row order.
      const drafts = current.attachments.filter((item): item is DraftQueueItem => item.source === 'draft')
      const serialized = drafts.length === 0
        ? { attachments: [] as const }
        : await serializeDrafts(drafts.map(item => item.draftId))
      let draftIndex = 0
      const content: Extract<QueueAction, { readonly kind: 'edit' }>['content'][number][] = []
      for (const item of current.attachments) {
        if (item.source === 'stored') {
          content.push(item.kind === 'image'
            ? { type: 'image', attachment: item.attachment }
            : { type: 'file', attachment: item.attachment })
        } else {
          const serializedPart = serialized.attachments[draftIndex++]
          if (serializedPart !== undefined) content.push(serializedPart)
        }
      }
      if (current.text.trim() !== '') content.push({ type: 'text', text: current.text })
      await updateQueue(itemId, { kind: 'edit', content })
      cancelEdit()
    } catch {
      notify('error', t('queue.editFailed'))
    } finally {
      setBusy(previous => previous === itemId ? null : previous)
    }
  }
  // Control clicks discard the reply, so the click handler itself returns nothing.
  const commitEdit = (): void => { void saveEdit() }

  return (
    <div className={css.dock} data-queue-dock="">
      <div className={css.panel}>
        {rowCount > 1 && (
          <button
            type="button"
            className={css.header}
            aria-controls={listId}
            aria-expanded={expanded}
            disabled={interactionActive}
            onClick={() => { setCollapsed(value => !value) }}
          >
            <span className={css.lead} aria-hidden><IconQueueOutlineRegular /></span>
            <span className={css.count}>{t('queue.count', { n: rowCount })}</span>
            {!listVisible && pendingQueue.length > 0 && (
              <span className={css.status} role="status">{t('queue.sending')}</span>
            )}
            <span className={css.chevron} aria-hidden>
              {expanded ? <IconChevronDownOutlineRegular /> : <IconChevronUpOutlineRegular />}
            </span>
          </button>
        )}
        <ul id={listId} className={css.list} hidden={!listVisible}>
          {listVisible && queue.map((row) => {
            const attachments = queueAttachments(row.content)
            const text = textOf(row.content)
            const stored = storedEditItems(row.content)
            // Disabled buttons fire no hover events, so these hints stay native titles.
            const editHint = stored === null || text === null ? t('queue.edit.unsupported') : undefined
            const steerHint = running ? undefined : t('queue.steer.unavailable')
            return (
              <li key={row.id} className={css.row}>
                {/* Single-item strip has no count header, so the row itself carries the queue glyph. */}
                {rowCount === 1 && <span className={css.lead} aria-hidden><IconQueueOutlineRegular /></span>}
                {editing?.id === row.id
                  ? (
                    // fork(edit-attachments): inline attachment rail above the queue text editor.
                    <div className={css.editorArea} onPaste={pasteEditFiles}>
                      {renderFactorySlot('conversation.promptAttachments', {
                        items: viewItemsOf(editing.attachments, uploads),
                        canAdd: busy === null,
                        onAddFiles: addEditFiles,
                        onRemove: removeEditItem,
                        onRetry: retryEditItem,
                        loadImage,
                        imageLimits,
                      })}
                      <InlineEditor
                        value={editing.text}
                        label={t('queue.edit')}
                        onChange={changeEdit}
                        onSave={commitEdit}
                        onCancel={cancelEdit}
                      />
                    </div>
                  )
                  : (
                    <>
                      {attachments.length > 0 && (
                        <span className={css.attachments}>
                          {attachments.map((item, index) => item.type === 'image'
                            ? (
                              <QueueThumb
                                key={`${item.attachment.attachmentId}:${index}`}
                                attachment={item.attachment}
                                loadImage={loadImage}
                                label={t('queue.image')}
                              />
                            )
                            : (
                              <QueueFile
                                key={`${item.attachment.attachmentId}:${item.attachment.name}:${index}`}
                                attachment={item.attachment}
                                label={t('queue.file', { name: item.attachment.name })}
                              />
                            ))}
                        </span>
                      )}
                      <span className={css.preview}>{renderFactorySlot('conversation.user.text', {
                        text: row.content.filter(block => block.type === 'text').map(block => block.text).join(''),
                        facts: QUEUE_TEXT_FACTS,
                        interactive: false, ellipsis: true,
                      })}</span>
                    </>
                  )}
                {queueMutable && <div className={css.actions}>
                  {editing?.id === row.id
                    ? (
                      <>
                        <Tooltip portal label={t('queue.save')} side="bottom" delayMs={500}>
                          <button
                            type="button"
                            className={css.action}
                            aria-label={t('queue.save')}
                            disabled={busy !== null || !uploadsReadyOf(editing.attachments, uploads)
                              || (editing.text.trim() === '' && editing.attachments.length === 0)}
                            onClick={() => { void saveEdit() }}
                          >
                            <IconCheckOutlineRegular size={14} />
                          </button>
                        </Tooltip>
                        <Tooltip portal label={t('queue.cancelEdit')} side="bottom" delayMs={500}>
                          <button
                            type="button"
                            className={css.action}
                            aria-label={t('queue.cancelEdit')}
                            disabled={busy !== null}
                            onClick={cancelEdit}
                          >
                            <IconCloseOutlineRegular size={14} />
                          </button>
                        </Tooltip>
                      </>
                    )
                    : (
                      <>
                        <Tooltip portal label={t('queue.edit')} side="bottom" delayMs={500} disabled={stored === null || text === null}>
                          <button
                            type="button"
                            className={css.action}
                            aria-label={t('queue.edit')}
                            title={editHint}
                            disabled={busy !== null || stored === null || text === null}
                            onClick={() => {
                              if (text !== null && stored !== null) {
                                setEditing({ id: row.id, text, original: text, attachments: stored })
                              }
                            }}
                          >
                            <IconEditOutlineRegular size={14} />
                          </button>
                        </Tooltip>
                        <Tooltip portal label={t('queue.remove')} side="bottom" delayMs={500}>
                          <button
                            type="button"
                            className={css.action}
                            aria-label={t('queue.remove')}
                            disabled={busy !== null}
                            onClick={() => {
                              void applyAction(
                                row.id,
                                { kind: 'remove' },
                                t('queue.removeFailed'),
                              )
                            }}
                          >
                            <IconTrashOutlineRegular size={14} />
                          </button>
                        </Tooltip>
                        <Tooltip portal label={t('queue.steer')} side="bottom" delayMs={500} disabled={!running}>
                          <button
                            type="button"
                            className={css.action}
                            aria-label={t('queue.steer')}
                            title={steerHint}
                            disabled={busy !== null || !running}
                            onClick={() => {
                              void applyAction(
                                row.id,
                                { kind: 'steer' },
                                t('queue.steerFailed'),
                              )
                            }}
                          >
                            <IconSendOutlineRegular />
                          </button>
                        </Tooltip>
                      </>
                    )}
                </div>}
              </li>
            )
          })}
          {listVisible && pendingQueue.map((submission) => {
            return (
              <li key={submission.requestId} className={`${css.row} ${css.pendingRow}`} data-submission-echo="">
                {rowCount === 1 && <span className={css.lead} aria-hidden><IconQueueOutlineRegular /></span>}
                {submission.attachments.length > 0 && (
                  <span className={css.attachments}>
                    {submission.attachments.map((attachment, index) => attachment.type === 'image'
                      ? (
                        <img
                          key={`${attachment.value.previewUrl}:${index}`}
                          className={css.thumb}
                          src={attachment.value.previewUrl}
                          alt={t('queue.image')}
                        />
                      )
                      : (
                        <QueueFile
                          key={`${attachment.value.attachmentId}:${attachment.value.name}:${index}`}
                          attachment={attachment.value}
                          label={t('queue.file', { name: attachment.value.name })}
                        />
                      ))}
                  </span>
                )}
                <span className={css.preview}>{renderFactorySlot('conversation.user.text', {
                  text: submission.text,
                  facts: QUEUE_TEXT_FACTS,
                  interactive: false, ellipsis: true,
                })}</span>
                <span className={css.status} role="status">{t('queue.sending')}</span>
                {queueMutable && <div className={css.actions}>
                  <button
                    type="button"
                    className={css.action}
                    aria-label={t('queue.edit')}
                    title={t('queue.sending')}
                    disabled
                  >
                    <IconEditOutlineRegular size={14} />
                  </button>
                  <button
                    type="button"
                    className={css.action}
                    aria-label={t('queue.remove')}
                    title={t('queue.sending')}
                    disabled
                  >
                    <IconTrashOutlineRegular size={14} />
                  </button>
                  <button
                    type="button"
                    className={css.action}
                    aria-label={t('queue.steer')}
                    title={t('queue.sending')}
                    disabled
                  >
                    <IconSendOutlineRegular />
                  </button>
                </div>}
              </li>
            )
          })}
        </ul>
      </div>
    </div>
  )
}

/** Registers queue actions backed by the session-scoped conversation service. */
export const queueDockEntry = {
  name: 'conversation-queue-dock',
  inject: ['slots', 'conversation', 'sessions', 'uiConversation'],
  apply(ctx: Context): void {
    ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
      name: 'conversation.input.dock',
      id: 'queue',
      order: 20,
      locale: NS,
      inject: (sessionId: SessionId): QueueDockInjected => {
        const actx = ctx.sessions.scope(sessionId)
        if (actx === undefined) throw new Error(`queue dock: session "${sessionId}" resolved no scope`)
        const conversation = actx.get('conversation')
        if (conversation === undefined) throw new Error('queue dock: conversation service unavailable')
        return {
          updateQueue: (itemId, action) => conversation.updateQueue(itemId, action),
          notify: (level, text) => { conversation.input.for(actx).notify(level, text) },
          loadImage: attachment => ctx.uiConversation.imageUrl(sessionId, attachment),
          appendToDraft: (text) => {
            const binding = ctx.sessions.binding(sessionId)
            return binding !== undefined
              && conversation.input.requestDraftInitialization(binding, { prompt: text, whenDraftExists: 'append' }) === 'applied'
          },
          // fork(edit-attachments): inline queue editor reads live draft uploads.
          hooks: { fileUploads: conversation.fileUploads },
          createDrafts: (files, uploadImages) => conversation.createDrafts(sessionId, files, uploadImages),
          releaseDraft: (id) => { conversation.releaseDraftAttachment(id) },
          retryDraft: (id) => { conversation.retryFileUpload(sessionId, id) },
          serializeDrafts: ids => conversation.serializeDraftAttachments(ids, 'prompt'),
        }
      },
    }, QueueDock))
  },
}
