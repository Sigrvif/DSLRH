/**
 * Summary-shape and fold-index parsing shared by compress validation,
 * search_context listing, and acp_status. Fold records stay derived from
 * existing log fields; previews and preserved-context labels are read here.
 * @module
 */

/** Opening marker delimiting the deterministic user-instruction carry-forward in a fold. */
export const PRESERVED_OPEN = '<!-- context-fold:preserved-context:start -->'
/** Closing marker delimiting the deterministic user-instruction carry-forward in a fold. */
export const PRESERVED_CLOSE = '<!-- context-fold:preserved-context:end -->'

/** Maximum characters of a fold topic shown in the ledger or list. */
export const TOPIC_PREVIEW_MAX_CHARS = 120

/** Maximum preserved-context labels shown before collapsing the rest to a count. */
export const PRESERVED_LABEL_MAX = 4

/**
 * The content after a required section label at the start of a line, or
 * undefined when the line is not that section. Optional markdown heading
 * prefixes are accepted.
 * @param line - one summary line.
 * @param label - the required section label without its colon.
 * @returns the trimmed content after the colon, or undefined when the line is not the section.
 */
export function headingRest(line: string, label: string): string | undefined {
  const trimmed = line.trimStart().replace(/^#{1,6}\s*/u, '')
  if (!trimmed.startsWith(`${label}:`)) return undefined
  return trimmed.slice(label.length + 1).trim()
}

/**
 * The model-written portion of a fold summary, with any deterministic
 * preserved-context block removed.
 * @param summaryText - the complete stored fold summary text.
 * @returns the summary after the preserved-context block, or the input when none is present.
 */
export function modelSummaryText(summaryText: string): string {
  const open = summaryText.indexOf(PRESERVED_OPEN)
  const close = summaryText.indexOf(PRESERVED_CLOSE, Math.max(0, open))
  if (open < 0 || close < 0) return summaryText
  return summaryText.slice(close + PRESERVED_CLOSE.length).replace(/^(?:\r?\n)+/u, '')
}

function clip(text: string, maxChars: number): string {
  const chars = Array.from(text)
  if (chars.length <= maxChars) return text
  return `${chars.slice(0, Math.max(0, maxChars - 1)).join('')}…`
}

/**
 * A one-line topic preview for the fold ledger and empty-query listing.
 * @param summaryText - the complete stored fold summary text.
 * @param maxChars - maximum characters to show, including an ellipsis.
 * @returns the `Topic:` value, else the first non-empty summary line, bounded.
 */
export function summaryPreview(summaryText: string, maxChars = TOPIC_PREVIEW_MAX_CHARS): string {
  const lines = modelSummaryText(summaryText).split(/\r?\n/u)
  let preview = ''
  for (const line of lines) {
    const topic = headingRest(line, 'Topic')
    if (topic !== undefined && topic !== '') {
      preview = topic
      break
    }
  }
  if (preview === '') {
    for (const line of lines) {
      const trimmed = line.trim()
      if (trimmed === '' || trimmed.startsWith('<!--')) continue
      preview = trimmed
      break
    }
  }
  const normalized = preview.replace(/\s+/gu, ' ').trim()
  return normalized === '' ? '(no topic)' : clip(normalized, maxChars)
}

/**
 * Preserved-context labels in a fold summary, in summary order without duplicates.
 * @param summaryText - the complete stored fold summary text.
 * @returns labels such as `user seq 5` or `workspace instructions seq 3`.
 */
export function preservedLabels(summaryText: string): string[] {
  const open = summaryText.indexOf(PRESERVED_OPEN)
  const close = summaryText.indexOf(PRESERVED_CLOSE, Math.max(0, open))
  if (open < 0 || close < 0) return []
  const body = summaryText.slice(open + PRESERVED_OPEN.length, close)
  const labels: string[] = []
  const seen = new Set<string>()
  const pattern = /^\[(user message|workspace instructions) seq (\d+)\]\s*$/gmu
  for (const match of body.matchAll(pattern)) {
    const kind = match[1] === 'user message' ? 'user' : 'workspace instructions'
    const label = `${kind} seq ${match[2] ?? '?'}`
    if (seen.has(label)) continue
    seen.add(label)
    labels.push(label)
  }
  return labels
}

/**
 * Bounded preserved-context labels for status and listing lines.
 * @param summaryText - the complete stored fold summary text.
 * @returns comma-separated labels with a trailing count when bounded, or undefined when none exist.
 */
export function formattedPreservedLabels(summaryText: string): string | undefined {
  const labels = preservedLabels(summaryText)
  if (labels.length === 0) return undefined
  if (labels.length <= PRESERVED_LABEL_MAX) return labels.join(', ')
  return `${labels.slice(0, PRESERVED_LABEL_MAX).join(', ')}, +${String(labels.length - PRESERVED_LABEL_MAX)} more`
}
