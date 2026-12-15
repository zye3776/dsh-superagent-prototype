/**
 * Counts the tokens a judge used for one answer, from the events its DSH Session recorded while it answered.
 * It counts the way DSH's own token meter does (`usageOf` and `tokenUsageProjectionDefinition.apply` in DSH's `token-meter` package), over a slice of the
 * Session's events and not the whole Session: a judge Session lives across many requests, and a decision needs the cost of its own request only.
 *
 * Every model step sends the whole thread again, so in a long-lived judge thread each step's prompt holds every earlier request too. `carriedBy` gives the
 * size of what the thread already held before a question; `of(events, carried)` takes that much off each step's prompt, so it counts only the tokens the
 * question itself added. A fork's budget is held to that count, so a fork costs the same in an old thread as in a new one.
 */
import { lastAssistantStreamChunk, type AssistantStreamRecord, type TokenUsage } from '@deepseek-ai/dsh-llm'

/** One Session event as the tally reads it: its type and its data. Every `SessionEvent` of DSH fits. */
export interface TalliedEvent { readonly type: string; readonly data?: unknown }
/** The data of the events the tally reads: `assistant/message`, `assistant/attempt` and `llm/retry-started`. */
interface StepData { turn?: unknown; step?: unknown; usage?: TokenUsage; stream?: readonly AssistantStreamRecord[] }
/** The meter's four token buckets of one usage sample. */
type Buckets = readonly [input: number, output: number, cacheRead: number, cacheWrite: number]

/**
 * The token count of a list of Session events.
 * Only `assistant/message` and `assistant/attempt` events give a usage sample: a message gives its `usage`, else the last `usage` chunk of its stream; an attempt
 * gives the last `usage` chunk of its stream. An event without a sample adds nothing. A sample for the same turn and step as the sample before it replaces that
 * one, because DSH records a step again when it settles; after an `llm/retry-started` event for that turn and step it adds, because the retry was a new model call.
 * One sample counts its input, output, cache-read and cache-write tokens; `totalTokens` is not used, because adapters leave it out when they cannot give it.
 */
export class TokenTally {
  /** DSH's retry event. Matched by its text: the package that declares its type is not a dependency of this one. */
  static readonly RETRY_STARTED = 'llm/retry-started'
  private sum = 0
  /** The last counted sample, while a later sample of the same turn and step would replace it. */
  private last: { turn: unknown; step: unknown; buckets: Buckets } | undefined
  /** The last usage sample seen, kept for `carriedBy`. */
  private latest: Buckets | undefined

  /** @param carried - the prompt tokens each step re-sends from before the counted events (`carriedBy`); they are not counted again. */
  private constructor(private readonly carried: number = 0) {}

  /**
   * The tokens of `events`, a whole number of 0 or more.
   * @param carried - what the thread held before these events (`carriedBy`): each step's prompt counts only what it holds beyond that. 0 counts every token.
   */
  static of(events: readonly TalliedEvent[], carried = 0): number {
    const tally = new TokenTally(TokenTally.whole(carried))
    for (const event of events) tally.add(event)
    return tally.total
  }

  /**
   * The tokens the thread holds after `events`: the prompt of its last usage sample plus that step's output, which the next step sends again. 0 when no event
   * has a sample (a new thread).
   */
  static carriedBy(events: readonly TalliedEvent[]): number {
    const tally = new TokenTally()
    for (const event of events) tally.add(event)
    return tally.latest === undefined ? 0 : TokenTally.whole(tally.latest[0] + tally.latest[1] + tally.latest[2] + tally.latest[3])
  }

  /** The tokens counted so far. */
  get total(): number { return this.sum }

  /** Counts one event, in the order the Session recorded it. */
  add(event: TalliedEvent): void {
    const data = (typeof event.data === 'object' && event.data !== null ? event.data : {}) as StepData
    if (event.type === TokenTally.RETRY_STARTED) {
      if (this.last !== undefined && this.last.turn === data.turn && this.last.step === data.step) this.last = undefined
      return
    }
    if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return
    const usage = TokenTally.usageOf(event.type, data)
    if (usage === undefined) return
    const buckets = TokenTally.bucketsOf(usage)
    const previous = this.last !== undefined && this.last.turn === data.turn && this.last.step === data.step ? this.last.buckets : undefined
    this.sum += this.sumOf(buckets) - (previous === undefined ? 0 : this.sumOf(previous))
    this.last = { turn: data.turn, step: data.step, buckets }
    this.latest = buckets
  }

  /** The usage sample of one assistant event, if it has one. */
  private static usageOf(type: 'assistant/message' | 'assistant/attempt', data: StepData): TokenUsage | undefined {
    if (type === 'assistant/message' && data.usage !== undefined && data.usage !== null) return data.usage
    return Array.isArray(data.stream) ? lastAssistantStreamChunk(data.stream, 'usage')?.usage : undefined
  }

  private static bucketsOf(usage: TokenUsage): Buckets {
    return [TokenTally.whole(usage.inputTokens), TokenTally.whole(usage.outputTokens), TokenTally.whole(usage.cacheReadTokens), TokenTally.whole(usage.cacheWriteTokens)]
  }

  /** One sample's count: its prompt (input, cache-read and cache-write) beyond what was carried, then its output. */
  private sumOf(buckets: Buckets): number { return Math.max(0, buckets[0] + buckets[2] + buckets[3] - this.carried) + buckets[1] }

  /** A bucket as a whole number of 0 or more; a missing or broken value counts as 0, so the total stays one. */
  private static whole(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
  }
}
