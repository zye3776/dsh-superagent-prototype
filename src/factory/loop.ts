/**
 * The loop runner: how the super agent starts bmad-loop for a batch of epics the owner agreed (the factory's architecture AD-12).
 * The super agent's model never writes a command. In its main session it has two tools, `agree_batch` and `start_loop`, and names only epics with
 * them. The runner fills a row of the factory's fixed command table (`lib/dist/loopCommands.js`, loaded beside the job log's built file) with that
 * name, runs it from this plugin's own code, never through a shell of its own, and writes each step to the job log through the job's one recorder
 * (`FactoryJob`): the batch (`batch_agreed`), each command it ran (`loop_command`) and each Orca tab it opened (`session_start`, with the tab's handle).
 * - A run starts only for an epic on the newest batch the owner agreed in this job, in the job's home project: the listed project DSH was started in.
 *   The model never names a project or a path.
 * - A run opens in a new Orca tab of that project, so the owner sees it and can type into it. The runner closes only tabs it opened, by their handle.
 * - So far the table has the `run` row and the tab `close` row. Checks before a run, a watcher, blockers and the report are later stories.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ExecFileRunner, type OrcaRunner } from './talk.ts'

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

/** The factory's command table, loaded once from its built file. Without a loadable file every request is refused. */
export class LoopTable {
  /** The built file's name, beside the job log's built file (`lib/dist/jobLog.js`). */
  static readonly FILE = 'loopCommands.js'
  readonly modulePath: string | undefined
  private loaded: Promise<LoopCommandsModule> | undefined
  constructor(modulePath: string | undefined) { this.modulePath = modulePath }

  /** The table beside `recordsModule`, the configured job log file; none when that is not configured. */
  static beside(recordsModule: string | undefined): LoopTable {
    if (recordsModule === undefined || !isAbsolute(recordsModule)) return new LoopTable(undefined)
    return new LoopTable(recordsModule.replace(/[^/]+$/, LoopTable.FILE))
  }

  /** The table, and the two helpers of its class. Rejects with `LoopRefusal` when the file is missing or does not export `LoopCommands`. */
  async module(): Promise<LoopCommandsModule> {
    if (this.modulePath === undefined) throw new LoopRefusal('The factory\'s command table is not configured (recordsModule is not set), so no loop command runs')
    this.loaded ??= import(pathToFileURL(this.modulePath).href).then((module: Partial<LoopCommandsModule>) => {
      const Class = module.LoopCommands
      if (typeof Class !== 'function' || typeof Class.titleOf !== 'function' || typeof Class.shellText !== 'function') throw new Error('no LoopCommands')
      return module as LoopCommandsModule
    })
    try { return await this.loaded } catch {
      this.loaded = undefined
      throw new LoopRefusal('The factory\'s command table could not be loaded, so no loop command runs')
    }
  }
}

/** What the runner tells the job log (`FactoryJob` in `job.ts`). */
export interface LoopJob {
  homeProject(): Promise<string | undefined>
  batchAgreed(project: string, epics: readonly string[]): Promise<void>
  loopCommand(project: string, command: string, ms?: number): Promise<void>
  sessionStarted(project: string, handle: string): Promise<void>
}

/** A run the runner started: the epic, the command as it was run and the Orca tab it runs in. */
export interface StartedRun { epic: string; command: string; handle: string; project: string }

export interface LoopRunnerOptions {
  job: LoopJob
  table: LoopTable
  /** The `orca` program (`OrcaLauncher.find`), or `undefined` when none was found. */
  orca: string | undefined
  runner?: OrcaRunner
  now?: () => number
}

/**
 * Starts bmad-loop runs for the batch the owner agreed. One runner serves one job: it keeps the newest batch of that job and the handles of the tabs
 * it opened, in memory.
 */
