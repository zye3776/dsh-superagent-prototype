/**
 * The loop runner: how the super agent runs bmad-loop for a batch of epics the owner agreed (the factory's architecture AD-12).
 * The super agent's model never writes a command. In its main session it has four tools, `agree_batch`, `start_loop`, `finish_loop` and
 * `stop_batch`, and names only epics with them. The runner fills rows of the factory's fixed command table (`lib/dist/loopCommands.js`, loaded beside
 * the job log's built file) with those names, runs them from this plugin's own code, never through a shell of its own, and writes each step to the
 * job log through the job's one recorder (`FactoryJob`): the batch (`batch_agreed`, `batch_stopped`), each command it ran (`loop_command`) and each
 * Orca tab it opened (`session_start`, with the tab's handle).
 * - A batch holds only epics that have stories (`tickets.py status <epic>` in the project); an epic without any needs planning first.
 * - A run starts only for an epic on the newest batch the owner agreed in this job, in the job's home project: the listed project DSH was started in.
 *   The model never names a project or a path.
 * - A run starts only in a ready project (the factory's `lib/dist/loopReady.js` reads its files; Orca must know it; `bmad-loop validate` must pass)
 *   and only while no other run is live there (`bmad-loop list`). The runner changes no setting: a refusal names what the owner sets up.
 * - Before the run, the dry-run plan is read and shown in the session. The run opens in a new Orca tab of the project, and a second tab,
 *   `bmad-loop attach <run>`, shows its build sessions; the owner sees both and can type into them. The runner closes only tabs it opened, by handle.
 * - When the run has finished (`bmad-loop status`, classified by the factory's `lib/dist/loopWatch.js`), `finish` runs `bmad-loop cleanup`, closes
 *   the run's tabs and starts the next epic of the batch. The loop watcher (`loopwatch.ts`) looks at the open run (`look`) every `loop.poll_seconds`,
 *   tells the main session each change and calls `finish` for a finished run; the super agent calls it for a run that stopped or crashed.
 * - After a restart, `restore` rebuilds the batch, its main session, the open run and its tabs from the job log and `bmad-loop list`.
 * - The owner's "stop" ends the batch: one `batch_stopped` line, and no further epic starts. A run that is live goes on; it is not stopped here.
 * - A helper (story 8.6) does hands-on work the super agent's own model cannot: `startHelper` writes the task to
 *   `<epic folder>/operator-<run>/helper-<n>.md` and opens the table's `helper` row, Claude Code with permission prompts on, in an Orca tab of
 *   its own. Being in Orca it is a worker for the gate, so its permission requests go to the judge. Nothing is typed into it after it starts.
 *   One helper at a time; the watcher's `helperLook` closes its tab by handle once `helper-<n>-result.md` appears, or after `HELPER_MS`.
 * - A mechanical blocker (story 8.7) is cleared by the super agent alone, in three steps, each a tool: `readRun` reads the open run (its status
 *   with the whole paused reason and the run's `ATTENTION` text, or `diagnose`, `confirm --list`, `decisions --list`); `decide` records the decision
 *   (one line in `loop-decisions.jsonl`, then a `loop_decision` job log line pointing at it); `clear` runs one clearing row of the table under that
 *   decision's id, and only under one, then reads `status --json` until the run moves again or `MOVE_TRIES` reads have passed.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { RecordsRefusal, type JobLogLine, type LoopDecision } from './records.ts'
import { isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ExecFileRunner, type OrcaRun, type OrcaRunner } from './talk.ts'

/** A request the runner refuses: nothing was run, or the step that failed is named. The text is the runner's own words, safe to show the model. */
export class LoopRefusal extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LoopRefusal'
  }
}

/** A row of the table filled with its values, as `lib/loopCommands` gives it. */
export interface FilledLoopCommand { name: string; argv: readonly string[]; tab: boolean; values: Readonly<Record<string, string>> }

/** What this package uses of the factory's command table (`LoopCommands` in `lib/loopCommands.script.ts`). */
export interface LoopCommandTable {
  fill(name: unknown, values?: Readonly<Record<string, unknown>>): FilledLoopCommand
  tabOpen(root: string, title: string, argv: readonly string[]): string[]
}
interface LoopCommandsModule {
  LoopCommands: (new () => LoopCommandTable) & { titleOf(command: FilledLoopCommand): string; shellText(argv: readonly string[]): string }
}
/** What this package uses of the factory's readiness check (`LoopReadiness` in `lib/loopReady.script.ts`). */
interface LoopReadyModule { LoopReadiness: new (root: string) => { problems(): string[] } }
/** How often the loop watcher looks at a run (`LoopPollSetting` in `lib/loopReady.script.ts`, the `loop.poll_seconds` setting). */
interface LoopPollModule { LoopPollSetting: new () => { read(): { seconds: number; problem?: string } } }
/** The snapshot of a run the factory's pause classification reads (`LoopSnapshot` in `lib/loopWatch.script.ts`). */
interface LoopSnapshot {
  status: Record<string, unknown> | null
  awaitingOperator: number
  pendingDecisions: number
  attentionStamp: string
  markers: { resolution: boolean; ownerNeeded: boolean }
}
/** One thing in a run an operator must act on, as the factory's pause classification gives it. */
export interface LoopPause { kind: string; story?: string; text: string }
/** What this package uses of the factory's pause classification (`LoopWatch` in `lib/loopWatch.script.ts`). */
interface LoopWatchModule { LoopWatch: new () => { pauses(snapshot: LoopSnapshot): LoopPause[] } }

/** The factory's built files the runner uses, each loaded once. Without a loadable file every request that needs it is refused. */
export class LoopTable {
  /** The built table's name, beside the job log's built file (`lib/dist/jobLog.js`). */
  static readonly FILE = 'loopCommands.js'
  /** The built readiness check, beside the table. */
  static readonly READY_FILE = 'loopReady.js'
  /** The built pause classification, beside the table. */
  static readonly WATCH_FILE = 'loopWatch.js'
  readonly modulePath: string | undefined
  private readonly loaded = new Map<string, Promise<unknown>>()
  constructor(modulePath: string | undefined) { this.modulePath = modulePath }

  /** The table beside `recordsModule`, the configured job log file; none when that is not configured. */
  static beside(recordsModule: string | undefined): LoopTable {
    if (recordsModule === undefined || !isAbsolute(recordsModule)) return new LoopTable(undefined)
    return new LoopTable(recordsModule.replace(/[^/]+$/, LoopTable.FILE))
  }

  /** The table, and the two helpers of its class. Rejects with `LoopRefusal` when the file is missing or does not export `LoopCommands`. */
  module(): Promise<LoopCommandsModule> {
    return this.load(LoopTable.FILE, 'command table', (module: Partial<LoopCommandsModule>) => {
      const Class = module.LoopCommands
      return typeof Class === 'function' && typeof Class.titleOf === 'function' && typeof Class.shellText === 'function'
    })
  }
  /** The readiness check of a project's files. */
  readiness(): Promise<LoopReadyModule> {
    return this.load(LoopTable.READY_FILE, 'readiness check', (module: Partial<LoopReadyModule>) => typeof module.LoopReadiness === 'function')
  }
  /** The classification of a run's state into kinds of pause. */
  watch(): Promise<LoopWatchModule> {
    return this.load(LoopTable.WATCH_FILE, 'pause classification', (module: Partial<LoopWatchModule>) => typeof module.LoopWatch === 'function')
  }
  /** The `loop.poll_seconds` setting's reader, in the readiness check's file. */
  poll(): Promise<LoopPollModule> {
    return this.load(LoopTable.READY_FILE, 'poll setting', (module: Partial<LoopPollModule>) => typeof module.LoopPollSetting === 'function')
  }

  private async load<T>(file: string, what: string, fits: (module: Partial<T>) => boolean): Promise<T> {
    if (this.modulePath === undefined) throw new LoopRefusal(`The factory's ${what} is not configured (recordsModule is not set), so no loop command runs`)
    const path = this.modulePath.replace(/[^/]+$/, file)
    // One import per file; each caller checks the export it needs, since two of them share the readiness file.
    let loading = this.loaded.get(file)
    if (loading === undefined) {
      loading = import(pathToFileURL(path).href)
      this.loaded.set(file, loading)
    }
    let module: Partial<T>
    try { module = await loading as Partial<T> } catch {
      this.loaded.delete(file)
      throw new LoopRefusal(`The factory's ${what} could not be loaded, so no loop command runs`)
    }
    if (!fits(module)) throw new LoopRefusal(`The factory's ${what} could not be loaded, so no loop command runs`)
    return module as T
  }
}

/** What the runner tells the job log (`FactoryJob` in `job.ts`). */
export interface LoopJob {
  homeProject(): Promise<string | undefined>
  batchAgreed(project: string, epics: readonly string[], sessionId?: string): Promise<void>
  batchStopped(project: string, summary: string): Promise<void>
  loopCommand(project: string, command: string, ms?: number): Promise<void>
  sessionStarted(project: string, handle: string): Promise<void>
  /** Writes the decision's line, then its `loop_decision` job log line; rejects when the decision line was not written. */
  loopDecided(line: LoopDecision): Promise<void>
}

/**
 * A run the runner started: the epic, the command as it was run and the Orca tab it runs in; the bmad-loop run id and the attach tab once the
 * runner learned the id; and the dry-run plan it showed before the start.
 */
export interface StartedRun {
  epic: string
  command: string
  handle: string
  project: string
  run?: string
  attach?: string
  plan?: string
  /** The tabs a clearing row (`resume`, `resolve`) opened for this run; `finish` closes them with the run's own. */
  tabs?: string[]
}

/** What `finish` did: the run it closed and the tabs, whether the clean-up ran, and the next epic's run or why it did not start. */
export interface FinishedRun {
  epic: string
  run: string
  closed: string[]
  /** A tab that would not close, or the clean-up's failure, in the runner's words. */
  problems: string[]
  next?: StartedRun
  nextRefused?: string
  /** True when no epic of the batch is left to start; the batch then ends. */
  batchDone: boolean
  /** True when the owner had stopped the batch, so no next epic was looked for. */
  batchStopped: boolean
  /**
   * Set when the run ended without finishing: bmad-loop reports it `stopped` or `crashed`, or it never showed in `bmad-loop list` (bmad-loop
   * ended at once). Its tabs are closed all the same, and no next epic starts.
   */
  ended?: 'stopped' | 'crashed' | 'never-listed'
}

