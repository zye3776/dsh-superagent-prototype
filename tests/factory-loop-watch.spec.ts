/**
 * The loop watcher (story 8.5): how the super agent learns of a pause in its bmad-loop run while the owner is away, and how it takes the batch up
 * again after a restart. A scripted world answers the commands (a fake Orca and a fake bmad-loop whose runs can pause, finish or stop), a fake job log
 * keeps the lines in the shape the factory checks and serves them back as the history, a fake delivery stands for DSH's main session, and the timer
 * is the test's own. The factory's built files are stand-ins; when ZEES_FACTORY_DIR says where the factory is, every case runs again with the real
 * `lib/dist` files (the project then holds the factory's own loop settings, and the home folder is a temporary one).
 */
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LoopRefusal, LoopRunner, LoopTable, LoopTools, type LoopJob } from '../src/factory/loop.ts'
import { DshSessionDelivery, LoopWatcher, type SessionDelivery } from '../src/factory/loopwatch.ts'
import { LoopBlockerGuide } from '../src/factory/blockers.ts'
import { MainSessionWatch } from '../src/factory/mainsession.ts'
import type { JobLogLine, LoopDecision } from '../src/factory/records.ts'
import type { OrcaRun, OrcaRunner, RunOptions } from '../src/factory/talk.ts'

const COMMANDS = `const ROWS = {
  validate: ['bmad-loop', 'validate'], list: ['bmad-loop', 'list', '--json'], status: ['bmad-loop', 'status', '<run>', '--json'],
  'confirm-list': ['bmad-loop', 'confirm', '--list', '--json'], 'decisions-list': ['bmad-loop', 'decisions', '--list', '--json'],
  'dry-run': ['bmad-loop', 'run', '--epic', '<epic>', '--dry-run'], cleanup: ['bmad-loop', 'cleanup'], repos: ['orca', 'repo', 'list', '--json'],
  stories: ['uv', 'run', '--no-cache', '_bmad/method/scripts/tickets.py', 'status', '<epic>'],
  run: ['bmad-loop', 'run', '--epic', '<epic>'], attach: ['bmad-loop', 'attach', '<run>'], close: ['orca', 'terminal', 'close', '--terminal', '<handle>', '--tab'],
  helper: ['claude', '--permission-mode', 'default', 'Read the file operator-<run>/helper-<number>.md in the folder of epic <epic>, do what it says, write your result to helper-<number>-result.md beside it, and end.'],
  resume: ['bmad-loop', 'resume', '<run>'], 'resume-accept-baseline': ['bmad-loop', 'resume', '<run>', '--accept-baseline'],
  'resolve-reverify': ['bmad-loop', 'resolve', '<run>', '--story', '<story>', '--reverify'], confirm: ['bmad-loop', 'confirm', '<story>', '--yes', '--reverify'],
  'resolve-resume': ['bmad-loop', 'resolve', '<run>', '--story', '<story>', '--no-interactive', '--resume'],
  'resolve-abandon': ['bmad-loop', 'resolve', '<run>', '--story', '<story>', '--abandon'],
}
const PLACES = { epic: /^[a-z0-9][a-z0-9-]{0,69}$/, handle: /^term_[A-Za-z0-9-]{1,100}$/, run: /^[0-9a-z][0-9a-z-]{0,63}$/, number: /^[1-9][0-9]{0,3}$/, story: /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/ }
const refuse = (text) => { const e = new Error(text); e.name = 'LoopCommandRefusal'; throw e }
export class LoopCommands {
  static titleOf(command) { return 'bmad-loop ' + command.name }
  static shellText(argv) { return argv.join(' ') }
  fill(name, values = {}) {
    const row = ROWS[name]
    if (row === undefined) refuse('"' + name + '" is not a command in the loop runner\\'s table')
    const argv = row.map(arg => arg.replace(/<([a-z]+)>/g, (_mark, place) => {
      const value = values[place]
      if (typeof value !== 'string' || !PLACES[place].test(value)) refuse('The value for ' + place + ' is not a plain ' + place + ' name')
      return value
    }))
    return { name, argv, tab: ['run', 'attach', 'helper', 'resume', 'resume-accept-baseline', 'resolve-reverify', 'resolve-resume', 'resolve-abandon'].includes(name), values: { ...values } }
  }
  tabOpen(root, title, argv) { return ['orca', 'terminal', 'create', '--worktree', 'path:' + root, '--title', title, '--command', argv.join(' '), '--json'] }
}
`
const READY = `export class LoopReadiness { constructor(root) { this.root = root } problems() { return [] } }
export class LoopPollSetting { read() { return { seconds: globalThis.__loopPollSeconds ?? 60 } } }
`
const WATCH = `export class LoopWatch {
  pauses(snapshot) {
    const st = snapshot.status
    if (!st) return [{ kind: 'unreadable', text: 'unreadable status: bmad-loop status --json failed' }]
    const out = []
    if (st.crashed) out.push({ kind: 'crashed', text: 'crashed: ' + (st.crash_error ?? '-') })
    if (st.paused_stage) out.push({ kind: 'paused', ...(st.paused_story_key ? { story: st.paused_story_key } : {}), text: 'paused stage=' + st.paused_stage + ' story=' + (st.paused_story_key ?? '-') + ' reason=' + (st.paused_reason ?? '-') })
    if (snapshot.awaitingOperator > 0) out.push({ kind: 'confirm_pending', text: 'confirm pending=' + snapshot.awaitingOperator })
    if (snapshot.attentionStamp) out.push({ kind: 'attention', text: 'attention updated ' + snapshot.attentionStamp })
    if (st.finished) out.push({ kind: 'finished', text: 'run finished' })
    else if (st.stopped) out.push({ kind: 'stopped', text: 'run stopped' })
    return out
  }
}
`
const standInFolder = mkdtempSync(join(tmpdir(), 'factory-loop-watch-'))
writeFileSync(join(standInFolder, 'loopCommands.js'), COMMANDS)
writeFileSync(join(standInFolder, 'loopReady.js'), READY)
writeFileSync(join(standInFolder, 'loopWatch.js'), WATCH)
afterAll(() => { rmSync(standInFolder, { recursive: true, force: true }) })

