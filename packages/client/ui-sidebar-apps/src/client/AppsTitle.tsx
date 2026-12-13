/** The Apps tab's title chip: the loop artwork and the localized name. */
import type { ReactNode } from 'react'
import { PluginArtworkLoop } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'

/** The title's injected shape: the label, already bound. */
export interface AppsTitleInjected {
  readonly label: () => string
}

/** The title's props, as the seat assembles them. */
export type AppsTitleProps = PropsRuntime<'sidebar.right.pane.tab.title'> & PropsLocale<'sidebarApps'> & AppsTitleInjected

/**
 * The tab's title.
 * @param props - the injected label.
 * @returns the artwork and the name.
 */
export function AppsTitle({ label }: AppsTitleProps): ReactNode {
  return <><PluginArtworkLoop size={14} />{label()}</>
}