export interface LoopRunnerOptions {
  job: LoopJob
  table: LoopTable
  /** The `orca` program (`OrcaLauncher.find`), or `undefined` when none was found. */
  orca: string | undefined
  runner?: OrcaRunner
  now?: () => number
  /** Waits `ms`; tests give one that does not. */
  sleep?: (ms: number) => Promise<void>
  /** A new id for a loop decision; tests give a fixed one. */
  newId?: () => string
}

/** What the super agent gives `decide` about one blocker: what paused the run, what the decision rests on, the ways weighed, the way taken and why. */
export interface BlockerDecision { story?: string | null; blocker: string; background: string; options: string[]; choice: string; reason: string }

/** One read of the open run for the move check: its `status --json`, and its status in `bmad-loop list`; each left out when it could not be read. */
export interface RunRead { status?: Record<string, unknown>; listed?: string }

/** What `clear` did: the command it ran (and the tab it opened, for a tab row), whether it failed, and whether the run moved again afterwards. */
export interface ClearedBlocker {
  command: string
  handle?: string
  /** The command's own failure, in its first line; the move check is then not made. */
  failed?: string
  /** Whether `status --json` showed the run moving again within the move check. */
  moved: boolean
  /** The newest status the move check read, in one line. */
  status: string
}

/** One entry of `bmad-loop list --json`. */
interface ListedRun { run_id: string; status: string }

/** What names a helper: the epic and run whose operator folder holds its task, and its number there. */
export interface HelperName { epic: string; run: string; number: number }

/** The helper session this job has open: its number, the run and epic whose operator folder holds its files, its task, and its tab. */
export interface OpenHelper {
  number: number
  epic: string
  run: string
  project: string
  /** The task file and the result file the helper writes beside it. */
  taskFile: string
  resultFile: string
  handle: string
  startedAt: number
  /** Set once the watcher has told that its tab would not close, so it is not told again at every look. */
  closeRefused?: boolean
}

/** What the watcher learnt of the helper: it ended, with its result or none by the deadline, and its tab is closed; or its tab would not close. */
export interface HelperNews { number: number; text: string }

/** What the watcher saw of the run this job has open: the run, and the pauses the factory's classification found (none for a healthy run). */
/** One look at the open run: its pauses, and whether every read of it worked (a look with a failed read may miss or invent a pause). */
export interface RunLook { run: StartedRun; pauses: LoopPause[]; complete: boolean }

/** Reads a project's job log back (`RecordsReader` through the plugin's records), for `restore`. */
export interface LoopHistory { actions(project: string): Promise<readonly JobLogLine[]> }

/**
 * What `restore` rebuilt from the job log and `bmad-loop list`: the batch, the session it was agreed in, the run still open and the loop watcher's
 * messages written since the batch was agreed (`news`, oldest first), or `problem` when part of it could not be read.
 */
export interface RestoredBatch { batch?: readonly string[]; sessionId?: string; live?: StartedRun; news: string[]; problem?: string }

/**
 * Runs bmad-loop for the batch the owner agreed. One runner serves one job: it keeps the newest batch of that job, the run it started and the
 * handles of the tabs it opened, in memory.
 */
export class LoopRunner {
  static readonly MAX_EPICS = 20
  static readonly ORCA_MS = 60_000
  /** The time limit of a one-shot command: `validate` and the dry run read the whole ticket tree. */
  static readonly COMMAND_MS = 180_000
  /** How often, and how far apart, `bmad-loop list` is read for the id of a run just started. */
  static readonly RUN_ID_TRIES = 10
  static readonly RUN_ID_WAIT_MS = 3_000
  /** How much of the dry-run plan is shown in the session. */
  static readonly PLAN_CHARS = 4_000
  /**
   * The `bmad-loop list` statuses of a run whose engine is no longer running (bmad-loop's `runs._classify`): finished, stopped, crashed, and
   * interrupted (its engine died). `running`, `paused` and `unknown` count as live.
   */
  static readonly OVER = ['finished', 'stopped', 'crashed', 'interrupted']
  /** Who the loop watcher's messages into the main session are from, on their `message_in` lines (`loopwatch.ts`). */
  static readonly NEWS_FROM = 'bmad-loop'
  /** How long a helper may work before its tab is closed without a result. */
  /** What Orca answers when asked to close a tab that is gone already (closed by hand). */
  static readonly STALE = 'terminal_handle_stale'
  static readonly HELPER_MS = 60 * 60_000
  /** The longest task the super agent may give a helper, and how much of a helper's result is told. */
  static readonly TASK_CHARS = 20_000
  static readonly RESULT_CHARS = 2_000
  /** The rows `clear_blocker` may run, and the rows `read_run` may read: all for the open run (architecture AD-12, "Clearing a blocker"). */
  static readonly CLEARING = ['resume', 'resume-accept-baseline', 'resolve-reverify', 'confirm']
  static readonly READS = ['status', 'diagnose', 'confirm-list', 'decisions-list']
  /** How much of a read, and of the end of the run's `ATTENTION` file, is told. */
  static readonly READ_CHARS = 8_000
  static readonly ATTENTION_CHARS = 4_000
  /** The longest field of a decision, and the most options. */
  static readonly DECISION_CHARS = 4_000
  static readonly MAX_OPTIONS = 10
  /** How often, and how far apart, `status --json` is read after a clearing command to see the run move again. */
  static readonly MOVE_TRIES = 12
  static readonly MOVE_WAIT_MS = 5_000
  private readonly job: LoopJob
  private readonly table: LoopTable
  private readonly orca: string | undefined
  private readonly runner: OrcaRunner
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly newId: () => string
  /** The loop decisions recorded in this job: decision id → the run it was taken for. `clear` acts only under one of them. */
  private readonly decided = new Map<string, string>()
  private batch: readonly string[] | undefined
  /** The main session the batch was agreed in, which the loop watcher wakes with the run's news. */
  private batchSession: string | undefined
  /** The run this job started and has not finished. */
  private live: StartedRun | undefined
  /** The epics of the current batch whose run this job finished. */
  private readonly finished = new Set<string>()
  /** The run ids `bmad-loop list` showed before the live run started, so its id can still be learned later. */
  private knownBefore: ReadonlySet<string> = new Set()
  /** The tabs this runner opened and has not closed: handle → the run or helper they belong to. */
  private readonly opened = new Map<string, { project: string }>()
  /** The helper at work, until its tab is closed: one at a time. */
  private helper: OpenHelper | undefined
  /** One request at a time, so two calls cannot both pass a check before either is recorded. */
  private chain: Promise<unknown> = Promise.resolve()

  constructor(options: LoopRunnerOptions) {
    this.job = options.job
    this.table = options.table
    this.orca = options.orca
    this.runner = options.runner ?? new ExecFileRunner()
    this.now = options.now ?? Date.now
    this.sleep = options.sleep ?? (ms => new Promise(done => setTimeout(done, ms)))
    this.newId = options.newId ?? randomUUID
  }

  /** The newest agreed batch, in its order; `undefined` before the owner agreed one or after they stopped it. */
  get agreed(): readonly string[] | undefined { return this.batch }
  /** The run started and not finished, as a list of none or one. */
  get running(): StartedRun[] { return this.live === undefined ? [] : [this.live] }
  /** The main session the newest batch was agreed in, when known. */
  get session(): string | undefined { return this.batchSession }

  /**
   * Records `epics` as the batch the owner agreed, in their order, replacing any earlier batch. Each must be a plain epic name, once, and have
   * stories in the project; an epic without any is named as needing planning first, and nothing is recorded. `sessionId` is the main session the owner
   * agreed it in; the line carries it so the loop watcher can wake that session, after a restart too.
   */
  agree(epics: unknown, sessionId?: string): Promise<readonly string[]> {
    return this.serial(async () => {
      if (!Array.isArray(epics) || epics.length === 0 || epics.length > LoopRunner.MAX_EPICS) {
        throw new LoopRefusal(`A batch is a list of 1 to ${LoopRunner.MAX_EPICS} epic names`)
      }
      const { LoopCommands } = await this.table.module()
      const table = new LoopCommands()
      // Each name is checked by the table's own rule for an epic, the one a run is filled with.
      for (const epic of epics) LoopRunner.refused(() => table.fill('run', { epic }))
      if (new Set(epics).size !== epics.length) throw new LoopRefusal('An epic is named twice in the batch')
      const project = await this.project()
      const unplanned: string[] = []
      for (const epic of epics as string[]) {
        const answer = await this.oneShot(project, LoopCommands, LoopRunner.refused(() => table.fill('stories', { epic })))
        if (LoopRunner.ticketCount(answer) === 0) unplanned.push(epic)
      }
      if (unplanned.length > 0) {
        throw new LoopRefusal(`${unplanned.join(', ')} ${unplanned.length === 1 ? 'has' : 'have'} no stories yet, so ${unplanned.length === 1 ? 'it needs' : 'they need'} planning first and cannot be in a batch; nothing was agreed`)
      }
      const batch = Object.freeze([...epics as string[]])
      await this.job.batchAgreed(project, batch, sessionId)
      this.batch = batch
      this.batchSession = sessionId
      this.finished.clear()
      return batch
    })
  }

  /**
   * Starts `bmad-loop run --epic <epic>` for an epic on the agreed batch, in a new Orca tab of the job's project, once the project is ready and no
   * run is live there. First the dry-run plan, which the answer carries; then the run's tab; then, once `bmad-loop list` shows the new run, its
   * attach tab. The command is recorded whether or not Orca opened the tab.
   */
  start(epic: unknown): Promise<StartedRun> {
    return this.serial(() => this.begin(epic))
  }

