/**
 * The job of one run of the factory plugin: from when DSH starts the plugin until it stops it. `FactoryJob` holds the job's `job_id` and is the one
 * caller of `JobRecorder` in the plugin. The plugin's own code calls it at each place the super agent acts: the `/assess` route after a decision
 * (`answered`), the main session's watcher for each message (`messageIn`, `messageOut`), the loop watcher for a run's news (`messageIn`), the loop runner for an agreed batch, each command it runs and each tab
 * it opens (`batchAgreed`, `batchStopped`, `loopCommand`, `sessionStarted`, `loop.ts`), and the plugin's cleanup (`stop`). The calls for a steered session and a
 * technical fork's answer are ready for the stories that will make them.
 * This file imports only Node's own modules and `records.ts`, and uses only TypeScript that Node can strip (no constructor parameter properties),
 * so a test can run it in a process of its own with plain Node straight from source.
 */
import { randomUUID } from 'node:crypto'
import { RecordsRefusal, type JobLogKind, type JobRecorder, type JobStep, type LoopDecision } from './records.ts'

/** What `/assess` tells the job about one decision it wrote. `seconds` is the time the judge took. */
export interface JobAnswer { project: string; requestId: string; decisionId: string; decision: string; tokens?: number; seconds?: number }
/**
 * Says which decision guideline version is in force for `job_start`: the version the session `sessionId` runs under, or, without an id, the current
 * one, written as `v<N>`; `undefined` when there is none. It never rejects.
 */
export interface JobGuideline { versionOf(sessionId?: string): Promise<string | undefined> }
/** Appends a loop decision to `loop-decisions.jsonl` (`LoopDecisionWriter` in `records.ts`); rejects with `RecordsRefusal` when nothing was written. */
export interface JobLoopDecisions { write(line: LoopDecision): Promise<string> }

/**
 * Represents one job and writes its lines to the job log, in the order they are asked for, each through one promise chain.
 * - `job_start` is written once, at the first call of any method (`stop` too), so it is always the job's first line. It goes to the folder DSH was
 *   started in when that is a listed project, and carries the main session's id when `noteMainSession` came first. DSH opens its sessions only after
 *   it starts, so the id cannot be known when the plugin starts. With a `guideline`, it also carries the decision guideline version that session
 *   runs under, or, when no main session was noted, the version that was current when the job was made (DSH's start), not the one at its first line.
 * - `job_start`, `job_stop` and the two message kinds go to that same project (the "home" project); the other kinds go to the project they concern.
 *   Without a home project the home lines are left out: `JobRecorder.start` has already said why, once.
 * - Nothing is written after `stop`. No method ever rejects: a line that is refused is told to `warn`, and each message is told only once.
 */
export class FactoryJob {
  static readonly SUPER_AGENT = 'super agent'
  static readonly STOP_SUMMARY = 'The super agent\'s factory plugin stopped.'
  readonly id: string
  private readonly recorder: JobRecorder
  private readonly folder: string | undefined
  private readonly warn: (message: string) => void
  private readonly guideline: JobGuideline | undefined
  /** The current version, read when the job was made, so a version accepted later does not label a job that started before it. */
  private readonly startVersion: Promise<string | undefined>
  private chain: Promise<void> = Promise.resolve()
  private started = false
  private stopped = false
  private home: string | undefined
  private mainSession: string | undefined
  private readonly warned = new Set<string>()
  private readonly decisions: JobLoopDecisions | undefined
  constructor(
    recorder: JobRecorder, folder: string | undefined, warn: (message: string) => void, newId: () => string = randomUUID, guideline?: JobGuideline,
    decisions?: JobLoopDecisions,
  ) {
    this.recorder = recorder
    this.decisions = decisions
    this.guideline = guideline
    this.startVersion = FactoryJob.read(() => guideline?.versionOf())
    this.folder = folder
    this.warn = warn
    this.id = newId()
  }

