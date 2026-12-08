// fork(context-editor): group bodies open by default so nothing hides behind a
// click; this row opts back into collapsed-at-start tool-activity groups.
/** General Settings row for the collapsed-groups opt-out. */

import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { CollapseGroupsInjected } from '../contract/slots.ts'
import type { ChatKey } from '../locale.ts'
import { PreferenceRow } from './PreferenceRow.tsx'

/** Registration-side group-collapse preference face. */
export interface CollapseGroupsRowInjected extends CollapseGroupsInjected {
  /** Change the group-collapse preference. */
  setCollapseGroups: (collapse: boolean) => void
}

/** Full Settings-row props. */
export type CollapseGroupsRowProps =
  PropsRuntime<'settings.general.item'>
  & PropsLocale<'chat'>
  & InjectFace<CollapseGroupsRowInjected>

const OPTIONS: readonly { id: 'open' | 'collapsed'; label: ChatKey }[] = [
  { id: 'open', label: 'settings.collapseGroups.open' },
  { id: 'collapsed', label: 'settings.collapseGroups.collapsed' },
]

/**
 * Render the group-collapse preference selector.
 * @param props - composed Settings slot props.
 * @returns the preference row.
 */
export function CollapseGroupsRow({ useCollapseGroups, setCollapseGroups, t }: CollapseGroupsRowProps) {
  const collapseGroups = useCollapseGroups(value => value)
  const selected = collapseGroups ? 'collapsed' : 'open'
  return (
    <PreferenceRow
      title={t('settings.collapseGroups.title')}
      description={t('settings.collapseGroups.description')}
      value={selected}
      selectedLabel={t(selected === 'collapsed' ? 'settings.collapseGroups.collapsed' : 'settings.collapseGroups.open')}
      options={OPTIONS.map(option => ({ id: option.id, label: t(option.label) }))}
      onSelect={(value) => { setCollapseGroups(value === 'collapsed') }}
    />
  )
}
