/** fork(edit-attachments): reusable inline prompt attachment editor: stored or draft images and files plus a file picker. */
import { useRef, type DragEvent } from 'react'
import type { ImageAttachmentLimits } from '@deepseek-ai/dsh-attachment'
import {
  IconCloseFillRegular, IconPaperclipOutlineRegular, IconRefreshOutlineRegular, IconWarningOutlineRegular, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { FactoryComponentPropsOf, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { FILE_DRAG_TOKEN_TYPE } from '@deepseek-ai/dsh-util-file-drag'
import { AttachmentRail } from '../AttachmentRail.tsx'
import { MessageImage } from '../MessageImage.tsx'
import { FileCard } from '../FileCard.tsx'
import { attachmentRailLabels, fileCardLabels, messageImageLabels } from './labels.ts'
import composerCss from './ComposerAttachments.module.css'
import css from './PromptAttachments.module.css'

/** Byte count as user-facing megabytes. */
function imageSizeText(bytes: number): string {
  const mb = bytes / (1024 * 1024)
  return `${Number.isInteger(mb) ? String(mb) : mb.toFixed(1)}MB`
}

/** Product copy for a Host attachment refusal, using the conversation dictionary. */
function uploadFailureText(
  t: TranslateNS<'conversation'>,
  reason: string,
  limits?: ImageAttachmentLimits,
): string {
  switch (reason) {
    case 'MODEL_DOES_NOT_SUPPORT_IMAGES': return t('image.modelUnsupported')
    case 'FILE_NOT_STAGED': return t('file.notStaged')
    case 'IMAGE_TOO_MANY_PIXELS': return t('image.tooManyPixels')
    case 'IMAGE_DIMENSION_TOO_LARGE':
      if (limits !== undefined) return t('image.dimensionTooLarge', { size: limits.maxImageDimension })
      break
    case 'INVALID_IMAGE':
    case 'IMAGE_TYPE_MISMATCH':
      return t('image.unsupportedType')
    case 'TOO_MANY_IMAGES':
      if (limits !== undefined) return t('image.tooMany', { count: limits.maxImagesPerMessage })
      break
    case 'IMAGE_TOO_LARGE':
      if (limits !== undefined) return t('image.fileTooLarge', { size: imageSizeText(limits.maxImageBytes) })
      break
    case 'IMAGES_TOO_LARGE':
      if (limits !== undefined) return t('image.totalTooLarge', { size: imageSizeText(limits.maxMessageImageBytes) })
      break
    default: break
  }
  return t('image.sendFailed', { reason })
}

/** A file selection or drop reduced to the browser files the picker may pass on. */
function droppedFiles(event: DragEvent<HTMLDivElement>, readFileDrag: (transfer: DataTransfer) => File | undefined): readonly File[] {
  const transfer = event.dataTransfer
  const image = transfer.types.includes(FILE_DRAG_TOKEN_TYPE) ? readFileDrag(transfer) : undefined
  return image === undefined ? [...transfer.files] : [image]
}

/**
 * Render one inline editor's attachment rail plus an add-files button and local drop target.
 * @param props - ordered stored and draft items, owner callbacks, loader, file drag helpers, and labels.
 * @returns the attachment editor.
 */
export function PromptAttachments({
  items, canAdd, onAddFiles, onRemove, onRetry, loadImage, imageLimits, fileDrag, readFileDrag, t,
}: FactoryComponentPropsOf<'conversation.promptAttachments'>) {
  const inputRef = useRef<HTMLInputElement | null>(null)
  const acceptDrop = canAdd
  return (
    <div
      className={css.root}
      data-prompt-attachments=""
      onDragOver={(event) => {
        if (!acceptDrop || !event.dataTransfer.types.includes('Files')) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'copy'
      }}
      onDrop={(event) => {
        if (!acceptDrop) return
        const files = droppedFiles(event, readFileDrag)
        if (files.length === 0) return
        event.preventDefault()
        onAddFiles(files)
      }}
    >
      {items.length > 0 && (
        <div className={css.rail}>
          <AttachmentRail
            items={items.map(item => ({
              ...item,
              id: item.key,
            }))}
            labels={attachmentRailLabels(t)}
            renderItem={(item) => {
              if (item.source === 'stored') {
                if (item.kind === 'file') {
                  return (
                    <FileCard
                      name={item.attachment.name}
                      bytes={item.attachment.bytes}
                      state="ready"
                      labels={fileCardLabels(t, item.attachment.name)}
                      onRemove={() => { onRemove(item.key) }}
                      onRetry={() => { onRetry(item.key) }}
                    />
                  )
                }
                return (
                  <div className={composerCss.imageItem}>
                    <MessageImage
                      image={{
                        attachment: item.attachment,
                        ...(item.attachment.name === undefined ? {} : { label: item.attachment.name }),
                      }}
                      load={loadImage}
                      variant="thumbnail"
                      labels={messageImageLabels(t)}
                      fileDrag={fileDrag}
                    />
                    <button
                      type="button"
                      className={composerCss.remove}
                      aria-label={t('image.remove', { name: item.attachment.name ?? t('image.pending') })}
                      onClick={() => { onRemove(item.key) }}
                    >
                      <IconCloseFillRegular size={12} />
                    </button>
                  </div>
                )
              }
              if (item.kind === 'file') {
                const upload = item.upload
                return (
                  <FileCard
                    name={item.file.name || t('file.label')}
                    bytes={item.file.size}
                    state={upload === undefined || upload.status === 'uploading'
                      ? 'uploading'
                      : upload.status === 'ready' ? 'ready' : 'error'}
                    {...upload?.status === 'uploading' && upload.total !== undefined && upload.total > 0
                      ? { progress: upload.loaded / upload.total }
                      : {}}
                    labels={fileCardLabels(t, item.file.name)}
                    onRemove={() => { onRemove(item.key) }}
                    onRetry={() => { onRetry(item.key) }}
                  />
                )
              }
              const upload = item.upload
              const name = item.file.name || t('image.pending')
              const refusal = upload?.status === 'error' && upload.reason !== undefined
                ? uploadFailureText(t, upload.reason, imageLimits)
                : undefined
              return (
                <div className={composerCss.imageItem}>
                  {refusal !== undefined
                    ? (
                      <Tooltip label={refusal} side="top" delayMs={300} portal openOnClick>
                        <button
                          type="button"
                          className={`${composerCss.thumbnail} ${composerCss.thumbnailFailed} ${composerCss.thumbnailRefused}`}
                          aria-label={refusal}
                        >
                          <img src={item.previewUrl} alt="" />
                          <span className={composerCss.failureGlyph} aria-hidden><IconWarningOutlineRegular size={16} /></span>
                        </button>
                      </Tooltip>
                    )
                    : upload?.status === 'error'
                      ? (
                        <Tooltip label={t('file.uploadFailed')} side="top" delayMs={300} portal>
                          <button
                            type="button"
                            className={`${composerCss.thumbnail} ${composerCss.thumbnailFailed}`}
                            aria-label={t('file.retry', { name })}
                            onClick={() => { onRetry(item.key) }}
                          >
                            <img src={item.previewUrl} alt="" />
                            <span className={composerCss.failureGlyph} aria-hidden><IconRefreshOutlineRegular size={16} /></span>
                          </button>
                        </Tooltip>
                      )
                      : (
                        <div
                          className={`${composerCss.thumbnail} ${css.draftThumbnail}`}
                          aria-busy={upload?.status === 'uploading'}
                        >
                          <img src={item.previewUrl} alt={name} />
                        </div>
                      )}
                  {upload?.status === 'uploading' && (
                    <span className={composerCss.progressTrack} aria-hidden>
                      <span
                        className={composerCss.progressBar}
                        style={upload.total === undefined || upload.total <= 0
                          ? undefined
                          : { width: `${String(Math.min(1, upload.loaded / upload.total) * 100)}%` }}
                      />
                    </span>
                  )}
                  <button
                    type="button"
                    className={composerCss.remove}
                    aria-label={t('image.remove', { name })}
                    onClick={() => { onRemove(item.key) }}
                  >
                    <IconCloseFillRegular size={12} />
                  </button>
                </div>
              )
            }}
          />
        </div>
      )}
      <input
        ref={inputRef}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          const files = event.currentTarget.files === null ? [] : [...event.currentTarget.files]
          event.currentTarget.value = ''
          if (files.length > 0) onAddFiles(files)
        }}
      />
      {canAdd && (
        <button
          type="button"
          className={css.add}
          aria-label={t('attachment.add')}
          title={t('attachment.add')}
          onClick={() => { inputRef.current?.click() }}
        >
          <IconPaperclipOutlineRegular size={14} />
          {t('attachment.add')}
        </button>
      )}
    </div>
  )
}