  /** Notes the main session's id for `job_start`, when the job has not started yet, and starts it. Only the first id counts. */
  noteMainSession(sessionId: string): Promise<void> {
    this.mainSession ??= sessionId
    return this.enqueue(async () => {})
  }
  /** A permission request answered by the judge: `ref` is the decision's id, `ms` the judge's time. */
  answered(answer: JobAnswer): Promise<void> {
    return this.step({ kind: 'permission_answer', project: answer.project, summary: `Permission request ${answer.requestId}: ${answer.decision}`, ref: answer.decisionId,
      tokens: answer.tokens, ms: answer.seconds === undefined ? undefined : Math.round(answer.seconds * 1000) })
  }
  /** A message into the main session, from `from`. A message without text writes nothing. */
  messageIn(from: string, text: string): Promise<void> {
    return this.message(text, { kind: 'message_in', from, to: FactoryJob.SUPER_AGENT })
  }
  /** A message out of the main session, to `to`. A message without text writes nothing. */
  messageOut(to: string, text: string): Promise<void> {
    return this.message(text, { kind: 'message_out', from: FactoryJob.SUPER_AGENT, to })
  }
  /** A tab or session the super agent started in `project`: `handle` is the Orca handle it got, which is the line's summary (AD-5). */
  sessionStarted(project: string, handle: string): Promise<void> {
    return this.step({ kind: 'session_start', project, summary: handle })
  }
  /**
   * The batch the owner agreed for `project`: the epic slugs in their agreed order, which are the line's summary. `sessionId` is the main session it
   * was agreed in, which the loop watcher wakes with a run's news, also after a restart (`loopwatch.ts`).
   */
  batchAgreed(project: string, epics: readonly string[], sessionId?: string): Promise<void> {
    return this.step({ kind: 'batch_agreed', project, summary: epics.join(', '), dshSessionId: sessionId })
  }
  /** The owner ended the batch of `project`: no further epic of it starts. `summary` says which batch. */
  batchStopped(project: string, summary: string): Promise<void> {
    return this.step({ kind: 'batch_stopped', project, summary })
  }
  /** A command the loop runner ran in `project`, as it was run; `ms` is how long it took. */
  loopCommand(project: string, command: string, ms?: number): Promise<void> {
    return this.step({ kind: 'loop_command', project, summary: command, ms })
  }
  /**
   * The project the job's own lines go to, the listed project DSH was started in, once `job_start` is written; `undefined` when there is none. It
   * starts the job when it has not started yet.
   */
  async homeProject(): Promise<string | undefined> {
    await this.enqueue(async () => {})
    return this.home
  }
  /**
   * The project the job's own lines go to, without starting the job: the one `job_start` went to once it is written, else the one it would go to.
   * The loop watcher reads the job log there when DSH starts, before the main session is known, so `job_start` can still carry that session.
   */
  plannedHome(): string | undefined {
    if (this.started) return this.home
    try { return this.folder === undefined ? undefined : this.recorder.homeOf(this.folder) } catch { return undefined }
  }
  /** A message the super agent sent to steer a running session in `project`. */
  sessionSteered(project: string, summary: string): Promise<void> {
    return this.step({ kind: 'session_steer', project, summary })
  }
  /** A technical fork the super agent answered in `project`; `ref` is the decision's id. */
  forkAnswered(project: string, decisionId: string, summary: string): Promise<void> {
    return this.step({ kind: 'fork_answer', project, summary, ref: decisionId })
  }
  /**
   * A loop blocker the super agent decided (AD-12): the decision's own line in `loop-decisions.jsonl` first, then one `loop_decision` job log line
   * whose `ref` is its id. Unlike the other calls this one rejects, with `RecordsRefusal`, when the decision line was not written: the loop runner then
   * runs nothing for it. The job log line that follows is warned about, like any other, when it fails.
   * Resolves with the line as it was written, which is the masked one: the runner keeps and uses that copy, never the one it handed in.
   */
  loopDecided(line: LoopDecision): Promise<LoopDecision> {
    const decisions = this.decisions
    if (decisions === undefined) return Promise.reject(new RecordsRefusal(503, 'This job has no writer for loop decisions, so none is written'))
    if (this.stopped) return Promise.reject(new RecordsRefusal(409, 'The job has stopped, so no loop decision is written'))
    let failure: unknown
    let written: LoopDecision | undefined
    const done = this.enqueue(async () => {
      try { written = FactoryJob.writtenLine(await decisions.write(line)) } catch (error) { failure = error; return }
      await this.recorded({ kind: 'loop_decision', project: line.project, summary: `${written.blocker}: ${written.choice}`, ref: line.decision_id, jobId: this.id })
    })
    return done.then(() => {
      if (failure !== undefined) throw failure instanceof RecordsRefusal ? failure : new RecordsRefusal(503, 'The loop decision could not be appended')
      if (written === undefined) throw new RecordsRefusal(409, 'The job has stopped, so no loop decision is written')
      return written
    })
  }
  /** The loop decision line read back from `text`, the exact text the writer appended: the masked line. */
  private static writtenLine(text: string): LoopDecision {
    const line: unknown = JSON.parse(text)
    if (line === null || typeof line !== 'object' || Array.isArray(line)) throw new RecordsRefusal(503, 'The loop decision that was written could not be read back')
    return line as LoopDecision
  }
  /** Ends the job with `job_stop`. A second call, and every call after it, writes nothing. */
  stop(): Promise<void> {
    if (this.stopped) return this.chain
    const done = this.homeStep({ kind: 'job_stop', summary: FactoryJob.STOP_SUMMARY })
    this.stopped = true
    return done
  }

