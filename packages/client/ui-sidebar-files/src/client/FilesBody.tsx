/**
 * The file tree's body: the session's workspace root, listed one level at a
 * time, with a field that searches the whole workspace by name.
 *
 * Everything the tree keeps lives in its store, keyed by tab; everything it asks
 * for goes through its injected face. The component itself only decides what to
 * draw for each absolute path and what a click means: a directory toggles, a
 * file opens through the owner's `tabActions` for a `file:` viewer to claim, and
 * anything else is shown but refuses to open. Text in the search field replaces
 * the tree with a flat list of the Host's matches: a file opens as in the tree,
 * and a directory returns to the tree with its ancestors expanded. The header
 * uses the shared PathLabel for the root, followed by reload and workspace
 * directory actions.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react'
import clsx from 'clsx'
import type { RemoteFailure } from '@deepseek-ai/dsh-api-remotes/client'
import type {
  PropsLocale, PropsRenderSlots, PropsRuntime, PropsStore, TranslateNS,
} from '@deepseek-ai/dsh-client-ui-slots'
import type { TabId } from '@deepseek-ai/dsh-client-ui-dockkit'
import {
  FileTypeIcon, IconFolderCloseRegular, IconFolderOpenRegular, IconRefreshOutlineRegular, Tooltip, classifyFileType,
  IconPauseOutlineRegular, IconPlayOutlineRegular, PathLabel, Menu, useClipboardCopy, Button, Input,
  IconCloseOutlineRegular, IconSearchOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { fileAddressFor } from '@deepseek-ai/dsh-util-workspace-path'
import { formatFileMention } from '@deepseek-ai/dsh-file-reference/grammar'
import type { WorkspaceDirectoryEntry, WorkspaceFileSearchMatch } from '@deepseek-ai/dsh-api-workspace-files/types'
// Type-only: pulls the ui-conversation SessionStandardProps merge (inputActions).
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { childPath } from './face.ts'
import type { FilesInjected } from './face.ts'
import type {} from './locales.ts'
import type { FilesSearchRun, FilesTabState, createFilesStore } from './store.ts'
import css from './FilesBody.module.css'

/** The body's composed props: the tab it draws, its store, its face, and its copy. */
export type FilesBodyProps =
  & PropsRuntime<'sidebar.right.pane.tab'>
  & PropsRenderSlots<'sidebar.right.tab.files.actions'>
  & PropsStore<ReturnType<typeof createFilesStore>>
  & FilesInjected
  & PropsLocale<'sidebarFiles'>

/** Natural, case-insensitive name order, so `file2` precedes `file10`. */
const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

/**
 * Order one level's entries for display: directories first, then everything
 * else, each group by name. The endpoint's order is a listing fact; this is the
 * reader's.
 * @param entries - the listing as the endpoint returned it.
 * @returns a new array, directories first, then by name within each group.
 */
export function orderEntries(entries: readonly WorkspaceDirectoryEntry[]): WorkspaceDirectoryEntry[] {
  return [...entries].sort((left, right) => {
    const group = Number(right.type === 'directory') - Number(left.type === 'directory')
    return group !== 0 ? group : byName.compare(left.name, right.name)
  })
}

/**
 * Say why a directory or a search could not be read, in terms of it.
 * @param t - namespace-bound translate.
 * @param failure - the settled Remote failure.
 * @param fallback - the line for failures this tree knows nothing useful to add to.
 * @returns the line to show.
 */
export function failureLine(
  t: TranslateNS<'sidebarFiles'>,
  failure: RemoteFailure,
  fallback: 'error.unavailable' | 'search.failed' = 'error.unavailable',
): string {
  switch (failure.code) {
    case 'workspace-file/not-found': return t('error.notFound')
    case 'workspace-file/outside-workspace': return t('error.outsideWorkspace')
    case 'workspace-file/not-directory': return t('error.notDirectory')
    // Carrier and unclassified host failures reach the reader as themselves:
    // this tree knows nothing useful to add to a transport-level message.
    default: return t(fallback, { message: failure.message })
  }
}

/**
 * A path's directories below the root, outermost first.
 * @param root - the tree's absolute root.
 * @param path - an absolute path under the root.
 * @returns every ancestor directory between the two; none for a direct child of the root.
 */
