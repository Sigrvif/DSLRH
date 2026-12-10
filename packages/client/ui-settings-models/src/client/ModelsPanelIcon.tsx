/**
 * fork(sidebar-models): the sidebar's Models entry icon; the sidebar owns the
 * button, label, and selected state around it. The glyph matches the Models
 * row of the settings dialog's navigation.
 */

import type { ReactNode } from 'react'
import { IconDataOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'

/**
 * Render the models glyph at the size the sidebar asks for.
 * @param props - the sidebar's icon share: the requested edge in pixels.
 * @returns the icon element.
 */
export function ModelsPanelIcon({ size }: PropsRuntime<'sidebar.panellist'>): ReactNode {
  return <IconDataOutlineRegular size={size} />
}
