/** Chat presentation derived from Host-backed detail, collapse timing, folded replies, and group collapse. */

import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import { DEFAULT_COLLAPSE_GROUPS, DEFAULT_FOLDED_REPLIES, type CollapseTiming, type FoldedReplies, type TranscriptViewMode } from '../chat-settings.ts'
export { COLLAPSE_TIMINGS, FOLDED_REPLIES, type CollapseTiming, type FoldedReplies } from '../chat-settings.ts'

/** Presentation capabilities that one work-details mode enables. */
export interface ChatPresentationPolicy {
  /** Preference identity for layout resets and diagnostics; renderers select the capabilities below. */
  readonly mode: TranscriptViewMode
  /** Saved collapse timing; completion retains the default immediate folding and scrolling. */
  readonly collapseTiming: CollapseTiming
  /** Assistant replies that stay visible while a completed Turn folds: every reply, or only the final answer. */
  readonly foldedReplies: FoldedReplies
  /** Whether a normally completed Turn folds its process rows behind the whole-Turn control. */
  readonly foldCompletedTurns: boolean
  /** Collapsible group headers for all Turns, historical Turns only, or no Turns. */
  readonly stepGrouping: 'collapsed' | 'history' | 'none'
  /** Show the running command, path, query, or reasoning detail in group titles. */
  readonly liveProcessDetail: boolean
  /** Whether a settled reasoning row previews its first line beside the Think title. */
  readonly settledReasoningPreview: boolean
  // fork(context-editor): groups open by default so nothing hides behind a
  // click; this preference opts back into collapsed-at-start groups.
  /** Whether group bodies start collapsed instead of open. */
  readonly collapseGroups: boolean
}

const POLICIES: Readonly<Record<TranscriptViewMode, Omit<ChatPresentationPolicy, 'collapseTiming' | 'foldedReplies' | 'collapseGroups'>>> = {
  compact: {
    mode: 'compact',
    foldCompletedTurns: true,
    stepGrouping: 'collapsed',
    liveProcessDetail: false,
    settledReasoningPreview: false,
  },
  standard: {
    mode: 'standard',
    foldCompletedTurns: true,
    stepGrouping: 'collapsed',
    liveProcessDetail: true,
    settledReasoningPreview: true,
  },
  detailed: {
    mode: 'detailed',
    foldCompletedTurns: true,
    stepGrouping: 'history',
    liveProcessDetail: true,
    settledReasoningPreview: true,
  },
  verbose: {
    mode: 'verbose',
    foldCompletedTurns: false,
    stepGrouping: 'none',
    liveProcessDetail: false,
    settledReasoningPreview: true,
  },
}

function withTiming(
  collapseTiming: CollapseTiming,
  foldedReplies: FoldedReplies,
  collapseGroups: boolean,
): Readonly<Record<TranscriptViewMode, ChatPresentationPolicy>> {
  return {
    compact: { ...POLICIES.compact, collapseTiming, foldedReplies, collapseGroups },
    standard: { ...POLICIES.standard, collapseTiming, foldedReplies, collapseGroups },
    detailed: { ...POLICIES.detailed, collapseTiming, foldedReplies, collapseGroups },
    verbose: { ...POLICIES.verbose, collapseTiming, foldedReplies, collapseGroups },
  }
}

const TIMING_POLICIES = {
  completion: {
    all: { open: withTiming('completion', 'all', false), collapsed: withTiming('completion', 'all', true) },
    final: { open: withTiming('completion', 'final', false), collapsed: withTiming('completion', 'final', true) },
  },
  'next-input': {
    all: { open: withTiming('next-input', 'all', false), collapsed: withTiming('next-input', 'all', true) },
    final: { open: withTiming('next-input', 'final', false), collapsed: withTiming('next-input', 'final', true) },
  },
}

/**
 * Resolve a stable policy for one detail mode, collapse timing, folded-reply choice, and group collapse.
 * @param mode - persisted work-details mode.
 * @param collapseTiming - persisted timing; defaults to immediate completion folding.
 * @param foldedReplies - persisted folded-reply choice; defaults to keeping every reply visible.
 * @param collapseGroups - persisted group-collapse choice; defaults to open group bodies.
 * @returns the same policy object for the same choices.
 */
export function presentationPolicyFor(
  mode: TranscriptViewMode,
  collapseTiming: CollapseTiming = 'completion',
  foldedReplies: FoldedReplies = DEFAULT_FOLDED_REPLIES,
  collapseGroups: boolean = DEFAULT_COLLAPSE_GROUPS,
): ChatPresentationPolicy {
  return TIMING_POLICIES[collapseTiming][foldedReplies][collapseGroups ? 'collapsed' : 'open'][mode]
}

/**
 * Combine Host-backed detail, persisted timing, folded replies, and group collapse without owning subscriptions.
 * @param mode - live work-details mode.
 * @param collapseTiming - live Host-backed collapse timing.
 * @param foldedReplies - live Host-backed folded-reply choice.
 * @param collapseGroups - live Host-backed group-collapse choice.
 * @returns observable policy whose subscriptions follow all four preferences.
 */
export function derivePresentationPolicy(
  mode: ObservableSnapshot<TranscriptViewMode>,
  collapseTiming: ObservableSnapshot<CollapseTiming>,
  foldedReplies: ObservableSnapshot<FoldedReplies>,
  collapseGroups: ObservableSnapshot<boolean> = { getSnapshot: () => DEFAULT_COLLAPSE_GROUPS, subscribe: () => () => {} },
): ObservableSnapshot<ChatPresentationPolicy> {
  return {
    getSnapshot: () => presentationPolicyFor(
      mode.getSnapshot(), collapseTiming.getSnapshot(), foldedReplies.getSnapshot(), collapseGroups.getSnapshot()),
    subscribe: (listener) => {
      const unsubscribeMode = mode.subscribe(listener)
      const unsubscribeTiming = collapseTiming.subscribe(listener)
      const unsubscribeReplies = foldedReplies.subscribe(listener)
      const unsubscribeGroups = collapseGroups.subscribe(listener)
      return () => { unsubscribeMode(); unsubscribeTiming(); unsubscribeReplies(); unsubscribeGroups() }
    },
  }
}