export function ancestorsOf(root: string, path: string): string[] {
  const base = root.replace(/[/\\]+$/, '')
  const rest = path.startsWith(`${base}/`) ? path.slice(base.length + 1) : ''
  const cut = rest.lastIndexOf('/')
  if (cut === -1) return []
  const ancestors: string[] = []
  for (const segment of rest.slice(0, cut).split('/')) ancestors.push(childPath(ancestors.at(-1) ?? base, segment))
  return ancestors
}

/** What every level shares: the tab's tree, the gestures, and the search's. */
interface TreeContext {
  readonly state: FilesTabState
  readonly onToggle: (parent: string, path: string) => void
  readonly onOpen: (path: string) => void
  /** Leave the results for the tree, a matched directory's ancestors expanded. */
  readonly onReveal: (path: string) => void
  /** Run the search again, as its results are the snapshot of one search. */
  readonly onRetry: () => void
  // fork(context-editor): the row context menu.
  readonly onMenu?: (path: string, isFile: boolean, x: number, y: number) => void
  readonly t: TranslateNS<'sidebarFiles'>
}

/** One entry's row, and its children when it is an expanded directory. */
function Entry({ parent, entry, tree }: { parent: string; entry: WorkspaceDirectoryEntry; tree: TreeContext }): ReactNode {
  const path = childPath(parent, entry.name)
  if (entry.type === 'directory') {
    const expanded = tree.state.expanded.includes(path)
    return (
      <li className={css.item} data-files-entry="directory" data-files-path={path}>
        <button type="button" className={css.row} aria-expanded={expanded}
          onClick={() => { tree.onToggle(parent, path) }}
          onContextMenu={(event) => { event.preventDefault(); tree.onMenu?.(path, false, event.clientX, event.clientY) }}>
          {expanded ? <IconFolderOpenRegular className={css.icon} /> : <IconFolderCloseRegular className={css.icon} />}
          <span className={css.name}>{entry.name}</span>
        </button>
        {expanded && <ul className={css.level}><Level path={path} tree={tree} /></ul>}
      </li>
    )
  }
  if (entry.type === 'file') {
    return (
      <li className={css.item} data-files-entry="file" data-files-path={path}>
        <button type="button" className={css.row} onClick={() => { tree.onOpen(path) }}
          onContextMenu={(event) => { event.preventDefault(); tree.onMenu?.(path, true, event.clientX, event.clientY) }}>
          <FileTypeIcon kind={classifyFileType(entry.name)} size={16} className={css.fileIcon} />
          <span className={css.name}>{entry.name}</span>
        </button>
      </li>
    )
  }
  return (
    <li className={css.item} data-files-entry="other" data-files-path={path}>
      <span className={clsx(css.row, css.other)} aria-disabled="true" title={tree.t('entry.other')}>
        <span className={css.name}>{entry.name}</span>
      </span>
    </li>
  )
}

/** One directory's rows: its state while listing, its entries once listed. */
function Level({ path, tree }: { path: string; tree: TreeContext }): ReactNode {
  const { state, t } = tree
  const level = state.levels[path]
  if (level === undefined || level.kind === 'loading') {
    return <li className={css.note} data-files-row="loading">{t('loading')}</li>
  }
  if (level.kind === 'failed') {
    return (
      <li className={css.note} data-files-row="failed" data-files-code={level.failure.code}>
        {failureLine(t, level.failure)}
      </li>
    )
  }
  const entries = orderEntries(level.level.entries)
  return (
    <>
      {level.failure !== undefined && <li className={css.note} data-files-row="failed">{failureLine(t, level.failure)}</li>}
      {entries.length === 0 && <li className={css.note} data-files-row="empty">{t('empty')}</li>}
      {entries.map(entry => <Entry key={entry.name} parent={path} entry={entry} tree={tree} />)}
      {level.level.truncated && <li className={css.note} data-files-row="truncated">{t('truncated')}</li>}
    </>
  )
}