  /**
   * Closes the run this job started once bmad-loop reports it finished: `bmad-loop cleanup`, then each of its tabs by handle, then the next epic of
   * the batch is started the way `start` starts one; after the last epic the batch ends. A run that ended without finishing (stopped, crashed, or
   * never listed) is closed the same way but starts no next epic. A run that is still going is left as it is.
   */
  finish(): Promise<FinishedRun> {
    return this.serial(async () => {
      const live = this.live
      if (live === undefined) throw new LoopRefusal('No run of this job is open, so there is nothing to finish')
      const { LoopCommands } = await this.table.module()
      const table = new LoopCommands()
      // A run whose id did not show within the start's wait may have shown since; one that still does not show never started its engine.
      live.run ??= (await this.listed(live.project, LoopCommands, table)).find(each => !this.knownBefore.has(each.run_id))?.run_id
      let ended: FinishedRun['ended']
      if (live.run === undefined) ended = 'never-listed'
      else {
        const answer = await this.oneShot(live.project, LoopCommands, LoopRunner.refused(() => table.fill('status', { run: live.run })))
        const status = answer.ok ? LoopRunner.json(answer.stdout) : undefined
        const { LoopWatch } = await this.table.watch()
        const snapshot: LoopSnapshot = { status: status ?? null, awaitingOperator: 0, pendingDecisions: 0, attentionStamp: '', markers: { resolution: false, ownerNeeded: false } }
        const kinds = new Set(new LoopWatch().pauses(snapshot).map(pause => pause.kind))
        if (!kinds.has('finished')) {
          if (kinds.has('stopped')) ended = 'stopped'
          else if (kinds.has('crashed')) ended = 'crashed'
          else {
            const said = typeof status?.status === 'string' ? `its status is ${status.status}` : 'its status could not be read'
            throw new LoopRefusal(`The run ${live.run} of ${live.epic} has not finished (${said}), so nothing was closed`)
          }
        }
      }
      const problems: string[] = []
      if (ended !== 'never-listed') {
        const cleanup = await this.oneShot(live.project, LoopCommands, LoopRunner.refused(() => table.fill('cleanup')))
        if (!cleanup.ok) problems.push(`bmad-loop cleanup failed: ${LoopRunner.firstLine(cleanup.error)}`)
      }
      const closed: string[] = []
      for (const handle of [live.handle, live.attach, ...(live.tabs ?? [])].filter((each): each is string => each !== undefined)) {
        try {
          await this.closeTab(handle)
          closed.push(handle)
        } catch (error) {
          problems.push(error instanceof LoopRefusal ? error.message : `Orca tab ${handle} could not be closed`)
        }
      }
      this.live = undefined
      const done: FinishedRun = { epic: live.epic, run: live.run ?? '(none)', closed, problems, batchDone: false, batchStopped: this.batch === undefined }
      if (ended !== undefined) return { ...done, ended }
      this.finished.add(live.epic)
      if (this.batch === undefined) return done
      const next = this.batch.find(epic => !this.finished.has(epic))
      if (next === undefined) {
        this.batch = undefined
        return { ...done, batchDone: true }
      }
      try {
        return { ...done, next: await this.begin(next) }
      } catch (error) {
        return { ...done, nextRefused: error instanceof LoopRefusal ? error.message : 'the loop runner failed on the next epic' }
      }
    })
  }

  /** Ends the agreed batch at the owner's word: one `batch_stopped` line, and no further epic starts. A live run is left running. */
  stop(): Promise<{ stopped: readonly string[]; live?: StartedRun }> {
    return this.serial(async () => {
      const batch = this.batch
      if (batch === undefined) throw new LoopRefusal('No batch is agreed in this job, so there is none to stop')
      const project = await this.project()
      await this.job.batchStopped(project, `The owner stopped the batch ${batch.join(', ')}`)
      this.batch = undefined
      return this.live === undefined ? { stopped: batch } : { stopped: batch, live: this.live }
    })
  }

  /** Closes the tab `handle`, which this runner opened, with the table's `close` row. Refuses any other handle. */
  close(handle: unknown): Promise<void> {
    return this.serial(() => this.closeTab(handle))
  }

  /**
   * Looks at the run this job has open, for the loop watcher, the way loop-operator's watcher does: `bmad-loop status`, the stories waiting for
   * `confirm`, the sweep decisions waiting for an answer, the run's `ATTENTION` file and the paused story's resolve markers, classified by the
   * factory's `lib/dist/loopWatch.js`. These reads change nothing and are not job log lines: a look every minute would bury the record, and a change
   * the watcher finds is its own line. A run whose engine died reads `in-progress` in its status and `interrupted` in `bmad-loop list`; it is told
   * as crashed. `undefined` when no run is open, or its id is not known yet.
   */
  look(): Promise<RunLook | undefined> {
    return this.serial(async () => {
      const live = this.live
      if (live === undefined) return undefined
      const { LoopCommands } = await this.table.module()
      const table = new LoopCommands()
      const read = (name: string, values: Record<string, string> = {}) => this.oneShot(live.project, LoopCommands, LoopRunner.refused(() => table.fill(name, values)), false)
      const listed = await read('list')
      const runs = listed.ok ? LoopRunner.runsOf(listed.stdout) : undefined
      live.run ??= runs?.find(each => !this.knownBefore.has(each.run_id))?.run_id
      if (live.run === undefined) return undefined
      const answer = await read('status', { run: live.run })
      let status = answer.ok ? LoopRunner.json(answer.stdout) ?? null : null
      if (status !== null && !status.crashed && !status.finished && !status.stopped && runs?.find(each => each.run_id === live.run)?.status === 'interrupted') {
        status = { ...status, crashed: true, crash_error: 'its engine died (bmad-loop list shows it interrupted)' }
      }
      const confirm = await read('confirm-list')
      const decisions = await read('decisions-list')
      const runDir = join(live.project, '.bmad-loop', 'runs', live.run)
      const story = typeof status?.paused_story_key === 'string' ? status.paused_story_key : ''
      const marker = (name: string) => story !== '' && existsSync(join(runDir, 'resolve', story, name))
      const snapshot: LoopSnapshot = {
        status,
        awaitingOperator: LoopRunner.countOf(confirm),
        pendingDecisions: LoopRunner.countOf(decisions),
        attentionStamp: LoopRunner.stampOf(join(runDir, 'ATTENTION')),
        markers: { resolution: marker('resolution.json'), ownerNeeded: marker('owner-needed.json') },
      }
      const { LoopWatch } = await this.table.watch()
      return { run: live, pauses: new LoopWatch().pauses(snapshot), complete: runs !== undefined && status !== null && confirm.ok && decisions.ok }
    })
  }

  /**
   * Rebuilds what a restart lost, from the job log of `project` and `bmad-loop list`: the newest agreed batch, unless the owner stopped it since,
   * with the session it was agreed in; the epics of it already started; the run still open, with its tabs and its id; and the loop watcher's
   * messages since the batch was agreed (`news`). The run is the newest `run --epic` tab whose handle no later `close` closed; its id is the one its
   * attach tab was opened for, else the one live run `bmad-loop list` shows. When `list` cannot be read, the batch is kept and no run is taken.
   * Epics started before count as done, so `finish` moves on past them. Nothing is restored over a batch this job already agreed.
   */
  restore(project: string, history: LoopHistory): Promise<RestoredBatch> {
    return this.serial(async () => {
      if (this.batch !== undefined || this.live !== undefined) return { news: [] }
      const lines = await history.actions(project)
      const at = lines.findLastIndex(line => line.kind === 'batch_agreed')
      if (at < 0) return { news: [] }
      const agreed = lines[at]!
      const after = lines.slice(at + 1)
      if (after.some(line => line.kind === 'batch_stopped')) return { news: [] }
      const { LoopCommands } = await this.table.module()
      const table = new LoopCommands()
      const textOf = (name: string, values: Record<string, string>): string | undefined => {
        try { return LoopCommands.shellText(table.fill(name, values).argv) } catch { return undefined }
      }
      const batch = agreed.summary.split(', ')
      const runTexts = new Map(batch.map(epic => [textOf('run', { epic }), epic] as const))
      if (runTexts.has(undefined) || runTexts.size !== batch.length) {
        return { news: [], problem: 'The newest agreed batch in the job log could not be read, so no batch was restored' }
      }
      const started = new Set<string>()
      const news: string[] = []
      let open: StartedRun | undefined
      // The tab command whose `session_start` line, with the tab's handle, comes next.
      let tab: { epic: string; command: string } | { run: string } | { helper: HelperName } | { clearing: true } | undefined
      let helper: (HelperName & { handle: string; startedAt: number }) | undefined
      // The loop decisions recorded since the open run's tab was opened: they were taken for that run.
      let decisions: string[] = []
      for (const line of after) {
        if (line.kind === 'message_in' && line.from === LoopRunner.NEWS_FROM) news.push(line.summary)
        if (line.kind === 'loop_decision' && typeof line.ref === 'string' && open !== undefined) decisions.push(line.ref)
        if (line.kind === 'session_start' && tab !== undefined) {
          if ('clearing' in tab) {
            if (open !== undefined) (open.tabs ??= []).push(line.summary)
          } else if ('helper' in tab) {
            const startedAt = Date.parse(line.ts)
            helper = { ...tab.helper, handle: line.summary, startedAt: Number.isNaN(startedAt) ? this.now() : startedAt }
          } else if ('epic' in tab) {
            open = { epic: tab.epic, command: tab.command, handle: line.summary, project }
            decisions = []
            started.add(tab.epic)
          } else if (open !== undefined && open.attach === undefined) {
            open.attach = line.summary
            open.run = tab.run
          }
          tab = undefined
        }
        if (line.kind !== 'loop_command') continue
        tab = undefined
        const epic = runTexts.get(line.summary)
        const attach = /^bmad-loop attach (\S+)$/.exec(line.summary)?.[1]
        const named = LoopRunner.helperOf(line.summary)
        // A close that worked, or found the tab gone already, ends the tab.
        const closes = (handle: string) => [textOf('close', { handle }), `${textOf('close', { handle })} (already closed)`].includes(line.summary)
        if (helper !== undefined && closes(helper.handle)) helper = undefined
        const run = open?.run
        if (open?.tabs !== undefined) open.tabs = open.tabs.filter(handle => !closes(handle))
        if (run !== undefined && LoopRunner.clearingTexts(run, line.summary).some(([name, values]) => textOf(name, values) === line.summary)) tab = { clearing: true }
        else if (named !== undefined && textOf('helper', { epic: named.epic, run: named.run, number: String(named.number) }) === line.summary) tab = { helper: named }
        else if (epic !== undefined) tab = { epic, command: line.summary }
        else if (attach !== undefined && textOf('attach', { run: attach }) === line.summary) tab = { run: attach }
        else if (open !== undefined && closes(open.handle)) open = undefined
      }
      this.batch = Object.freeze(batch)
      this.batchSession = agreed.dsh_session_id
      this.finished.clear()
      for (const epic of started) if (epic !== open?.epic) this.finished.add(epic)
      // Every epic started and none open: the batch had ended.
      if (open === undefined && batch.every(epic => started.has(epic))) this.batch = undefined
      let problem: string | undefined
      const listed = await this.oneShot(project, LoopCommands, LoopRunner.refused(() => table.fill('list')), false)
      const runs = listed.ok ? LoopRunner.runsOf(listed.stdout) : undefined
      if (runs === undefined) {
        // The run's epic is not counted as done: start_loop can take it up again once bmad-loop answers.
        if (open !== undefined) problem = `bmad-loop list could not be read in ${project}, so the run of ${open.epic} was not taken up again; the batch was kept`
        open = undefined
      } else if (open !== undefined && open.run === undefined) {
        open.run = runs.filter(each => !LoopRunner.OVER.includes(each.status)).at(-1)?.run_id
        this.knownBefore = new Set(runs.map(each => each.run_id).filter(id => id !== open?.run))
      }
      this.live = open
      for (const handle of [open?.handle, open?.attach, ...(open?.tabs ?? [])]) if (handle !== undefined) this.opened.set(handle, open!)
      if (open?.run !== undefined) for (const id of decisions) this.decided.set(id, open.run)
      if (helper !== undefined) {
        // The helper still at work when DSH stopped: a second one stays refused, and the watcher still closes its tab.
        try {
          this.helper = LoopRunner.helperFiles(project, helper)
          this.opened.set(helper.handle, this.helper)
        } catch (error) {
          problem = `${problem === undefined ? '' : `${problem}; `}helper ${helper.number} (tab ${helper.handle}) was not taken up again: ${LoopRunner.messageOf(error)}`
        }
      }
      return {
        ...(this.batch === undefined ? {} : { batch: this.batch }),
        ...(this.batchSession === undefined ? {} : { sessionId: this.batchSession }),
        ...(open === undefined ? {} : { live: open }),
        news,
        ...(problem === undefined ? {} : { problem }),
      }
    })
  }

