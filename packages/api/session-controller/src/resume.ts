// fork(resume-no-input): the Continue button's fact over the complete durable
// Session — the latest turn/end of any kind. Unlike `conversationContinuation`
// (which admits only retryable failures), every ending counts: a Stop, a
// crash closer, an output cap, or a clean completion all leave something to
// continue from.
/** Constant-size resume eligibility over the complete durable Session. */
import type {} from './types.ts'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { SessionSeq } from '@deepseek-ai/dsh-session/types'
import { brandNumber } from '@deepseek-ai/dsh-brand'
import { z } from 'zod'

const endingSchema = z.number().int().nonnegative().transform(brandNumber<SessionSeq>).nullable()
const stateSchema = z.object({
  ending: endingSchema,
})

/** The latest turn/end of any kind, or null while no turn ever ended. */
export type ResumeState = z.infer<typeof stateSchema>

const EMPTY: ResumeState = { ending: null }

/** One resume fact: any recorded turn ending leaves a continue-from point. */
export const resumeProjectionDefinition = {
  key: 'conversationResume',
  stateVersion: 1,
  stateSchema,
  init: (): ResumeState => EMPTY,
  apply: (state, event) => {
    switch (event.type) {
      case 'turn/end':
        return { ending: event.seq }
      default:
        return state
    }
  },
  wire: {
    viewSchema: endingSchema,
    view: (state: ResumeState) => state.ending,
  },
} satisfies ProjectionDefinition<'conversationResume', ResumeState>