// fork(upstream-port): search results as a flat list in the tree's place. Upstream draws them as a
// pruned tree inside its per-pane navigator; this base keeps the tab-keyed tree, so a matched
// directory returns to it with its ancestors opened instead of expanding in place.
/** One match's row, under its workspace-relative path: the directory part dimmed, the name leading. */
function Match({ match, tree }: { match: WorkspaceFileSearchMatch; tree: TreeContext }): ReactNode {
  const cut = match.path.lastIndexOf('/')
  const directory = match.path.slice(0, cut + 1)
  const name = match.path.slice(cut + 1)
  const path = childPath(tree.state.root, match.path)
  const label = <span className={css.name}>{directory !== '' && <span className={css.dim}>{directory}</span>}{name}</span>
  const onContextMenu = (event: ReactMouseEvent<HTMLButtonElement>): void => {
    event.preventDefault()
    tree.onMenu?.(path, match.type === 'file', event.clientX, event.clientY)
  }
  if (match.type === 'directory') {
    return (
      <li className={css.item} data-files-entry="directory" data-files-path={path}>
        <button type="button" className={css.row} title={tree.t('search.reveal')} onClick={() => { tree.onReveal(path) }}
          onContextMenu={onContextMenu}>
          <IconFolderCloseRegular className={css.icon} />
          {label}
        </button>
      </li>
    )
  }
  if (match.type === 'file') {
    return (
      <li className={css.item} data-files-entry="file" data-files-path={path}>
        <button type="button" className={css.row} onClick={() => { tree.onOpen(path) }} onContextMenu={onContextMenu}>
          <FileTypeIcon kind={classifyFileType(name)} size={16} className={css.fileIcon} />
          {label}
        </button>
      </li>
    )
  }
  return (
    <li className={css.item} data-files-entry="other" data-files-path={path}>
      <span className={clsx(css.row, css.other)} aria-disabled="true" title={tree.t('entry.other')}>{label}</span>
    </li>
  )
}

/** The search's outcome in the tree's place: under way, failed, or the matches as a flat list. */
function Results({ run, tree }: { run: FilesSearchRun; tree: TreeContext }): ReactNode {
  const { t } = tree
  if (run.kind === 'searching') {
    return <ul className={css.level} data-files-results><li className={css.note} data-files-row="searching">{t('search.searching')}</li></ul>
  }
  if (run.kind === 'failed') {
    return (
      <div className={css.searchFailure} data-files-results data-files-row="search-failed">
        <p className={css.note} role="alert">{failureLine(t, run.failure, 'search.failed')}</p>
        <Button variant="outline" size="sm" className={css.searchRetry} data-files-search-retry onClick={tree.onRetry}>
          {t('search.retry')}
        </Button>
      </div>
    )
  }
  const count = String(run.matches.length)
  return (
    <ul className={css.level} data-files-results>
      <li className={css.note} data-files-row="count">{t('search.results', { count })}</li>
      {run.matches.length === 0
        && <li className={css.note} data-files-row="search-empty">{t('search.empty')} {t('search.emptyHint')}</li>}
      {run.matches.map(match => <Match key={match.path} match={match} tree={tree} />)}
      {run.truncated && <li className={css.note} data-files-row="search-truncated">{t('search.truncated', { count })}</li>}
      {run.incomplete && <li className={css.note} data-files-row="search-incomplete">{t('search.incomplete')}</li>}
    </ul>
  )
}