const FACTORY = process.env.ZEES_FACTORY_DIR?.trim() ?? ''
const TABLES: [string, string][] = [['stand-in files', join(standInFolder, 'jobLog.js')]]
if (FACTORY !== '') TABLES.push(['the factory\'s real built files', join(FACTORY, 'lib', 'dist', 'jobLog.js')])

/** A job log kept in memory in the factory's line shape; a restarted job shares the same lines under a new job id, as the file would be. */
class FakeJob implements LoopJob {
  readonly lines: JobLogLine[]
  readonly home: string
  private readonly jobId: string
  constructor(home: string, lines: JobLogLine[] = [], jobId = 'job-1') {
    this.home = home
    this.lines = lines
    this.jobId = jobId
  }
  private push(kind: JobLogLine['kind'], project: string, summary: string, extra: Partial<JobLogLine> = {}) {
    this.lines.push({ ts: new Date(1_765_000_000_000 + this.lines.length * 1000).toISOString(), project, job_id: this.jobId, step_id: `step-${this.lines.length}`, kind, summary, ...extra })
  }
  async homeProject() { return this.home }
  async batchAgreed(project: string, epics: readonly string[], sessionId?: string) {
    this.push('batch_agreed', project, epics.join(', '), sessionId === undefined ? {} : { dsh_session_id: sessionId })
  }
  async batchStopped(project: string, summary: string) { this.push('batch_stopped', project, summary) }
  async loopCommand(project: string, command: string, ms?: number) { this.push('loop_command', project, command, ms === undefined ? {} : { ms }) }
  async sessionStarted(project: string, handle: string) { this.push('session_start', project, handle) }
  async loopDecided(line: LoopDecision) { this.push('loop_decision', line.project, `${line.blocker}: ${line.choice}`, { ref: line.decision_id }); return line }
  async messageIn(from: string, text: string) { this.push('message_in', this.home, text, { from, to: 'super agent' }) }
  get news(): string[] { return this.lines.filter(line => line.kind === 'message_in').map(line => line.summary) }
  get commands(): string[] { return this.lines.filter(line => line.kind === 'loop_command').map(line => line.summary) }
}

/** The fake Orca and bmad-loop. A run's state is what `status --json` answers; `run --epic` typed into a new tab adds a running run. */
class World implements OrcaRunner {
  readonly calls: string[] = []
  runs: { run_id: string; status: string }[] = []
  readonly state = new Map<string, Record<string, unknown>>()
  confirm = 0
  failing = new Set<string>()
  /** Tabs closed by hand: closing them again answers as Orca does for a gone tab. */
  gone = new Set<string>()
  private tabs = 0
  readonly project: string
  constructor(project: string) { this.project = project }

  /** Sets the run's state; `status` is the list's status too. */
  set(run: string, fields: Record<string, unknown>) {
    const next = { ...this.state.get(run), ...fields }
    this.state.set(run, next)
    if (typeof next.status === 'string') this.runs = this.runs.map(each => each.run_id === run ? { ...each, status: next.status as string } : each)
  }
  get last(): string { return this.runs.at(-1)!.run_id }

  async run(program: string, args: readonly string[], _ms: number, _options: RunOptions = {}): Promise<OrcaRun> {
    const line = [program, ...args].join(' ')
    this.calls.push(line)
    const rest = args.join(' ')
    if (this.failing.has(rest)) return { ok: false, error: `${line} failed` }
    if (this.gone.has(rest)) return { ok: false, error: 'terminal_handle_stale\nNext step: Terminal handles belong to the Orca server that issued them.' }
    const json = (value: unknown): OrcaRun => ({ ok: true, stdout: JSON.stringify(value) })
    if (program === '/bin/orca' && args[0] === 'terminal' && args[1] === 'create') {
      const typed = args[args.indexOf('--command') + 1] ?? ''
      const resumed = /^bmad-loop (?:resume|resolve) (\S+)/.exec(typed)?.[1]
      if (resumed !== undefined) this.set(resumed, { status: 'running', paused_stage: null, paused_story_key: null, paused_reason: null })
      const epic = /^bmad-loop run --epic (\S+)$/.exec(typed)?.[1]
      if (epic !== undefined) {
        const id = `20261204-00000${this.runs.length}-${epic.slice(-4)}`
        this.runs.push({ run_id: id, status: 'running' })
        this.state.set(id, { status: 'running', finished: false, stopped: false, crashed: false, paused_stage: null, paused_story_key: null })
      }
      return json({ ok: true, result: { terminal: { handle: `term_tab-${++this.tabs}` } } })
    }
    if (program === '/bin/orca' && args[0] === 'terminal' && args[1] === 'close') return json({ ok: true })
    if (program === '/bin/orca' && rest === 'repo list --json') return json({ ok: true, result: { repos: [{ path: this.project }] } })
    if (program === 'uv') return json({ tickets: [{ id: 1 }, { id: 2 }] })
    if (program === 'bmad-loop') {
      if (rest === 'list --json') return json({ schema_version: 1, runs: this.runs, listing_fault: null })
      if (rest === 'validate') return { ok: true, stdout: 'ok' }
      if (rest === 'cleanup') return json({ removed: [] })
      if (rest === 'confirm --list --json') return json({ awaiting: Array.from({ length: this.confirm }, (_, i) => ({ story_key: `1.${i + 1}` })) })
      if (rest === 'decisions --list --json') return json([])
      if (/^run --epic \S+ --dry-run$/.test(rest)) return { ok: true, stdout: 'plan: 2 stories' }
      const status = /^status (\S+) --json$/.exec(rest)?.[1]
      if (status !== undefined) {
        const state = this.state.get(status)
        // bmad-loop's status says in-progress for a run its list shows running.
        return state === undefined ? { ok: false, error: 'no such run' } : json(state.status === 'running' ? { ...state, status: 'in-progress' } : state)
      }
    }
    return { ok: false, error: `the fake world has no answer for ${line}` }
  }
}