export class LoopRunner {
  static readonly MAX_EPICS = 20
  static readonly ORCA_MS = 60_000
  private readonly job: LoopJob
  private readonly table: LoopTable
  private readonly orca: string | undefined
  private readonly runner: OrcaRunner
  private readonly now: () => number
  private batch: readonly string[] | undefined
  /** The run tabs this runner opened and has not closed, by handle. */
  private readonly opened = new Map<string, StartedRun>()
  /** One request at a time, so two calls cannot both pass a check before either is recorded. */
  private chain: Promise<unknown> = Promise.resolve()

  constructor(options: LoopRunnerOptions) {
    this.job = options.job
    this.table = options.table
    this.orca = options.orca
    this.runner = options.runner ?? new ExecFileRunner()
    this.now = options.now ?? Date.now
  }

  /** The newest agreed batch, in its order; `undefined` before the owner agreed one. */
  get agreed(): readonly string[] | undefined { return this.batch }
  /** The runs started and not closed. */
  get running(): StartedRun[] { return [...this.opened.values()] }

  /** Records `epics` as the batch the owner agreed, in their order, replacing any earlier batch. Each must be a plain epic name, once. */
  agree(epics: unknown): Promise<readonly string[]> {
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
      const batch = Object.freeze([...epics as string[]])
      await this.job.batchAgreed(project, batch)
      this.batch = batch
      return batch
    })
  }

  /**
   * Starts `bmad-loop run --epic <epic>` in a new Orca tab of the job's project, for an epic on the agreed batch. Refuses an epic off the batch, any
   * request before a batch, and an epic whose run this job already started and has not closed, so a repeated call opens no second tab. Checking for
   * a live run in the project, and closing a finished one, are a later story's. The command is recorded whether or not Orca opened the tab.
   */
  start(epic: unknown): Promise<StartedRun> {
    return this.serial(async () => {
      if (this.batch === undefined) throw new LoopRefusal('No batch is agreed in this job yet, so no run starts')
      if (typeof epic !== 'string' || !this.batch.includes(epic)) throw new LoopRefusal(`That epic is not on the agreed batch (${this.batch.join(', ')}), so no run starts`)
      const live = this.running.find(run => run.epic === epic)
      if (live !== undefined) throw new LoopRefusal(`This job already started a run of ${epic} (Orca tab ${live.handle}), so no second one starts`)
      const { LoopCommands } = await this.table.module()
      const table = new LoopCommands()
      const run = LoopRunner.refused(() => table.fill('run', { epic }))
      const project = await this.project()
      const argv = LoopRunner.refused(() => table.tabOpen(project, LoopCommands.titleOf(run), run.argv))
      const command = LoopCommands.shellText(run.argv)
      const orca = this.program()
      const started = this.now()
      const result = await this.runner.run(orca, argv.slice(1), LoopRunner.ORCA_MS)
      const handle = result.ok ? LoopRunner.handleOf(result.stdout) : undefined
      const failure = !result.ok ? LoopRunner.firstLine(result.error) : handle === undefined ? 'Orca gave no terminal handle' : undefined
      await this.job.loopCommand(project, failure === undefined ? command : `${command} (not started: ${failure})`, this.now() - started)
      if (failure !== undefined || handle === undefined) throw new LoopRefusal(`Orca could not open the run's tab: ${failure}`)
      await this.job.sessionStarted(project, handle)
      const opened: StartedRun = { epic, command, handle, project }
      this.opened.set(handle, opened)
      return opened
    })
  }

  /** Closes the tab `handle`, which this runner opened, with the table's `close` row. Refuses any other handle. */
  close(handle: unknown): Promise<void> {
    return this.serial(async () => {
      const run = typeof handle === 'string' ? this.opened.get(handle) : undefined
      if (run === undefined) throw new LoopRefusal('That tab was not opened by this job\'s loop runner, so it is not closed')
      const { LoopCommands } = await this.table.module()
      const close = LoopRunner.refused(() => new LoopCommands().fill('close', { handle }))
      const orca = this.program()
      const started = this.now()
      const result = await this.runner.run(orca, close.argv.slice(1), LoopRunner.ORCA_MS)
      const command = LoopCommands.shellText(close.argv)
      await this.job.loopCommand(run.project, result.ok ? command : `${command} (failed: ${LoopRunner.firstLine(result.error)})`, this.now() - started)
      if (!result.ok) throw new LoopRefusal(`Orca could not close the tab: ${LoopRunner.firstLine(result.error)}`)
      this.opened.delete(run.handle)
    })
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
  static handleOf(answer: string): string | undefined {
    try {
      const handle = (JSON.parse(answer) as { result?: { terminal?: { handle?: unknown } } } | null)?.result?.terminal?.handle
      return typeof handle === 'string' && /^term_[A-Za-z0-9-]{1,100}$/.test(handle) ? handle : undefined
    } catch { return undefined }
  }
  private static firstLine(text: string): string { return text.split(/\r?\n/)[0]!.trim().slice(0, 200) }
}

