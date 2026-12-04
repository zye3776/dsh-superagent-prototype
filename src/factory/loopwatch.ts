/**
 * The loop watcher: how the super agent learns of a pause in its bmad-loop run while the owner is away (the factory's architecture AD-12, story 8.5).
 * Every `loop.poll_seconds` (the factory's settings, read through `lib/dist/loopReady.js`) it asks the loop runner to look at the run this job has open
 * (`LoopRunner.look`). A healthy run gives nothing, and nothing is sent. When a look finds pauses that the one before it did not (paused, crashed,
 * awaiting a confirmation, finished, …, classified by the factory's `lib/dist/loopWatch.js`), it puts one message naming each of them to the super
 * agent's main session: a `message_in` line from `bmad-loop` in the job log, and the same text steered into the session the batch was agreed in,
 * which wakes it with no client attached (spike 8.2). A finished run it closes itself through the runner's `finish`, which starts the next epic, and
 * the message says what that did.
 * When DSH starts, the watcher first has the runner rebuild the batch and the open run from the job log and `bmad-loop list` (`LoopRunner.restore`),
 * takes the batch's session as the main session, and counts the pauses its messages about the open run named as already told, so a restart
 * repeats nothing and misses nothing. A look with a failed read is not trusted at once: only when reads keep failing does it tell anything, so one
 * slow `bmad-loop` call neither tells "unreadable" nor tells an unchanged pause a second time.
 */
import { randomUUID } from 'node:crypto'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { freezeMessage, MessageId } from '@deepseek-ai/dsh-llm'
import { LoopRefusal, LoopRunner, LoopTools, type LoopHistory, type LoopPause, type LoopTable, type StartedRun } from './loop.ts'
import { LoopBlockerGuide } from './blockers.ts'

/** What the watcher tells the job log (`FactoryJob.messageIn` in `job.ts`). */
export interface LoopNewsJob { messageIn(from: string, text: string): Promise<void> }

/** Puts a message into a session, waking it when it is idle. Rejects when the session cannot be reached. */
export interface SessionDelivery { deliver(sessionId: string, text: string): Promise<void> }

/** The part of DSH's session controller the delivery uses. */
export interface AgentResolver {
  resolveAgent(id: SessionId): Promise<{ agent: { steer(message: unknown): void } } | { error: { code?: string; message?: string } }>
}

/**
 * Steers a message into a DSH session, the way spike 8.2 found to wake an idle session that no client is attached to. The message's source is the
 * factory's own kind, the one the judge's questions carry, so the main session's watcher does not record it a second time as a message from the owner.
 */
export class DshSessionDelivery implements SessionDelivery {
  static readonly SOURCE = { kind: 'dsh-superagent-factory', form: 'relay' } as const
  private readonly sessions: AgentResolver
  constructor(sessions: AgentResolver) { this.sessions = sessions }

  async deliver(sessionId: string, text: string): Promise<void> {
    const result = await this.sessions.resolveAgent(sessionId as SessionId)
    if ('error' in result) throw new Error(`the session could not be found (${result.error.code ?? 'unknown'})`)
    result.agent.steer(freezeMessage({ id: MessageId(`dsh-superagent-factory:loop:${randomUUID()}`), role: 'user' as const,
      content: [{ type: 'text' as const, text }], source: DshSessionDelivery.SOURCE } as never))
  }
}

export interface LoopWatcherOptions {
  runner: LoopRunner
  table: LoopTable
  job: LoopNewsJob
  delivery: SessionDelivery
  history: LoopHistory
  /** The listed project DSH was started in, without starting the job; `undefined` when there is none. */
  home: () => string | undefined
  /** Takes a session as the main one when none is known (`MainSessionWatch.adopt`). */
  adopt: (sessionId: string) => void
  /** The main session the owner wrote in, when the batch's own is not known. */
  mainSession: () => string | undefined
  warn: (message: string) => void
  /** The timer; tests give their own. */
  setTimer?: (run: () => void, ms: number) => unknown
  clearTimer?: (timer: unknown) => void
}

