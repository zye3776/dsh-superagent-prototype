/**
 * A technical fork (factory architecture AD-15): a worker cannot follow its plan and has several ways forward, so it asks the super agent which one
 * to take. The worker posts `{request_id, story, question, options: [{id, summary}], plan_ref}` to `POST /fork` (`AssessRoute.handleFork` in
 * `assess.ts`), with `project` and `session_id` beside them and its session's ask key in the header, as an ask does. The answer is one decision of
 * kind `fork`: `approve` with `choice` set to one offered option id, or `ask_owner` with no choice.
 *
 * This file holds what is particular to a fork: the check of the posted body (`ForkRequestShape`), the judge interface (`ForkJudge`), the stand-in
 * judge for where no model is asked (`StandInForkJudge`, always the first option; the plugin wires the real one, `ModelForkJudge` in
 * `forkverdict.ts`), the check of a judge's verdict
 * (`ForkVerdictShape`) and the one-line summary of the job log's `fork_answer` line (`ForkSummary`). The question and its options are kept in that
 * summary, not in a field of their own: the decision record holds why, the summary holds what was asked (factory epic-technical-forks, 2026-12-06).
 * It imports only Node's own modules and `decisions.ts`, so Node can run it straight from source.
 */
import { randomUUID } from 'node:crypto'
import { AssessRefusal, TierChoice, type Decision } from './decisions.ts'

/** One way forward the worker offers: a short `id` the answer names, unique within the question, and one line that says what it is. */
export interface ForkOption { id: string; summary: string }
/** What a worker posts to `/fork`, with only these fields kept. The texts arrive masked by the factory's `lib/askFork`. */
export interface ForkRequest {
  request_id: string; story: string; question: string; options: ForkOption[]; plan_ref: string; project: string; session_id: string
}
/** A fork decision without `seconds`, which the route measures. */
export type ForkVerdict = Omit<Decision, 'seconds'>
/** Answers one fork. It may reject with `AssessRefusal`; the route then answers that status and writes nothing. */
export interface ForkJudge { decide(request: ForkRequest): ForkVerdict | Promise<ForkVerdict> }

/** Checks a parsed `/fork` body and keeps only its known fields. */
export class ForkRequestShape {
  /** The texts a fork request must carry, each non-empty. */
  private static readonly TEXTS = ['request_id', 'story', 'question', 'plan_ref', 'project', 'session_id'] as const
  /**
   * Refuses with 400 a body that is not an object, one without one of the six texts, and one whose `options` is not a list of at least two
   * `{id, summary}` objects with non-empty texts and no id given twice. Any other field is dropped.
   */
  static requestOf(body: unknown): ForkRequest {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new AssessRefusal(400, 'The request body is not a JSON object')
    const fields = body as Record<string, unknown>
    for (const name of ForkRequestShape.TEXTS) {
      const value = fields[name]
      if (typeof value !== 'string' || value.trim() === '') throw new AssessRefusal(400, `The request has no ${name}`)
    }
    const options = ForkRequestShape.optionsOf(fields.options)
    const text = (name: typeof ForkRequestShape.TEXTS[number]) => fields[name] as string
    return { request_id: text('request_id'), story: text('story'), question: text('question'), options, plan_ref: text('plan_ref'),
      project: text('project'), session_id: text('session_id') }
  }

  private static optionsOf(value: unknown): ForkOption[] {
    if (!Array.isArray(value) || value.length < 2) throw new AssessRefusal(400, 'The request needs at least two options')
    const seen = new Set<string>()
    return value.map((option: unknown) => {
      if (option === null || typeof option !== 'object' || Array.isArray(option)) throw new AssessRefusal(400, 'An option is not a JSON object')
      const { id, summary } = option as Record<string, unknown>
      if (typeof id !== 'string' || id.trim() === '') throw new AssessRefusal(400, 'An option has no id')
      if (typeof summary !== 'string' || summary.trim() === '') throw new AssessRefusal(400, `Option ${id} has no summary`)
      if (seen.has(id)) throw new AssessRefusal(400, `Option ${id} is offered twice`)
      seen.add(id)
      return { id, summary }
    })
  }
}

/** Checks that a judge's verdict answers this fork: kind `fork`, this request, and `approve` of an offered option or `ask_owner` with no choice. */
export class ForkVerdictShape {
  /** Throws a plain error (the route answers 500 and writes nothing) for a verdict that does not answer `request`. */
  static check(request: ForkRequest, verdict: ForkVerdict): void {
    if (verdict.kind !== 'fork') throw new Error(`The fork judge answered a decision of kind ${verdict.kind}`)
    if (verdict.request_id !== request.request_id) throw new Error('The fork judge answered another request')
    const offered = request.options.some(option => option.id === verdict.choice)
    if (verdict.decision === 'approve' && offered) return
    if (verdict.decision === 'ask_owner' && verdict.choice === null) return
    throw new Error(`The fork judge answered ${verdict.decision} with choice ${String(verdict.choice)}, which is not an answer to this fork`)
  }
}

/**
 * Stands in for the fork judge where no model is asked, as the route's default (the plugin wires `ModelForkJudge`, `forkverdict.ts`): it asks no
 * model and always takes the first offered option.
 * It is low risk by its own grade, so the decision's tier is 3, set by the judge.
 */
export class StandInForkJudge implements ForkJudge {
  static readonly CITES = 'No plan or ticket applied: the stand-in fork judge reads none.'
  decide(request: ForkRequest): ForkVerdict {
    const first = request.options[0]!
    return { decision_id: randomUUID(), request_id: request.request_id, kind: 'fork', decision: 'approve', choice: first.id, risk: 'low',
      ...TierChoice.of(null, 'low'),
      reason: `Stand-in fork judge: it asks no model and takes the first offered option (story ${request.story}, plan ${request.plan_ref}).`,
      alternative: '', cites: StandInForkJudge.CITES, reads: [], tokens: 0 }
  }
}

/**
 * The summary of a fork's `fork_answer` job log line: the story, the question and every offered option with its id, the chosen one marked, or a note
 * that the fork went to the owner. For example `Fork in story 13.1: Which store? | Options: a: Keep it in memory [chosen]; b: Write it to disk`.
 */
export class ForkSummary {
  static readonly CHOSEN = ' [chosen]'
  static readonly TO_OWNER = ' | Handed to the owner'
  static of(request: ForkRequest, verdict: Pick<Decision, 'decision' | 'choice'>): string {
    const options = request.options.map(option => `${option.id}: ${option.summary}${verdict.decision === 'approve' && option.id === verdict.choice ? ForkSummary.CHOSEN : ''}`)
    return `Fork in story ${request.story}: ${request.question} | Options: ${options.join('; ')}${verdict.decision === 'ask_owner' ? ForkSummary.TO_OWNER : ''}`
  }
}