/** The main session, as the watcher reaches it: what it was told, or a failure. */
class FakeDelivery implements SessionDelivery {
  readonly told: { session: string; text: string }[] = []
  failure: string | undefined
  async deliver(session: string, text: string) {
    if (this.failure !== undefined) throw new Error(this.failure)
    this.told.push({ session, text })
  }
}

describe.each(TABLES)('the loop watcher with %s', (_name, jobLogFile) => {
  const table = LoopTable.beside(jobLogFile)
  let project: string
  let home: string
  let savedHome: string | undefined
  let world: World
  let delivery: FakeDelivery
  let warnings: string[]
  let adopted: string[]
  /** The timers the watcher set: the time it asked for and what to run. */
  let timers: { ms: number; run: () => void }[]
  let fired = 0
  let cleared: number[]

  /** One run of the plugin: a runner and a watcher on the shared job log lines, as DSH makes them when it starts. */
  const boot = (lines: JobLogLine[] = [], jobId = 'job-1') => {
    const job = new FakeJob(project, lines, jobId)
    const runner = new LoopRunner({ job, table, orca: '/bin/orca', runner: world, sleep: async () => {} })
    const watcher = new LoopWatcher({
      runner, table, job, delivery, history: { actions: async () => job.lines }, home: () => project,
      adopt: id => { adopted.push(id) }, mainSession: () => undefined, warn: message => { warnings.push(message) },
      setTimer: (run, ms) => { timers.push({ ms, run }); return timers.length }, clearTimer: timer => { cleared.push(timer as number) },
    })
    return { job, runner, watcher }
  }
  /** Waits until the watcher has set its next timer, fires it, and waits for that look to end (the watcher then sets the next one): one poll interval. */
  const poll = async () => {
    await vi.waitFor(() => { expect(timers.length).toBeGreaterThan(fired) })
    fired = timers.length
    timers.at(-1)!.run()
    await vi.waitFor(() => { expect(timers.length).toBeGreaterThan(fired) })
  }
  /** A new plugin run starts with no timer of its own yet. */
  const restartTimers = () => {
    timers = []
    fired = 0
  }
  /** A batch agreed in the main session `main-1` and its first epic started. */
  const started = async (runner: LoopRunner) => {
    await new LoopTools(runner, id => id === 'main-1', () => false).agree('main-1', { epics: ['epic-one', 'epic-two'] })
    await runner.start('epic-one')
  }

  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'factory-loop-watch-project-'))
    home = mkdtempSync(join(tmpdir(), 'factory-loop-watch-home-'))
    savedHome = process.env.HOME
    process.env.HOME = home
    // The real files also want the render step's allow rule in the project's settings (story 8.14).
    if (FACTORY !== '') {
      cpSync(join(FACTORY, 'tools', 'loop-policy'), join(project, '.bmad-loop'), { recursive: true })
      mkdirSync(join(project, '.claude'))
      const render = `Bash(uv run --no-cache "${join(project, '_bmad', 'scripts', 'render_skill.py')}" *)`
      writeFileSync(join(project, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: [render] } }))
    } else mkdirSync(join(project, '.bmad-loop'))
    world = new World(project)
    delivery = new FakeDelivery()
    warnings = []
    adopted = []
    cleared = []
    restartTimers()
  })
  afterEach(() => {
    delete (globalThis as { __loopPollSeconds?: number }).__loopPollSeconds
    process.env.HOME = savedHome
    rmSync(project, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  })

  it('says nothing and writes nothing while the run is healthy, and keeps its looks out of the job log', async () => {
    const { job, runner, watcher } = boot()
    await started(runner)
    const lines = job.lines.length
    watcher.start()
    for (let i = 0; i < 3; i++) await poll()
    expect(job.lines.length).toBe(lines)
    expect(delivery.told).toEqual([])
    expect(world.calls.filter(call => call.startsWith(`bmad-loop status ${world.last}`))).toHaveLength(3)
    expect(timers.every(timer => timer.ms === 60_000)).toBe(true)
  })

  it('tells the main session of a pause within two poll intervals, naming its kind and story, and only once', async () => {
    const { job, runner, watcher } = boot()
    await started(runner)
    watcher.start()
    await poll()
    world.set(world.last, { status: 'paused', paused_stage: 'environment', paused_story_key: '1.1', paused_reason: 'environment fault before dev session dispatch' })
    await poll()
    expect(job.news).toHaveLength(1)
    const line = job.lines.findLast(each => each.kind === 'message_in')!
    expect(line).toMatchObject({ from: 'bmad-loop', to: 'super agent' })
    expect(line.summary).toContain(`bmad-loop run ${world.last} of epic-one changed:`)
    expect(line.summary).toContain('- paused (story 1.1): paused stage=environment story=1.1')
    expect(delivery.told).toEqual([{ session: 'main-1', text: line.summary }])
    // Unchanged: nothing more. Cleared, then paused again: told again.
    await poll()
    expect(job.news).toHaveLength(1)
    world.set(world.last, { status: 'running', paused_stage: null, paused_story_key: null })
    await poll()
    world.set(world.last, { status: 'paused', paused_stage: 'environment', paused_story_key: '1.1', paused_reason: 'environment fault before dev session dispatch' })
    await poll()
    expect(job.news).toHaveLength(2)
  })

  it('puts every new pause of one look into one message', async () => {
    const { job, runner, watcher } = boot()
    await started(runner)
    world.confirm = 2
    world.set(world.last, { status: 'paused', paused_stage: 'escalation', paused_story_key: '1.2' })
    watcher.start()
    await poll()
    expect(job.news).toHaveLength(1)
    expect(job.news[0]).toContain('- paused (story 1.2)')
    expect(job.news[0]).toContain('- confirm_pending: confirm pending=2')
  })

  it('closes a finished run itself and starts the next epic, and the message says so', async () => {
    const { job, runner, watcher } = boot()
    await started(runner)
    const first = world.last
    watcher.start()
    world.set(first, { status: 'finished', finished: true })
    await poll()
    expect(job.news).toHaveLength(1)
    expect(job.news[0]).toContain(`bmad-loop run ${first} of epic-one changed:\n- finished: run finished`)
    expect(job.news[0]).toContain('The factory closed it: The run')
    expect(job.news[0]).toContain('Next epic: Started `bmad-loop run --epic epic-two`')
    expect(job.commands).toContain('bmad-loop cleanup')
    expect(runner.running[0]?.epic).toBe('epic-two')
    // The next run is watched: a pause of it is news.
    world.set(world.last, { status: 'paused', paused_stage: 'gate', paused_story_key: '2.1' })
    await poll()
    expect(job.news.at(-1)).toContain(`bmad-loop run ${world.last} of epic-two changed:\n- paused (story 2.1)`)
  })

  it('says in the message when the factory could not close a finished run', async () => {
    const { job, runner, watcher } = boot()
    await started(runner)
    vi.spyOn(runner, 'finish').mockRejectedValue(new LoopRefusal('No run of this job is open, so there is nothing to finish'))
    world.set(world.last, { status: 'finished', finished: true })
    watcher.start()
    await poll()
    expect(job.news).toHaveLength(1)
    expect(job.news[0]).toContain('- finished: run finished\nThe factory could not close it, and tries again at the next look. Refused: No run of this job is open, so there is nothing to finish')
    await poll()
    expect(job.news).toHaveLength(1)
  })

  it('tells once that the status could not be read, after three looks in a row', async () => {
    const { job, runner, watcher } = boot()
    await started(runner)
    world.failing.add(`status ${world.last} --json`)
    watcher.start()
    await poll()
    await poll()
    expect(job.news).toHaveLength(0)
    await poll()
    await poll()
    expect(job.news).toHaveLength(1)
    expect(job.news[0]).toContain('- unreadable: unreadable status')
  })

  it('runs no command while no run is open', async () => {
    const { runner, watcher } = boot()
    await new LoopTools(runner, () => true, () => false).agree('main-1', { epics: ['epic-one'] })
    const calls = world.calls.length
    watcher.start()
    await poll()
    await poll()
    expect(world.calls.length).toBe(calls)
  })

  it('keeps the line and warns once when the main session cannot be reached', async () => {
    const { job, runner, watcher } = boot()
    await started(runner)
    delivery.failure = 'the session could not be found (session/not-found)'
    watcher.start()
    world.set(world.last, { status: 'paused', paused_stage: 'environment', paused_story_key: '1.1' })
    await poll()
    world.set(world.last, { status: 'paused', paused_stage: 'environment', paused_story_key: '1.2' })
    await poll()
    expect(job.news).toHaveLength(2)
    expect(warnings.filter(warning => warning.includes('could not reach the main session main-1'))).toHaveLength(1)
  })

  it('after a restart, takes up the batch, the run and its tabs, repeats no pause and tells the next change', async () => {
    const before = boot()
    await started(before.runner)
    const first = world.last
    const tabs = before.job.lines.filter(line => line.kind === 'session_start').map(line => line.summary)
    before.watcher.start()
    world.set(first, { status: 'paused', paused_stage: 'environment', paused_story_key: '1.1' })
    await poll()
    expect(before.job.news).toHaveLength(1)
    before.watcher.stop()

    // DSH restarts: a new job, runner and watcher on the same job log; the run is still paused.
    restartTimers()
    const after = boot(before.job.lines, 'job-2')
    after.watcher.start()
    await poll()
    expect(after.runner.agreed).toEqual(['epic-one', 'epic-two'])
    expect(after.runner.session).toBe('main-1')
    expect(adopted).toEqual(['main-1'])
    expect(after.runner.running).toEqual([expect.objectContaining({ epic: 'epic-one', run: first, handle: tabs[0], attach: tabs[1] })])
    expect(after.job.news).toHaveLength(1)

    world.set(first, { status: 'finished', finished: true, paused_stage: null, paused_story_key: null })
    await poll()
    expect(after.job.news).toHaveLength(2)
    expect(after.job.news[1]).toContain('- finished: run finished')
    expect(delivery.told.at(-1)).toEqual({ session: 'main-1', text: after.job.news[1] })
    // The restored tabs are the ones closed, and the batch moves on to its second epic.
    expect(world.calls).toContain(`/bin/orca terminal close --terminal ${tabs[0]} --tab`)
    expect(world.calls).toContain(`/bin/orca terminal close --terminal ${tabs[1]} --tab`)
    expect(after.runner.running[0]?.epic).toBe('epic-two')
  })

  it('after a restart, repeats none of the pauses told in earlier messages of the run (review 8-5-review-1 c2-1)', async () => {
    const before = boot()
    await started(before.runner)
    before.watcher.start()
    world.set(world.last, { status: 'paused', paused_stage: 'environment', paused_story_key: '1.1' })
    await poll()
    world.confirm = 1
    await poll()
    expect(before.job.news).toHaveLength(2)
    before.watcher.stop()
    restartTimers()
    const after = boot(before.job.lines, 'job-2')
    after.watcher.start()
    await poll()
    expect(after.job.news).toHaveLength(2)
  })

  it('a read that fails once neither tells "unreadable" nor tells an unchanged pause again; one that lasts is told once (review c1-1, c3-2, c5-2)', async () => {
    const { job, runner, watcher } = boot()
    await started(runner)
    world.confirm = 1
    world.set(world.last, { status: 'paused', paused_stage: 'environment', paused_story_key: '1.1' })
    watcher.start()
    await poll()
    expect(job.news).toHaveLength(1)
    world.failing.add('confirm --list --json')
    await poll()
    world.failing.clear()
    await poll()
    world.failing.add(`status ${world.last} --json`)
    await poll()
    world.failing.clear()
    await poll()
    expect(job.news).toHaveLength(1)
    world.failing.add(`status ${world.last} --json`)
    await poll()
    await poll()
    await poll()
    expect(job.news).toHaveLength(2)
    expect(job.news[1]).toContain('- unreadable:')
    world.failing.clear()
    await poll()
    expect(job.news).toHaveLength(2)
  })

  it('tells of a run whose engine died, which bmad-loop list shows as interrupted while its status still reads in progress (review c5-1)', async () => {
    const { job, runner, watcher } = boot()
    await started(runner)
    watcher.start()
    await poll()
    world.runs = world.runs.map(run => ({ ...run, status: 'interrupted' }))
    await poll()
    expect(job.news).toHaveLength(1)
    expect(job.news[0]).toContain('- crashed:')
    expect(job.news[0]).toContain('interrupted')
  })

  it('tries again to close a finished run whose first close was refused (review c1-3)', async () => {
    const { job, runner, watcher } = boot()
    await started(runner)
    const finish = vi.spyOn(runner, 'finish').mockRejectedValueOnce(new LoopRefusal('The run has not finished (its status could not be read), so nothing was closed'))
    world.set(world.last, { status: 'finished', finished: true })
    watcher.start()
    await poll()
    await poll()
    expect(finish).toHaveBeenCalledTimes(2)
    expect(runner.running[0]?.epic).toBe('epic-two')
  })

  it('stops: clears its timer, and a look under way when it stopped closes nothing and tells nothing (review c3-3)', async () => {
    const { job, runner, watcher } = boot()
    await started(runner)
    const stop = watcher.start()
    world.set(world.last, { status: 'finished', finished: true })
    await vi.waitFor(() => { expect(timers.length).toBe(1) })
    const commands = job.commands.length
    timers[0]!.run()
    stop()
    await new Promise(done => { setTimeout(done, 50) })
    expect(cleared).toEqual([1])
    expect(job.commands.length).toBe(commands)
    expect(job.news).toEqual([])
    expect(timers).toHaveLength(1)
  })

  it('tells the session the owner wrote in when the batch names none', async () => {
    const job = new FakeJob(project)
    const runner = new LoopRunner({ job, table, orca: '/bin/orca', runner: world, sleep: async () => {} })
    const watcher = new LoopWatcher({
      runner, table, job, delivery, history: { actions: async () => job.lines }, home: () => project, adopt: () => {}, mainSession: () => 'owner-1',
      warn: message => { warnings.push(message) }, setTimer: (run, ms) => { timers.push({ ms, run }); return timers.length }, clearTimer: () => {},
    })
    await runner.agree(['epic-one'])
    await runner.start('epic-one')
    world.set(world.last, { status: 'paused', paused_stage: 'gate', paused_story_key: '1.1' })
    watcher.start()
    await poll()
    expect(delivery.told.map(each => each.session)).toEqual(['owner-1'])
  })

  it('looks no more often than a timer can wait, however large loop.poll_seconds is (review c1-7)', async () => {
    ;(globalThis as { __loopPollSeconds?: number }).__loopPollSeconds = 3_000_000
    mkdirSync(join(home, '.config', 'zees-factory'), { recursive: true })
    writeFileSync(join(home, '.config', 'zees-factory', 'settings.toml'), '[loop]\npoll_seconds = 3000000\n')
    const { watcher } = boot()
    watcher.start()
    await vi.waitFor(() => { expect(timers.length).toBe(1) })
    expect(timers[0]!.ms).toBe(2_147_483_647)
  })

  it('after a restart, restores nothing for a batch the owner stopped', async () => {
    const before = boot()
    await started(before.runner)
    await before.runner.stop()
    restartTimers()
    const after = boot(before.job.lines, 'job-2')
    after.watcher.start()
    const calls = world.calls.length
    await poll()
    expect(after.runner.agreed).toBeUndefined()
    expect(after.runner.running).toEqual([])
    expect(adopted).toEqual([])
    expect(world.calls.length).toBe(calls)
  })

  it('after a restart with bmad-loop list unreadable, keeps the batch, takes no run and says why', async () => {
    const before = boot()
    await started(before.runner)
    restartTimers()
    world.failing.add('list --json')
    const after = boot(before.job.lines, 'job-2')
    after.watcher.start()
    await poll()
    expect(after.runner.agreed).toEqual(['epic-one', 'epic-two'])
    expect(after.runner.running).toEqual([])
    expect(warnings.some(warning => warning.includes('so the run of epic-one was not taken up again; the batch was kept'))).toBe(true)
  })

  it('after a restart with bmad-loop list unreadable, keeps a one-epic batch too, and its epic can start again', async () => {
    const before = boot()
    await new LoopTools(before.runner, () => true, () => false).agree('main-1', { epics: ['epic-one'] })
    await before.runner.start('epic-one')
    world.failing.add('list --json')
    const after = boot(before.job.lines, 'job-2')
    await after.watcher.restore()
    expect(after.runner.agreed).toEqual(['epic-one'])
    expect(after.runner.running).toEqual([])
  })

  it('after a restart once every epic ran, has no batch left', async () => {
    const before = boot()
    await new LoopTools(before.runner, () => true, () => false).agree('main-1', { epics: ['epic-one'] })
    await before.runner.start('epic-one')
    world.set(world.last, { status: 'finished', finished: true })
    await before.runner.finish()
    const after = boot(before.job.lines, 'job-2')
    await after.watcher.restore()
    expect(after.runner.agreed).toBeUndefined()
    expect(after.runner.running).toEqual([])
  })

  it('looks as often as the owner\'s loop.poll_seconds says', async () => {
    mkdirSync(join(home, '.config', 'zees-factory'), { recursive: true })
    writeFileSync(join(home, '.config', 'zees-factory', 'settings.toml'), '[loop]\npoll_seconds = 5\n')
    ;(globalThis as { __loopPollSeconds?: number }).__loopPollSeconds = 5
    const { runner, watcher } = boot()
    await started(runner)
    watcher.start()
    await poll()
    expect(timers.map(timer => timer.ms)).toEqual([5_000, 5_000])
  })

  describe('what to do about a pause (story 8.7)', () => {
    const DECISION = { blocker: 'paused at environment', background: 'A probe failed.', options: ['fix, then resume'], choice: 'fix, then resume', reason: 'The environment, not the story.' }

    it('puts under each pause what to do for its kind, and the order to do it in', async () => {
      const { job, runner, watcher } = boot()
      await started(runner)
      world.set(world.last, { status: 'paused', paused_stage: 'environment', paused_story_key: null, paused_reason: 'probe false failed' })
      watcher.start()
      await poll()
      const lines = job.news[0]!.split('\n')
      const at = lines.findIndex(line => line.startsWith('- paused'))
      expect(lines[at + 1]).toBe(`  What to do: ${LoopBlockerGuide.ENVIRONMENT}`)
      expect(lines.at(-2)).toBe(LoopBlockerGuide.ORDER)
      expect(lines.at(-1)).toBe(LoopTools.TELL_OWNER)
    })

    it('writes one instruction out once when one incident shows as two pauses', async () => {
      const { job, runner, watcher } = boot()
      await started(runner)
      world.set(world.last, { status: 'paused', paused_stage: 'escalation', paused_story_key: '1.2', paused_reason: 'spec gap', tasks: [{ story_key: '1.2', phase: 'escalated' }] })
      world.confirm = 1
      watcher.start()
      await poll()
      const text = job.news[0]!
      expect(text.split(LoopBlockerGuide.AWAITING)).toHaveLength(2)
      expect(text.split('What to do:').length - 1).toBe(text.split('\n- ').length - 1)
      if (text.includes('task escalated')) {
        expect(text.split(LoopBlockerGuide.ESCALATION)).toHaveLength(2)
        expect(text).toContain('  What to do: as above, the same pause.')
      }
    })

    it('says a ticket marked for a person is the owner\'s, with the order line, and adds nothing to a finished run', async () => {
      const { job, runner, watcher } = boot()
      await started(runner)
      world.set(world.last, { status: 'paused', paused_stage: 'ticket-hitl', paused_story_key: '1.2', paused_reason: 'hitl' })
      watcher.start()
      await poll()
      expect(job.news[0]).toContain(`  What to do: ${LoopBlockerGuide.HITL}`)
      // The super agent acts on it by writing the wait down for the owner (story 8.9), so the order line, which names wait_for_owner, comes too.
      expect(job.news[0]).toContain(LoopBlockerGuide.ORDER)
      world.set(world.last, { status: 'finished', finished: true, paused_stage: null, paused_story_key: null })
      await poll()
      expect(job.news[1]).not.toContain('What to do')
      expect(job.news[1]).not.toContain(LoopBlockerGuide.ORDER)
    })

    it('tells a judgement pause with the team route and the order to act in (story 8.8)', async () => {
      const { job, runner, watcher } = boot()
      await started(runner)
      world.set(world.last, { status: 'paused', paused_stage: 'spec-approval', paused_story_key: '1.2', paused_reason: 'checkpoint' })
      watcher.start()
      await poll()
      expect(job.news[0]).toContain(`  What to do: ${LoopBlockerGuide.CHECKPOINT}`)
      expect(job.news[0]).toContain(LoopBlockerGuide.ORDER)
    })

    it('after a restart, still clears under a decision recorded before it, and closes the resume tab with the run', async () => {

      const before = boot()
      await started(before.runner)
      const run = world.last
      world.set(run, { status: 'paused', paused_stage: 'environment', paused_story_key: null })
      const first = await before.runner.decide(DECISION)
      const id = first.decision_id
      const cleared = await before.runner.clear(id, 'resume')
      expect(cleared.moved).toBe(true)
      world.set(run, { status: 'paused', paused_stage: 'escalation', paused_story_key: '1.2' })
      const second = await before.runner.decide({ ...DECISION, story: '1.2' })
      const again = second.decision_id
      const reverified = await before.runner.clear(again, 'resolve-reverify', '1.2')
      expect(reverified.moved).toBe(true)
      world.set(run, { status: 'paused', paused_stage: 'epic-boundary', paused_story_key: null })
      // The real job writes each decision's line to the project's file, where a restarted runner reads it back before it clears under it.
      mkdirSync(join(project, '.factory'), { recursive: true })
      writeFileSync(join(project, '.factory', 'loop-decisions.jsonl'), `${JSON.stringify(first)}\n${JSON.stringify(second)}\n`)
      restartTimers()
      const after = boot(before.job.lines, 'job-2')
      await after.watcher.restore()
      expect(after.runner.running[0]?.tabs).toEqual([cleared.handle, reverified.handle])
      // Both decisions recorded before the restart are still known.
      expect((await after.runner.clear(id, 'resume')).moved).toBe(true)
      expect((await after.runner.clear(again, 'resume')).moved).toBe(true)
      expect(after.job.lines.filter(line => line.kind === 'loop_decision')).toHaveLength(2)
      world.set(run, { status: 'finished', finished: true, paused_stage: null })
      const done = await after.runner.finish()
      expect(done.closed).toEqual(expect.arrayContaining([cleared.handle, reverified.handle]))
      // The run's own two tabs, the two clearing tabs taken up from the job log, and the two opened after the restart.
      expect(done.closed).toHaveLength(6)
    })
  })

  describe('a helper (story 8.6)', () => {
    const TASK = 'The file broken.json has a trailing comma. Fix it so it parses.'
    beforeEach(() => { mkdirSync(join(project, '_bmad-output', 'initiative-x', 'tickets', 'epic-one'), { recursive: true }) })

    it('closes the helper\'s tab once its result appears and tells the main session, as a message of its own', async () => {
      const { job, runner, watcher } = boot()
      await started(runner)
      const helper = await runner.startHelper(TASK)
      watcher.start()
      await poll()
      expect(delivery.told).toEqual([])
      writeFileSync(helper.resultFile, 'Removed the trailing comma.')
      await poll()
      expect(delivery.told).toHaveLength(1)
      expect(delivery.told[0]!.session).toBe('main-1')
      expect(delivery.told[0]!.text).toMatch(/^helper 1 finished; its tab term_tab-\d+ is closed\. Its result .*:\nRemoved the trailing comma\.\nIf the owner is in this session, tell them what this changed in one line now, unasked\.$/)
      expect(job.news).toEqual([delivery.told[0]!.text])
      expect(job.commands.at(-1)).toBe(`orca terminal close --terminal ${helper.handle} --tab`)
      await poll()
      expect(delivery.told).toHaveLength(1)
    })

    it('after a restart, knows the helper still at work: a second is refused, and its result still closes its tab', async () => {
      const before = boot()
      await started(before.runner)
      const helper = await before.runner.startHelper(TASK)
      restartTimers()
      const after = boot(before.job.lines, 'job-2')
      await after.watcher.restore()
      expect(after.runner.helperAtWork).toMatchObject({ number: 1, handle: helper.handle, taskFile: helper.taskFile, resultFile: helper.resultFile })
      await expect(after.runner.startHelper('another')).rejects.toThrow('Helper 1 is still at work')
      writeFileSync(helper.resultFile, 'done')
      after.watcher.start()
      await poll()
      expect(after.job.commands.at(-1)).toBe(`orca terminal close --terminal ${helper.handle} --tab`)
      expect(after.runner.helperAtWork).toBeUndefined()
      expect(delivery.told.at(-1)!.text).toContain('helper 1 finished')
    })

    it('after a restart, still knows the helper at work when the batch was stopped since, and its result still closes its tab (review F5)', async () => {
      const before = boot()
      await started(before.runner)
      const helper = await before.runner.startHelper(TASK)
      await before.runner.stop()
      restartTimers()
      const after = boot(before.job.lines, 'job-2')
      await after.watcher.restore()
      expect(after.runner.agreed).toBeUndefined()
      expect(after.runner.running).toEqual([])
      expect(after.runner.helperAtWork).toMatchObject({ number: 1, handle: helper.handle, taskFile: helper.taskFile, resultFile: helper.resultFile })
      writeFileSync(helper.resultFile, 'done')
      after.watcher.start()
      await poll()
      expect(after.job.commands.at(-1)).toBe(`orca terminal close --terminal ${helper.handle} --tab`)
      expect(after.runner.helperAtWork).toBeUndefined()
    })

    it('after a restart, still knows the helper at work when a newer batch was agreed since, and takes that batch up too (review F5)', async () => {
      const before = boot()
      await started(before.runner)
      const helper = await before.runner.startHelper(TASK)
      await before.runner.stop()
      // A job log from before a new batch was refused over a live run: the newer batch's line follows the stop.
      await before.job.batchAgreed(project, ['epic-two'])
      restartTimers()
      const after = boot(before.job.lines, 'job-2')
      await after.watcher.restore()
      expect(after.runner.agreed).toEqual(['epic-two'])
      expect(after.runner.helperAtWork).toMatchObject({ number: 1, handle: helper.handle })
      // The agreed batch is not held back: only a second helper is, until the first one's tab is closed.
      await expect(after.runner.startHelper('another')).rejects.toThrow('Helper 1 is still at work')
      writeFileSync(helper.resultFile, 'done')
      await after.runner.helperLook()
      expect(after.job.commands.at(-1)).toBe(`orca terminal close --terminal ${helper.handle} --tab`)
      expect(after.runner.helperAtWork).toBeUndefined()
    })

    it('after a restart, closes the tab of a helper whose files are gone, once, and a later restart does not find it again (review of F5)', async () => {
      const before = boot()
      await started(before.runner)
      const helper = await before.runner.startHelper(TASK)
      await before.runner.stop()
      rmSync(join(project, '_bmad-output', 'initiative-x', 'tickets', 'epic-one'), { recursive: true })
      const close = `orca terminal close --terminal ${helper.handle} --tab`
      restartTimers()
      const after = boot(before.job.lines, 'job-2')
      await after.watcher.restore()
      expect(after.runner.helperAtWork).toBeUndefined()
      expect(world.calls.filter(call => call.endsWith(`terminal close --terminal ${helper.handle} --tab`))).toHaveLength(1)
      expect(after.job.lines.filter(line => line.kind === 'loop_command' && line.summary === close)).toHaveLength(1)
      const told = warnings.filter(warning => warning.includes('helper 1'))
      expect(told).toHaveLength(1)
      expect(told[0]).toContain(`helper 1 (tab ${helper.handle}) was not taken up again`)
      expect(told[0]).toContain('its tab was closed')
      warnings = []
      restartTimers()
      const later = boot(after.job.lines, 'job-3')
      await later.watcher.restore()
      expect(warnings).toEqual([])
      expect(world.calls.filter(call => call.endsWith(`terminal close --terminal ${helper.handle} --tab`))).toHaveLength(1)
    })

    it('after a restart, knows a team meeting at work as a meeting, and tells its end with the next step (story 8.8)', async () => {
      const before = boot()
      await started(before.runner)
      const meeting = await before.runner.callTeam({ question: 'Add a heading?', evidence: 'The spec is silent.' })
      restartTimers()
      const after = boot(before.job.lines, 'job-2')
      await after.watcher.restore()
      expect(after.runner.helperAtWork).toMatchObject({ number: 1, kind: 'meeting', handle: meeting.handle })
      writeFileSync(meeting.resultFile, 'the views')
      after.watcher.start()
      await poll()
      expect(delivery.told.at(-1)!.text).toContain('team meeting (helper 1) finished')
      expect(delivery.told.at(-1)!.text).toContain(LoopRunner.NEXT.meeting)
    })

    it('after a restart, keeps a re-arm (resolve-resume) and an abandon tab with the run, and closes them with it (story 8.8)', async () => {
      const before = boot()
      await started(before.runner)
      const run = world.last
      world.set(run, { status: 'paused', paused_stage: 'escalation', paused_story_key: '1.2' })
      const { decision_id: id } = await before.runner.decide({ blocker: 'spec gap', background: 'silent spec', options: ['add it'], choice: 'add it', reason: 'the PRD asks', story: '1.2' })
      const marker = LoopRunner.resolutionFile(project, run, '1.2')
      mkdirSync(join(marker, '..'), { recursive: true })
      writeFileSync(marker, '{"story_key":"1.2","decision":"add it"}')
      const rearmed = await before.runner.clear(id, 'resolve-resume', '1.2')
      const dropped = await before.runner.clear(id, 'resolve-abandon', '1.3')
      restartTimers()
      const after = boot(before.job.lines, 'job-2')
      await after.watcher.restore()
      expect(after.runner.running[0]?.tabs).toEqual([rearmed.handle, dropped.handle])
      world.set(run, { status: 'finished', finished: true, paused_stage: null })
      expect((await after.runner.finish()).closed).toEqual(expect.arrayContaining([rearmed.handle, dropped.handle]))
    })

    it('after a restart, takes up no helper whose tab was already closed', async () => {

      const before = boot()
      await started(before.runner)
      const helper = await before.runner.startHelper(TASK)
      writeFileSync(helper.resultFile, 'done')
      // The owner closed the helper's tab by hand: Orca finds it gone, and that counts as closed after a restart too.
      world.gone.add(`terminal close --terminal ${helper.handle} --tab`)
      await before.runner.helperLook()
      expect(before.job.commands.at(-1)).toContain('(already closed)')
      const after = boot(before.job.lines, 'job-2')
      await after.watcher.restore()
      expect(after.runner.helperAtWork).toBeUndefined()
      expect((await after.runner.startHelper('next')).number).toBe(2)
    })
  })
})