/** Watches the open run of one job; one watcher per plugin run. */
export class LoopWatcher {
  /** The poll interval used when the factory's setting cannot be read at all. */
  static readonly FALLBACK_SECONDS = 60
  /** The longest wait a timer can take; a longer one would fire at once. */
  static readonly MAX_TIMER_MS = 2_147_483_647
  /** How many looks in a row must have a failed read before the watcher tells what they show. */
  static readonly FAILED_LOOKS = 3
  /** What to do about each kind of pause, put under its line in the message. */
  static readonly GUIDE = new LoopBlockerGuide()
  private readonly options: LoopWatcherOptions
  private readonly setTimer: (run: () => void, ms: number) => unknown
  private readonly clearTimer: (timer: unknown) => void
  /** The run the told pauses belong to, and the pause lines the last look found, as the message names them. */
  private run: string | undefined
  private told = new Set<string>()
  /** Looks in a row with a failed read, and whether the last close of the finished run was refused (it is tried again at the next look). */
  private failures = 0
  private closeRefused = false
  private timer: unknown
  private stopped = false
  private readonly warned = new Set<string>()

  constructor(options: LoopWatcherOptions) {
    this.options = options
    this.setTimer = options.setTimer ?? ((run, ms) => setTimeout(run, ms))
    this.clearTimer = options.clearTimer ?? (timer => { clearTimeout(timer as ReturnType<typeof setTimeout>) })
  }

  /** The line a message gives one pause: its kind, its story when it has one, and loop-operator's line for it. */
  static lineOf(pause: LoopPause): string {
    return `- ${pause.kind}${pause.story === undefined ? '' : ` (story ${pause.story})`}: ${pause.text}`
  }
  /** The first line of a message about `run`. */
  static headerOf(run: StartedRun): string {
    return `bmad-loop run ${run.run ?? '(id not known)'} of ${run.epic} changed:`
  }

  /** Rebuilds what a restart lost, then looks at the run every `loop.poll_seconds`. Returns the stop, which clears the timer. */
  start(): () => void {
    void this.restore().finally(() => { this.schedule() })
    return () => this.stop()
  }

  stop(): void {
    this.stopped = true
    if (this.timer !== undefined) this.clearTimer(this.timer)
    this.timer = undefined
  }

  /** Takes up the batch and the run a restart left, as `LoopRunner.restore` finds them. It never rejects. */
  async restore(): Promise<void> {
    const project = this.options.home()
    if (project === undefined) return
    try {
      const restored = await this.options.runner.restore(project, this.options.history)
      if (restored.problem !== undefined) this.once(restored.problem)
      if (this.stopped) return
      if (restored.sessionId !== undefined && restored.batch !== undefined) this.options.adopt(restored.sessionId)
      const live = restored.live
      if (live === undefined) return
      // Every pause a message about this run named was told before the restart; each message names only the pauses new at its look.
      const header = LoopWatcher.headerOf(live)
      this.run = live.run ?? live.handle
      this.told = new Set(restored.news.filter(text => text.startsWith(`${header}\n`)).flatMap(text => text.split('\n').filter(line => line.startsWith('- '))))
    } catch (error) {
      this.once(`The loop watcher could not take up the batch after the restart: ${error instanceof LoopRefusal ? error.message : 'the job log could not be read'}`)
    }
  }

  /**
   * One look at the open run. New pauses since the last look make one message: a `message_in` line and the same text in the main session. A finished
   * run is closed through `finish`, and the message carries what that did; a refused close is tried again at each later look, and told when it
   * works. Then the helper at work, if any: once it is done its tab is closed and that is told as a message of its own. It never rejects.
   */
  async tick(): Promise<void> {
    await this.lookAtRun()
    await this.lookAtHelper()
  }

  /** Tells what `LoopRunner.helperLook` found: a helper that ended and whose tab was closed, or whose tab would not close. */
  private async lookAtHelper(): Promise<void> {
    if (this.stopped) return
    let news
    try { news = await this.options.runner.helperLook() } catch (error) {
      this.once(`The loop watcher could not look at the helper: ${error instanceof LoopRefusal ? error.message : 'the look failed'}`)
      return
    }
    if (news !== undefined && !this.stopped) await this.tell(news.text)
  }