  /** The helper at work, if any. */
  get helperAtWork(): OpenHelper | undefined { return this.helper }

  /**
   * Starts a helper for `task`, the super agent's plain words: writes them to `helper-<n>.md` in the operator folder of the open run
   * (`<epic folder>/operator-<run>/`, made if missing; `n` is one more than the highest helper number there) and opens the table's `helper`
   * row in a new Orca tab of the project, which records its `loop_command` and `session_start` lines. The task goes into the file only, never
   * onto a command line. Refused while a helper is at work, with no open run of a known id, or when the epic's folder is not found once.
   */
  startHelper(task: unknown): Promise<OpenHelper> {
    return this.serial(async () => {
      if (typeof task !== 'string' || task.trim() === '') throw new LoopRefusal('A helper needs a task: say in plain words what it should do')
      if (task.length > LoopRunner.TASK_CHARS) throw new LoopRefusal(`The task is longer than ${LoopRunner.TASK_CHARS} characters: say it shorter`)
      const busy = this.helper
      if (busy !== undefined) {
        throw new LoopRefusal(`Helper ${busy.number} is still at work (Orca tab ${busy.handle}); one helper at a time, so wait until its result is told`)
      }
      const live = this.live
      if (live?.run === undefined) throw new LoopRefusal('No bmad-loop run of this job is open with a known id, so a helper\'s task has no operator folder')
      const name: HelperName = { epic: live.epic, run: live.run, number: 0 }
      const folder = LoopRunner.operatorFolder(live.project, name)
      name.number = LoopRunner.nextHelper(folder)
      const { LoopCommands } = await this.table.module()
      const table = new LoopCommands()
      const command = LoopRunner.refused(() => table.fill('helper', { epic: name.epic, run: name.run, number: String(name.number) }))
      mkdirSync(folder, { recursive: true })
      const files = LoopRunner.helperFiles(live.project, { ...name, handle: '', startedAt: 0 })
      writeFileSync(files.taskFile, LoopRunner.taskText(name, task), { flag: 'wx' })
      const handle = await this.openTab(live.project, LoopCommands, table, command)
      this.helper = { ...files, handle, startedAt: this.now() }
      this.opened.set(handle, this.helper)
      return this.helper
    })
  }

  /**
   * For the loop watcher: once the helper at work has written its result file, or `HELPER_MS` has passed, closes its tab by handle and says so,
   * with the start of its result. A tab that will not close is told once and tried again at each later look. `undefined` when nothing changed.
   */
  helperLook(): Promise<HelperNews | undefined> {
    return this.serial(async () => {
      const helper = this.helper
      if (helper === undefined) return undefined
      const done = existsSync(helper.resultFile)
      if (!done && this.now() - helper.startedAt < LoopRunner.HELPER_MS) return undefined
      try { await this.closeTab(helper.handle) } catch (error) {
        if (helper.closeRefused === true) return undefined
        helper.closeRefused = true
        return { number: helper.number, text: `helper ${helper.number}: its tab ${helper.handle} could not be closed (${LoopRunner.messageOf(error)}); tried again at the next look` }
      }
      if (!done) {
        return { number: helper.number, text: `helper ${helper.number} wrote no result in ${LoopRunner.HELPER_MS / 60_000} minutes; its tab ${helper.handle} is closed. Its task: ${helper.taskFile}` }
      }
      let result: string
      try { result = LoopRunner.clip(readFileSync(helper.resultFile, 'utf8').trim(), LoopRunner.RESULT_CHARS) } catch (error) {
        result = `(the result file could not be read: ${LoopRunner.messageOf(error)})`
      }
      return { number: helper.number, text: `helper ${helper.number} finished; its tab ${helper.handle} is closed. Its result (${helper.resultFile}):\n${result}` }
    })
  }

  /**
   * Reads the open run for the super agent, with one of the `READS` rows; the command is a `loop_command` line. For `status` the answer is the part
   * of `status --json` a blocker is read from, the paused reason whole, and the end of the run's `ATTENTION` file; for the others, their output.
   */
  readRun(what: unknown = 'status'): Promise<string> {
    return this.serial(async () => {
      if (typeof what !== 'string' || !LoopRunner.READS.includes(what)) throw new LoopRefusal(`read_run reads only ${LoopRunner.READS.join(', ')}`)
      const live = this.openRun()
      const { LoopCommands } = await this.table.module()
      const table = new LoopCommands()
      const values: Record<string, string> = what === 'status' || what === 'diagnose' ? { run: live.run } : {}
      const command = LoopRunner.refused(() => table.fill(what, values))
      const answer = await this.oneShot(live.project, LoopCommands, command)
      if (!answer.ok) throw new LoopRefusal(`\`${LoopCommands.shellText(command.argv)}\` failed: ${LoopRunner.firstLine(answer.error)}`)
      if (what !== 'status') return LoopRunner.clip(answer.stdout, LoopRunner.READ_CHARS) || '(no output)'
      const status = LoopRunner.json(answer.stdout)
      const read = status === undefined ? LoopRunner.clip(answer.stdout, LoopRunner.READ_CHARS) : LoopRunner.statusText(status)
      return `${read}\n${LoopRunner.attentionOf(join(live.project, '.bmad-loop', 'runs', live.run, 'ATTENTION'))}`
    })
  }

  /**
   * Records the super agent's decision on a blocker of the open run, before anything acts on it: one line in `loop-decisions.jsonl` (no team, by
   * the super agent, contradicting nothing, not critical), then a `loop_decision` job log line that points at it. Returns the line; its
   * `decision_id` is what `clear` acts under. Refused, with nothing written, for a field that is missing, empty or too long, or a story the table
   * would not take; refused when the line could not be written, and then nothing may act on it.
   */
  decide(fields: unknown): Promise<LoopDecision> {
    return this.serial(async () => {
      const live = this.openRun()
      const given = (typeof fields === 'object' && fields !== null && !Array.isArray(fields) ? fields : {}) as Record<string, unknown>
      const text = (name: string): string => {
        const value = given[name]
        if (typeof value !== 'string' || value.trim() === '') throw new LoopRefusal(`A decision needs ${name}, in plain words`)
        if (value.length > LoopRunner.DECISION_CHARS) throw new LoopRefusal(`The decision's ${name} is longer than ${LoopRunner.DECISION_CHARS} characters: say it shorter`)
        return value.trim()
      }
      const options = given.options
      if (!Array.isArray(options) || options.length === 0 || options.length > LoopRunner.MAX_OPTIONS) {
        throw new LoopRefusal(`A decision needs options: the ways forward you weighed, 1 to ${LoopRunner.MAX_OPTIONS}`)
      }
      const weighed = options.map((option, index) => {
        if (typeof option !== 'string' || option.trim() === '') throw new LoopRefusal(`Option ${index + 1} is empty`)
        if (option.length > LoopRunner.DECISION_CHARS) throw new LoopRefusal(`Option ${index + 1} is longer than ${LoopRunner.DECISION_CHARS} characters: say it shorter`)
        return option.trim()
      })
      let story: string | null = null
      // An empty story is the model's way of leaving it out: the blocker is the whole run's.
      if (given.story !== undefined && given.story !== null && given.story !== '') {
        const { LoopCommands } = await this.table.module()
        const table = new LoopCommands()
        story = String(LoopRunner.refused(() => table.fill('confirm', { story: given.story as string })).values.story)
      }
      const line: LoopDecision = {
        ts: new Date(this.now()).toISOString(), project: live.project, decision_id: `loop-${this.newId()}`, run: live.run, epic: live.epic, story,
        blocker: text('blocker'), background: text('background'), options: weighed, team: [], choice: text('choice'), reason: text('reason'),
        by: 'super_agent', contradicts: [], critical: false,
      }
      try { await this.job.loopDecided(line) } catch (error) {
        const said = error instanceof RecordsRefusal ? error.message : 'the line could not be appended'
        throw new LoopRefusal(`The decision was not recorded, so nothing may act on it: ${said}`)
      }
      this.decided.set(line.decision_id, live.run)
      return line
    })
  }

