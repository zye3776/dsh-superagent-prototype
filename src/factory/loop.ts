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
 * - A judgement call (story 8.8) is decided by the super agent after the decision team gave its views (architecture AD-12, "Clearing a
 *   blocker", step 2): `callTeam` starts a helper whose task the fork writes, a `bmad-party-mode` meeting of the four roles that writes the
 *   options and each member's leaning and view to its result file and decides nothing; `decide` with `meeting` takes the four views from that
 *   file into the decision's `team`, and the PRD, architecture or earlier-decision lines the choice goes against into `contradicts`; `carryOut`
 *   starts a second helper with the recorded decision (edit the spec by the bmad-loop-resolve skill's rules, write `resolution.json`, append the
 *   gist to the epic's memlog, change no planning document); `clear` then re-arms the story with `resolve-resume`, only once the marker is there.
 * - What still comes to the owner (story 8.9; architecture AD-12, "Clearing a blocker", step 3): an action on the never-decide list, a story marked
 *   `hitl`, and a question the super agent judges critical. `waitForOwner` writes the wait as a loop decision line `by` the owner whose choice is the
 *   question behind `LOOP_WAIT_PREFIX`, and clears nothing, so only that story waits while bmad-loop goes on with what it allows. `answerOwner`
 *   records the owner's answer from the dsh session as a line of its own, which `carryOut` and `clear` then act under like any decision; a wait
 *   itself is never acted under. An answer is recorded only from words the owner typed in the main session since the wait (`OwnerMessages`).
 *   For a `hitl` story the answer says who builds it: when the owner does, the carry-out marks the story the owner's, and `finish` with the
 *   answer stops and closes a run that only the owner's story still holds, then starts the batch's next epic; when the factory does, the
 *   carry-out takes the story's `hitl` mark off and bmad-loop builds it. What the owner does in a run's own tab is left alone.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { FactoryRecordFile, LOOP_ANSWER_REASON, LOOP_WAIT_PREFIX, RecordsRefusal, isOwnerWait, waitAnsweredBy, type JobLogLine, type LoopDecision } from './records.ts'
import { ForkSummary } from './fork.ts'
import { LoopReport, type BatchReport, type ReportEpic, type ReportHandover, type ReportMerge, type ReportTab, type ReportTicket } from './report.ts'
import { isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ExecFileRunner, type OrcaRun, type OrcaRunner } from './talk.ts'
import type { DoorCaller } from './door.ts'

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
interface LoopWatchModule {
  LoopWatch: (new () => { pauses(snapshot: LoopSnapshot): LoopPause[] }) & {
    /** Which fork answer a pause reason carries, when it names a technical fork for the owner. A factory built before story 13.6 has none. */
    forkPause?(reason: string | null | undefined): { why: string } | undefined
  }
}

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
  /** The source code folder a command for `project` runs in, told to the door: the session's own folder (a worktree) when it has one. */
  sourceRoot?(project: string): string
  batchAgreed(project: string, epics: readonly string[], sessionId?: string): Promise<void>
  batchStopped(project: string, summary: string): Promise<void>
  loopCommand(project: string, command: string, ms?: number): Promise<void>
  sessionStarted(project: string, handle: string): Promise<void>
  /** Writes the decision's line, then its `loop_decision` job log line; rejects when the decision line was not written. Gives the line as written: the masked one. */
  loopDecided(line: LoopDecision): Promise<LoopDecision>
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
  /** Set when the run was stopped and closed at the owner's answer on a `hitl` story: the story left to the owner. The epic counts as done. */
  ownerStory?: string
}

/**
 * Why a question goes to the owner (story 8.9): a story marked `hitl`, an action on the never-decide list, or a question judged critical; and
 * (story 13.6, architecture AD-15) a technical fork the worker could not settle, which the fork judge handed to the owner or nobody answered.
 */
export type OwnerWhy = 'hitl' | 'never-decide' | 'critical' | 'fork'

/** Who builds a story marked `hitl`, by the owner's answer: the owner themselves, or the factory, which the owner lets build it. */
export type StoryBuilder = 'owner' | 'factory'

/** What the owner typed in the super agent's main session (`MainSessionWatch`): an owner's answer is recorded only from these. */
export interface OwnerMessages {
  /** The messages the owner typed in the main session at or after the time `since` (milliseconds), oldest first; `id` tells two apart. */
  typedSince(since: number): readonly { id: number; text: string }[]
}

export interface LoopRunnerOptions {
  job: LoopJob
  table: LoopTable
  /** The `orca` program (`OrcaLauncher.find`), or `undefined` when none was found. */
  orca: string | undefined
  /** What the owner typed in the main session. Without it no owner's answer can be recorded: `answerOwner` refuses. */
  owner?: OwnerMessages
  runner?: OrcaRunner
  /**
   * The door to the Mac (`door.ts`), when DSH runs in a container copy: every row then goes to the door by its name, its values and the project it is for and nothing runs
   * here, so no `orca` is needed. Without it the rows run on this machine, as on the owner's Mac.
   */
  door?: DoorCaller
  now?: () => number
  /** Waits `ms`; tests give one that does not. */
  sleep?: (ms: number) => Promise<void>
  /** A new id for a loop decision; tests give a fixed one. */
  newId?: () => string
}

/**
 * What the super agent gives `decide` about one blocker: what paused the run, what the decision rests on, the ways weighed, the way taken and why.
 * For a judgement call also the team meeting it heard (`meeting`, a helper number), which of the meeting's options the choice is (`option`, 0 for a
 * way none of them named), why it goes against the team's majority when it does (`against_team`), and the lines the choice contradicts.
 */
export interface BlockerDecision {
  story?: string | null; blocker: string; background: string; options?: string[]; choice: string; reason: string
  meeting?: number; option?: number; against_team?: string; contradicts?: string[]
}

/** What a team meeting's result file says: the options it listed, in order, and each member's leaning (an option's number) and view. */
export interface TeamMeeting { options: string[]; team: { role: LoopTeamRole; option: number; view: string }[] }

/** A role of the decision team, as the factory's `LoopDecisionSchema.ROLES` names it. */
export type LoopTeamRole = LoopDecision['team'][number]['role']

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

/** What `startHelper` gives an `OpenHelper` (`task`), and what `callTeam` (`meeting`) and `carryOut` (`carry-out`) give theirs. */
export type HelperKind = 'task' | 'meeting' | 'carry-out'

/** The helper session this job has open: its number, the run and epic whose operator folder holds its files, its task, and its tab. */
export interface OpenHelper {
  number: number
  /** What the helper is for, read back from its task file's first line after a restart; a plain task when that line is not the fork's. */
  kind?: HelperKind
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

/** The factory's record files in a project's `.factory/` that the runner reads, read only. */
const FactoryFiles = { DECISIONS: 'loop-decisions.jsonl', HANDOVERS: 'handovers.jsonl' } as const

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
  static readonly CLEARING = ['resume', 'resume-accept-baseline', 'resolve-reverify', 'confirm', 'resolve-resume', 'resolve-abandon']
  /** The clearing rows that act on one story, and so need it. */
  static readonly STORY_ROWS = ['resolve-reverify', 'confirm', 'resolve-resume', 'resolve-abandon']
  /** The decision team, in the order its views are written (the factory's `LoopDecisionSchema.ROLES`), with the persona party mode gives each. */
  static readonly TEAM: readonly { role: LoopTeamRole; who: string }[] = [
    { role: 'architect', who: 'the architect (Winston)' },
    { role: 'product_owner', who: 'the product owner (Sofia)' },
    { role: 'developer', who: 'the developer (Amelia)' },
    { role: 'product_manager', who: 'the product manager (John)' },
  ]
  /** How many members leaning to one option make a majority the super agent must answer when it goes against it. */
  static readonly MAJORITY = 3
  /** The first words of a task file the fork wrote for a team meeting and for carrying a decision out; `restore` reads them back. */
  static readonly MEETING_TITLE = '# Team meeting'
  static readonly CARRY_OUT_TITLE = '# Carry out decision'
  /** The largest meeting result file that is read, and the most lines a decision may name as contradicted. */
  static readonly MEETING_BYTES = 100_000
  static readonly MAX_CONTRADICTS = 10
  static readonly READS = ['status', 'diagnose', 'confirm-list', 'decisions-list']
  /** How much of a read, and of the end of the run's `ATTENTION` file, is told. */
  static readonly READ_CHARS = 8_000
  static readonly ATTENTION_CHARS = 4_000
  /** The longest field of a decision, and the most options. */
  static readonly DECISION_CHARS = 4_000
  static readonly MAX_OPTIONS = 10
  /** How much of a meeting's option is quoted where a decision line names it by its text. */
  static readonly OPTION_CHARS = 200
  /** How often, and how far apart, `status --json` is read after a clearing command to see the run move again. */
  /** The refusal for acting under a wait's own id. */
  static readonly WAITS = 'That id is a wait for the owner\'s answer, which nothing acts on: when the owner answers in this session, record it with answer_owner and act under the answer\'s id'
  /** The first sentence of a wait's reason, for each reason it goes to the owner; `whyOf` reads it back from a line, after a restart too. */
  static readonly OWNER_WHY: Readonly<Record<OwnerWhy, string>> = {
    hitl: 'The story is marked for a person (hitl): bmad-loop never builds it, so it is the owner\'s.',
    'never-decide': 'It asks for an action on the never-decide list (secrets and credentials, cloud sign-ins, agent permission settings), which only the owner takes.',
    critical: 'The super agent judged the question critical, so the owner answers it.',
    fork: LoopReport.FORK_WHY,
  }
  /**
   * The sentence that follows the wait's id in the reason of an answer on a `hitl` story: who builds the story by the owner's answer. `builderOf`
   * reads it back from a line, after a restart too.
   */
  static readonly OWNER_BUILDS: Readonly<Record<StoryBuilder, string>> = {
    owner: 'The owner builds the story themselves.',
    factory: 'The owner lets the factory build the story.',
  }
  /**
   * The two phrases the owner is asked to answer a `hitl` question with: `answerOwner` reads who builds the story from the one their typed
   * message is, never from the super agent.
   */
  static readonly OWNER_PHRASES: Readonly<Record<StoryBuilder, string>> = { owner: 'I build it', factory: 'the factory builds it' }
  /** How the owner is asked to answer a question on a `hitl` story. */
  static readonly ASK_PHRASE = `Ask the owner to type one of these two phrases alone, as their whole message: "${LoopRunner.OWNER_PHRASES.owner}" or "${LoopRunner.OWNER_PHRASES.factory}".`
  /** The option a wait records when the super agent gave none. */
  static readonly OWNER_OPTION = 'The owner answers'
  /** The largest `loop-decisions.jsonl` that `lineOf` reads back after a restart. */
  static readonly DECISIONS_BYTES = 20_000_000
  static readonly MOVE_TRIES = 12
  static readonly MOVE_WAIT_MS = 5_000
  private readonly job: LoopJob
  private readonly table: LoopTable
  private readonly orca: string | undefined
  private readonly owner: OwnerMessages | undefined
  private readonly runner: OrcaRunner
  private readonly door: DoorCaller | undefined
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly newId: () => string
  /** The loop decisions recorded in this job: decision id → the run it was taken for. `clear` acts only under one of them. */
  private readonly decided = new Map<string, string>()
  /** The decisions taken in this session of DSH, whole, by id: `carryOut` hands one to its helper. */
  private readonly decisionLines = new Map<string, LoopDecision>()
  /** The owner's typed messages (`OwnerMessages` ids) already recorded as an answer: one message answers one wait only. */
  private readonly answeredWith = new Set<number>()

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
    this.owner = options.owner
    this.runner = options.runner ?? new ExecFileRunner()
    this.door = options.door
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
   * Records `epics` as the batch the owner agreed, in their order, replacing any earlier batch; refused while a run of this job is live. Each must be a plain epic name, once, and have
   * stories in the project; an epic without any is named as needing planning first, and nothing is recorded. `sessionId` is the main session the owner
   * agreed it in; the line carries it so the loop watcher can wake that session, after a restart too.
   */
  agree(epics: unknown, sessionId?: string): Promise<readonly string[]> {
    return this.serial(async () => {
      // A new batch over a live run would drop that run's waits from the report, and a restart would lose the run.
      const live = this.live
      if (live !== undefined) {
        throw new LoopRefusal(`The run of ${live.epic}${live.run === undefined ? '' : ` (${live.run})`} is still live: finish or stop the current run first, then agree the new batch; nothing was agreed`)
      }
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
   * never listed, or shown as `interrupted` by `bmad-loop list` because its engine died) is closed the same way but starts no next epic. A run that is
   * still going is left as it is.
   * With `ownerAnswer`, the owner's answer (`answerOwner`) that they build a `hitl` story of this run themselves, a run paused because only that story is left
   * is first stopped with the table's `stop` row and then closed as finished: the epic counts as done, the story is left to the owner, and the next
   * epic starts. Refused, with nothing run, for any other id or a run that is still building.
   */
  finish(ownerAnswer?: unknown): Promise<FinishedRun> {
    return this.serial(async () => {
      const live = this.live
      if (live === undefined) throw new LoopRefusal('No run of this job is open, so there is nothing to finish')
      let ownerStory: string | undefined
      if (ownerAnswer !== undefined && ownerAnswer !== null) {
        const answer = live.run === undefined ? undefined : this.lineOf(ownerAnswer, live as StartedRun & { run: string })
        if (answer !== undefined && isOwnerWait(answer)) throw new LoopRefusal(LoopRunner.WAITS)
        const wait = answer === undefined ? undefined : this.waitOf(answer, live as StartedRun & { run: string })
        if (answer === undefined || wait === undefined || LoopRunner.whyOf(wait) !== 'hitl' || answer.story === null) {
          throw new LoopRefusal('owner_answer must be the id answer_owner gave the owner\'s answer on a hitl story of the open run, so nothing was closed')
        }
        const builder = LoopRunner.builderOf(answer)
        if (builder === undefined) throw new LoopRefusal(`${LoopRunner.noBuilder(answer.story)}: nothing was closed`)
        if (builder !== 'owner') {
          throw new LoopRefusal(`The owner lets the factory build story ${answer.story} by that answer, so the run is not closed for them: nothing was closed`)
        }
        ownerStory = answer.story
      }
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
        if (ownerStory !== undefined && !kinds.has('finished')) {
          // Only the owner's story holds the run: bmad-loop has nothing left it may build, so the run is stopped and closed as done.
          if (status?.status !== 'paused' || kinds.has('crashed')) {
            const said = typeof status?.status === 'string' ? `its status is ${status.status}` : 'its status could not be read'
            throw new LoopRefusal(`The run ${live.run} of ${live.epic} is not paused (${said}): close it for the owner only once it pauses with nothing left but their story`)
          }
          // bmad-loop pauses at ticket-tree, on the first ticket in its way, once only tickets the run did not start are left: only then is the
          // owner's story all that holds the run.
          if (status.paused_stage !== 'ticket-tree' || status.paused_story_key !== ownerStory) {
            const show = (value: unknown) => typeof value === 'string' && value !== '' ? value : '-'
            throw new LoopRefusal(`The run ${live.run} of ${live.epic} is not paused with only story ${ownerStory} left (paused at ${show(status.paused_stage)}, story ${show(status.paused_story_key)}): nothing was closed`)
          }
          const stop = await this.oneShot(live.project, LoopCommands, LoopRunner.refused(() => table.fill('stop', { run: live.run })))
          if (!stop.ok) throw new LoopRefusal(`bmad-loop stop failed, so nothing was closed: ${LoopRunner.firstLine(stop.error)}`)
        } else if (!kinds.has('finished')) {
          if (kinds.has('stopped')) ended = 'stopped'
          else if (kinds.has('crashed')) ended = 'crashed'
          // A run whose engine died still reads `in-progress` in its status and `interrupted` in `bmad-loop list`: it is over, as `look` tells it.
          else if (status !== undefined && await this.interrupted(live.project, live.run, LoopCommands, table)) ended = 'crashed'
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
      const done: FinishedRun = {
        epic: live.epic, run: live.run ?? '(none)', closed, problems, batchDone: false, batchStopped: this.batch === undefined,
        ...(ownerStory === undefined ? {} : { ownerStory }),
      }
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

  /** Whether `bmad-loop list` shows `run` as `interrupted` (its engine died). Not when the list cannot be read. */
  private async interrupted(project: string, run: string, LoopCommands: LoopCommandsModule['LoopCommands'], table: LoopCommandTable): Promise<boolean> {
    const listed = await this.oneShot(project, LoopCommands, LoopRunner.refused(() => table.fill('list')))
    const runs = listed.ok ? LoopRunner.runsOf(listed.stdout) : undefined
    return runs?.find(each => each.run_id === run)?.status === 'interrupted'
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
   * A helper whose tab no later `close` closed is taken up again wherever its lines are in the log: also when the batch was stopped, or a newer one
   * agreed, after it started. One that cannot be taken up again has its tab closed, so the log gets its close line and no later restart finds it.
   */
  restore(project: string, history: LoopHistory): Promise<RestoredBatch> {
    return this.serial(async () => {
      if (this.batch !== undefined || this.live !== undefined) return { news: [] }
      const lines = await history.actions(project)
      const at = lines.findLastIndex(line => line.kind === 'batch_agreed')
      if (at < 0) return { news: [] }
      const agreed = lines[at]!
      const after = lines.slice(at + 1)
      const { LoopCommands } = await this.table.module()
      const table = new LoopCommands()
      const textOf = (name: string, values: Record<string, string>): string | undefined => {
        try { return LoopCommands.shellText(table.fill(name, values).argv) } catch { return undefined }
      }
      // The helper is looked for in the whole log, not only since the newest batch: a stopped or replaced batch leaves its helper at work.
      const helperProblem = await this.takeUp(project, LoopCommands, LoopRunner.helperLeft(lines, textOf, this.now()))
      if (after.some(line => line.kind === 'batch_stopped')) return { news: [], ...(helperProblem === undefined ? {} : { problem: helperProblem }) }
      const batch = agreed.summary.split(', ')
      const runTexts = new Map(batch.map(epic => [textOf('run', { epic }), epic] as const))
      if (runTexts.has(undefined) || runTexts.size !== batch.length) {
        return { news: [], problem: `The newest agreed batch in the job log could not be read, so no batch was restored${helperProblem === undefined ? '' : `; ${helperProblem}`}` }
      }
      const started = new Set<string>()
      const news: string[] = []
      let open: StartedRun | undefined
      // The tab command whose `session_start` line, with the tab's handle, comes next.
      let tab: { epic: string; command: string } | { run: string } | { helper: HelperName } | { clearing: true } | undefined
      // The loop decisions recorded since the open run's tab was opened: they were taken for that run.
      let decisions: string[] = []
      for (const line of after) {
        if (line.kind === 'message_in' && line.from === LoopRunner.NEWS_FROM) news.push(line.summary)
        if (line.kind === 'loop_decision' && typeof line.ref === 'string' && open !== undefined) decisions.push(line.ref)
        if (line.kind === 'session_start' && tab !== undefined) {
          if ('clearing' in tab) {
            if (open !== undefined) (open.tabs ??= []).push(line.summary)
          } else if ('helper' in tab) {
            // The helper's tab: `helperLeft` reads it.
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
      if (helperProblem !== undefined) problem = `${problem === undefined ? '' : `${problem}; `}${helperProblem}`
      return {
        ...(this.batch === undefined ? {} : { batch: this.batch }),
        ...(this.batchSession === undefined ? {} : { sessionId: this.batchSession }),
        ...(open === undefined ? {} : { live: open }),
        news,
        ...(problem === undefined ? {} : { problem }),
      }
    })
  }

  /**
   * The helper the job log `lines` left at work: the newest `helper` row whose tab, named by the `session_start` line after it, no later `close`
   * closed (one that worked, or found the tab gone already). `textOf` is the table's own text of a row; `now` stands in for a start time that cannot
   * be read.
   */
  private static helperLeft(
    lines: readonly JobLogLine[], textOf: (name: string, values: Record<string, string>) => string | undefined, now: number,
  ): (HelperName & { handle: string; startedAt: number }) | undefined {
    let helper: (HelperName & { handle: string; startedAt: number }) | undefined
    // The helper row whose `session_start` line, with the tab's handle, comes next.
    let named: HelperName | undefined
    for (const line of lines) {
      if (line.kind === 'session_start' && named !== undefined) {
        const startedAt = Date.parse(line.ts)
        helper = { ...named, handle: line.summary, startedAt: Number.isNaN(startedAt) ? now : startedAt }
        named = undefined
      }
      if (line.kind !== 'loop_command') continue
      const close = helper === undefined ? undefined : textOf('close', { handle: helper.handle })
      if (close !== undefined && [close, `${close} (already closed)`].includes(line.summary)) helper = undefined
      const row = LoopRunner.helperOf(line.summary)
      named = row !== undefined && textOf('helper', { epic: row.epic, run: row.run, number: String(row.number) }) === line.summary ? row : undefined
    }
    return helper
  }

  /**
   * Takes up `helper`, still at work when DSH stopped: a second one stays refused, and the watcher still closes its tab. Returns what went wrong
   * when its files were not found, `undefined` otherwise. Its tab is then closed by its handle, so the job log gets the close line and the next
   * restart does not find the helper again; a close that fails leaves it to the next restart.
   */
  private async takeUp(
    project: string, LoopCommands: LoopCommandsModule['LoopCommands'], helper: (HelperName & { handle: string; startedAt: number }) | undefined,
  ): Promise<string | undefined> {
    if (helper === undefined) return undefined
    try {
      const files = LoopRunner.helperFiles(project, helper)
      this.helper = { ...files, kind: LoopRunner.kindOf(files.taskFile) }
      this.opened.set(helper.handle, this.helper)
      return undefined
    } catch (error) {
      const problem = `helper ${helper.number} (tab ${helper.handle}) was not taken up again: ${LoopRunner.messageOf(error)}`
      try {
        await this.closeHandle(project, LoopCommands, helper.handle)
        return `${problem}; its tab was closed`
      } catch (failure) {
        return `${problem}; ${LoopRunner.messageOf(failure)}`
      }
    }
  }

  /** The helper at work, if any. */
  get helperAtWork(): OpenHelper | undefined { return this.helper }

  /**
   * The report on the newest batch this job agreed (story 8.12), built by `LoopReport` from: the `batch_agreed` line of the job log (`history`) and
   * whether a `batch_stopped` line came after it; each epic's tickets (the `stories` row); the open run's `status --json`; the project's commits (the
   * `merges` row, which lists every commit: bmad-loop's merges, and its in-place story commits when the project works without branches); `.factory/loop-decisions.jsonl` and `.factory/handovers.jsonl`; and the tabs Orca has open (the `terminals` row). Every read is a
   * read: no job log line. A source that cannot be read is named in the report and the rest is still given. With no batch agreed it says so.
   */
  report(history: LoopHistory): Promise<BatchReport> {
    return this.serial(async () => {
      const project = await this.project()
      const lines = await history.actions(project)
      const at = lines.findLastIndex(line => line.kind === 'batch_agreed')
      if (at < 0) return { text: LoopReport.NO_BATCH, figures: { merged: 0, running: 0, left: 0, decisions: 0, needsOwner: 0 } }
      const agreed = lines[at]!
      const batch = agreed.summary.split(', ')
      const stopped = lines.slice(at + 1).some(line => line.kind === 'batch_stopped')
      const { LoopCommands } = await this.table.module()
      const table = new LoopCommands()
      const read = (name: string, values: Record<string, string> = {}) => this.oneShot(project, LoopCommands, LoopRunner.refused(() => table.fill(name, values)), false)
      const unread: string[] = []

      const epics: ReportEpic[] = []
      for (const epic of batch) {
        const answer = await read('stories', { epic })
        const tickets = answer.ok ? LoopRunner.json(answer.stdout)?.tickets : undefined
        if (!Array.isArray(tickets)) {
          unread.push(`the tickets of ${epic} (${answer.ok ? 'the ticket script gave no list' : LoopRunner.firstLine(answer.error)})`)
          epics.push({ epic })
          continue
        }
        epics.push({ epic, tickets: tickets.flatMap(ticket => LoopRunner.ticketOf(ticket)) })
      }

      const live = this.live !== undefined && batch.includes(this.live.epic) ? this.live : undefined
      let status: Record<string, unknown> | undefined
      if (live?.run !== undefined) {
        const answer = await read('status', { run: live.run })
        status = answer.ok ? LoopRunner.json(answer.stdout) : undefined
        if (status === undefined) unread.push(`the status of run ${live.run} (${answer.ok ? 'not JSON' : LoopRunner.firstLine(answer.error)})`)
      }

      let merges: ReportMerge[] | undefined
      const log = await read('merges')
      if (log.ok) merges = log.stdout.split('\n').flatMap(line => LoopReport.mergeOf(line) ?? [])
      else unread.push(`the project's commits (${LoopRunner.firstLine(log.error)})`)

      let open: Set<string> | undefined
      const listed = await read('terminals')
      const terminals = listed.ok ? (LoopRunner.json(listed.stdout)?.result as { terminals?: unknown } | undefined)?.terminals : undefined
      if (Array.isArray(terminals)) open = new Set(terminals.flatMap(each => typeof (each as { handle?: unknown } | null)?.handle === 'string' ? [(each as { handle: string }).handle] : []))
      else unread.push(`Orca's open tabs (${listed.ok ? 'not a terminal list' : LoopRunner.firstLine(listed.error)})`)

      const recorded = LoopRunner.recordLines(project, FactoryFiles.DECISIONS)
      let decisions: LoopDecision[] | undefined
      if (recorded === undefined) unread.push(`.factory/${FactoryFiles.DECISIONS} (not a plain file, too large or unreadable)`)
      else {
        // The lines this session of DSH kept stand in for any the file does not hold yet.
        const byId = new Map<string, LoopDecision>()
        for (const line of recorded) if (LoopRunner.isDecision(line)) byId.set(`${line.decision_id}\u0000${line.ts}`, line)
        for (const line of this.decisionLines.values()) if (![...byId.values()].some(each => each.decision_id === line.decision_id)) byId.set(`${line.decision_id}\u0000${line.ts}`, line)
        decisions = [...byId.values()].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))
      }

      const handed = LoopRunner.recordLines(project, FactoryFiles.HANDOVERS)
      let handovers: ReportHandover[] | undefined
      if (handed === undefined) unread.push(`.factory/${FactoryFiles.HANDOVERS} (not a plain file, too large or unreadable)`)
      else {
        handovers = handed.flatMap(line => typeof line.orca_id === 'string' && typeof line.ts === 'string'
          ? [{ orcaId: line.orca_id, worktree: typeof line.worktree === 'string' ? line.worktree : '(worktree not named)', ts: line.ts, open: open?.has(line.orca_id) }]
          : [])
      }

      const tabs: ReportTab[] = []
      const tab = (handle: string | undefined, what: string) => { if (handle !== undefined && this.opened.has(handle)) tabs.push({ handle, what, open: open?.has(handle) }) }
      if (live !== undefined) {
        tab(live.handle, `the run of ${live.epic}`)
        tab(live.attach, 'its build sessions (bmad-loop attach)')
        for (const handle of live.tabs ?? []) tab(handle, 'a clearing command')
      }
      const helper = this.helper === undefined ? undefined : { number: this.helper.number, handle: this.helper.handle }

      return LoopReport.build({
        batch, agreedAt: agreed.ts, stopped, epics,
        ...(live === undefined ? {} : { live: { ...(live.run === undefined ? {} : { run: live.run }), epic: live.epic, ...(status === undefined ? {} : { status }) } }),
        ...(helper === undefined ? {} : { helper }),
        ...(merges === undefined ? {} : { merges }),
        ...(decisions === undefined ? {} : { decisions }),
        ...(handovers === undefined ? {} : { handovers }),
        tabs, unread,
      })
    })
  }

  /** One entry of `tickets.py status`'s list, as the report reads it; nothing for an entry without a ref. */
  private static ticketOf(value: unknown): ReportTicket[] {
    const ticket = value as Record<string, unknown> | null
    if (typeof ticket?.ref !== 'string') return []
    const text = (key: string) => typeof ticket[key] === 'string' ? ticket[key] as string : ''
    return [{ ref: ticket.ref, title: text('title'), status: text('status'), state: text('state'), hitl: ticket.hitl === true }]
  }
  /** Whether a line of `loop-decisions.jsonl` has the fields the report reads. */
  private static isDecision(line: Record<string, unknown>): line is Record<string, unknown> & LoopDecision {
    return typeof line.decision_id === 'string' && typeof line.ts === 'string' && typeof line.epic === 'string' && typeof line.choice === 'string'
      && typeof line.reason === 'string' && (line.by === 'owner' || line.by === 'super_agent') && Array.isArray(line.contradicts)
      && (line.story === null || typeof line.story === 'string')
  }

  /**
   * Starts a helper for `task`, the super agent's plain words: writes them to `helper-<n>.md` in the operator folder of the open run
   * (`<epic folder>/operator-<run>/`, made if missing; `n` is one more than the highest helper number there) and opens the table's `helper`
   * row in a new Orca tab of the project, which records its `loop_command` and `session_start` lines. The task goes into the file only, never
   * onto a command line. Refused while a helper is at work, with no open run of a known id, or when the epic's folder is not found once.
   */
  startHelper(task: unknown): Promise<OpenHelper> {
    return this.serial(async () => {
      const words = LoopRunner.taskOf(task)
      return this.openHelper('task', name => LoopRunner.taskText(name, words))
    })
  }

  /**
   * Calls the decision team on a judgement call of the open run: starts a helper, as `startHelper` does, whose task the fork writes. It holds a
   * `bmad-party-mode` meeting (`--non-interactive --mode subagent`) of the four roles, gives each the question, the evidence and the planning
   * sections that bear on it, and writes the options and each member's leaning and view to its result file in the shape `meetingOf` reads, deciding
   * nothing. `fields` are the super agent's `question`, `evidence` and, when the pause concerns one, `story`. Refused like `startHelper`, and for a
   * missing question or evidence or a story the table would not take; then nothing is written.
   */
  callTeam(fields: unknown): Promise<OpenHelper> {
    return this.serial(async () => {
      const given = LoopRunner.fieldsOf(fields)
      const question = LoopRunner.filled(given, 'question', 'A team meeting needs the question, in plain words', LoopRunner.DECISION_CHARS)
      const evidence = LoopRunner.filled(given, 'evidence', 'A team meeting needs the evidence: the reason, the ATTENTION text, the spec and code they point at', LoopRunner.TASK_CHARS)
      const story = await this.storyOf(given.story)
      const live = this.openRun()
      const memlog = join(LoopRunner.epicFolder(live.project, live.epic), '.memlog.md')
      return this.openHelper('meeting', name => LoopRunner.meetingText(name, { question, evidence, story, memlog }))
    })
  }

  /**
   * Carries out the decision `decisionId`, recorded by `decide` in this session of DSH for the open run: starts a helper, as `startHelper` does,
   * whose task the fork writes around the super agent's `task`: the decision itself, the bmad-loop-resolve skill's rules for where a spec edit
   * lands, the `resolution.json` to write for the decision's story, the memlog line to append, and that no planning document changes. Refused for
   * an unknown decision, an empty task, or while a helper is at work; then nothing is written.
   */
  carryOut(decisionId: unknown, task: unknown): Promise<OpenHelper> {
    return this.serial(async () => {
      const live = this.openRun()
      const line = this.lineOf(decisionId, live)
      if (line === undefined) {
        throw new LoopRefusal('No decision with that id was recorded for the open run: record it with decide_blocker, then carry it out under its id')
      }
      if (isOwnerWait(line)) throw new LoopRefusal(LoopRunner.WAITS)
      this.notAwaited(live, [line.story], 'carried out')
      const words = LoopRunner.taskOf(task)
      const epicFolder = LoopRunner.epicFolder(live.project, live.epic)
      const marker = line.story === null ? undefined : LoopRunner.resolutionFile(live.project, live.run, line.story)
      const wait = this.waitOf(line, live)
      // What happens to a story marked for a person follows the owner's answer: theirs, or the factory's to build.
      const builder = line.story !== null && wait !== undefined && LoopRunner.whyOf(wait) === 'hitl' ? LoopRunner.builderOf(line) ?? null : undefined
      if (builder === null) throw new LoopRefusal(`${LoopRunner.noBuilder(line.story!)}: nothing was carried out`)
      return this.openHelper('carry-out', name => LoopRunner.carryOutText(name, { line, task: words, epicFolder, marker, builder }))
    })
  }

  /** The task as the super agent gave it; refused when empty or too long. */
  private static taskOf(task: unknown): string {
    if (typeof task !== 'string' || task.trim() === '') throw new LoopRefusal('A helper needs a task: say in plain words what it should do')
    if (task.length > LoopRunner.TASK_CHARS) throw new LoopRefusal(`The task is longer than ${LoopRunner.TASK_CHARS} characters: say it shorter`)
    return task
  }

  /**
   * Starts one helper of `kind` for the open run: writes the task `textOf` gives to `helper-<n>.md` in the run's operator folder (`<epic
   * folder>/operator-<run>/`, made if missing; `n` is one more than the highest helper number there) and opens the table's `helper` row in a new
   * Orca tab of the project, which records its `loop_command` and `session_start` lines. Refused while a helper is at work or with no open run.
   */
  private async openHelper(kind: HelperKind, textOf: (name: HelperName) => string): Promise<OpenHelper> {
    const busy = this.helper
    if (busy !== undefined) {
      throw new LoopRefusal(`Helper ${busy.number} is still at work (Orca tab ${busy.handle}); one helper at a time, so wait until its result is told`)
    }
    if (this.door !== undefined) {
      // A container copy sees the project read-only (the factory's AD-24) and the task file belongs in the project's epic folder.
      throw new LoopRefusal('No helper can start from a container copy yet: a helper\'s task file goes into the project, which a copy sees read-only. The owner or the live super agent takes this blocker')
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
    writeFileSync(files.taskFile, textOf(name), { flag: 'wx' })
    const handle = await this.openTab(live.project, LoopCommands, table, command)
    this.helper = { ...files, kind, handle, startedAt: this.now() }
    this.opened.set(handle, this.helper)
    return this.helper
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
      const what = helper.kind === 'meeting' ? `team meeting (helper ${helper.number})` : helper.kind === 'carry-out' ? `carry-out helper ${helper.number}` : `helper ${helper.number}`
      return { number: helper.number, text: `${what} finished; its tab ${helper.handle} is closed. Its result (${helper.resultFile}):\n${result}${LoopRunner.NEXT[helper.kind ?? 'task']}` }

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
      const given = LoopRunner.fieldsOf(fields)
      const text = (name: string): string => LoopRunner.filled(given, name, `A decision needs ${name}, in plain words`, LoopRunner.DECISION_CHARS, `The decision's ${name}`)
      const meeting = given.meeting === undefined || given.meeting === null ? undefined : this.meetingFor(live, given.meeting)
      const options = given.options
      // With a meeting and no options given, the options it listed are the ones weighed.
      const own = meeting !== undefined && (options === undefined || options === null) ? meeting.options : options
      const weighed = LoopRunner.optionsOf(own)
      const story = await this.storyOf(given.story)
      this.notAwaited(live, [story], 'decided')
      const held = await this.forkHolds(live, story)
      if (held !== undefined) throw new LoopRefusal(LoopRunner.forkRefusal(held, story === null, 'decided'))
      let reason = text('reason')
      if (meeting !== undefined) reason += LoopRunner.againstTeam(meeting, given.option, given.against_team, weighed)
      const contradicts = LoopRunner.contradictsOf(given.contradicts)
      const line: LoopDecision = {
        ts: new Date(this.now()).toISOString(), project: live.project, decision_id: `loop-${this.newId()}`, run: live.run, epic: live.epic, story,
        blocker: text('blocker'), background: text('background'), options: weighed,
        team: LoopRunner.viewsOf(meeting, weighed),
        choice: text('choice'), reason, by: 'super_agent', contradicts, critical: false,
      }
      return this.record(line, live)
    })
  }

  /** The refusal of an action a technical fork for the owner holds: on the story `held` itself, or on the whole run that is paused on it. */
  private static forkRefusal(held: string, wholeRun: boolean, done: string): string {
    const what = wholeRun ? `The run is paused on story ${held}, which is held by a technical fork that went to the owner` : `Story ${held} is held by a technical fork that went to the owner`
    return `${what}, so nothing was ${done}: the fork is the owner's to settle, not yours or the team's. Record it with wait_for_owner, why fork, with the`
      + ' fork\'s question, each option and the reason; when the owner has answered in this session, record it with answer_owner and act under the answer\'s id'
  }

  /**
   * The story a technical fork for the owner holds (architecture AD-15), when an action on `story` of the open run would touch it; `undefined`
   * when none does. `story` is the story the action names, or `null` for an action on the whole run, which touches whatever story the run is
   * paused on. A story is held while the run is paused at `escalation` on it and one of these is true:
   * - the pause reason, read whole from `status --json`, holds one of the factory's fork markers (`LoopWatch.forkPause`); or
   * - the record says so, for a worker that left the marker out: the newest `fork_answer` line of `.factory/actions.jsonl` for the story's title
   *   ends with `ForkSummary.TO_OWNER`, and is newer than the newest line the story has in `loop-decisions.jsonl`, in any run of its epic: a fork
   *   the owner settled in an earlier run holds nothing in this one.
   * Any other pause of the story (a failed check, a spec gap, an environment fault) is not held. A status, a ticket list or an actions file that
   * cannot be read counts as not held. The reads change nothing and write no job log line. `read`, when given, is the run as it was just read,
   * used in place of a new status read.
   */
  private async forkHolds(live: StartedRun & { run: string }, story: string | null, read?: RunRead): Promise<string | undefined> {
    const { LoopCommands } = await this.table.module()
    const table = new LoopCommands()
    const status = read === undefined ? (await this.readNow(live, LoopCommands, table, false)).status : read.status
    const paused = status?.paused_story_key
    if (status?.paused_stage !== 'escalation' || typeof paused !== 'string' || paused === '' || (story !== null && story !== paused)) return undefined

    // The marker, in the raw reason: nothing has clipped it here.
    let LoopWatch: LoopWatchModule['LoopWatch'] | undefined
    try { LoopWatch = (await this.table.watch()).LoopWatch } catch { LoopWatch = undefined }
    if (typeof LoopWatch?.forkPause === 'function' && typeof status.paused_reason === 'string' && LoopWatch.forkPause(status.paused_reason) !== undefined) return paused

    // The record: the newest fork answer for this story went to the owner, and no loop decision line of the story came after it.
    const listed = await this.oneShot(live.project, LoopCommands, LoopRunner.refused(() => table.fill('stories', { epic: live.epic })), false)
    const tickets = listed.ok ? LoopRunner.json(listed.stdout)?.tickets : undefined
    const titles = Array.isArray(tickets) ? tickets.flatMap(ticket => LoopRunner.ticketOf(ticket)).map(ticket => ({ ref: ticket.ref, title: ticket.title.trim() })).filter(ticket => ticket.title !== '') : []
    const title = titles.find(ticket => ticket.ref === paused)?.title
    if (title === undefined) return undefined
    // The fork record has no story key: its summary names the story by the title of the worker's plan (or the plan's file name when the plan has
    // none), then `: ` and the question (`ForkSummary.of`). So the summary must open with exactly this story's title, the colon and the space; and
    // when another story's longer title opens it too (this one titled "X", that one "X: more"), the fork is the other story's, not this one's.
    const opens = (name: string) => `Fork in story ${name}: `
    const fork = LoopRunner.recordLines(live.project, FactoryRecordFile.ACTIONS)?.findLast(line => {
      if (line.kind !== 'fork_answer' || typeof line.summary !== 'string' || !line.summary.startsWith(opens(title))) return false
      const summary = line.summary
      return !titles.some(other => other.title.length > title.length && summary.startsWith(opens(other.title)))
    })
    if (fork === undefined || !(fork.summary as string).endsWith(ForkSummary.TO_OWNER)) return undefined
    const forkAt = typeof fork.ts === 'string' ? Date.parse(fork.ts) : Number.NaN
    if (Number.isNaN(forkAt)) return undefined
    // The story's lines of every run count, not only this run's: a fork an earlier run had, which the owner settled there, is older than they are.
    const times = [...LoopRunner.recordLines(live.project, FactoryFiles.DECISIONS) ?? [], ...this.decisionLines.values()]
      .filter(line => line.epic === live.epic && line.story === paused && typeof line.ts === 'string')
      .map(line => Date.parse(line.ts as string)).filter(at => !Number.isNaN(at))
    return times.every(at => at < forkAt) ? paused : undefined
  }

  /**
   * Writes down a question of the open run that is the owner's, not the super agent's: one loop decision line `by` the owner, whose choice is the
   * question behind `LOOP_WAIT_PREFIX` and whose reason starts with why it is theirs (`OWNER_WHY`); `critical` only for a question judged critical.
   * `fields` are `why`, `question`, `blocker`, `background`, and optionally `options`, `story`, `reason` (more words on why) and, for a critical
   * question the team met on, `meeting`, whose four views go into `team`. For a technical fork (why `fork`) the options are the worker's, each
   * `<id>: <summary>`, and `reason` is why the fork went to the owner; the line has no field of its own for a fork. Nothing is cleared: only this story waits, and bmad-loop goes on with what
   * it allows. Refused, with nothing written, like `decide`.
   */
  waitForOwner(fields: unknown): Promise<LoopDecision> {
    return this.serial(async () => {
      const live = this.openRun()
      const given = LoopRunner.fieldsOf(fields)
      const why = given.why
      if (typeof why !== 'string' || !Object.hasOwn(LoopRunner.OWNER_WHY, why)) {
        throw new LoopRefusal(`A wait for the owner needs why: one of ${Object.keys(LoopRunner.OWNER_WHY).join(', ')}`)
      }
      const text = (name: string): string => LoopRunner.filled(given, name, `A wait for the owner needs ${name}, in plain words`, LoopRunner.DECISION_CHARS, `The wait's ${name}`)
      const question = text('question')
      const meeting = given.meeting === undefined || given.meeting === null ? undefined : this.meetingFor(live, given.meeting)
      const options = given.options === undefined || given.options === null ? meeting?.options ?? [LoopRunner.OWNER_OPTION] : given.options
      const weighed = LoopRunner.optionsOf(options)
      const story = await this.storyOf(given.story)
      const more = typeof given.reason === 'string' && given.reason.trim() !== '' ? ` ${given.reason.trim()}` : ''
      const line: LoopDecision = {
        ts: new Date(this.now()).toISOString(), project: live.project, decision_id: `loop-${this.newId()}`, run: live.run, epic: live.epic, story,
        blocker: text('blocker'), background: text('background'), options: weighed,
        team: LoopRunner.viewsOf(meeting, weighed),
        choice: LoopRunner.clip(`${LOOP_WAIT_PREFIX}${question}`, LoopRunner.DECISION_CHARS),
        reason: LoopRunner.clip(`${LoopRunner.OWNER_WHY[why as OwnerWhy]}${more}`, LoopRunner.DECISION_CHARS),
        by: 'owner', contradicts: [], critical: why === 'critical',
      }
      return this.record(line, live)
    })
  }

  /**
   * Records the owner's answer, given in the dsh session, to the wait `waitId` of the open run: a line of its own, `by` the owner, with the wait's
   * run, epic, story, blocker, background, options, team and `critical`; its choice is the answer and its reason names the wait. The answer is then
   * a decision like any other: `carryOut` and `clear` act under its id.
   * The answer must be one whole message the owner typed in the main session since the wait was written (`OwnerMessages`), compared without
   * case and spacing, and one that answered no other wait. For a wait on a `hitl` story, who builds the story is read from that message
   * (`builderIn`: the whole message is one of `OWNER_PHRASES`) and the reason keeps it (`OWNER_BUILDS`); the super agent cannot give it. Refused,
   * with nothing written, for an id that is no wait of the open run, an empty answer, one too long to record, words that are no such message, or a `hitl` answer whose
   * message does not say who builds the story.
   */
  answerOwner(waitId: unknown, answer: unknown): Promise<LoopDecision> {
    return this.serial(async () => {
      const live = this.openRun()
      const wait = this.lineOf(waitId, live)
      if (wait === undefined || !isOwnerWait(wait)) {
        throw new LoopRefusal('No wait for the owner with that id was recorded for the open run: record the question first with wait_for_owner, then the answer under its id')
      }
      // One wait takes one answer: a second `by: owner` line would be a second decision that could be carried out.
      const waits = this.waitsOf(live)
      const earlier = waits.answers.get(wait.decision_id)
      if (earlier !== undefined) {
        throw new LoopRefusal(`Wait ${wait.decision_id} already has the owner's answer (${earlier}), so nothing was recorded: act under that id. For a new question, record a new wait with wait_for_owner`)
      }
      if (!waits.whole) {
        throw new LoopRefusal(`The decisions of the open run could not all be read back from .factory/${FactoryFiles.DECISIONS}, so it cannot be checked that wait ${wait.decision_id} has no answer yet: nothing was recorded`)
      }
      if (typeof answer === 'string' && answer.trim().length > LoopRunner.DECISION_CHARS) {
        throw new LoopRefusal(`The owner's message is too long to record (more than ${LoopRunner.DECISION_CHARS} characters), so nothing was recorded as their answer: ask the owner to send a shorter message`)
      }
      const words = LoopRunner.filled({ answer }, 'answer', 'The owner\'s answer is needed, in their words', LoopRunner.DECISION_CHARS, 'The owner\'s answer')
      const said = LoopRunner.plain(words)
      const message = (this.owner?.typedSince(Date.parse(wait.ts)) ?? []).find(each => !this.answeredWith.has(each.id) && LoopRunner.plain(each.text) === said)
      if (message === undefined) {
        throw new LoopRefusal('The owner typed no such message in this session since the question was recorded, so nothing was recorded as their answer:'
          + ' give one whole message of theirs exactly as they typed it, not a part of one, and not one already recorded as an answer.'
          + ' When they have not answered here yet, ask them and wait')
      }
      let builds = ''
      if (wait.story !== null && LoopRunner.whyOf(wait) === 'hitl') {
        const builder = LoopRunner.builderIn(message.text)
        if (builder === undefined) {
          throw new LoopRefusal(`The owner's message does not say who builds story ${wait.story}, so nothing was recorded as their answer. ${LoopRunner.ASK_PHRASE}`)
        }
        builds = `${LoopRunner.OWNER_BUILDS[builder]} `
      }
      const line: LoopDecision = {
        ...wait, ts: new Date(this.now()).toISOString(), decision_id: `loop-${this.newId()}`, choice: words,
        reason: LoopRunner.clip(`The owner answered in the session (wait ${wait.decision_id}): ${builds}${words}`, LoopRunner.DECISION_CHARS),
      }
      const recorded = await this.record(line, live)
      this.answeredWith.add(message.id)
      return recorded
    })
  }

  /** `text` as two texts are compared: lower case, one space between words, a curly apostrophe as a plain one. */
  private static plain(text: string): string {
    return text.toLowerCase().replaceAll('’', '\'').split(/\s+/).filter(part => part !== '').join(' ')
  }

  /**
   * Who builds a `hitl` story by `message`, a text the owner typed: the builder whose phrase (`OWNER_PHRASES`) is the whole message, whatever
   * the case, the spacing and a `.` or `!` at its end. `undefined` for any other message: a phrase inside a question or a longer sentence names
   * no builder.
   */
  static builderIn(message: string): StoryBuilder | undefined {
    const said = LoopRunner.plain(message).replace(/[.!\s]+$/, '')
    return (Object.keys(LoopRunner.OWNER_PHRASES) as StoryBuilder[]).find(builder => LoopRunner.OWNER_PHRASES[builder].toLowerCase() === said)
  }

  /** The refusal, by `carryOut` and `finish`, of an answer on the `hitl` story `story` that names no builder, as one recorded before builders were kept. */
  private static noBuilder(story: string): string {
    return `That answer does not say who builds story ${story}: ask the owner again, record their answer with answer_owner, and act under the new id`
  }

  /** Writes `line` through the job (its line in `loop-decisions.jsonl`, then the `loop_decision` job log line) and keeps it for `clear` and `carryOut`. */
  private async record(line: LoopDecision, live: StartedRun & { run: string }): Promise<LoopDecision> {
    let written: LoopDecision
    try { written = await this.job.loopDecided(line) } catch (error) {
      const said = error instanceof RecordsRefusal ? error.message : 'the line could not be appended'
      throw new LoopRefusal(`The decision was not recorded, so nothing may act on it: ${said}`)
    }
    // Only the masked line, the one in the file, is kept and handed on: a helper's task file must never hold text the mask took out.
    const kept = LoopRunner.maskedOf(written, line)
    this.decided.set(line.decision_id, live.run)
    this.decisionLines.set(line.decision_id, kept)
    return kept
  }

  /** The line the job wrote for `asked`, the masked one, checked to be that decision; refused when the job gave none back, and then nothing may act on it. */
  private static maskedOf(written: unknown, asked: LoopDecision): LoopDecision {
    const line = written as Partial<LoopDecision> | null | undefined
    if (line === null || typeof line !== 'object' || line.decision_id !== asked.decision_id || line.run !== asked.run
      || typeof line.choice !== 'string' || typeof line.reason !== 'string' || (line.by !== 'owner' && line.by !== 'super_agent')
      || (line.story !== null && typeof line.story !== 'string')) {
      throw new LoopRefusal('The decision was written, but its masked line was not given back, so nothing may act on it')
    }
    return line as LoopDecision
  }

  /**
   * The waits for the owner of the open run and their answers. The waits are among the decisions recorded for the run (`decided`, each read by
   * `lineOf`: kept in this session, else from the file), the only ones `answerOwner` can answer. The answers are looked for there and in every line
   * of the run in `.factory/loop-decisions.jsonl`, so one the job log lost is still seen. `open` are the waits no answer names yet, `answers` is
   * wait id → the id of its first answer. `whole` is false when a recorded decision could not be read back or the file could not be read: a wait
   * or an answer may then be missing.
   */
  private waitsOf(live: StartedRun & { run: string }): { open: LoopDecision[]; answers: Map<string, string>; whole: boolean } {
    const recorded: LoopDecision[] = []
    let whole = true
    for (const [id, run] of this.decided) {
      if (run !== live.run) continue
      const line = this.lineOf(id, live)
      if (line === undefined) whole = false
      else recorded.push(line)
    }
    const filed = LoopRunner.recordLines(live.project, FactoryFiles.DECISIONS)
    if (filed === undefined) whole = false
    const inFile = (filed ?? []).filter((each): each is Record<string, unknown> & LoopDecision => {
      const line = each as Partial<LoopDecision>
      return line.run === live.run && typeof line.decision_id === 'string' && typeof line.choice === 'string' && typeof line.reason === 'string'
    })
    const answers = new Map<string, string>()
    for (const line of [...recorded, ...inFile]) {
      const waitId = waitAnsweredBy(line)
      if (waitId !== undefined && !answers.has(waitId)) answers.set(waitId, line.decision_id)
    }
    const open = recorded.filter(line => isOwnerWait(line) && !answers.has(line.decision_id))
    return { open, answers, whole }
  }

  /**
   * Refuses an action on `stories` of the open run (`null` is the whole run) while the owner's answer to a wait is still awaited: a wait on one of
   * these stories, or a wait on the whole run, which holds every story. An answered wait holds nothing, so the action under its answer goes on.
   * `done` is the word for what was not done ("decided", "carried out", "cleared"). Also refused when the run's decisions cannot all be read back.
   */
  private notAwaited(live: StartedRun & { run: string }, stories: readonly (string | null)[], done: string): void {
    const waits = this.waitsOf(live)
    const wait = waits.open.find(each => each.story === null || stories.includes(each.story))
    if (wait !== undefined) {
      const where = wait.story === null ? 'a question about the whole run' : `story ${wait.story}`
      throw new LoopRefusal(`The owner's answer is still awaited on ${where} (wait ${wait.decision_id}), so nothing was ${done}:`
        + ' when the owner answers in this session, record it with answer_owner and act under the answer\'s id')
    }
    if (!waits.whole) {
      throw new LoopRefusal(`The decisions of the open run could not all be read back from .factory/${FactoryFiles.DECISIONS}, so it cannot be checked that no answer of the owner is awaited: nothing was ${done}`)
    }
  }

  /** The team's views of a meeting as a decision line keeps them: each starts with the option the member leans to (`leaningTo`). None without a meeting. */
  private static viewsOf(meeting: TeamMeeting | undefined, stored: readonly string[]): LoopDecision['team'] {
    return (meeting?.team ?? []).map(({ role, option, view }) => ({ role, view: LoopRunner.clip(`Leans to ${LoopRunner.leaningTo(meeting!, option, stored)}: ${view}`, LoopRunner.DECISION_CHARS) }))
  }

  /**
   * How a decision line names the meeting's option `option`: `option <number>` when the line's own `stored` options hold the same text under that
   * number. When the super agent gave options of its own, the number would point at another option or at none, so the option's text is named too.
   */
  private static leaningTo(meeting: TeamMeeting, option: number, stored: readonly string[]): string {
    const text = meeting.options[option - 1]!
    return stored[option - 1] === text ? `option ${option}` : `the meeting's option ${option} ("${LoopRunner.clip(text, LoopRunner.OPTION_CHARS)}")`
  }

  /** The options as given: 1 to `MAX_OPTIONS` filled texts, trimmed. */
  private static optionsOf(options: unknown): string[] {
    if (!Array.isArray(options) || options.length === 0 || options.length > LoopRunner.MAX_OPTIONS) {
      throw new LoopRefusal(`A decision needs options: the ways forward you weighed, 1 to ${LoopRunner.MAX_OPTIONS}`)
    }
    return options.map((option, index) => {
      if (typeof option !== 'string' || option.trim() === '') throw new LoopRefusal(`Option ${index + 1} is empty`)
      if (option.length > LoopRunner.DECISION_CHARS) throw new LoopRefusal(`Option ${index + 1} is longer than ${LoopRunner.DECISION_CHARS} characters: say it shorter`)
      return option.trim()
    })
  }

  /**
   * The line of decision `id`, when it was recorded for the open run (`decided`, which `restore` refills after a restart): the one kept in this session
   * of DSH, or else the last line with that id in the project's `.factory/loop-decisions.jsonl`, read only. `undefined` when there is none.
   */
  private lineOf(id: unknown, live: StartedRun & { run: string }): LoopDecision | undefined {
    if (typeof id !== 'string' || this.decided.get(id) !== live.run) return undefined
    const kept = this.decisionLines.get(id)
    if (kept !== undefined) return kept
    const found = LoopRunner.recordLines(live.project, FactoryFiles.DECISIONS)?.findLast(line => {
      const each = line as Partial<LoopDecision>
      return each.decision_id === id && each.run === live.run && typeof each.choice === 'string' && typeof each.reason === 'string'
    }) as LoopDecision | undefined
    if (found !== undefined) this.decisionLines.set(id, found)
    return found
  }

  /**
   * The lines of the project's `.factory/<file>` that read as JSON objects, oldest first, read only; `undefined` when the file is not a plain file, is
   * larger than `DECISIONS_BYTES` or cannot be read. A missing file is no lines.
   */
  private static recordLines(project: string, file: string): Record<string, unknown>[] | undefined {
    const path = join(project, '.factory', file)
    try {
      if (!existsSync(path)) return []
      const stat = lstatSync(path)
      if (!stat.isFile() || stat.size > LoopRunner.DECISIONS_BYTES) return undefined
      return readFileSync(path, 'utf8').split('\n').map(text => LoopRunner.json(text)).filter((line): line is Record<string, unknown> => line !== undefined)
    } catch { return undefined }
  }

  /** Why the wait `line` went to the owner, read from the first sentence of its reason; `undefined` for a line that is no wait. */
  static whyOf(line: Pick<LoopDecision, 'by' | 'choice' | 'reason'>): OwnerWhy | undefined {
    if (!isOwnerWait(line)) return undefined
    return (Object.keys(LoopRunner.OWNER_WHY) as OwnerWhy[]).find(why => line.reason.startsWith(LoopRunner.OWNER_WHY[why]))
  }

  /** Who builds the `hitl` story by the owner's answer `line`, read from the sentence after the wait's id in its reason; `undefined` when it names none. */
  static builderOf(line: Pick<LoopDecision, 'by' | 'choice' | 'reason'>): StoryBuilder | undefined {
    if (waitAnsweredBy(line) === undefined) return undefined
    const said = line.reason.replace(LOOP_ANSWER_REASON, '')
    return (Object.keys(LoopRunner.OWNER_BUILDS) as StoryBuilder[]).find(builder => said.startsWith(LoopRunner.OWNER_BUILDS[builder]))
  }

  /** The wait the owner's answer `line` answers, found by the id its reason names; `undefined` for a line that is no owner's answer. */
  private waitOf(line: LoopDecision, live: StartedRun & { run: string }): LoopDecision | undefined {
    const wait = this.lineOf(waitAnsweredBy(line), live)
    return wait !== undefined && isOwnerWait(wait) ? wait : undefined
  }

  /**
   * Clears a blocker of the open run under the decision `decisionId`, recorded for that run: runs the `CLEARING` row `row` (a tab row opens a tab
   * kept with the run, which `finish` closes), then reads `status --json` every `MOVE_WAIT_MS`, at most `MOVE_TRIES` times, until the run moves:
   * it no longer shows the pause it showed before, or reads running or finished. These reads are not job log lines. `story` is needed by the
   * `resolve-reverify` and `confirm` rows. Refused, with nothing run, without such a decision or for any other row.
   * Refused too while a technical fork for the owner holds the story the row names, or, for a row on the whole run, the story the run is paused
   * on (`forkHolds`), unless the decision is the owner's answer to the fork's wait on that story.
   */
  clear(decisionId: unknown, row: unknown, story?: unknown): Promise<ClearedBlocker> {
    return this.serial(async () => {
      const live = this.openRun()
      if (typeof decisionId !== 'string' || this.decided.get(decisionId) !== live.run) {
        throw new LoopRefusal('No decision with that id was recorded for the open run: record it first with decide_blocker, then clear under its id')
      }
      const decided = this.lineOf(decisionId, live)
      // A line that cannot be read back (after a restart, from a decisions file that is unreadable, too large or lacks it) could be a wait for the owner.
      if (decided === undefined) {
        throw new LoopRefusal(`Decision ${decisionId} could not be read back from .factory/${FactoryFiles.DECISIONS}, so it cannot be checked that it is no wait for the owner: nothing was cleared`)
      }
      if (isOwnerWait(decided)) throw new LoopRefusal(LoopRunner.WAITS)
      this.notAwaited(live, [decided.story, typeof story === 'string' && story !== '' ? story : null], 'cleared')
      if (typeof row !== 'string' || !LoopRunner.CLEARING.includes(row)) throw new LoopRefusal(`clear_blocker runs only ${LoopRunner.CLEARING.join(', ')}`)
      const needsStory = LoopRunner.STORY_ROWS.includes(row)
      if (needsStory && (typeof story !== 'string' || story === '')) throw new LoopRefusal(`${row} needs the story it is for`)
      const values: Record<string, string> = row === 'confirm' ? { story: story as string } : needsStory ? { run: live.run, story: story as string } : { run: live.run }
      const { LoopCommands } = await this.table.module()
      const table = new LoopCommands()
      const command = LoopRunner.refused(() => table.fill(row, values))
      if (row === 'resolve-resume') {
        // Re-arming starts the story again from its spec, so the decision must have been carried out, and its helper be done.
        const busy = this.helper
        if (busy !== undefined) throw new LoopRefusal(`Helper ${busy.number} is still at work (Orca tab ${busy.handle}): wait until its result is told before the story is re-armed`)
        const marker = LoopRunner.resolutionFile(live.project, live.run, command.values.story!)
        if (!LoopRunner.isFile(marker)) {
          throw new LoopRefusal(`No resolution.json for story ${command.values.story} in the run's resolve folder (${marker}): carry the decision out first with carry_out_decision, then re-arm`)
        }
        // bmad-loop leaves the marker in place after a re-arm, so a story that pauses again still has its last one: it must be newer than this decision.
        if (lstatSync(marker).mtimeMs < Date.parse(decided.ts)) {
          throw new LoopRefusal(`The resolution.json for story ${command.values.story} is older than decision ${decisionId}: an earlier pause left it. Carry this decision out first with carry_out_decision, then re-arm`)
        }
      }
      const text = LoopCommands.shellText(command.argv)
      const before = await this.readNow(live, LoopCommands, table)
      // A story a technical fork for the owner holds is cleared only under the owner's answer to the fork's wait on that story: an earlier decision
      // of the story, or a decision on the whole run, must not re-arm, drop or resume past it. A row on another story touches nothing of it.
      const held = await this.forkHolds(live, needsStory ? story as string : null, before)
      if (held !== undefined) {
        const wait = this.waitOf(decided, live)
        if (wait === undefined || LoopRunner.whyOf(wait) !== 'fork' || wait.story !== held) throw new LoopRefusal(LoopRunner.forkRefusal(held, !needsStory, 'cleared'))
      }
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
  private async readNow(live: StartedRun & { run: string }, LoopCommands: LoopCommandsModule['LoopCommands'], table: LoopCommandTable, withList = true): Promise<RunRead> {
    const answer = await this.oneShot(live.project, LoopCommands, LoopRunner.refused(() => table.fill('status', { run: live.run })), false)
    const listed: OrcaRun = withList ? await this.oneShot(live.project, LoopCommands, LoopRunner.refused(() => table.fill('list')), false) : { ok: false, error: 'not read' }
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
    const story = /^bmad-loop resolve \S+ --story (\S+)(?: |$)/.exec(command)?.[1]
    const forStory = story === undefined ? [] : ['resolve-reverify', 'resolve-resume', 'resolve-abandon'].map(name => [name, { run, story }] as [string, Record<string, string>])
    return [['resume', { run }], ['resume-accept-baseline', { run }], ...forStory]
  }

  /** The story a request names, as the table's story place takes it, or `null` for none (an empty story is the model's way of leaving it out). */
  private async storyOf(story: unknown): Promise<string | null> {
    if (story === undefined || story === null || story === '') return null
    const { LoopCommands } = await this.table.module()
    const table = new LoopCommands()
    return String(LoopRunner.refused(() => table.fill('confirm', { story: story as string })).values.story)
  }

  /**
   * The team meeting `number` held for the open run, read from its result file in the run's operator folder. Refused while that helper is still
   * at work, when its task file is not one the fork wrote for a meeting, and when its result is missing, too large or not in the shape (`meetingOf`).
   */
  private meetingFor(live: StartedRun & { run: string }, number: unknown): TeamMeeting {
    if (typeof number !== 'number' || !Number.isInteger(number) || number < 1) throw new LoopRefusal('meeting is the number call_team gave the team\'s helper')
    if (this.helper?.number === number) throw new LoopRefusal(`The team meeting (helper ${number}) is still at work: wait until its result is told`)
    let files: OpenHelper
    try { files = LoopRunner.helperFiles(live.project, { epic: live.epic, run: live.run, number, handle: '', startedAt: 0 }) } catch (error) {
      throw new LoopRefusal(`The team meeting's files were not found: ${LoopRunner.messageOf(error)}`)
    }
    if (LoopRunner.kindOf(files.taskFile) !== 'meeting') throw new LoopRefusal(`Helper ${number} of this run was not a team meeting called with call_team`)
    if (!LoopRunner.isFile(files.resultFile)) throw new LoopRefusal(`Team meeting ${number} wrote no result file (${files.resultFile}): call the team again`)
    if (statSync(files.resultFile).size > LoopRunner.MEETING_BYTES) throw new LoopRefusal(`Team meeting ${number}'s result is larger than ${LoopRunner.MEETING_BYTES} bytes, so it is not read`)
    return LoopRunner.meetingOf(readFileSync(files.resultFile, 'utf8'), number)
  }

  /**
   * The options and the four members' leanings and views in a meeting result. The shape is the one the task file asks for (`## Options` with numbered
   * lines; one `## <role>` section per member, starting `Leans to: <option number>`, then the view), read the way a model writes it: a heading may be
   * `##` or `###`, in any case, with the member's name or a colon (`## Product Owner (Sofia)`); a leaning may be bold or say "toward"; the view may
   * start on the leaning's line; any other heading inside a section stays part of it; an option may be bold, start with "Option", or go on over more
   * lines, and only an option at the start of a line counts. Refused, naming what is missing, when any of it is not there.
   */
  static meetingOf(text: string, number = 0): TeamMeeting {
    const sections = LoopRunner.sectionsOf(text)
    const said = `Team meeting ${number}'s result`
    const options: string[] = []
    for (const line of (sections.get('options') ?? '').split('\n')) {
      const option = /^(?:[-*][ \t]+)?(?:\*\*)?(?:option[ \t]+)?([0-9]+)(?:\*\*)?[.):](?:\*\*)?[ \t]+(.+)$/i.exec(line)
      if (option !== null) {
        if (Number(option[1]) !== options.length + 1) throw new LoopRefusal(`${said} does not number its options 1, 2, 3 in order: call the team again`)
        options.push(option[2]!.trim())
      } else if (line.trim() !== '' && options.length > 0) {
        // A line that is not an option goes on the option above it: its trade-off, or a note under it.
        options[options.length - 1] += ` ${line.trim()}`
      }
    }
    if (options.length === 0) throw new LoopRefusal(`${said} lists no options under "## Options" (numbered lines): call the team again`)
    if (options.length > LoopRunner.MAX_OPTIONS) throw new LoopRefusal(`${said} lists more than ${LoopRunner.MAX_OPTIONS} options`)
    const team = LoopRunner.TEAM.map(({ role }) => {
      const who = `the ${role.replace('_', ' ')}`
      const body = sections.get(role)
      if (body === undefined || body === '') throw new LoopRefusal(`${said} has no view of ${who} (a "## ${role}" section): call the team again`)
      const [first = '', ...rest] = body.split('\n')
      const leaning = /^lean(?:s|ing)?[ \t]+to(?:wards?)?[ \t]*:?[ \t]*(?:option[ \t]*)?#?[ \t]*([0-9]+)\b[ \t]*[.:;,)–—-]*[ \t]*(.*)$/i.exec(first.replace(/[*_`]/g, '').trim())
      const option = leaning === null ? 0 : Number(leaning[1])
      if (option < 1 || option > options.length) throw new LoopRefusal(`${said}: ${who}'s section does not start with "Leans to: <an option's number>": call the team again`)
      const view = [leaning![2]!, ...rest].join('\n').trim()
      if (view === '') throw new LoopRefusal(`${said}: ${who} gave no view: call the team again`)
      return { role, option, view }
    })
    return { options: options.map(option => LoopRunner.clip(option, LoopRunner.DECISION_CHARS)), team }
  }

  /**
   * The sections of a meeting result by what they are (`question`, `options`, `decision`, or a role of the team), each the text under its heading. A
   * heading is one of them when its words name it: `options`, or a role's words or its persona's name (`Product Owner (Sofia)`). The first heading
   * for each counts; any other heading, and a later one for the same, stays in the text of the section it is in. So does a sub-heading of a member's
   * view (a `###` under the member's `##`), whatever it names: another role in it is the member's words, not that role's section.
   */
  private static sectionsOf(text: string): Map<string, string> {
    const sections = new Map<string, string[]>()
    let current: string[] | undefined
    // How many `#` opened the member's view the lines are in; 0 in any other section.
    let memberDepth = 0
    for (const line of text.split('\n')) {
      const heading = /^(#{2,3})[ \t]+(.+?)[ \t]*$/.exec(line)
      const key = heading === null ? undefined : LoopRunner.sectionKey(heading[2]!)
      if (key !== undefined && !sections.has(key) && !(memberDepth > 0 && heading![1]!.length > memberDepth)) {
        current = []
        sections.set(key, current)
        memberDepth = LoopRunner.TEAM.some(({ role }) => role === key) ? heading![1]!.length : 0
      } else current?.push(line)
    }
    return new Map([...sections].map(([key, lines]) => [key, lines.join('\n').trim()]))
  }

  /** What a meeting result's heading names: `question`, `options`, `decision`, a role of the team, or nothing. */
  private static sectionKey(heading: string): string | undefined {
    const words = heading.toLowerCase().replace(/[^a-z]+/g, ' ').trim().split(' ')
    const has = (...wanted: string[]) => wanted.every(word => words.includes(word))
    for (const key of ['question', 'options', 'decision']) if (words[0] === key || (key === 'options' && words[0] === 'option')) return key
    const persona = { architect: 'winston', product_owner: 'sofia', developer: 'amelia', product_manager: 'john' } as const
    return LoopRunner.TEAM.map(({ role }) => role).find(role => has(...role.split('_')) || words.includes(persona[role]))
  }

  /**
   * What the reason gains when the choice goes against the meeting's majority (`MAJORITY` members or more leaning to one option): the super agent's
   * `against` words, refused when missing. Nothing when the choice is that option, or the team had no majority. `option` is the meeting's option the
   * choice is, 0 for a way none of them named. `stored` are the options the decision line keeps, which say how the majority's option is named.
   */
  private static againstTeam(meeting: TeamMeeting, option: unknown, against: unknown, stored: readonly string[]): string {
    if (typeof option !== 'number' || !Number.isInteger(option) || option < 0 || option > meeting.options.length) {
      throw new LoopRefusal(`With a meeting, option says which of its ${meeting.options.length} options your choice is (0 for a way none of them named)`)
    }
    const counts = new Map<number, number>()
    for (const member of meeting.team) counts.set(member.option, (counts.get(member.option) ?? 0) + 1)
    const [majority, count] = [...counts].find(([, votes]) => votes >= LoopRunner.MAJORITY) ?? []
    if (majority === undefined || majority === option) return ''
    if (typeof against !== 'string' || against.trim() === '') {
      throw new LoopRefusal(`${count} of ${meeting.team.length} members lean to option ${majority} and your choice is not it: say why in against_team`)
    }
    if (against.length > LoopRunner.DECISION_CHARS) throw new LoopRefusal(`against_team is longer than ${LoopRunner.DECISION_CHARS} characters: say it shorter`)
    return `\nAgainst the team's majority (${LoopRunner.leaningTo(meeting, majority, stored)}, ${count} of ${meeting.team.length}): ${against.trim()}`
  }

  /** The lines a choice goes against, as the super agent named them; none when left out. */
  private static contradictsOf(value: unknown): string[] {
    if (value === undefined || value === null) return []
    if (!Array.isArray(value) || value.length > LoopRunner.MAX_CONTRADICTS) {
      throw new LoopRefusal(`contradicts is a list of at most ${LoopRunner.MAX_CONTRADICTS} lines, each naming a PRD, architecture or earlier-decision line`)
    }
    return value.map((entry, index) => {
      if (typeof entry !== 'string' || entry.trim() === '') throw new LoopRefusal(`contradicts entry ${index + 1} is empty`)
      if (entry.length > LoopRunner.DECISION_CHARS) throw new LoopRefusal(`contradicts entry ${index + 1} is longer than ${LoopRunner.DECISION_CHARS} characters`)
      return entry.trim()
    })
  }

  /** The request's fields, or none when it is not an object. */
  private static fieldsOf(fields: unknown): Record<string, unknown> {
    return (typeof fields === 'object' && fields !== null && !Array.isArray(fields) ? fields : {}) as Record<string, unknown>
  }

  /** The filled text field `name`, trimmed; refused with `missing` when it is not there, and when longer than `max`. */
  private static filled(given: Record<string, unknown>, name: string, missing: string, max: number, called = name): string {
    const value = given[name]
    if (typeof value !== 'string' || value.trim() === '') throw new LoopRefusal(missing)
    if (value.length > max) throw new LoopRefusal(`${called} is longer than ${max} characters: say it shorter`)
    return value.trim()
  }

  /** bmad-loop's resolution marker for `story` of `run` (`bmad_loop/resolve.py`, `resolution_path`). */
  static resolutionFile(project: string, run: string, story: string): string {
    return join(project, '.bmad-loop', 'runs', run, 'resolve', story, 'resolution.json')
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
    const busy = await this.liveRun(project, LoopCommands, table, before)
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
    // Through the door, Orca is the Mac's and the project is the Mac's folder, which this copy sees under another path, so Orca's list cannot be
    // compared with it here: the door's own tab command names that folder, and a project Orca does not know fails there, in Orca's words.
    if (this.door === undefined && this.orca === undefined) problems.push('Orca\'s command-line tool was not found, so no tab can open')
    else if (this.door === undefined) {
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

  /**
   * The first listed run that is still live, or `undefined`. bmad-loop lists a run that was stopped while it was paused as `paused` (its `runs._classify`
   * checks paused before stopped), so a listed run that is not over has its `status --json` read: one that says `stopped: true` is over. A status that
   * cannot be read leaves the run live, since a live run could not be ruled out. These reads are not job log lines.
   */
  private async liveRun(project: string, LoopCommands: LoopCommandsModule['LoopCommands'], table: LoopCommandTable, runs: readonly ListedRun[]): Promise<ListedRun | undefined> {
    for (const run of runs.filter(each => !LoopRunner.OVER.includes(each.status))) {
      const answer = await this.oneShot(project, LoopCommands, LoopRunner.refused(() => table.fill('status', { run: run.run_id })), false)
      const status = answer.ok ? LoopRunner.json(answer.stdout) : undefined
      if (status?.stopped !== true) return run
    }
    return undefined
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
    const orca = this.door === undefined ? this.program() : undefined
    const started = this.now()
    const result = orca === undefined
      ? await this.door!.call(command.name, command.values, LoopRunner.ORCA_MS, this.sourceRoot(project))
      : await this.runner.run(orca, argv.slice(1), LoopRunner.ORCA_MS)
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
    await this.closeHandle(run.project, LoopCommands, handle as string)
    this.opened.delete(handle as string)
    if (this.helper?.handle === handle) this.helper = undefined
  }

  /** Closes the tab `handle` with the fixed `close` row and records it in the job log of `project`. Refused when Orca could not close it. */
  private async closeHandle(project: string, LoopCommands: LoopCommandsModule['LoopCommands'], handle: string): Promise<void> {
    const close = LoopRunner.refused(() => new LoopCommands().fill('close', { handle }))
    const orca = this.door === undefined ? this.program() : undefined
    const started = this.now()
    const result = orca === undefined
      ? await this.door!.call(close.name, close.values, LoopRunner.ORCA_MS, this.sourceRoot(project))
      : await this.runner.run(orca, close.argv.slice(1), LoopRunner.ORCA_MS)
    const command = LoopCommands.shellText(close.argv)
    // A tab the owner closed by hand is gone already: Orca answers `terminal_handle_stale`, and the tab counts as closed.
    const gone = !result.ok && LoopRunner.firstLine(result.error) === LoopRunner.STALE
    const said = result.ok ? command : gone ? `${command} (already closed)` : `${command} (failed: ${LoopRunner.firstLine(result.error)})`
    await this.job.loopCommand(project, said, this.now() - started)
    if (!result.ok && !gone) throw new LoopRefusal(`Orca could not close the tab ${handle}: ${LoopRunner.firstLine(result.error)}`)
  }

  /**
   * Runs a filled one-shot row as a subprocess in `project`, with the output captured, and records it unless `record` is false (the watcher's reads).
   * `orca` is the program Orca was found at.
   */
  private async oneShot(project: string, LoopCommands: LoopCommandsModule['LoopCommands'], command: FilledLoopCommand, record = true): Promise<OrcaRun> {
    const text = LoopCommands.shellText(command.argv)
    const started = this.now()
    const result = this.door !== undefined
      ? await this.door.call(command.name, command.values, LoopRunner.COMMAND_MS, this.sourceRoot(project))
      : await this.localRun(project, command)
    if (record) await this.job.loopCommand(project, result.ok ? text : `${text} (failed: ${LoopRunner.firstLine(result.error)})`, this.now() - started)
    return result
  }

  /** Runs a filled one-shot row here, in `project`; `orca` is the program Orca was found at. */
  private localRun(project: string, command: FilledLoopCommand): Promise<OrcaRun> {
    const [name, ...args] = command.argv
    const program = name === 'orca' ? this.program() : name!
    return this.runner.run(program, args, LoopRunner.COMMAND_MS, { cwd: project })
  }

  /** Where the door runs a row of `project`: the session's own folder when the job names one (a worktree of the project), else the project. */
  private sourceRoot(project: string): string {
    return this.job.sourceRoot?.(project) ?? project
  }
  private async project(): Promise<string> {
    const project = await this.job.homeProject()
    if (project === undefined) throw new LoopRefusal('This job has no project: neither the folder DSH was started in, its main session, nor the request that started the job names a listed project, so no loop command runs')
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

  /** What the watcher's news adds after a helper's result: the super agent's next step for that kind of helper. */
  static readonly NEXT: Readonly<Record<HelperKind, string>> = {
    task: '',
    meeting: '\nNext: decide_blocker with meeting set to this helper\'s number. Weigh each view against your decision guideline rather than adopting'
      + ' the majority, say which option your choice is, and name in contradicts every PRD, architecture or earlier-decision line it goes against.',
    'carry-out': '\nNext: check the result, then clear_blocker under the decision\'s id (resolve-resume with the story, for an escalated story).',
  }

  /** The task file of a team meeting: the fixed way to hold it, the super agent's question and evidence, and the result's shape. */
  private static meetingText(name: HelperName, ask: { question: string; evidence: string; story: string | null; memlog: string }): string {
    const result = `helper-${name.number}-result.md`
    const roles = LoopRunner.TEAM.map(member => member.who).join(', ')
    const sections = LoopRunner.TEAM.map(({ role }) => `## ${role}\nLeans to: <the number of one option above>\n<the member's view and its reason>\n`).join('\n')
    return [
      `${LoopRunner.MEETING_TITLE} (helper ${name.number}) for ${name.epic}, bmad-loop run ${name.run}`,
      '',
      'The super agent asks the decision team for its views on a judgement call that paused this bmad-loop run. You hold the meeting and write',
      'down what the team said. You decide nothing, and the team does not decide either: the super agent decides afterwards.',
      '',
      '## How to hold it',
      '',
      `1. Run the \`bmad-party-mode\` skill with \`--non-interactive --mode subagent\`, with exactly four members: ${roles}. You chair it and give no view of your own.`,
      `2. Give every member the question, the evidence below, and the planning sections that bear on it: the PRD and the architecture under _bmad-output/, the root CLAUDE.md, and the decisions in the epic's memlog (${ask.memlog}). Ask each to check the evidence against the files rather than echo it, to weigh the options, and to say which one they lean to and why. Then give each the others' views for a second round.`,
      '3. Change no file but the result file: apply no option, edit no spec or plan, run no bmad-loop command, and start no other session.',
      '',
      `Story: ${ask.story ?? 'none (the pause is the whole run\'s)'}`,
      '',
      '## Question',
      '',
      ask.question,
      '',
      '## Evidence',
      '',
      ask.evidence,
      '',
      '## Result',
      '',
      `Write ${result} in this folder in exactly the shape below, then stop. Number the options 1, 2, 3 in order, each with its trade-off. Each member's`,
      'section starts with "Leans to:" and the number of one option, and then gives their view.',
      '',
      '```markdown',
      '## Question',
      '<the question in one plain sentence>',
      '',
      '## Options',
      '1. <an option and its trade-off>',
      '2. <another option and its trade-off>',
      '',
      sections,
      '## Decision',
      'None. The team does not decide; the super agent decides.',
      '```',
      '',
    ].join('\n')
  }

  /** The task file of a carry-out helper: the recorded decision, the super agent's words, and the fixed rules of carrying it out. */
  private static carryOutText(name: HelperName, given: { line: LoopDecision; task: string; epicFolder: string; marker: string | undefined; builder?: StoryBuilder | undefined }): string {
    const { line } = given
    const owner = line.by === 'owner'
    const gist = `(${owner ? 'owner' : 'super agent'}, run ${line.run}, decision ${line.decision_id}) <the choice and its reason, in one line>`
    const rules = [
      ...(given.builder === 'owner' ? [
        `Mark story ${line.story} the owner's: \`uv run --no-cache _bmad/method/scripts/tickets.py mark ${name.epic} ${line.story} in-progress --assignee owner\`, then commit the plan file it names, and nothing else, with a message that says the story is left to the owner. bmad-loop then skips the story and builds what does not wait on it. Build nothing of the story yourself.`,
      ] : []),
      ...(given.builder === 'factory' ? [
        `The owner lets the factory build story ${line.story}: do not mark it theirs, and give it no assignee. Take its hitl mark off instead, so bmad-loop builds it, in these steps. The files are ${join(given.epicFolder, 'tickets', 'tickets.toml')} and, when there is one whose frontmatter sets \`hitl\`, the story's own ticket file in that folder (the file whose frontmatter \`id\` is the story's, not its plan): a ticket file's \`hitl\` wins over the entry's, so both must say false. (1) Run \`git status --porcelain -- <the files>\`: when it prints anything, one of them has a change that is not committed, so stop, change nothing, and say so in your result. (2) Change only the value of \`hitl\` from \`true\` to \`false\`: in the entry of story ${line.story} in \`tickets.toml\`, and in the frontmatter of the ticket file when it sets \`hitl\`. Change nothing else, in these files or any other. (3) Run \`git diff -- <the files>\` and check that exactly those \`hitl\` lines changed, one in each file you edited, and nothing else: when it shows anything else, undo your edit with \`git checkout -- <the files>\`, stop, and say so in your result. (4) Commit only those files (\`git commit <the files>\`) with a message that says the owner lets the factory build the story. (5) Run \`uv run --no-cache _bmad/method/scripts/tickets.py status ${name.epic}\` and say in your result whether the story still shows hitl. Build nothing of the story yourself.`,
      ] : []),
      `If the decision changes the story's spec, edit it where the re-drive will read it, by the rules of the \`bmad-loop-resolve\` skill (its SKILL.md: \`spec_reaches_the_redrive\`, \`redrive_base_ref\`, the special cases). The decision above is the answer that skill waits for from a person: do not ask anyone, and do not decide again. The run's state is in .bmad-loop/runs/${line.run}/.`,
      ...(given.marker === undefined ? [] : [
        `If the story is re-armed after this decision (an escalated story: a spec gap or contradiction, a blocked plan, attempts used up), write bmad-loop's resolution marker ${given.marker} (make its folder if missing; replace a marker already there, which an earlier pause left) in the shape that skill gives: \`story_key\` "${line.story}", \`decision\` the choice in one or two sentences, and \`spec_file\` when you edited one. For any other pause (a checkpoint, a ticket, a story gate) write no marker.`,
      ]),
      `Append the gist to the epic's memlog: \`uv run _bmad/scripts/memlog.py append --workspace ${given.epicFolder} --type decision --text "${gist}"\`.`,
      'Change no planning document: no PRD, architecture, brief, UX, initiative, epic or ticket file, other than what the marking rule above names when there is one. Run no `bmad-loop` command other than one the task above names (such as `bmad-loop sweep --only <DW-id>` or `bmad-loop decisions`), and never `resolve`, `resume`, `run` or `stop`: the super agent re-arms or resumes the run afterwards. Commit only where the skill\'s rules for the spec edit, or the marking rule above when there is one, say so.',
      `Write what you did, file by file, to helper-${name.number}-result.md in this folder, then stop. Start no other session.`,
    ]
    return [
      `${LoopRunner.CARRY_OUT_TITLE} ${line.decision_id} (helper ${name.number}) for ${name.epic}, bmad-loop run ${name.run}`,
      '',
      owner
        ? 'A question that paused this run was the owner\'s, and the owner answered it in the super agent\'s session. Carry their answer out.'
        : 'The super agent decided a judgement call that paused this run, after hearing the decision team. Carry its decision out.',
      '',
      `## The decision (line ${line.decision_id} of .factory/loop-decisions.jsonl)`,
      '',
      `- Blocker: ${line.blocker}`,
      `- Story: ${line.story ?? 'none (the whole run)'}`,
      `- Choice: ${line.choice}`,
      `- Reason: ${line.reason}`,
      '',
      '## What to do',
      '',
      given.task.trim(),
      '',
      '## Rules',
      '',
      ...rules.map((rule, index) => `${index + 1}. ${rule}`),
      '',
    ].join('\n')
  }

  /** What a helper's task file says it is for, from its first line: a meeting, a carry-out, or a plain task (also when it cannot be read). */
  static kindOf(taskFile: string): HelperKind {
    let first = ''
    try { first = readFileSync(taskFile, 'utf8').split('\n', 1)[0] ?? '' } catch {}
    if (first.startsWith(`${LoopRunner.MEETING_TITLE} `)) return 'meeting'
    if (first.startsWith(`${LoopRunner.CARRY_OUT_TITLE} `)) return 'carry-out'
    return 'task'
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
  /** Whether `path` is a regular file itself, not a link to one. */
  private static isFile(path: string): boolean {
    try { return lstatSync(path).isFile() } catch { return false }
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
 * The super agent's ten loop tools, on every DSH agent but the factory's judges; each answers only in the main session (`MainSessionWatch`), so a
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
  static readonly CALL_TEAM = 'call_team'
  static readonly CARRY_OUT = 'carry_out_decision'
  static readonly WAIT = 'wait_for_owner'
  static readonly ANSWER = 'answer_owner'
  static readonly REPORT = 'report_batch'
  /**
   * The line that ends the answer of each tool that changes the run, and each loop watcher message (story 8.12): the owner hears of a start, a pause, a
   * move on, a close and a decision without asking.
   */
  static readonly TELL_OWNER = 'If the owner is in this session, tell them what this changed in one line now, unasked.'
  static readonly REPORT_DESCRIPTION = 'Report on the batch when the owner asks for a report or for progress: the factory reads bmad-loop\'s status,'
    + ' each epic\'s tickets, the commits that finish a story, the loop decisions, the handover sessions and Orca\'s open tabs, and gives the report in a fixed order:'
    + ' the figures, what needs the owner (questions waiting for their answer, decisions that go against the plans with the follow-up each calls'
    + ' for, stories marked for a person, handover sessions waiting for them), then what was built and merged, what is running, what is left,'
    + ' and every decision in one line. Give it to the owner as your answer, in its order, adding nothing before what needs them. No file is kept.'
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
    + ' looked at it. When the owner took a story marked hitl for themselves (its carry-out marked it theirs) and the run then pauses because only that'
    + ' story is left, give owner_answer, the id answer_owner gave: the factory stops the run with `bmad-loop stop`, closes it as done and starts'
    + ' the next epic.'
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
    + ' review page. One decision per pause, even when clearing it takes a helper and a command: keep its id. For a mechanical blocker you clear'
    + ' alone (environment, crash, a confirmation that is not the owner\'s, an epic boundary, attempts left behind) leave meeting out. For a judgement'
    + ' call, first call_team; once its result is told, give meeting (its helper number) and option (which of its options your choice is, 0 for'
    + ' none of them): the factory takes each member\'s view from the meeting\'s result. Decide by your decision guideline, not by counting views;'
    + ' when 3 of the 4 members lean to another option, say why in against_team. Name in contradicts every PRD, architecture or earlier recorded'
    + ' decision line your choice goes against, and take the decision all the same.'
  static readonly CLEAR_DESCRIPTION = 'Clear a blocker of the open run under the id decide_blocker gave, with one row of the factory\'s table: resume'
    + ' (an environment pause once fixed, a crash once fixed, an epic boundary), resume-accept-baseline (a crash, only after a helper read git log'
    + ' <baseline>..HEAD and found only commits to keep), resolve-reverify with the story (an environment fault inside a story, attempts left'
    + ' behind, once fixed), confirm with the story (once its owed action is done), resolve-resume with the story (re-arms a story after a judgement'
    + ' call, once carry_out_decision wrote its resolution.json and its helper is done), resolve-abandon with the story (when the decision is to drop'
    + ' it). Have a helper change any file first. The factory then reads the'
    + ' run\'s status for up to a minute and says whether it moves again; if it does not, read it again before you try anything else.'
  static readonly CALL_TEAM_DESCRIPTION = 'Call the decision team on a judgement call that paused the open run (a spec gap or contradiction, a blocked'
    + ' plan, a checkpoint, a ticket not refined, a tree fault, a story gate, an open sweep question, a story whose attempts are used up): a helper'
    + ' holds a party-mode meeting of the architect, product owner, developer and product manager in a new Orca tab, with permission prompts on,'
    + ' and writes the options and each member\'s view to its result file. The team decides nothing. Give the question in one or two sentences and'
    + ' the evidence complete (the paused reason, the ATTENTION text, the spec and code they point at), as the helper cannot be told anything'
    + ' later. Its result comes to you as a message; then decide with decide_blocker, meeting set to its number. One helper at a time.'
  static readonly CARRY_OUT_DESCRIPTION = 'Carry out a judgement call you recorded with decide_blocker: a helper in a new Orca tab, with permission'
    + ' prompts on, gets the decision as recorded and your task, edits the story\'s spec where bmad-loop\'s re-drive reads it, writes bmad-loop\'s'
    + ' resolution.json for the story, and appends the gist to the epic\'s memlog. It changes no planning document. Say in the task exactly what'
    + ' must change and where. Its result comes to you as a message; then re-arm the story with clear_blocker row resolve-resume. One helper at a time.'
  static readonly WAIT_DESCRIPTION = 'Write down a question of the open run that is the owner\'s, not yours: why hitl (a story marked for a person),'
    + ' never-decide (an action on the never-decide list: writing or sending secrets and credentials, cloud sign-ins, agent permission settings), or'
    + ' critical (a judgement call you judge critical by your decision guideline, after the team met: give meeting), or fork (a technical fork the'
    + ' worker could not settle, which went to the owner or got no answer: give the fork\'s question, options with every option the worker offered,'
    + ' each as `<id>: <summary>`, and reason with why it went to the owner; no team meets). Give the question in plain words'
    + ' the owner can answer without this session, the blocker, the background and the story. It is written to loop-decisions.jsonl by the owner,'
    + ' shows on the review page, and clears nothing: the run goes on as far as bmad-loop lets it (past a hitl story it picks nothing until the'
    + ' story is carried out as their answer says). Then tell the owner the'
    + ' question in this session at once, and for a hitl story ask them to answer with one of the two phrases the tool\'s answer names;'
    + ' when they answer here, record it with answer_owner. Nothing acts under the wait\'s own id.'
  static readonly ANSWER_DESCRIPTION = 'Record the owner\'s answer, given in this session, to a question wait_for_owner wrote down: one whole message'
    + ' of theirs, exactly as they typed it here after the question, not a part of one. The factory checks it against what the owner typed in this'
    + ' session and refuses anything else, and a message already recorded as an answer: never answer for them, and when they have not answered'
    + ' yet, ask and wait. For a story marked hitl the factory reads who builds it from their message, which must be one of the two phrases alone,'
    + ` "${LoopRunner.OWNER_PHRASES.owner}" or "${LoopRunner.OWNER_PHRASES.factory}"; when it is refused, ask them to type one of the two as their whole message. A message of theirs too long to record is refused too: ask them for a shorter one.`
    + ' It is written to loop-decisions.jsonl as the owner\'s decision, and the story goes on: carry it out with carry_out_decision under'
    + ' the answer\'s id (for a hitl story the helper marks the story the owner\'s, or takes its hitl mark off so the factory builds it, as they'
    + ' answered), then clear_blocker under it (resume for a hitl story,'
    + ' resolve-resume or resolve-abandon for an escalated one, confirm once an owed action is done). What the owner did in a run\'s own tab is'
    + ' theirs: leave it, and record no answer for it.'
  static readonly WAIT_PARAMETERS = {
    type: 'object',
    properties: {
      why: { type: 'string', enum: ['hitl', 'never-decide', 'critical', 'fork'], description: 'Why the question is the owner\'s.' },
      question: { type: 'string', minLength: 1, maxLength: LoopRunner.DECISION_CHARS, description: 'The question for the owner, in plain words.' },
      blocker: { type: 'string', minLength: 1, maxLength: LoopRunner.DECISION_CHARS, description: 'What paused the run, in one line.' },
      background: { type: 'string', minLength: 1, maxLength: LoopRunner.DECISION_CHARS, description: 'What the question rests on: the pause, the ATTENTION text, what they point at.' },
      options: { type: 'array', items: { type: 'string', minLength: 1, maxLength: LoopRunner.DECISION_CHARS }, maxItems: LoopRunner.MAX_OPTIONS, description: 'The ways forward the owner can take; left out, the meeting\'s options, or none named.' },
      story: { type: 'string', description: 'The story that waits; leave it out for a question of the whole run.' },
      reason: { type: 'string', maxLength: LoopRunner.DECISION_CHARS, description: 'More words on why it is the owner\'s, when why alone does not say it.' },
      meeting: { type: 'integer', minimum: 1, description: 'For a critical question the team met on: the helper number call_team gave.' },
    },
    required: ['why', 'question', 'blocker', 'background'],
    additionalProperties: false,
  } as const
  static readonly ANSWER_PARAMETERS = {
    type: 'object',
    properties: {
      wait_id: { type: 'string', description: 'The id wait_for_owner gave the question.' },
      answer: { type: 'string', minLength: 1, maxLength: LoopRunner.DECISION_CHARS, description: 'The owner\'s answer: one whole message of theirs, exactly as they typed it in this session.' },
    },
    required: ['wait_id', 'answer'],
    additionalProperties: false,
  } as const
  static readonly FINISH_PARAMETERS = {
    type: 'object',
    properties: { owner_answer: { type: 'string', description: 'Only to close a run that only a story left to the owner still holds: the id answer_owner gave.' } },
    additionalProperties: false,
  } as const
  static readonly CALL_TEAM_PARAMETERS = {
    type: 'object',
    properties: {
      question: { type: 'string', minLength: 1, maxLength: LoopRunner.DECISION_CHARS, description: 'The question the team gives its views on, in plain words.' },
      evidence: { type: 'string', minLength: 1, maxLength: LoopRunner.TASK_CHARS, description: 'What the question rests on: the paused reason, the ATTENTION text, the spec and code they point at.' },
      story: { type: 'string', description: 'The story the pause concerns; leave it out for a pause of the whole run.' },
    },
    required: ['question', 'evidence'],
    additionalProperties: false,
  } as const
  static readonly CARRY_OUT_PARAMETERS = {
    type: 'object',
    properties: {
      decision_id: { type: 'string', description: 'The id decide_blocker gave the decision.' },
      task: { type: 'string', minLength: 1, maxLength: LoopRunner.TASK_CHARS, description: 'What must change, and where, in plain words.' },
    },
    required: ['decision_id', 'task'],
    additionalProperties: false,
  } as const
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
      options: { type: 'array', items: { type: 'string', minLength: 1, maxLength: LoopRunner.DECISION_CHARS }, maxItems: LoopRunner.MAX_OPTIONS, description: 'The ways forward you weighed; with a meeting, leave it out to record the options the meeting listed.' },

      choice: { type: 'string', minLength: 1, maxLength: LoopRunner.DECISION_CHARS, description: 'The way forward you take.' },
      reason: { type: 'string', minLength: 1, maxLength: LoopRunner.DECISION_CHARS, description: 'Why.' },
      story: { type: 'string', description: 'The story the blocker concerns; leave it out for a blocker of the whole run.' },
      meeting: { type: 'integer', minimum: 1, description: 'For a judgement call: the helper number call_team gave the team meeting.' },
      option: { type: 'integer', minimum: 0, maximum: LoopRunner.MAX_OPTIONS, description: 'With meeting: which of its numbered options your choice is; 0 for a way none of them named.' },
      against_team: { type: 'string', maxLength: LoopRunner.DECISION_CHARS, description: 'With meeting: why your choice goes against the option 3 or 4 members lean to.' },
      contradicts: { type: 'array', items: { type: 'string', minLength: 1, maxLength: LoopRunner.DECISION_CHARS }, maxItems: LoopRunner.MAX_CONTRADICTS, description: 'Each PRD, architecture or earlier recorded decision line the choice goes against, named so a reader finds it (for example "PRD FR-3: ...").' },
    },
    required: ['blocker', 'background', 'choice', 'reason'],
    additionalProperties: false,
  } as const
  static readonly CLEAR_PARAMETERS = {
    type: 'object',
    properties: {
      decision_id: { type: 'string', description: 'The id decide_blocker gave for this pause.' },
      row: { type: 'string', enum: LoopRunner.CLEARING, description: 'The row of the factory\'s table to run.' },
      story: { type: 'string', description: 'The story, for resolve-reverify, confirm, resolve-resume and resolve-abandon.' },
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
  private readonly history: LoopHistory | undefined
  /** `history` reads the job log back, for the report; without it `report_batch` refuses. */
  constructor(runner: LoopRunner, isMain: (sessionId: string) => boolean, isJudge: (sessionId: string) => boolean, history?: LoopHistory) {
    this.runner = runner
    this.isMain = isMain
    this.isJudge = isJudge
    this.history = history
  }

  install(ctx: Pick<Context, 'on'>): void {
    ctx.on('agent/created', async ({ agent }) => { this.attach(agent as unknown as ToolAgent); return undefined })
  }

  /** Registers the thirteen tools on `agent`, unless it is a judge or has no session. */
  attach(agent: ToolAgent): void {
    const sessionId = (agent.session as { id?: unknown } | undefined)?.id
    if (typeof sessionId !== 'string' || this.isJudge(sessionId)) return
    const render = (_args: unknown, value: { text: string }) => [{ type: 'text' as const, text: value.text }]
    const output = { schema: { type: 'object', additionalProperties: true }, render }
    const tools: [string, string, unknown, (args: unknown) => Promise<string>][] = [
      [LoopTools.AGREE, LoopTools.AGREE_DESCRIPTION, LoopTools.AGREE_PARAMETERS, args => this.agree(sessionId, args)],
      [LoopTools.START, LoopTools.START_DESCRIPTION, LoopTools.START_PARAMETERS, args => this.start(sessionId, args)],
      [LoopTools.FINISH, LoopTools.FINISH_DESCRIPTION, LoopTools.FINISH_PARAMETERS, args => this.finish(sessionId, args)],
      [LoopTools.STOP, LoopTools.STOP_DESCRIPTION, LoopTools.NO_PARAMETERS, () => this.stop(sessionId)],
      [LoopTools.HELPER, LoopTools.HELPER_DESCRIPTION, LoopTools.HELPER_PARAMETERS, args => this.helper(sessionId, args)],
      [LoopTools.READ, LoopTools.READ_DESCRIPTION, LoopTools.READ_PARAMETERS, args => this.read(sessionId, args)],
      [LoopTools.DECIDE, LoopTools.DECIDE_DESCRIPTION, LoopTools.DECIDE_PARAMETERS, args => this.decide(sessionId, args)],
      [LoopTools.CLEAR, LoopTools.CLEAR_DESCRIPTION, LoopTools.CLEAR_PARAMETERS, args => this.clear(sessionId, args)],
      [LoopTools.CALL_TEAM, LoopTools.CALL_TEAM_DESCRIPTION, LoopTools.CALL_TEAM_PARAMETERS, args => this.callTeam(sessionId, args)],
      [LoopTools.CARRY_OUT, LoopTools.CARRY_OUT_DESCRIPTION, LoopTools.CARRY_OUT_PARAMETERS, args => this.carryOut(sessionId, args)],
      [LoopTools.WAIT, LoopTools.WAIT_DESCRIPTION, LoopTools.WAIT_PARAMETERS, args => this.waitForOwner(sessionId, args)],
      [LoopTools.ANSWER, LoopTools.ANSWER_DESCRIPTION, LoopTools.ANSWER_PARAMETERS, args => this.answerOwner(sessionId, args)],
      [LoopTools.REPORT, LoopTools.REPORT_DESCRIPTION, LoopTools.NO_PARAMETERS, () => this.report(sessionId)],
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
    return LoopTools.answer(async () => LoopTools.news(LoopTools.started(await this.runner.start(LoopTools.field(args, 'epic')))))
  }
  /** What `finish_loop` answers the session `sessionId`. It never throws. */
  async finish(sessionId: string, args?: unknown): Promise<string> {
    if (!this.isMain(sessionId)) return LoopTools.NOT_MAIN
    return LoopTools.answer(async () => LoopTools.news(LoopTools.finished(await this.runner.finish(LoopTools.field(args, 'owner_answer')))))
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

  /** What `call_team` answers the session `sessionId`. It never throws. */
  async callTeam(sessionId: string, args: unknown): Promise<string> {
    if (!this.isMain(sessionId)) return LoopTools.NOT_MAIN
    return LoopTools.answer(async () => {
      const helper = await this.runner.callTeam(args)
      return `The team meets in helper ${helper.number}, Orca tab ${helper.handle}. Its task: ${helper.taskFile}. Its result will come to you as a message; then decide with decide_blocker, meeting ${helper.number}.`
    })
  }
  /** What `carry_out_decision` answers the session `sessionId`. It never throws. */
  async carryOut(sessionId: string, args: unknown): Promise<string> {
    if (!this.isMain(sessionId)) return LoopTools.NOT_MAIN
    return LoopTools.answer(async () => {
      const helper = await this.runner.carryOut(LoopTools.field(args, 'decision_id'), LoopTools.field(args, 'task'))
      return `Helper ${helper.number} carries the decision out in Orca tab ${helper.handle}. Its task: ${helper.taskFile}. Its result will come to you as a message; then re-arm with clear_blocker.`
    })
  }

  /** What `wait_for_owner` answers the session `sessionId`. It never throws. */
  async waitForOwner(sessionId: string, args: unknown): Promise<string> {
    if (!this.isMain(sessionId)) return LoopTools.NOT_MAIN
    return LoopTools.answer(async () => {
      const line = await this.runner.waitForOwner(args)
      const what = line.story === null ? 'The question' : `Story ${line.story}`
      const goesOn = LoopRunner.whyOf(line) === 'hitl'
        ? 'bmad-loop picks no further story of this epic until their answer is carried out'
        : 'the run goes on as far as bmad-loop lets it'
      return LoopTools.news(`Recorded as ${line.decision_id}: ${what} waits for the owner; nothing was cleared, and ${goesOn}.`
        + ` Tell the owner now, in this session, in plain words: ${line.choice.slice(LOOP_WAIT_PREFIX.length)}`
        + (LoopRunner.whyOf(line) === 'hitl' && line.story !== null ? ` ${LoopRunner.ASK_PHRASE}` : '')
        + ` When they answer here, record it with answer_owner, wait_id ${line.decision_id}.`)
    })
  }
  /** What `answer_owner` answers the session `sessionId`. It never throws. */
  async answerOwner(sessionId: string, args: unknown): Promise<string> {
    if (!this.isMain(sessionId)) return LoopTools.NOT_MAIN
    return LoopTools.answer(async () => {
      const line = await this.runner.answerOwner(LoopTools.field(args, 'wait_id'), LoopTools.field(args, 'answer'))
      const builder = LoopRunner.builderOf(line)
      const builds = builder === undefined ? '' : builder === 'owner' ? ' The owner builds it themselves.' : ' The factory builds it: it is not the owner\'s.'
      return LoopTools.news(`The owner's answer is recorded as ${line.decision_id}${line.story === null ? '' : ` for story ${line.story}`}.${builds}`
        + ` Carry it out with carry_out_decision under this id, then clear_blocker under it.`)
    })
  }
  /** What `report_batch` answers the session `sessionId`: the report's text. It never throws. */
  async report(sessionId: string): Promise<string> {
    if (!this.isMain(sessionId)) return LoopTools.NOT_MAIN
    return LoopTools.answer(async () => {
      if (this.history === undefined) throw new LoopRefusal('The job log cannot be read here, so no report can be made')
      return (await this.runner.report(this.history)).text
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
      return LoopTools.news(`Decision recorded as ${line.decision_id} for the run ${line.run} of ${line.epic}${line.story === null ? '' : `, story ${line.story}`}. Clear the blocker under this id.`)
    })
  }
  /** What `clear_blocker` answers the session `sessionId`. It never throws. */
  async clear(sessionId: string, args: unknown): Promise<string> {
    if (!this.isMain(sessionId)) return LoopTools.NOT_MAIN
    return LoopTools.answer(async () => {
      const done = await this.runner.clear(LoopTools.field(args, 'decision_id'), LoopTools.field(args, 'row'), LoopTools.field(args, 'story'))
      const where = done.handle === undefined ? '' : ` in Orca tab ${done.handle}`
      if (done.failed !== undefined) return LoopTools.news(`\`${done.command}\` failed: ${done.failed}. The run is as it was (${done.status}); read it before you try anything else.`)
      return LoopTools.news(done.moved
        ? `Ran \`${done.command}\`${where}. The run moves again: ${done.status}.`
        : `Ran \`${done.command}\`${where}. The run has not moved in ${LoopRunner.MOVE_TRIES * LoopRunner.MOVE_WAIT_MS / 1000} seconds: ${done.status}. Read it again before you try anything else.`)
    })
  }

  /** What `finish_loop` says of a closed run, and what the loop watcher adds when it closed a finished run itself. */
  static finished(done: FinishedRun): string {
    const how = done.ended === undefined ? 'finished' : `ended without finishing (${done.ended})`
    const cleanup = done.ended === 'never-listed' ? '' : 'bmad-loop cleanup ran and '
    const lines = [`The run ${done.run} of ${done.epic} ${how}: ${cleanup}Orca tab(s) ${done.closed.join(', ') || '(none)'} closed.`]
    for (const problem of done.problems) lines.push(`Problem: ${problem}`)
    if (done.ownerStory !== undefined) lines.push(`Story ${done.ownerStory} is left to the owner: the run was stopped at their answer and closed as done.`)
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
  /** `text` with the line that asks the super agent to tell the owner unasked. */
  static news(text: string): string { return `${text}\n${LoopTools.TELL_OWNER}` }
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