  private message(text: string, step: { kind: JobLogKind; from: string; to: string }): Promise<void> {
    const summary = text.trim()
    if (summary === '') return this.chain
    return this.homeStep({ ...step, summary })
  }
  /** A line for the home project, which is known only once `job_start` is written. */
  private homeStep(step: Omit<JobStep, 'project' | 'jobId'>): Promise<void> {
    return this.enqueue(async () => { if (this.home !== undefined) await this.recorded({ ...step, project: this.home, jobId: this.id }) })
  }
  private step(step: Omit<JobStep, 'jobId'>): Promise<void> {
    return this.enqueue(() => this.recorded({ ...step, jobId: this.id }))
  }
  /** Runs `task` after every earlier one, with `job_start` written first. Nothing is run once the job has stopped. */
  private enqueue(task: () => Promise<void>): Promise<void> {
    if (this.stopped) return this.chain
    this.chain = this.chain.then(async () => {
      await this.begin()
      await task()
    }).catch(() => { /* `recorded` and `begin` never reject; this only keeps the chain alive */ })
    return this.chain
  }
  private async begin(): Promise<void> {
    if (this.started) return
    this.started = true
    if (this.folder === undefined) return
    const session = this.mainSession
    const guidelineVersion = session === undefined ? await this.startVersion : await FactoryJob.read(() => this.guideline?.versionOf(session))
    const line = await this.recorder.start(this.folder, message => { this.once(message) }, { jobId: this.id, dshSessionId: this.mainSession, guidelineVersion })
    this.home = line?.project
  }
  /** A version lookup that never rejects: a failed one gives `undefined`, and the line is written without it. */
  private static async read(lookup: () => Promise<string | undefined> | undefined): Promise<string | undefined> {
    try { return await lookup() } catch { return undefined }
  }
  private async recorded(step: JobStep): Promise<void> {
    try { await this.recorder.record(step) } catch (error) {
      // A refusal's message is this package's own words. Any other error's text is left out: it could quote what was to be masked.
      this.once(`No ${step.kind} line was written: ${error instanceof RecordsRefusal ? error.message : 'the line could not be appended'}`)
    }
  }
  private once(message: string): void {
    if (this.warned.has(message)) return
    this.warned.add(message)
    // A log that fails must not stop the work it reports on.
    try { this.warn(message) } catch { /* nothing more can be said */ }
  }
}