/** The file tree's body: the workspace root and whatever the reader has opened under it. */
export function FilesBody({
  useTabInfo, sessionId, useSessions, useStore, actions, inputActions,
  start, refresh, setAutoRefresh, toggle, search, t, renderSlot,
}: FilesBodyProps): ReactNode {
  const { tab } = useTabInfo()
  // fork(context-editor): the row context menu state. Hooks stay above the
  // component's early returns; the relative path and its mention text are
  // computed when the menu opens, where the workspace root is at hand.
  const [rowMenu, setRowMenu] = useState<{
    path: string
    relative: string
    isFile: boolean
    mention: string | undefined
    x: number
    y: number
  } | undefined>(undefined)
  const copyAbsolute = useClipboardCopy(rowMenu?.path ?? '')
  const copyRelative = useClipboardCopy(rowMenu?.relative ?? '')
  // A matched directory being shown in the tree, with the tab it belongs to:
  // the tree takes the results' place, and its still-collapsed ancestors open
  // one level at a time as each level above is listed.
  const [reveal, setReveal] = useState<{ tabId: TabId; path: string } | undefined>(undefined)
  // Reference in chat drops a prepared @-mention into the composer through
  // the session's input face; unavailable without it (root contexts).
  // oxlint-disable-next-line typescript/no-unnecessary-condition -- seat types it required; root contexts mount without the input face.
  const reference = inputActions === undefined
    ? undefined
    : (mention: string) => {
      const span = inputActions.captureInsertion()
      inputActions.insertText(`${mention} `, span)
    }
  useEffect(() => tab.actions.bindCommands({ refresh: () => { refresh(tab.id) } }), [tab.actions, tab.id, refresh])
  const { signal, actions: tabActions } = tab
  const cwd = useSessions(sessions => sessions.byId[sessionId]?.cwd)
  const state = useStore(store => store.byTab[tab.id])
  const bodyRef = useRef<HTMLDivElement>(null)
  const scrollTopRef = useRef(0)
  // Come back where the reader was: loaded levels outlive the body in the
  // store, so a remounted tree lays out at its full height before this runs
  // and the stored offset re-lands exactly. A fresh tree stores 0.
  const seeded = state !== undefined
  useLayoutEffect(() => {
    const body = bodyRef.current
    if (seeded && body !== null) {
      body.scrollTop = state.scrollTop
      scrollTopRef.current = body.scrollTop
    }
  }, [seeded])
  // Scrolling only moves the ref; the store hears about it once, on unmount,
  // so a scroll neither re-renders the tree nor writes after the owner's
  // abort has forgotten the bucket.
  useEffect(() => () => {
    if (seeded && !signal.aborted) actions.scrolled(tab.id, scrollTopRef.current)
  }, [seeded, signal, tab.id, actions])
  useEffect(() => {
    // A bucket gone because the record aborted must not be re-seeded by a
    // component that has not unmounted yet.
    if (state !== undefined || cwd === undefined || signal.aborted) return
    start(tab.id, cwd, signal)
  }, [state, cwd, tab.id, signal, start])
  const showing = reveal !== undefined && reveal.tabId === tab.id ? reveal.path : undefined
  useEffect(() => {
    if (showing === undefined || state === undefined) return
    // Only directories below the root open; the root is expanded from the start.
    const ancestors = ancestorsOf(state.root, showing)
    let parent = state.root
    for (const path of ancestors) {
      if (!state.expanded.includes(path)) {
        const level = state.levels[parent]
        // A level not listed yet reports back through the store, which runs this
        // again; one that cannot be listed ends the reveal with its failure shown.
        if (level?.kind === 'ready') toggle(tab.id, parent, path, state.expanded, signal)
        else if (level?.kind === 'failed') setReveal(undefined)
        return
      }
      parent = path
    }
    // Every ancestor is open. The directory's row is drawn by the last one's
    // listing, which is waited for the same way.
    const listing = state.levels[ancestors.at(-1) ?? state.root]?.kind
    if (listing !== 'ready' && listing !== 'failed') return
    setReveal(undefined)
    if (listing !== 'ready') return
    for (const row of bodyRef.current?.querySelectorAll('[data-files-path]') ?? []) {
      if (row.getAttribute('data-files-path') === showing) row.scrollIntoView({ block: 'nearest' })
    }
  }, [showing, state, tab.id, signal, toggle])

  if (cwd === undefined) {
    return (
      <div className={css.status} data-files-state="no-workspace">
        <p className={css.statusLine}>{t('noWorkspace')}</p>
      </div>
    )
  }
  if (state === undefined) return null
  const query = state.search?.query ?? ''
  const run = state.search?.run
  const tree: TreeContext = {
    state,
    onToggle: (parent, path) => { toggle(tab.id, parent, path, state.expanded, signal) },
    // Every row is under the tree's root, so its address is session-relative.
    onOpen: (path) => { tabActions.openResource(fileAddressFor(sessionId, state.root, path)) },
    onReveal: (path) => {
      search(tab.id, '', signal)
      setReveal({ tabId: tab.id, path })
    },
    onRetry: () => { search(tab.id, query, signal) },
    onMenu: (path, isFile, x, y) => {
      const relative = path.startsWith(`${state.root}/`) ? path.slice(state.root.length + 1) : path
      // The mention text follows the shared file-reference grammar: whitespace
      // quotes the path, a directory keeps its trailing slash so the folder
      // rule recognizes it, and a path the grammar cannot represent (quotes,
      // control characters) leaves the item out instead of dropping a
      // mention the composer would read as truncated.
      const mention = formatFileMention({ path: isFile ? relative : `${relative}/`, kind: 'file' }, false)
      setRowMenu({ path, relative, isFile, mention, x, y })
    },
    t,
  }
  const reload = (): void => {
    refresh(tab.id)
  }
  return (
    <div className={css.root} data-files-state={run === undefined ? 'tree' : 'search'} data-files-root={state.root}>
      <div className={css.header}>
        <PathLabel path={state.root} className={css.path} data-files-path />
        <span hidden>
          <button type="button" className={css.tool} aria-label={t('autoRefresh')}
            aria-pressed={state.autoRefresh} data-files-auto-refresh
            title={t(state.autoRefresh ? 'autoRefresh.disable' : 'autoRefresh.enable')}
            onClick={() => { setAutoRefresh(tab.id, !state.autoRefresh) }}>
            {state.autoRefresh ? <IconPauseOutlineRegular /> : <IconPlayOutlineRegular />}
          </button>
        </span>
        <Tooltip label={t('reload')} shortcutKeys={tab.refreshShortcut?.keys} side="bottom" delayMs={500}>
          <button
            type="button"
            className={css.tool}
            aria-label={t('reload')}
            aria-keyshortcuts={tab.refreshShortcut?.aria}
            data-files-reload
            onClick={reload}
          >
            <IconRefreshOutlineRegular />
          </button>
        </Tooltip>
        {renderSlot('sidebar.right.tab.files.actions', {
          absolutePath: state.root,
        })}
      </div>
      <div className={css.searchBar}>
        <Input
          type="search"
          icon={<IconSearchOutlineRegular />}
          className={css.searchField as string}
          placeholder={t('search.placeholder')}
          aria-label={t('search.placeholder')}
          value={query}
          data-files-search
          onChange={(event) => { search(tab.id, event.currentTarget.value, signal) }}
          onKeyDown={(event) => {
            // Escape leaves the search before it reaches whatever owns the key
            // outside the tree; the field keeps the focus.
            if (event.key === 'Escape' && query !== '') {
              event.preventDefault()
              event.stopPropagation()
              search(tab.id, '', signal)
            }
          }}
        />
        {query !== ''
          && (
            <button type="button" className={css.tool} aria-label={t('search.clear')} data-files-search-clear
              onClick={() => { search(tab.id, '', signal) }}>
              <IconCloseOutlineRegular />
            </button>
          )}
      </div>
      <div
        ref={bodyRef}
        className={css.body}
        data-files-body
        onScroll={(event) => { scrollTopRef.current = event.currentTarget.scrollTop }}
      >
        {run === undefined
          ? <ul className={css.level}><Level path={state.root} tree={tree} /></ul>
          : <Results run={run} tree={tree} />}
      </div>
      <Menu
        open={rowMenu !== undefined}
        portal
        compact
        autoFocus
        anchor={<span />}
        getAnchorRect={() => rowMenu === undefined
          ? null
          : new DOMRect(rowMenu.x, rowMenu.y, 0, 0)}
        items={rowMenu === undefined ? [] : [
          ...(rowMenu.isFile ? [{ id: 'open', label: t('action.open') }] : []),
          { id: 'copyAbsolute', label: t('action.copyAbsolute') },
          { id: 'copyRelative', label: t('action.copyRelative') },
          ...(reference !== undefined && rowMenu.mention !== undefined ? [{ id: 'reference', label: t('action.reference') }] : []),
        ]}
        onSelect={(id) => {
          if (rowMenu === undefined) return
          if (id === 'open') tree.onOpen(rowMenu.path)
          else if (id === 'copyAbsolute') copyAbsolute.onCopy()
          else if (id === 'copyRelative') copyRelative.onCopy()
          else if (id === 'reference' && reference !== undefined && rowMenu.mention !== undefined) reference(rowMenu.mention)
          setRowMenu(undefined)
        }}
        onClose={() => { setRowMenu(undefined) }}
      />
    </div>
  )
}