describe('reaching the main session', () => {
  it('steers the text into the session with the factory\'s own source, so it wakes the session and is not taken for the owner', async () => {
    const steered: unknown[] = []
    const delivery = new DshSessionDelivery({ resolveAgent: async () => ({ agent: { steer: (message: unknown) => { steered.push(message) } } }) })
    await delivery.deliver('main-1', 'bmad-loop run r of e changed:\n- paused (story 1.1): …')
    expect(steered).toEqual([expect.objectContaining({ role: 'user', content: [{ type: 'text', text: 'bmad-loop run r of e changed:\n- paused (story 1.1): …' }], source: { kind: 'dsh-superagent-factory', form: 'relay' } })])
    expect(MainSessionWatch.SENDERS).not.toHaveProperty('dsh-superagent-factory')
  })
  it('rejects when the session cannot be found', async () => {
    const delivery = new DshSessionDelivery({ resolveAgent: async () => ({ error: { code: 'session/not-found' } }) })
    await expect(delivery.deliver('gone', 'x')).rejects.toThrow('session/not-found')
  })
})

describe('the main session after a restart', () => {
  const job = () => {
    const noted: string[] = []
    return { noted, job: { noteMainSession: async (id: string) => { noted.push(id) }, messageIn: async () => {}, messageOut: async () => {} } }
  }
  it('adopts the batch\'s session when none is known, and notes it once', () => {
    const { noted, job: fake } = job()
    const watch = new MainSessionWatch(fake)
    watch.adopt('main-1')
    watch.adopt('main-2')
    expect(watch.mainSession).toBe('main-1')
    expect(noted).toEqual(['main-1'])
  })
})
