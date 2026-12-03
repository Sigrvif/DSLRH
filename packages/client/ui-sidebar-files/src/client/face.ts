/**
 * The tree's asynchronous half: listing directories, and searching the
 * workspace, into the store.
 *
 * The component never awaits anything. It calls `start` / `refresh` / `toggle`
 * / `search`, and this face performs the request and writes the outcome through
 * the store's own actions — the Slot-standard `inject` shape, so the session id
 * is resolved by the framework and the write set stays the store's.
 *
 * The listing itself is bound here to the Client Remote face: the tree keys
 * every level by absolute path and hands the endpoint that same absolute path;
 * the endpoint answers with the directory's workspace-relative path as well,
 * which the tree has no use for and drops.
 *
 * One level has one listing in force: asking for a level again — the reload
 * gesture, a directory reopened after a reset — retires the listing still in
 * flight for it, whose settlement then writes nothing. One tab has one search
 * in force on the same terms. Cleanup rides the owner's `signal`: a request is
 * not made for a record that already ended, and when the record goes away the
 * bucket and the tab's listing bookkeeping are forgotten, so no later
 * settlement writes to it.
 */
import type { ClientRemote, RemoteResult } from '@deepseek-ai/dsh-api-remotes/client'
import type { BoundActions } from '@deepseek-ai/dsh-client-store'
import type { TabId } from '@deepseek-ai/dsh-client-ui-dockkit'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { DirLevel, FilesSearchRun, createFilesStore } from './store.ts'
import type {
  WorkspaceFileSearchRequest, WorkspaceFileSearchResult, WorkspaceFileWatchFrame,
} from '@deepseek-ai/dsh-api-workspace-files/types'
import { RemoteError, remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import { DirectoryNode } from './directory-node.ts'

/**
 * Observe one directory without recursively watching its descendants.
 * @param sessionId - Session owning the directory tree.
 * @param path - absolute directory path.
 * @param signal - node lifetime.
 * @returns readiness and invalidation notifications.
 */
export type WatchWorkspaceDirectory = (sessionId: SessionId, path: string, signal: AbortSignal) => AsyncIterable<'ready' | 'change'>

/**
 * Bind directory observation to the Remote stream supervisor.
 * @param remote - Client Remote with workspace file streams.
 * @returns a watcher that awaits stream disposal when its node ends.
 */
export function createWatch(remote: ClientRemote): WatchWorkspaceDirectory {
  return async function* (sessionId, path, signal) {
    const aborted = (): boolean => signal.aborted
    if (aborted()) return
    const stream = remote.$stream<WorkspaceFileWatchFrame>({
      name: `directory ${path}`,
      open: lifetime => remote.workspaceFiles.changes(sessionId, path, lifetime),
      ended: () => new Error(`Directory watch ended: ${path}`),
    })
    const abort = (): void => { void stream.dispose() }
    signal.addEventListener('abort', abort, { once: true })
    try {
      for await (const item of stream) {
        if (aborted()) return
        if (item.value.kind === 'ready') item.accept()
        yield item.value.kind
      }
    } finally {
      signal.removeEventListener('abort', abort)
      await stream.dispose()
    }
  }
}

/**
 * One directory listing, bound to a Remote face.
 *
 * The session travels with the call because the endpoint resolves the workspace
 * root from it: the same path means different directories in different sessions.
 * A Remote call does not reject — the result carries the failure.
 */
export type ListWorkspaceDirectory = (
  sessionId: SessionId,
  path: string,
  signal: AbortSignal,
) => Promise<RemoteResult<DirLevel>>

/**
 * The slice of the Client Remote face this package calls: the `workspaceFiles`
 * namespace's `list`, exactly as the Host's generated client declares it.
 */
export type WorkspaceFilesListRemote = {
  readonly workspaceFiles: Pick<ClientRemote['workspaceFiles'], 'list'>
}

/**
 * Bind the listing to one Remote face, keeping only what the tree stores.
 * @param remote - the Client Remote face carrying the `workspaceFiles` namespace.
 * @returns the listing the tree's face performs.
 */
export function createList(remote: WorkspaceFilesListRemote): ListWorkspaceDirectory {
  return async (sessionId, path, signal) => {
    const result = await remote.workspaceFiles.list(sessionId, path, signal)
    if (!result.ok) return result
    return { ok: true, value: { entries: result.value.entries, truncated: result.value.truncated } }
  }
}

/**
 * The absolute path of one child entry.
 *
 * Joined with `/` whatever the parent's separators: the Host resolves mixed
 * separators, and the tree only needs a stable key.
 * @param parent - absolute path of the listed directory.
 * @param name - the entry's basename.
 * @returns the child's absolute path.
 */
export function childPath(parent: string, name: string): string {
  return `${parent.replace(/[/\\]+$/, '')}/${name}`
}

// fork(upstream-port): the workspace search behind the Files tab's search field. Upstream's
// search belongs to its per-pane navigator rewrite (#6759), which this base does not have;
// this drives the same Host endpoint from the tab-keyed tree.
/**
 * One workspace search, bound to a Remote face.
 *
 * The session travels with the call because the endpoint resolves the workspace
 * root from it. A Remote call does not reject — the result carries the failure.
 */
export type SearchWorkspace = (
  sessionId: SessionId,
  request: WorkspaceFileSearchRequest,
  signal: AbortSignal,
) => Promise<RemoteResult<WorkspaceFileSearchResult>>

/**
 * The slice of the Client Remote face the search calls: the `workspaceFiles`
 * namespace's `search`, exactly as the Host's generated client declares it.
 */
export type WorkspaceFilesSearchRemote = {
  readonly workspaceFiles: Pick<ClientRemote['workspaceFiles'], 'search'>
}

/**
 * Bind the workspace search to one Remote face.
 * @param remote - the Client Remote face carrying the `workspaceFiles` namespace.
 * @returns the search the tree's face performs.
 */
export function createSearch(remote: WorkspaceFilesSearchRemote): SearchWorkspace {
  return (sessionId, request, signal) => remote.workspaceFiles.search(sessionId, request, signal)
}

/**
 * The filters every search of this tree applies. Hidden entries match, as the
 * tree lists them; what a `.gitignore` ignores does not, since the reader
 * searching by name means source, not dependencies or build output.
 */
export const SEARCH_FILTERS = { excludedPaths: [], includeHidden: true, respectGitignore: true } as const

/**
 * How long the face waits after the last change to the search field before it
 * asks the Host: one pause in typing is one search process, not one per key.
 */
export const SEARCH_DEBOUNCE_MS = 150

/** The tree's injected business face, as the body receives it. */
export interface FilesInjected {
  /** Refresh the open directory tree. @param tabId - owning tab. */
  readonly refresh: (tabId: TabId) => void
  /** Control automatic rereads without closing watches. @param tabId - owning tab. @param enabled - automatic-refresh setting. */
  readonly setAutoRefresh: (tabId: TabId, enabled: boolean) => void
  /**
   * Seed this tab's tree and list its root.
   * @param tabId - the tab being drawn.
   * @param root - absolute path of the workspace root.
   * @param signal - the tab record's lifetime.
   */
  readonly start: (tabId: TabId, root: string, signal: AbortSignal) => void
  /**
   * List one directory into the store.
   * @param tabId - the tab being drawn.
   * @param path - absolute directory path.
   * @param signal - the tab record's lifetime.
   */
  readonly load: (tabId: TabId, path: string, signal: AbortSignal) => void
  /**
   * Open or collapse one directory, retaining intent during ancestor restoration.
   * @param tabId - the tab being drawn.
   * @param parentPath - the listed parent directory's exact tree key.
   * @param path - absolute directory path.
   * @param expanded - current expansion preferences, including descendants to restore.
   * @param signal - the tab record's lifetime.
   */
  readonly toggle: (tabId: TabId, parentPath: string, path: string, expanded: readonly string[], signal: AbortSignal) => void
  /**
   * Record the search field's text and search the workspace for it. Blank text
   * ends the tab's search; other text is searched once the field rests, each
   * newer text retiring the search still in flight for the tab.
   * @param tabId - the tab being drawn.
   * @param text - the field's text.
   * @param signal - the tab record's lifetime.
   */
  readonly search: (tabId: TabId, text: string, signal: AbortSignal) => void
}

/** One tab's search bookkeeping: the change waiting to be asked, and the search in flight. */
interface SearchRecord {
  timer: ReturnType<typeof setTimeout> | undefined
  controller: AbortController | undefined
}

/**
 * Bind the tree's face to one directory listing and one workspace search.
 * @param list - the bound `workspaceFiles.list` call.
 * @param watch - target-scoped directory observation.
 * @param search - the bound `workspaceFiles.search` call.
 * @returns the Slot `inject` factory: session and bound actions in, face out.
 */
export function filesFace(
  list: ListWorkspaceDirectory,
  watch: WatchWorkspaceDirectory,
  search: SearchWorkspace,
): (sessionId: SessionId, actions: BoundActions<ReturnType<typeof createFilesStore>>) => FilesInjected {
  return (
    sessionId: SessionId,
    actions: BoundActions<ReturnType<typeof createFilesStore>>,
  ): FilesInjected => {
    /** Per tab, per absolute path: the listing generation a settlement must match; the latest request wins. */
    const generations = new Map<TabId, Map<string, number>>()
    const roots = new Map<TabId, DirectoryNode>()
    const searches = new Map<TabId, SearchRecord>()
    const nextGeneration = (tabId: TabId, path: string): number => {
      const byPath = generations.get(tabId) ?? new Map<string, number>()
      generations.set(tabId, byPath)
      const generation = (byPath.get(path) ?? 0) + 1
      byPath.set(path, generation)
      return generation
    }
    const load = async (tabId: TabId, path: string, signal: AbortSignal): Promise<DirLevel | undefined> => {
      if (signal.aborted) return
      const generation = nextGeneration(tabId, path)
      actions.loading(tabId, path)
      return list(sessionId, path, signal).then((result) => {
        // A newer listing of this level was asked for since, or the record is
        // gone and its bookkeeping with it: nothing left for this one to write.
        if (signal.aborted || generations.get(tabId)?.get(path) !== generation) return
        if (result.ok) actions.loaded(tabId, path, result.value)
        else actions.failed(tabId, path, result.error)
        return result.ok ? result.value : undefined
      })
    }
    return {
      refresh: (tabId) => { void roots.get(tabId)?.refreshTree() },
      setAutoRefresh: (tabId, enabled) => {
        actions.autoRefresh(tabId, enabled)
        roots.get(tabId)?.setAutomatic(enabled)
      },
      start(tabId, root, signal) {
        actions.start(tabId, root)
        signal.addEventListener('abort', () => {
          void roots.get(tabId)?.close()
          roots.delete(tabId)
          generations.delete(tabId)
          const record = searches.get(tabId)
          clearTimeout(record?.timer)
          record?.controller?.abort()
          searches.delete(tabId)
          actions.forget(tabId)
        }, { once: true })
        roots.set(tabId, new DirectoryNode(root,
          (path, lifetime) => load(tabId, path, lifetime),
          (path, lifetime) => watch(sessionId, path, lifetime),
          (path, error) => {
            if (!signal.aborted) {
              actions.failed(tabId, path, remoteErrorOf(error)
                ?? new RemoteError('gateway/internal', error instanceof Error ? error.message : String(error), {}))
            }
          }, signal,
        ).open())
      },
      load: (tabId, path, signal) => { void load(tabId, path, signal) },
      toggle(tabId, parentPath, path, expanded, signal) {
        if (signal.aborted) return
        const root = roots.get(tabId)
        if (root === undefined) return
        const parent = root.find(parentPath)
        if (parent === undefined && !expanded.includes(parentPath)) return
        const collapsing = expanded.includes(path)
        const next = collapsing ? expanded.filter(value => value !== path) : [...expanded, path]
        root.setExpanded(next)
        if (collapsing) void parent?.collapse(path)
        else parent?.expand(path, next)
        actions.toggled(tabId, path)
      },
      search(tabId, text, signal) {
        if (signal.aborted) return
        actions.query(tabId, text)
        const record = searches.get(tabId) ?? { timer: undefined, controller: undefined }
        searches.set(tabId, record)
        clearTimeout(record.timer)
        record.timer = undefined
        const query = text.trim()
        // Blank text ends the search: the search in flight is retired, and
        // its answer writes nothing.
        if (query === '') {
          record.controller?.abort()
          record.controller = undefined
          return
        }
        record.timer = setTimeout(() => {
          record.timer = undefined
          void (async () => {
            if (signal.aborted || searches.get(tabId) !== record) return
            record.controller?.abort()
            const controller = new AbortController()
            record.controller = controller
            actions.searching(tabId)
            const request = AbortSignal.any([signal, controller.signal])
            let run: FilesSearchRun
            try {
              const answer = await search(sessionId, { query, ...SEARCH_FILTERS }, request)
              run = answer.ok
                ? { kind: 'found', matches: answer.value.matches, truncated: answer.value.truncated, incomplete: answer.value.incomplete }
                : { kind: 'failed', failure: answer.error }
            } catch (error: unknown) {
              // A Remote call rejects only on an assembly fault; the tree
              // reports it rather than wait forever.
              run = { kind: 'failed', failure: remoteErrorOf(error)
                ?? new RemoteError('gateway/internal', error instanceof Error ? error.message : String(error), {}) }
            }
            // A newer search, the end of the search, the tab's end, or the
            // caller's end aborted the request; its answer writes nothing.
            if (request.aborted) return
            record.controller = undefined
            actions.searched(tabId, run)
          })()
        }, SEARCH_DEBOUNCE_MS)
      },
    }
  }
}