  /**
   * Clears a blocker of the open run under the decision `decisionId`, recorded for that run: runs the `CLEARING` row `row` (a tab row opens a tab
   * kept with the run, which `finish` closes), then reads `status --json` every `MOVE_WAIT_MS`, at most `MOVE_TRIES` times, until the run moves:
   * it no longer shows the pause it showed before, or reads running or finished. These reads are not job log lines. `story` is needed by the
   * `resolve-reverify` and `confirm` rows. Refused, with nothing run, without such a decision or for any other row.
   */
  clear(decisionId: unknown, row: unknown, story?: unknown): Promise<ClearedBlocker> {
    return this.serial(async () => {
      const live = this.openRun()
      if (typeof decisionId !== 'string' || this.decided.get(decisionId) !== live.run) {
        throw new LoopRefusal('No decision with that id was recorded for the open run: record it first with decide_blocker, then clear under its id')
      }
      if (typeof row !== 'string' || !LoopRunner.CLEARING.includes(row)) throw new LoopRefusal(`clear_blocker runs only ${LoopRunner.CLEARING.join(', ')}`)
      const needsStory = row === 'resolve-reverify' || row === 'confirm'
      if (needsStory && (typeof story !== 'string' || story === '')) throw new LoopRefusal(`${row} needs the story it is for`)
      const values: Record<string, string> = row === 'confirm' ? { story: story as string } : needsStory ? { run: live.run, story: story as string } : { run: live.run }
      const { LoopCommands } = await this.table.module()
      const table = new LoopCommands()
      const command = LoopRunner.refused(() => table.fill(row, values))
      const text = LoopCommands.shellText(command.argv)
      const before = await this.readNow(live, LoopCommands, table)
      const watched = needsStory ? story as string : undefined
      let handle: string | undefined
      if (command.tab) {
        handle = await this.openTab(live.project, LoopCommands, table, command)
        this.opened.set(handle, live)
        ;(live.tabs ??= []).push(handle)
      } else {
        const answer = await this.oneShot(live.project, LoopCommands, command)
        if (!answer.ok) return { command: text, failed: LoopRunner.firstLine(answer.error), moved: false, status: LoopRunner.statusLine(before) }
      }
      let after: RunRead = {}
      for (let tries = 0; tries < LoopRunner.MOVE_TRIES; tries += 1) {
        await this.sleep(LoopRunner.MOVE_WAIT_MS)
        after = await this.readNow(live, LoopCommands, table)
        if (LoopRunner.moved(before, after, watched)) return { command: text, ...(handle === undefined ? {} : { handle }), moved: true, status: LoopRunner.statusLine(after) }
      }
      return { command: text, ...(handle === undefined ? {} : { handle }), moved: false, status: LoopRunner.statusLine(after) }
    })
  }

  /** The open run with its id; refused when there is none. */
  private openRun(): StartedRun & { run: string } {
    const live = this.live
    if (live?.run === undefined) throw new LoopRefusal('No bmad-loop run of this job is open with a known id, so there is no blocker to read, decide or clear')
    return live as StartedRun & { run: string }
  }

  /**
   * The open run now, without a job log line: its `status --json`, and what `bmad-loop list` says of it. Only the list tells a live engine from a dead
   * one: a run whose engine died still reads `in-progress` in its status, and `interrupted` in the list. A part that cannot be read is left out.
   */
  private async readNow(live: StartedRun & { run: string }, LoopCommands: LoopCommandsModule['LoopCommands'], table: LoopCommandTable): Promise<RunRead> {
    const answer = await this.oneShot(live.project, LoopCommands, LoopRunner.refused(() => table.fill('status', { run: live.run })), false)
    const listed = await this.oneShot(live.project, LoopCommands, LoopRunner.refused(() => table.fill('list')), false)
    const status = answer.ok ? LoopRunner.json(answer.stdout) : undefined
    const engine = listed.ok ? LoopRunner.runsOf(listed.stdout)?.find(each => each.run_id === live.run)?.status : undefined
    return { ...(status === undefined ? {} : { status }), ...(engine === undefined ? {} : { listed: engine }) }
  }

  /**
   * Whether the run moved between two reads (bmad-loop's own words: `status --json` says `in-progress`, `paused`, `crashed`, `stopped` or `finished`;
   * `bmad-loop list` says `running` for a live engine). Not when the second read has no status, or the run crashed, stopped or its engine is dead.
   * Yes when it finished or the list shows its engine running. Otherwise yes when its pause (status, stage, story) differs from the first read, or the
   * phase of the story `story` changed (a confirm).
   */
  static moved(before: RunRead, after: RunRead, story?: string): boolean {
    const now = after.status
    if (now === undefined || now.crashed === true || now.stopped === true) return false
    if (after.listed !== undefined && ['crashed', 'stopped', 'interrupted'].includes(after.listed)) return false
    if (now.finished === true || after.listed === 'running') return true
    const then = before.status
    if (then === undefined) return false
    const pause = (status: Record<string, unknown>) => JSON.stringify([status.status, status.paused_stage, status.paused_story_key])
    if (pause(then) !== pause(now)) return true
    return story !== undefined && LoopRunner.phaseOf(then, story) !== LoopRunner.phaseOf(now, story)
  }

  /** The phase of the task of `story` in a status, or `undefined`. */
  private static phaseOf(status: Record<string, unknown>, story: string): unknown {
    const tasks = Array.isArray(status.tasks) ? status.tasks as { story_key?: unknown; phase?: unknown }[] : []
    return tasks.find(task => task?.story_key === story)?.phase
  }

  /** A read of the run in one line, for the answer of `clear`. */
  private static statusLine(read: RunRead): string {
    const status = read.status
    if (status === undefined) return 'status could not be read'
    const parts = [`status ${String(status.status ?? '?')}`]
    if (typeof status.paused_stage === 'string' && status.paused_stage !== '') parts.push(`paused at ${status.paused_stage}`)
    if (typeof status.paused_story_key === 'string' && status.paused_story_key !== '') parts.push(`story ${status.paused_story_key}`)
    if (status.crashed === true) parts.push('crashed')
    if (read.listed !== undefined) parts.push(`bmad-loop list says ${read.listed}`)
    return parts.join(', ')
  }

  /** The part of `status --json` a blocker is read from: the run's state, the pause with its whole reason, the crash, the tasks not done. */
  private static statusText(status: Record<string, unknown>): string {
    const show = (value: unknown): string => value === null || value === undefined || value === '' ? '-' : String(value)
    const lines = [
      `run ${show(status.run_id)}: status ${show(status.status)}`,
      `paused_stage: ${show(status.paused_stage)}`,
      `paused_story_key: ${show(status.paused_story_key)}`,
      `paused_reason: ${show(status.paused_reason)}`,
      `crashed: ${status.crashed === true ? 'yes' : 'no'}${status.crashed === true ? `, crash_error: ${show(status.crash_error)}` : ''}`,
    ]
    const tasks = Array.isArray(status.tasks) ? status.tasks as Record<string, unknown>[] : []
    const open = tasks.filter(task => task !== null && typeof task === 'object' && task.phase !== 'done')
    lines.push(open.length === 0 ? 'tasks not done: none' : 'tasks not done:')
    for (const task of open) {
      const why = typeof task.defer_reason === 'string' && task.defer_reason !== '' ? `, defer_reason: ${task.defer_reason}` : ''
      lines.push(`- ${show(task.story_key)}: ${show(task.phase)}${why}`)
    }
    return LoopRunner.clip(lines.join('\n'), LoopRunner.READ_CHARS)
  }

  /** The end of the run's `ATTENTION` file, at most `ATTENTION_CHARS` of it, or that there is none. Only a regular file is read. */
  private static attentionOf(file: string): string {
    let fd: number | undefined
    try {
      fd = openSync(file, 'r')
      const stat = fstatSync(fd)
      if (!stat.isFile()) return 'ATTENTION: not a regular file, not read'
      const length = Math.min(stat.size, LoopRunner.ATTENTION_CHARS)
      const buffer = Buffer.alloc(length)
      readSync(fd, buffer, 0, length, stat.size - length)
      const text = buffer.toString('utf8').trim()
      return text === '' ? 'ATTENTION: empty' : `ATTENTION (${stat.size > length ? 'its end' : 'whole'}):\n${text}`
    } catch { return 'ATTENTION: no file' } finally { if (fd !== undefined) closeSync(fd) }
  }

  /** The clearing rows and values that could have written `command` for run `run`, for `restore` to compare with the table's own text. */
  private static clearingTexts(run: string, command: string): [string, Record<string, string>][] {
    const story = /^bmad-loop resolve \S+ --story (\S+) --reverify$/.exec(command)?.[1]
    return [['resume', { run }], ['resume-accept-baseline', { run }], ...(story === undefined ? [] : [['resolve-reverify', { run, story }] as [string, Record<string, string>]])]
  }