  private async lookAtRun(): Promise<void> {
    let look
    try { look = await this.options.runner.look() } catch (error) {
      this.once(`The loop watcher could not look at the run: ${error instanceof LoopRefusal ? error.message : 'the look failed'}`)
      return
    }
    if (look === undefined || this.stopped) return
    const key = look.run.run ?? look.run.handle
    if (key !== this.run) {
      this.run = key
      this.told = new Set()
      this.failures = 0
      this.closeRefused = false
    }
    const lines = look.pauses.map(pause => LoopWatcher.lineOf(pause))
    // What to do about each pause, under its line: the guide's words for its kind (story 8.7).
    const guide = new Map(look.pauses.map(pause => [LoopWatcher.lineOf(pause), LoopWatcher.GUIDE.forPause(pause)] as const))
    const fresh = lines.filter(line => !this.told.has(line))
    if (look.complete) {
      this.failures = 0
      this.told = new Set(lines)
    } else {
      // A failed read may hide a pause or invent one: keep what was told, and say nothing until the reads keep failing.
      this.failures += 1
      if (this.failures < LoopWatcher.FAILED_LOOKS) return
      this.told = new Set([...this.told, ...lines])
    }
    const finished = lines.find(line => line.startsWith('- finished'))
    const close = finished !== undefined && (fresh.includes(finished) || this.closeRefused)
    if (fresh.length === 0 && !close) return
    // One incident can show as two pauses (a paused run and its escalated task): the same instruction is written out once.
    const given = new Set<string>()
    const message = [LoopWatcher.headerOf(look.run), ...fresh.flatMap(line => {
      const what = guide.get(line)
      if (what === undefined) return [line]
      const again = given.has(what)
      given.add(what)
      return [line, again ? '  What to do: as above, the same pause.' : `  What to do: ${what}`]
    })]
    // The order to act in, only when a pause there is one the super agent acts on itself.
    if ([...given].some(what => LoopBlockerGuide.acts(what))) message.push(LoopBlockerGuide.ORDER)

    if (close) {
      try {
        message.push(`The factory closed it: ${LoopTools.finished(await this.options.runner.finish())}`)
        this.closeRefused = false
      } catch (error) {
        const again = this.closeRefused
        this.closeRefused = true
        if (again && fresh.length === 0) return
        message.push(`The factory could not close it, and tries again at the next look. Refused: ${error instanceof LoopRefusal ? error.message : 'the loop runner failed on this request'}`)
      }
    }
    await this.tell(message.join('\n'))
  }

  /** Writes the `message_in` line and steers the text into the main session; a failed delivery is warned about once and the line stays. */
  private async tell(news: string): Promise<void> {
    // Every message is news the owner hears of unasked when they are in the session (story 8.12).
    const text = LoopTools.news(news)
    await this.options.job.messageIn(LoopRunner.NEWS_FROM, text)
    const session = this.options.runner.session ?? this.options.mainSession()
    if (session === undefined) {
      this.once('The loop watcher knows no main session to tell of the run\'s change; it is in the job log only')
      return
    }
    try { await this.options.delivery.deliver(session, text) } catch (error) {
      this.once(`The loop watcher could not reach the main session ${session}: ${error instanceof Error ? error.message : 'the delivery failed'}; the change is in the job log only`)
    }
  }

  /** Waits `loop.poll_seconds`, looks, and waits again, until stopped. Looks never overlap. */
  private schedule(): void {
    if (this.stopped) return
    void this.seconds().then(seconds => {
      if (this.stopped) return
      this.timer = this.setTimer(() => { void this.tick().finally(() => { this.schedule() }) }, Math.min(seconds * 1000, LoopWatcher.MAX_TIMER_MS))
    })
  }
  private async seconds(): Promise<number> {
    try {
      const { LoopPollSetting } = await this.options.table.poll()
      const read = new LoopPollSetting().read()
      if (read.problem !== undefined) this.once(read.problem)
      return read.seconds
    } catch {
      // Without the factory's files no run can start, so there is nothing to say until one is open.
      if (this.options.runner.running.length > 0) {
        this.once(`The loop.poll_seconds setting could not be read, so the loop is looked at every ${LoopWatcher.FALLBACK_SECONDS} seconds`)
      }
      return LoopWatcher.FALLBACK_SECONDS
    }
  }
  private once(message: string): void {
    if (this.warned.has(message)) return
    this.warned.add(message)
    try { this.options.warn(message) } catch { /* nothing more can be said */ }
  }
}