/** The parts of a DSH agent the tools use. */
interface ToolAgent {
  id: string
  session: { id: string }
  ctx: { tools: { register(tool: unknown): unknown } }
}

/**
 * The super agent's two loop tools, on every DSH agent but the factory's judges; each answers only in the main session (`MainSessionWatch`), so a
 * judge, a subagent or another session the owner opened cannot agree a batch or start a run.
 */
export class LoopTools {
  static readonly AGREE = 'agree_batch'
  static readonly START = 'start_loop'
  static readonly AGREE_DESCRIPTION = 'Record the batch of epics the owner agreed, in the agreed order. Call it only after the owner said yes to that'
    + ' list in their own words in this session. A new call replaces the batch. Each epic is its folder name, such as epic-review-page.'
  static readonly START_DESCRIPTION = 'Start bmad-loop for one epic of the agreed batch: it opens `bmad-loop run --epic <epic>` in a new Orca tab of'
    + ' this job\'s project. Name only the epic; the command is filled by the factory\'s fixed table. An epic off the batch is refused. Start the'
    + ' epics one at a time, in the agreed order, each once its previous run has finished.'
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
  static readonly NOT_MAIN = 'Refused: only the super agent\'s main session runs the build loop.'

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

  /** Registers both tools on `agent`, unless it is a judge or has no session. */
  attach(agent: ToolAgent): void {
    const sessionId = (agent.session as { id?: unknown } | undefined)?.id
    if (typeof sessionId !== 'string' || this.isJudge(sessionId)) return
    const render = (_args: unknown, value: { text: string }) => [{ type: 'text' as const, text: value.text }]
    const output = { schema: { type: 'object', additionalProperties: true }, render }
    agent.ctx.tools.register({ name: LoopTools.AGREE, description: LoopTools.AGREE_DESCRIPTION, parameters: LoopTools.AGREE_PARAMETERS, output,
      execute: async (args: unknown) => ({ text: await this.agree(sessionId, args) }) })
    agent.ctx.tools.register({ name: LoopTools.START, description: LoopTools.START_DESCRIPTION, parameters: LoopTools.START_PARAMETERS, output,
      execute: async (args: unknown) => ({ text: await this.start(sessionId, args) }) })
  }

  /** What `agree_batch` answers the session `sessionId`. It never throws. */
  async agree(sessionId: string, args: unknown): Promise<string> {
    if (!this.isMain(sessionId)) return LoopTools.NOT_MAIN
    return LoopTools.answer(async () => `Batch agreed, in this order: ${(await this.runner.agree(LoopTools.field(args, 'epics'))).join(', ')}.`)
  }
  /** What `start_loop` answers the session `sessionId`. It never throws. */
  async start(sessionId: string, args: unknown): Promise<string> {
    if (!this.isMain(sessionId)) return LoopTools.NOT_MAIN
    return LoopTools.answer(async () => {
      const run = await this.runner.start(LoopTools.field(args, 'epic'))
      return `Started \`${run.command}\` in Orca tab ${run.handle} of ${run.project}.`
    })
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