  private async begin(epic: unknown): Promise<StartedRun> {
    if (this.batch === undefined) throw new LoopRefusal('No batch is agreed in this job yet, so no run starts')
    if (typeof epic !== 'string' || !this.batch.includes(epic)) throw new LoopRefusal(`That epic is not on the agreed batch (${this.batch.join(', ')}), so no run starts`)
    const live = this.live
    if (live !== undefined && live.epic === epic) throw new LoopRefusal(`This job already started a run of ${epic} (Orca tab ${live.handle}), so no second one starts`)
    if (live !== undefined) {
      throw new LoopRefusal(`The run of ${live.epic} (Orca tab ${live.handle}) is still open in this project: one run at a time, so ${epic} starts once that run has finished`)
    }
    const { LoopCommands } = await this.table.module()
    const table = new LoopCommands()
    const run = LoopRunner.refused(() => table.fill('run', { epic }))
    const project = await this.project()
    await this.ready(project, LoopCommands, table)
    const before = await this.listed(project, LoopCommands, table)
    const busy = before.find(each => !LoopRunner.OVER.includes(each.status))
    if (busy !== undefined) throw new LoopRefusal(`The run ${busy.run_id} is ${busy.status} in ${project}: one run at a time, so ${epic} does not start`)
    const dry = await this.oneShot(project, LoopCommands, LoopRunner.refused(() => table.fill('dry-run', { epic })))
    if (!dry.ok) throw new LoopRefusal(`The dry run of ${epic} failed, so no run starts: ${LoopRunner.clip(dry.error, 600)}`)
    const plan = LoopRunner.clip(dry.stdout, LoopRunner.PLAN_CHARS)
    const handle = await this.openTab(project, LoopCommands, table, run)
    const started: StartedRun = { epic, command: LoopCommands.shellText(run.argv), handle, project, plan }
    this.live = started
    this.opened.set(handle, started)
    this.knownBefore = new Set(before.map(each => each.run_id))
    const id = await this.newRun(project, LoopCommands, table, this.knownBefore)
    if (id === undefined) return started
    started.run = id
    try {
      const attach = LoopRunner.refused(() => table.fill('attach', { run: id }))
      started.attach = await this.openTab(project, LoopCommands, table, attach)
      this.opened.set(started.attach, started)
    } catch {
      // The run goes on without its attach tab; the answer says it has none.
    }
    return started
  }

  /** Refuses with every problem the project shows: Orca does not know it, its files are not ready, or `bmad-loop validate` fails. */
  private async ready(project: string, LoopCommands: LoopCommandsModule['LoopCommands'], table: LoopCommandTable): Promise<void> {
    const problems: string[] = []
    if (this.orca === undefined) problems.push('Orca\'s command-line tool was not found, so no tab can open')
    else {
      const repos = await this.oneShot(project, LoopCommands, LoopRunner.refused(() => table.fill('repos')))
      if (!repos.ok) problems.push(`Orca could not list its repositories: ${LoopRunner.firstLine(repos.error)}`)
      else if (!LoopRunner.orcaKnows(repos.stdout, project)) problems.push(`Orca does not know ${project}: the owner adds it to Orca`)
    }
    const { LoopReadiness } = await this.table.readiness()
    problems.push(...new LoopReadiness(project).problems())
    if (LoopRunner.isFolder(join(project, '.bmad-loop'))) {
      const validate = await this.oneShot(project, LoopCommands, LoopRunner.refused(() => table.fill('validate')))
      if (!validate.ok) problems.push(`bmad-loop validate failed: ${LoopRunner.clip(validate.error, 600)}`)
    }
    if (problems.length > 0) throw new LoopRefusal(`${project} is not ready for a loop run, so nothing started:\n- ${problems.join('\n- ')}`)
  }

  /** The runs `bmad-loop list --json` shows in `project`. Refuses when it cannot be read: a live run could not be ruled out. */
  private async listed(project: string, LoopCommands: LoopCommandsModule['LoopCommands'], table: LoopCommandTable): Promise<ListedRun[]> {
    const answer = await this.oneShot(project, LoopCommands, LoopRunner.refused(() => table.fill('list')))
    const runs = answer.ok ? LoopRunner.runsOf(answer.stdout) : undefined
    if (runs === undefined) throw new LoopRefusal(`bmad-loop list could not be read in ${project}, so a live run there cannot be ruled out and nothing starts`)
    return runs
  }

  /** The id of the run that appeared since `known`, read from `bmad-loop list` a few times; `undefined` when none appeared. */
  private async newRun(project: string, LoopCommands: LoopCommandsModule['LoopCommands'], table: LoopCommandTable, known: ReadonlySet<string>): Promise<string | undefined> {
    for (let attempt = 0; attempt < LoopRunner.RUN_ID_TRIES; attempt++) {
      await this.sleep(LoopRunner.RUN_ID_WAIT_MS)
      const answer = await this.oneShot(project, LoopCommands, LoopRunner.refused(() => table.fill('list')))
      const fresh = (answer.ok ? LoopRunner.runsOf(answer.stdout) : undefined)?.find(each => !known.has(each.run_id))
      if (fresh !== undefined) return fresh.run_id
    }
    return undefined
  }

  /** Opens the filled tab row `command` in a new Orca tab of `project` and records it; the tab's handle. */
  private async openTab(project: string, LoopCommands: LoopCommandsModule['LoopCommands'], table: LoopCommandTable, command: FilledLoopCommand): Promise<string> {
    const argv = LoopRunner.refused(() => table.tabOpen(project, LoopCommands.titleOf(command), command.argv))
    const text = LoopCommands.shellText(command.argv)
    const orca = this.program()
    const started = this.now()
    const result = await this.runner.run(orca, argv.slice(1), LoopRunner.ORCA_MS)
    const handle = result.ok ? LoopRunner.handleOf(result.stdout) : undefined
    const failure = !result.ok ? LoopRunner.firstLine(result.error) : handle === undefined ? 'Orca gave no terminal handle' : undefined
    await this.job.loopCommand(project, failure === undefined ? text : `${text} (not started: ${failure})`, this.now() - started)
    if (failure !== undefined || handle === undefined) throw new LoopRefusal(`Orca could not open the tab for \`${text}\`: ${failure}`)
    await this.job.sessionStarted(project, handle)
    return handle
  }

  private async closeTab(handle: unknown): Promise<void> {
    const run = typeof handle === 'string' ? this.opened.get(handle) : undefined
    if (run === undefined) throw new LoopRefusal('That tab was not opened by this job\'s loop runner, so it is not closed')
    const { LoopCommands } = await this.table.module()
    const close = LoopRunner.refused(() => new LoopCommands().fill('close', { handle }))
    const orca = this.program()
    const started = this.now()
    const result = await this.runner.run(orca, close.argv.slice(1), LoopRunner.ORCA_MS)
    const command = LoopCommands.shellText(close.argv)
    // A tab the owner closed by hand is gone already: Orca answers `terminal_handle_stale`, and the tab counts as closed.
    const gone = !result.ok && LoopRunner.firstLine(result.error) === LoopRunner.STALE
    const said = result.ok ? command : gone ? `${command} (already closed)` : `${command} (failed: ${LoopRunner.firstLine(result.error)})`
    await this.job.loopCommand(run.project, said, this.now() - started)
    if (!result.ok && !gone) throw new LoopRefusal(`Orca could not close the tab ${handle as string}: ${LoopRunner.firstLine(result.error)}`)
    this.opened.delete(handle as string)
    if (this.helper?.handle === handle) this.helper = undefined
  }

  /**
   * Runs a filled one-shot row as a subprocess in `project`, with the output captured, and records it unless `record` is false (the watcher's reads).
   * `orca` is the program Orca was found at.
   */
  private async oneShot(project: string, LoopCommands: LoopCommandsModule['LoopCommands'], command: FilledLoopCommand, record = true): Promise<OrcaRun> {
    const [name, ...args] = command.argv
    const program = name === 'orca' ? this.program() : name!
    const text = LoopCommands.shellText(command.argv)
    const started = this.now()
    const result = await this.runner.run(program, args, LoopRunner.COMMAND_MS, { cwd: project })
    if (record) await this.job.loopCommand(project, result.ok ? text : `${text} (failed: ${LoopRunner.firstLine(result.error)})`, this.now() - started)
    return result
  }

  private async project(): Promise<string> {
    const project = await this.job.homeProject()
    if (project === undefined) throw new LoopRefusal('This job has no project: DSH was not started in a listed project, so no loop command runs')
    return project
  }
  private program(): string {
    if (this.orca === undefined) throw new LoopRefusal('Orca\'s command-line tool was not found, so no tab opens')
    return this.orca
  }
  private serial<T>(task: () => Promise<T>): Promise<T> {
    const result = this.chain.then(task)
    this.chain = result.catch(() => {})
    return result
  }
  /** Runs `fill`, turning the table's refusal into the runner's, with the table's own words. */
  private static refused<T>(fill: () => T): T {
    try { return fill() } catch (error) {
      throw new LoopRefusal(error instanceof Error && error.name === 'LoopCommandRefusal' ? error.message : 'The command table refused the request')
    }
  }
  /** The handle in the answer of `orca terminal create --json`: `{ result: { terminal: { handle } } }`. */
  /** The epic, run and number a recorded `helper` row names, read back from its fixed line; `undefined` for any other command. */
  static helperOf(command: string): HelperName | undefined {
    const found = /operator-([0-9a-z][0-9a-z-]*)\/helper-([1-9][0-9]*)\.md in the folder of epic ([a-z0-9][a-z0-9-]*),/.exec(command)
    return found === null ? undefined : { run: found[1]!, number: Number(found[2]), epic: found[3]! }
  }

  /** The epic's one folder, `<project>/_bmad-output/<initiative>/tickets/<epic>/`. Refused when there is none, or more than one. */
  static epicFolder(project: string, epic: string): string {
    const output = join(project, '_bmad-output')
    let found: string[] = []
    try { found = readdirSync(output).map(each => join(output, each, 'tickets', epic)).filter(each => LoopRunner.isFolder(each)) } catch {}
    if (found.length === 1) return found[0]!
    if (found.length === 0) throw new LoopRefusal(`No folder of ${epic} was found under _bmad-output/*/tickets/ in ${project}, so a helper's task has nowhere to go`)
    throw new LoopRefusal(`${epic} has ${found.length} folders under _bmad-output/*/tickets/ in ${project}, so none is chosen for a helper's task`)
  }

  /** The helper's operator folder: `<epic folder>/operator-<run>/`. */
  private static operatorFolder(project: string, name: HelperName): string {
    return join(LoopRunner.epicFolder(project, name.epic), `operator-${name.run}`)
  }

  /** The helper's files in its operator folder. */
  private static helperFiles(project: string, helper: HelperName & { handle: string; startedAt: number }): OpenHelper {
    const folder = LoopRunner.operatorFolder(project, helper)
    return {
      ...helper, project, taskFile: join(folder, `helper-${helper.number}.md`), resultFile: join(folder, `helper-${helper.number}-result.md`),
    }
  }

