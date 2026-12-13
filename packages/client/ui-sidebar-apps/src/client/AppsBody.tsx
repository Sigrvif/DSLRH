/**
 * The Apps panel's body: the target strip, the selected target's live view,
 * the action log, and the user's own buttons — Take over and Hand back for a
 * window, Show tab for a page, Stop for everything.
 * @module
 */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { InputEvent as AppInputEvent } from '@deepseek-ai/dsh-app-runner/types'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import styles from './Apps.module.css'
import { AppsModel, type AppsModelServices } from './model.ts'

/** The panel's copy, bound to its namespace. */
export type Translate = TranslateNS<'sidebarApps'>

/** The body's injected services and its session. */
export interface AppsBodyProps {
  /** The session whose apps this panel shows. */
  readonly sessionId: string
  /** The mounted remote, adapted for the model. */
  readonly services: AppsModelServices
  /** The model's own copy. */
  readonly t: Translate
  /** The panel wakes when the model starts or stops something. */
  readonly changed?: (handler: (sessionId: string) => void) => () => void
}

/** The view's pointer-button mapping, as the live view's buttons name them. */
const BUTTONS = { 0: 'left', 1: 'middle', 2: 'right' } as const

/**
 * The Apps tab's body.
 * @param props - the session, the services, and the copy.
 * @returns the panel.
 */
export function AppsBody({ sessionId, services, t, changed }: AppsBodyProps): React.ReactNode {
  const [model] = useState(() => new AppsModel(sessionId, services))
  useEffect(() => {
    const stop = model.start()
    const off = changed?.(() =>{  model.poke() })
    return () => {
      stop()
      off?.()
    }
  }, [model, changed])
  const snapshot = useSyncExternalStore(model.subscribe, model.getSnapshot, model.getSnapshot)
  const status = snapshot.status
  const selected = snapshot.selected
  const frame = snapshot.frame
  /* v8 ignore next 1 -- the strip is rendered only with targets, so the fallback always finds one. */
  const target = status?.targets.find(one => one.name === selected) ?? status?.targets[0]
  const image = useRef<HTMLImageElement | null>(null)

  /** A pointer or wheel event of the view, in the target's own pixels. */
  const at = (event: React.MouseEvent<HTMLImageElement>): { x: number; y: number } => {
    const box = image.current?.getBoundingClientRect()
    /* v8 ignore next 1 -- the view only forwards events while a frame is up. */
    if (box === undefined || frame === undefined || frame.width <= 0) return { x: 0, y: 0 }
    const scale = frame.width / box.width
    return { x: Math.round((event.clientX - box.left) * scale), y: Math.round((event.clientY - box.top) * scale) }
  }
  const pointer = (event: React.PointerEvent<HTMLImageElement>, type: 'pointerMove' | 'pointerDown' | 'pointerUp'): void => {
    /* v8 ignore next 1 -- the view only exists while a target is selected. */
    if (selected === undefined || frame === undefined) return
    const { x, y } = at(event)
    const press = type === 'pointerMove' ? {} : { button: BUTTONS[event.button as keyof typeof BUTTONS] }
    void model.input(selected, { type, x, y, ...press } as AppInputEvent)
  }
  const wheel = (event: React.WheelEvent<HTMLImageElement>): void => {
    /* v8 ignore next 1 -- the view only exists while a target is selected. */
    if (selected === undefined) return
    event.preventDefault()
    const { x, y } = at(event)
    // Firefox/LibreWolf reports DOM_DELTA_LINE (1, typically ±3 lines/notch);
    // normalize to pixel-scale notches (~120 per notch) for every driver.
    const unit = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? 400 : 1
    void model.input(selected, { type: 'wheel', x, y, deltaX: Math.round(event.deltaX * unit), deltaY: Math.round(event.deltaY * unit) })
  }
  const key = (event: React.KeyboardEvent<HTMLImageElement>): void => {
    /* v8 ignore next 1 -- the view only exists while a target is selected. */
    if (selected === undefined) return
    if (event.type === 'keydown') event.preventDefault()
    void model.input(selected, { type: event.type === 'keydown' ? 'keyDown' : 'keyUp', key: event.key })
  }

  return (
    <div className={styles.appsPanel}>
      {status === undefined
        ? <p className={styles.appsEmpty}>{t('empty.title')}</p>
        : status.targets.length === 0
          ? (
            <div className={styles.appsEmpty}>
              <p className={styles.appsEmptyTitle}>{t('empty.title')}</p>
              <p className={styles.appsEmptyBody}>{status.unavailable ?? t('empty.body')}</p>
            </div>
          )
          : (
            <>
              <div className={styles.appsTargets} role="tablist">
                {status.targets.map(one => (
                  <button
                    key={one.name}
                    role="tab"
                    aria-selected={one.name === selected}
                    className={one.name === selected ? styles.appsChipOn : styles.appsChip}
                    onClick={() => { model.select(one.name) }}
                  >
                    {one.name}
                  </button>
                ))}
              </div>
              <div className={styles.appsLive}>
                {frame !== undefined
                  ? (
                    <img
                      ref={image}
                      className={styles.appsFrame}
                      src={frame.url}
                      width={frame.width}
                      height={frame.height}
                      alt={t('type.label')}
                      tabIndex={0}
                      onPointerMove={(event) =>{  pointer(event, 'pointerMove') }}
                      onPointerDown={(event) =>{  pointer(event, 'pointerDown') }}
                      onPointerUp={(event) =>{  pointer(event, 'pointerUp') }}
                      onWheel={wheel}
                      onKeyDown={key}
                      onKeyUp={key}
                    />
                  )
                  : <p className={styles.appsOffline}>{t('live.offline')}</p>}
              </div>
              {target !== undefined
                ? (
                  <div className={styles.appsActions}>
                    {target.kind === 'page'
                      ? <button className={styles.appsButton} onClick={() => { void model.showTab(target.name) }}>{t('target.showTab')}</button>
                      : (
                        <>
                          <button className={styles.appsButton} onClick={() => { void model.show(target.name) }}>{t('target.takeOver')}</button>
                          <button className={styles.appsButton} onClick={() => { void model.hide(target.name) }}>{t('target.handBack')}</button>
                        </>
                      )}
                    <button className={`${styles.appsButton} ${styles.appsStop}`} onClick={() => { void model.stopTarget(target.name) }}>{t('target.stop')}</button>
                  </div>
                )
                : /* v8 ignore next 1 -- the strip only renders with targets, so the fallback always finds one. */ null}
              <div className={styles.appsLog}>
                <p className={styles.appsLogTitle}>{t('log.title')}</p>
                <ol className={styles.appsLogList}>
                  {status.log.map((one, at) => (
                    <li key={`${one.at}-${at}`} className={one.failed ? styles.appsLogFailed : styles.appsLogLine}>
                      <span className={styles.appsLogApp}>{one.app}</span> {one.action}
                      {one.failed ? ` — ${t('log.failed')}` : ''}
                    </li>
                  ))}
                </ol>
              </div>
            </>
          )}
    </div>
  )
}