  /** One more than the highest helper number in `folder` (1 for an empty or missing folder). */
  private static nextHelper(folder: string): number {
    let names: string[] = []
    try { names = readdirSync(folder) } catch {}
    const numbers = names.map(each => /^helper-([1-9][0-9]*)\.md$/.exec(each)?.[1]).filter(each => each !== undefined).map(Number)
    return Math.max(0, ...numbers) + 1
  }

  /** The task file: the super agent's words as given, and where the result goes. */
  private static taskText(name: HelperName, task: string): string {
    return `# Helper ${name.number} for ${name.epic}, bmad-loop run ${name.run}\n\n## Task\n\n${task.trim()}\n\n## When done\n\n`
      + `Write what you did and what you found to helper-${name.number}-result.md in this folder, then stop. Start no other session.\n`
  }

  private static messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
  }

  static handleOf(answer: string): string | undefined {
    const handle = (LoopRunner.json(answer)?.result as { terminal?: { handle?: unknown } } | undefined)?.terminal?.handle
    return typeof handle === 'string' && /^term_[A-Za-z0-9-]{1,100}$/.test(handle) ? handle : undefined
  }
  /** The runs in the answer of `bmad-loop list --json`: `{ runs: [{ run_id, status }] }`; `undefined` when it is not that shape. */
  static runsOf(answer: string): ListedRun[] | undefined {
    const runs = LoopRunner.json(answer)?.runs
    if (!Array.isArray(runs)) return undefined
    const listed: ListedRun[] = []
    for (const run of runs as { run_id?: unknown; status?: unknown }[]) {
      if (typeof run?.run_id !== 'string' || typeof run.status !== 'string') return undefined
      listed.push({ run_id: run.run_id, status: run.status })
    }
    return listed
  }
  /** How many tickets the answer of `tickets.py status <epic>` lists; 0 when it failed or is not that shape. */
  static ticketCount(answer: OrcaRun): number {
    const tickets = answer.ok ? LoopRunner.json(answer.stdout)?.tickets : undefined
    return Array.isArray(tickets) ? tickets.length : 0
  }
  /** Whether the answer of `orca repo list --json` (`{ result: { repos: [{ path }] } }`) holds `project`, folder links resolved. */
  static orcaKnows(answer: string, project: string): boolean {
    const repos = (LoopRunner.json(answer)?.result as { repos?: unknown } | undefined)?.repos
    if (!Array.isArray(repos)) return false
    const real = (path: string): string => { try { return realpathSync(path) } catch { return resolve(path) } }
    return repos.some(repo => typeof (repo as { path?: unknown } | null)?.path === 'string' && real((repo as { path: string }).path) === real(project))
  }
  /** How many entries a `--list --json` answer holds: the list itself, or the first list in its object (as loop-operator counts); 0 when it failed. */
  static countOf(answer: OrcaRun): number {
    if (!answer.ok) return 0
    let value: unknown
    try { value = JSON.parse(answer.stdout) } catch { return 0 }
    if (Array.isArray(value)) return value.length
    const list = value !== null && typeof value === 'object' ? Object.values(value).find(Array.isArray) : undefined
    return list?.length ?? 0
  }
  /** The change time of `file`, as loop-operator stamps the ATTENTION file, or `''` when there is none. */
  private static stampOf(file: string): string {
    try { return existsSync(file) ? `${statSync(file).mtimeMs}` : '' } catch { return '' }
  }
  private static json(text: string): Record<string, unknown> | undefined {
    try {
      const value: unknown = JSON.parse(text)
      return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
    } catch { return undefined }
  }
  private static isFolder(path: string): boolean {
    try { return existsSync(path) && statSync(path).isDirectory() } catch { return false }
  }
  private static firstLine(text: string): string { return text.split(/\r?\n/)[0]!.trim().slice(0, 200) }
  /** `text` trimmed to at most `n` characters. */
  private static clip(text: string, n: number): string {
    const trimmed = text.trim()
    return trimmed.length > n ? `${trimmed.slice(0, n)}…` : trimmed
  }
}

/** The parts of a DSH agent the tools use. */
interface ToolAgent {
  id: string
  session: { id: string }
  ctx: { tools: { register(tool: unknown): unknown } }
}

/**
 * The super agent's eight loop tools, on every DSH agent but the factory's judges; each answers only in the main session (`MainSessionWatch`), so a
 * judge, a subagent or another session the owner opened cannot agree a batch, start, finish or stop a run.
 */
export class LoopTools {
  static readonly AGREE = 'agree_batch'
  static readonly START = 'start_loop'
  static readonly FINISH = 'finish_loop'
  static readonly STOP = 'stop_batch'
  static readonly HELPER = 'start_helper'
  static readonly READ = 'read_run'
  static readonly DECIDE = 'decide_blocker'
  static readonly CLEAR = 'clear_blocker'
  static readonly AGREE_DESCRIPTION = 'Record the batch of epics the owner agreed, in the agreed order. Call it only after the owner said yes to that'
    + ' list in their own words in this session. A new call replaces the batch. Each epic is its folder name, such as epic-review-page. An epic'
    + ' with no stories is refused: tell the owner it needs planning first, and agree the batch without it only if they say so.'
  static readonly START_DESCRIPTION = 'Start bmad-loop for one epic of the agreed batch: the factory checks that the project is ready (Orca knows it,'
    + ' bmad-loop is set up, the sandbox is off, permission prompts stay on, `bmad-loop validate` passes) and that no run is live there, shows the'
    + ' dry-run plan, then opens `bmad-loop run --epic <epic>` and `bmad-loop attach <run>` in new Orca tabs of this job\'s project. Name only the'
    + ' epic; the commands come from the factory\'s fixed table. Start the first epic of the batch; finish_loop starts the next ones. Show the owner'
    + ' the plan, and tell them plainly what a refusal says is missing: change no setting yourself.'
  static readonly FINISH_DESCRIPTION = 'Close the run this job started once bmad-loop reports it finished: it runs `bmad-loop cleanup`, closes the'
    + ' run\'s Orca tabs and starts the next epic of the batch with the same checks as start_loop. A run that has not finished is left alone.'
    + ' The factory watches the run and does this by itself when the run finishes; call it for a run that stopped or crashed, once you have'
    + ' looked at it.'
  static readonly STOP_DESCRIPTION = 'End the agreed batch when the owner says stop: no further epic of it starts. A run that is live goes on; tell'
    + ' the owner it is still running.'
  static readonly HELPER_DESCRIPTION = 'Start a helper for hands-on work you cannot do yourself, such as fixing a file a blocker names or running'
    + ' a check: a Claude Code session in a new Orca tab of this job\'s project, with permission prompts on, so its requests come to the judge.'
    + ' Give the task in plain words, complete, as the helper cannot be told anything after it starts. The factory writes it to'
    + ' helper-<n>.md in the open run\'s operator folder and the helper writes helper-<n>-result.md beside it. One helper at a time: a second is'
    + ' refused until the first is done. The factory closes its tab when the result appears and tells you the result as a message.'
  static readonly READ_DESCRIPTION = 'Read the open bmad-loop run when it pauses: status (the default) gives the run\'s state, the paused stage, story'
    + ' and whole reason, a crash, the tasks not done and the end of the run\'s ATTENTION file; diagnose explains a crash; confirm-list says what a'
    + ' story awaiting the operator owes; decisions-list shows sweep questions left open. Read before you decide.'
  static readonly DECIDE_DESCRIPTION = 'Record your decision on a blocker of the open run before anything acts on it: what paused it, the background'
    + ' (the pause, the ATTENTION text, what they point at), the options you weighed, your choice and your reason, in plain words a reader can'
    + ' follow without this session, and the story when it concerns one. It is written to the factory\'s loop-decisions.jsonl and shows on the'
    + ' review page. One decision per pause, even when clearing it takes a helper and a command: keep its id. Use it only for a mechanical blocker'
    + ' you clear alone (environment, crash, a confirmation that is not the owner\'s, an epic boundary, attempts left behind); tell the owner of any'
    + ' other.'
  static readonly CLEAR_DESCRIPTION = 'Clear a blocker of the open run under the id decide_blocker gave, with one row of the factory\'s table: resume'
    + ' (an environment pause once fixed, a crash once fixed, an epic boundary), resume-accept-baseline (a crash, only after a helper read git log'
    + ' <baseline>..HEAD and found only commits to keep), resolve-reverify with the story (an environment fault inside a story, attempts left'
    + ' behind, once fixed), confirm with the story (once its owed action is done). Have a helper change any file first. The factory then reads the'
    + ' run\'s status for up to a minute and says whether it moves again; if it does not, read it again before you try anything else.'
  static readonly READ_PARAMETERS = {
    type: 'object',
    properties: { what: { type: 'string', enum: LoopRunner.READS, description: 'What to read; status when left out.' } },
    additionalProperties: false,
  } as const
  static readonly DECIDE_PARAMETERS = {
    type: 'object',
    properties: {
      blocker: { type: 'string', minLength: 1, maxLength: LoopRunner.DECISION_CHARS, description: 'What paused the run, in one line.' },
      background: { type: 'string', minLength: 1, maxLength: LoopRunner.DECISION_CHARS, description: 'What the decision rests on: the pause, the ATTENTION text, what they point at.' },
      options: { type: 'array', items: { type: 'string', minLength: 1, maxLength: LoopRunner.DECISION_CHARS }, minItems: 1, maxItems: LoopRunner.MAX_OPTIONS, description: 'The ways forward you weighed.' },
      choice: { type: 'string', minLength: 1, maxLength: LoopRunner.DECISION_CHARS, description: 'The way forward you take.' },
      reason: { type: 'string', minLength: 1, maxLength: LoopRunner.DECISION_CHARS, description: 'Why.' },
      story: { type: 'string', description: 'The story the blocker concerns; leave it out for a blocker of the whole run.' },
    },
    required: ['blocker', 'background', 'options', 'choice', 'reason'],
    additionalProperties: false,
  } as const
  static readonly CLEAR_PARAMETERS = {
    type: 'object',
    properties: {
      decision_id: { type: 'string', description: 'The id decide_blocker gave for this pause.' },
      row: { type: 'string', enum: LoopRunner.CLEARING, description: 'The row of the factory\'s table to run.' },
      story: { type: 'string', description: 'The story, for resolve-reverify and confirm.' },
    },
    required: ['decision_id', 'row'],
    additionalProperties: false,
  } as const
  static readonly HELPER_PARAMETERS = {
    type: 'object',
    properties: { task: { type: 'string', minLength: 1, maxLength: LoopRunner.TASK_CHARS, description: 'What the helper should do, in plain words.' } },
    required: ['task'],
    additionalProperties: false,
  } as const
  static readonly AGREE_PARAMETERS = {
    type: 'object',
    properties: { epics: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: LoopRunner.MAX_EPICS, description: 'Epic folder names, in the agreed order.' } },
    required: ['epics'],
    additionalProperties: false,
  } as const
  static readonly START_PARAMETERS = {
    type: 'object',
    properties: { epic: { type: 'string', description: 'One epic folder name from the agreed batch.' } },
    required: ['epic'],
    additionalProperties: false,
  } as const
  static readonly NO_PARAMETERS = { type: 'object', properties: {}, additionalProperties: false } as const
  static readonly NOT_MAIN = 'Refused: only the super agent\'s main session runs the build loop.'
  /** What `finish_loop` adds for a run that ended without finishing. */
  static readonly ENDED: Readonly<Record<NonNullable<FinishedRun['ended']>, string>> = {
    stopped: 'bmad-loop reports the run stopped, so no next epic started: tell the owner, and start the next one with start_loop when that is right.',
    crashed: 'bmad-loop reports the run crashed, so no next epic started: tell the owner what its tab and `bmad-loop status` showed.',
    'never-listed': 'The run never showed in `bmad-loop list`: bmad-loop ended at once, so no next epic started. Tell the owner what its tab showed.',
  }

  private readonly runner: LoopRunner
  private readonly isMain: (sessionId: string) => boolean
  private readonly isJudge: (sessionId: string) => boolean
  constructor(runner: LoopRunner, isMain: (sessionId: string) => boolean, isJudge: (sessionId: string) => boolean) {
    this.runner = runner
    this.isMain = isMain
    this.isJudge = isJudge
  }

  install(ctx: Pick<Context, 'on'>): void {
    ctx.on('agent/created', async ({ agent }) => { this.attach(agent as unknown as ToolAgent); return undefined })
  }

  /** Registers the eight tools on `agent`, unless it is a judge or has no session. */
  attach(agent: ToolAgent): void {
    const sessionId = (agent.session as { id?: unknown } | undefined)?.id
    if (typeof sessionId !== 'string' || this.isJudge(sessionId)) return
    const render = (_args: unknown, value: { text: string }) => [{ type: 'text' as const, text: value.text }]
    const output = { schema: { type: 'object', additionalProperties: true }, render }
    const tools: [string, string, unknown, (args: unknown) => Promise<string>][] = [
      [LoopTools.AGREE, LoopTools.AGREE_DESCRIPTION, LoopTools.AGREE_PARAMETERS, args => this.agree(sessionId, args)],
      [LoopTools.START, LoopTools.START_DESCRIPTION, LoopTools.START_PARAMETERS, args => this.start(sessionId, args)],
      [LoopTools.FINISH, LoopTools.FINISH_DESCRIPTION, LoopTools.NO_PARAMETERS, () => this.finish(sessionId)],
      [LoopTools.STOP, LoopTools.STOP_DESCRIPTION, LoopTools.NO_PARAMETERS, () => this.stop(sessionId)],
      [LoopTools.HELPER, LoopTools.HELPER_DESCRIPTION, LoopTools.HELPER_PARAMETERS, args => this.helper(sessionId, args)],
      [LoopTools.READ, LoopTools.READ_DESCRIPTION, LoopTools.READ_PARAMETERS, args => this.read(sessionId, args)],
      [LoopTools.DECIDE, LoopTools.DECIDE_DESCRIPTION, LoopTools.DECIDE_PARAMETERS, args => this.decide(sessionId, args)],
      [LoopTools.CLEAR, LoopTools.CLEAR_DESCRIPTION, LoopTools.CLEAR_PARAMETERS, args => this.clear(sessionId, args)],
    ]
    for (const [name, description, parameters, answer] of tools) {
      agent.ctx.tools.register({ name, description, parameters, output, execute: async (args: unknown) => ({ text: await answer(args) }) })
    }
  }

  /** What `agree_batch` answers the session `sessionId`. It never throws. */
  async agree(sessionId: string, args: unknown): Promise<string> {
    if (!this.isMain(sessionId)) return LoopTools.NOT_MAIN
    return LoopTools.answer(async () => `Batch agreed, in this order: ${(await this.runner.agree(LoopTools.field(args, 'epics'), sessionId)).join(', ')}.`)
  }
  /** What `start_loop` answers the session `sessionId`. It never throws. */
  async start(sessionId: string, args: unknown): Promise<string> {
    if (!this.isMain(sessionId)) return LoopTools.NOT_MAIN
    return LoopTools.answer(async () => LoopTools.started(await this.runner.start(LoopTools.field(args, 'epic'))))
  }
  /** What `finish_loop` answers the session `sessionId`. It never throws. */
  async finish(sessionId: string): Promise<string> {
    if (!this.isMain(sessionId)) return LoopTools.NOT_MAIN
    return LoopTools.answer(async () => LoopTools.finished(await this.runner.finish()))
  }
  /** What `stop_batch` answers the session `sessionId`. It never throws. */
  async stop(sessionId: string): Promise<string> {
    if (!this.isMain(sessionId)) return LoopTools.NOT_MAIN
    return LoopTools.answer(async () => {
      const { stopped, live } = await this.runner.stop()
      const still = live === undefined ? ' No run is open.' : ` The run of ${live.epic} (Orca tab ${live.handle}) is still running; it was not stopped.`
      return `Batch stopped: no further epic of ${stopped.join(', ')} starts.${still}`
    })
  }

  /** What `start_helper` answers the session `sessionId`. It never throws. */
  async helper(sessionId: string, args: unknown): Promise<string> {
    if (!this.isMain(sessionId)) return LoopTools.NOT_MAIN
    return LoopTools.answer(async () => {
      const helper = await this.runner.startHelper(LoopTools.field(args, 'task'))
      return `Helper ${helper.number} started in Orca tab ${helper.handle}. Its task: ${helper.taskFile}. Its result will come to you as a message.`
    })
  }

  /** What `read_run` answers the session `sessionId`. It never throws. */
  async read(sessionId: string, args: unknown): Promise<string> {
    if (!this.isMain(sessionId)) return LoopTools.NOT_MAIN
    return LoopTools.answer(() => this.runner.readRun(LoopTools.field(args, 'what') ?? 'status'))
  }
  /** What `decide_blocker` answers the session `sessionId`. It never throws. */
  async decide(sessionId: string, args: unknown): Promise<string> {
    if (!this.isMain(sessionId)) return LoopTools.NOT_MAIN
    return LoopTools.answer(async () => {
      const line = await this.runner.decide(args)
      return `Decision recorded as ${line.decision_id} for the run ${line.run} of ${line.epic}${line.story === null ? '' : `, story ${line.story}`}. Clear the blocker under this id.`
    })
  }
  /** What `clear_blocker` answers the session `sessionId`. It never throws. */
  async clear(sessionId: string, args: unknown): Promise<string> {
    if (!this.isMain(sessionId)) return LoopTools.NOT_MAIN
    return LoopTools.answer(async () => {
      const done = await this.runner.clear(LoopTools.field(args, 'decision_id'), LoopTools.field(args, 'row'), LoopTools.field(args, 'story'))
      const where = done.handle === undefined ? '' : ` in Orca tab ${done.handle}`
      if (done.failed !== undefined) return `\`${done.command}\` failed: ${done.failed}. The run is as it was (${done.status}); read it before you try anything else.`
      return done.moved
        ? `Ran \`${done.command}\`${where}. The run moves again: ${done.status}.`
        : `Ran \`${done.command}\`${where}. The run has not moved in ${LoopRunner.MOVE_TRIES * LoopRunner.MOVE_WAIT_MS / 1000} seconds: ${done.status}. Read it again before you try anything else.`
    })
  }

  /** What `finish_loop` says of a closed run, and what the loop watcher adds when it closed a finished run itself. */
  static finished(done: FinishedRun): string {
    const how = done.ended === undefined ? 'finished' : `ended without finishing (${done.ended})`
    const cleanup = done.ended === 'never-listed' ? '' : 'bmad-loop cleanup ran and '
    const lines = [`The run ${done.run} of ${done.epic} ${how}: ${cleanup}Orca tab(s) ${done.closed.join(', ') || '(none)'} closed.`]
    for (const problem of done.problems) lines.push(`Problem: ${problem}`)
    if (done.ended !== undefined) lines.push(LoopTools.ENDED[done.ended])
    else if (done.next !== undefined) lines.push(`Next epic: ${LoopTools.started(done.next)}`)
    else if (done.nextRefused !== undefined) lines.push(`The next epic did not start. Refused: ${done.nextRefused}`)
    else if (done.batchStopped) lines.push('The owner stopped the batch, so no further epic starts.')
    else if (done.batchDone) lines.push('That was the last epic: the batch is done.')
    return lines.join('\n')
  }
  /** The answer for a run that started: its command, its tabs and the dry-run plan shown before it. */
  private static started(run: StartedRun): string {
    const attach = run.attach !== undefined
      ? ` Its build sessions show in Orca tab ${run.attach} (\`bmad-loop attach ${run.run}\`).`
      : ' No attach tab opened: the run\'s id did not show in `bmad-loop list` in time.'
    return `Started \`${run.command}\` in Orca tab ${run.handle} of ${run.project}.${attach}\nDry-run plan:\n${run.plan ?? '(none)'}`
  }
  private static field(args: unknown, name: string): unknown {
    return typeof args === 'object' && args !== null ? (args as Record<string, unknown>)[name] : undefined
  }
  private static async answer(task: () => Promise<string>): Promise<string> {
    try { return await task() } catch (error) {
      // A refusal is the runner's own words; any other error's text is left out, as it could quote a path or a secret.
      return `Refused: ${error instanceof LoopRefusal ? error.message : 'the loop runner failed on this request'}`
    }
  }
}
