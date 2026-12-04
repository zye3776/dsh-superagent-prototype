/**
 * The loop runner and its four main-session tools (stories 8.1 and 8.4), against a scripted world: a fake Orca, a fake bmad-loop and a fake ticket
 * script answer the commands the runner runs, and a fake job log keeps its lines. The factory's built files are stand-ins with the same exports as
 * `lib/dist/loopCommands.js`, `loopReady.js` and `loopWatch.js`; when ZEES_FACTORY_DIR says where the factory is, every case runs again with the real
 * built files (the project is then a temporary folder holding the factory's own loop settings, and the home folder a temporary one).
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LoopRefusal, LoopRunner, LoopTable, LoopTools, type LoopJob } from '../src/factory/loop.ts'
import type { OrcaRun, OrcaRunner, RunOptions } from '../src/factory/talk.ts'

const COMMANDS = `const ROWS = {
  validate: ['bmad-loop', 'validate'], list: ['bmad-loop', 'list', '--json'], status: ['bmad-loop', 'status', '<run>', '--json'],
  'dry-run': ['bmad-loop', 'run', '--epic', '<epic>', '--dry-run'], cleanup: ['bmad-loop', 'cleanup'], repos: ['orca', 'repo', 'list', '--json'],
  stories: ['uv', 'run', '--no-cache', '_bmad/method/scripts/tickets.py', 'status', '<epic>'],
  run: ['bmad-loop', 'run', '--epic', '<epic>'], attach: ['bmad-loop', 'attach', '<run>'], close: ['orca', 'terminal', 'close', '--terminal', '<handle>', '--tab'],
  helper: ['claude', '--permission-mode', 'default', 'Read the file operator-<run>/helper-<number>.md in the folder of epic <epic>, do what it says, write your result to helper-<number>-result.md beside it, and end.'],
}
const PLACES = { epic: /^[a-z0-9][a-z0-9-]{0,69}$/, handle: /^term_[A-Za-z0-9-]{1,100}$/, run: /^[0-9a-z][0-9a-z-]{0,63}$/, number: /^[1-9][0-9]{0,3}$/ }
const refuse = (text) => { const e = new Error(text); e.name = 'LoopCommandRefusal'; throw e }
export class LoopCommands {
  static titleOf(command) { return command.name === 'helper' ? 'bmad-loop helper ' + command.values.number : command.values.epic !== undefined ? 'bmad-loop ' + command.values.epic : 'bmad-loop ' + command.name + (command.values.run ? ' ' + command.values.run : '') }
  static shellText(argv) { return argv.join(' ') }
  fill(name, values = {}) {
    const row = ROWS[name]
    if (row === undefined) refuse('"' + name + '" is not a command in the loop runner\\'s table')
    const argv = row.map(arg => arg.replace(/<([a-z]+)>/g, (_mark, place) => {
      const value = values[place]
      if (typeof value !== 'string' || !PLACES[place].test(value)) refuse('The value for ' + place + ' is not a plain ' + place + ' name')
      return value
    }))
    return { name, argv, tab: ['run', 'attach', 'helper'].includes(name), values: { ...values } }
  }
  tabOpen(root, title, argv) { return ['orca', 'terminal', 'create', '--worktree', 'path:' + root, '--title', title, '--command', argv.join(' '), '--json'] }
}
`
const READY = `import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
export class LoopReadiness {
  constructor(root) { this.root = root }
  problems() {
    if (!existsSync(join(this.root, '.bmad-loop'))) return [this.root + ' has no .bmad-loop/ folder, so bmad-loop is not set up there']
    const profile = join(this.root, '.bmad-loop', 'profiles', 'claude.toml')
    return existsSync(profile) && readFileSync(profile, 'utf8').includes('bypassPermissions') ? [profile + ':5: bypass_args names bypassPermissions, which turns permission prompts off.'] : []
  }
}
`
const WATCH = `export class LoopWatch {
  pauses(snapshot) {
    const st = snapshot.status
    if (!st) return [{ kind: 'unreadable', text: '' }]
    const out = st.crashed ? [{ kind: 'crashed', text: 'crashed' }] : []
    if (st.finished) out.push({ kind: 'finished', text: 'run finished' })
    else if (st.stopped) out.push({ kind: 'stopped', text: 'run stopped' })
    return out
  }
}
`
const standInFolder = mkdtempSync(join(tmpdir(), 'factory-loop-'))
writeFileSync(join(standInFolder, 'loopCommands.js'), COMMANDS)
writeFileSync(join(standInFolder, 'loopReady.js'), READY)
writeFileSync(join(standInFolder, 'loopWatch.js'), WATCH)
afterAll(() => { rmSync(standInFolder, { recursive: true, force: true }) })

const FACTORY = process.env.ZEES_FACTORY_DIR?.trim() ?? ''
const TABLES: [string, string][] = [['stand-in files', join(standInFolder, 'jobLog.js')]]
if (FACTORY !== '') TABLES.push(['the factory\'s real built files', join(FACTORY, 'lib', 'dist', 'jobLog.js')])

class FakeJob implements LoopJob {
  readonly lines: { kind: string; project: string; summary: string; ms?: number }[] = []
  home: string | undefined
  constructor(home: string) { this.home = home }
  async homeProject() { return this.home }
  async batchAgreed(project: string, epics: readonly string[]) { this.lines.push({ kind: 'batch_agreed', project, summary: epics.join(', ') }) }
  async batchStopped(project: string, summary: string) { this.lines.push({ kind: 'batch_stopped', project, summary }) }
  async loopCommand(project: string, command: string, ms?: number) { this.lines.push({ kind: 'loop_command', project, summary: command, ms }) }
  async sessionStarted(project: string, handle: string) { this.lines.push({ kind: 'session_start', project, summary: handle }) }
  get commands(): string[] { return this.lines.filter(line => line.kind === 'loop_command').map(line => line.summary) }
}

/** The fake Orca, bmad-loop and ticket script: each command gets the answer the scripted state gives. */
class World implements OrcaRunner {
  readonly calls: { line: string; cwd?: string }[] = []
  /** What `bmad-loop list --json` shows. A `run --epic` typed into a new tab adds a running run. */
  runs: { run_id: string; status: string }[] = []
  repos: string[]
  stories: Record<string, number> = {}
  validate: OrcaRun = { ok: true, stdout: 'ok' }
  tabFailure: string | undefined
  /** How many `list` reads after a start still do not show the new run. */
  hideNewRun = 0
  private tabs = 0
  constructor(project: string) { this.repos = [project] }

  finish(epicRun: string, status = 'finished') { this.runs = this.runs.map(run => run.run_id === epicRun ? { ...run, status } : run) }
  /** Commands that fail, by their line. */
  failing = new Map<string, string>()

  async run(program: string, args: readonly string[], _ms: number, options: RunOptions = {}): Promise<OrcaRun> {
    const line = [program, ...args].join(' ')
    this.calls.push({ line, ...(options.cwd === undefined ? {} : { cwd: options.cwd }) })
    const failure = this.failing.get(line)
    if (failure !== undefined) return { ok: false, error: failure }
    const json = (value: unknown): OrcaRun => ({ ok: true, stdout: JSON.stringify(value) })
    if (program === '/bin/orca' && args[0] === 'terminal' && args[1] === 'create') {
      if (this.tabFailure !== undefined) return { ok: false, error: this.tabFailure }
      const typed = args[args.indexOf('--command') + 1] ?? ''
      const epic = /^bmad-loop run --epic (\S+)$/.exec(typed)?.[1]
      if (epic !== undefined) this.runs.push({ run_id: `20261204-0000${this.runs.length}0-${epic.slice(0, 4)}`, status: 'running' })
      return json({ ok: true, result: { terminal: { handle: `term_tab-${++this.tabs}` } } })
    }
    if (program === '/bin/orca' && args[0] === 'terminal' && args[1] === 'close') return json({ ok: true })
    if (program === '/bin/orca' && args.join(' ') === 'repo list --json') return json({ ok: true, result: { repos: this.repos.map(path => ({ path })) } })
    if (program === 'uv') {
      const epic = args.at(-1)!
      const count = this.stories[epic]
      return count === undefined ? { ok: false, error: `{"error": "not a folder: ${epic}"}` } : json({ tickets: Array.from({ length: count }, (_, id) => ({ id: id + 1 })) })
    }
    if (program === 'bmad-loop') {
      const rest = args.join(' ')
      if (rest === 'list --json') {
        if (this.hideNewRun > 0) { this.hideNewRun--; return json({ schema_version: 1, runs: this.runs.slice(0, -1), listing_fault: null }) }
        return json({ schema_version: 1, runs: this.runs, listing_fault: null })
      }
      if (rest === 'validate') return this.validate
      if (rest === 'cleanup') return json({ removed: [] })
      const dry = /^run --epic (\S+) --dry-run$/.exec(rest)
      if (dry !== null) return { ok: true, stdout: `plan: 2 stories of ${dry[1]}` }
      const status = /^status (\S+) --json$/.exec(rest)
      if (status !== null) {
        const run = this.runs.find(each => each.run_id === status[1])
        return json({ status: run?.status ?? 'unknown', finished: run?.status === 'finished', stopped: run?.status === 'stopped', crashed: run?.status === 'crashed' })
      }
    }
    return { ok: false, error: `the fake world has no answer for ${line}` }
  }
}

describe.each(TABLES)('the loop runner with %s', (_name, jobLogFile) => {
  const table = LoopTable.beside(jobLogFile)
  let project: string
  let home: string
  let savedHome: string | undefined
  let job: FakeJob
  let world: World
  let runner: LoopRunner
  let clock = 0
  const make = (options: { orca?: string | undefined; table?: LoopTable } = {}) =>
    new LoopRunner({ job, table: options.table ?? table, orca: 'orca' in options ? options.orca : '/bin/orca', runner: world, now: () => (clock += 5), sleep: async () => {} })

  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'factory-loop-project-'))
    home = mkdtempSync(join(tmpdir(), 'factory-loop-home-'))
    savedHome = process.env.HOME
    process.env.HOME = home
    // A ready project: the factory's own loop settings when the real files are used, an empty .bmad-loop/ for the stand-in.
    if (FACTORY !== '') cpSync(join(FACTORY, 'tools', 'loop-policy'), join(project, '.bmad-loop'), { recursive: true })
    else mkdirSync(join(project, '.bmad-loop'))
    job = new FakeJob(project)
    world = new World(project)
    world.stories = { 'epic-one': 2, 'epic-two': 2, 'epic-empty': 0 }
    clock = 1000
    runner = make()
  })
  afterEach(() => {
    process.env.HOME = savedHome
    rmSync(project, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  })

  it('records the agreed batch in its order, once each epic shows stories', async () => {
    expect(await runner.agree(['epic-one', 'epic-two'])).toEqual(['epic-one', 'epic-two'])
    expect(world.calls.map(call => call.line)).toEqual([
      'uv run --no-cache _bmad/method/scripts/tickets.py status epic-one',
      'uv run --no-cache _bmad/method/scripts/tickets.py status epic-two',
    ])
    expect(world.calls.every(call => call.cwd === project)).toBe(true)
    expect(job.lines.at(-1)).toEqual({ kind: 'batch_agreed', project, summary: 'epic-one, epic-two' })
  })

  it.each([
    ['an epic with no stories', ['epic-one', 'epic-empty'], 'epic-empty has no stories yet, so it needs planning first and cannot be in a batch'],
    ['an epic the ticket tree does not hold', ['epic-nowhere', 'epic-empty'], 'epic-nowhere, epic-empty have no stories yet, so they need planning first'],
  ])('refuses %s, naming it as needing planning first, and agrees nothing', async (_case, epics, said) => {
    await expect(runner.agree(epics)).rejects.toThrow(said)
    expect(job.lines.map(line => line.kind)).not.toContain('batch_agreed')
    expect(runner.agreed).toBeUndefined()
    await expect(runner.start('epic-one')).rejects.toThrow('No batch is agreed')
  })

  it('starts a ready project\'s run after its checks and its dry run, then opens the attach tab of the new run', async () => {
    await runner.agree(['epic-one'])
    world.calls.length = 0
    const run = await runner.start('epic-one')
    const runId = world.runs[0]!.run_id
    expect(world.calls.map(call => call.line)).toEqual([
      '/bin/orca repo list --json',
      'bmad-loop validate',
      'bmad-loop list --json',
      'bmad-loop run --epic epic-one --dry-run',
      `/bin/orca terminal create --worktree path:${project} --title bmad-loop epic-one --command bmad-loop run --epic epic-one --json`,
      'bmad-loop list --json',
      `/bin/orca terminal create --worktree path:${project} --title bmad-loop attach ${runId} --command bmad-loop attach ${runId} --json`,
    ])
    expect(run).toEqual({ epic: 'epic-one', command: 'bmad-loop run --epic epic-one', handle: 'term_tab-1', project, run: runId, attach: 'term_tab-2', plan: 'plan: 2 stories of epic-one' })
    expect(job.lines.filter(line => line.kind === 'session_start').map(line => line.summary)).toEqual(['term_tab-1', 'term_tab-2'])
    expect(job.commands.slice(-3)).toEqual(['bmad-loop run --epic epic-one', 'bmad-loop list --json', `bmad-loop attach ${runId}`])
  })

  it('keeps reading bmad-loop list until the new run shows, and starts without an attach tab when it never does', async () => {
    await runner.agree(['epic-one'])
    // The read before the start, then two reads after it: the first does not show the new run yet, the second does.
    world.hideNewRun = 2
    expect((await runner.start('epic-one')).attach).toBe('term_tab-2')
    expect(world.calls.filter(call => call.line === 'bmad-loop list --json')).toHaveLength(3)
    const other = make()
    world.runs = []
    world.hideNewRun = LoopRunner.RUN_ID_TRIES + 5
    await other.agree(['epic-two'])
    const run = await other.start('epic-two')
    expect(run.run).toBeUndefined()
    expect(run.attach).toBeUndefined()
    // Finish reads the list once more; a run that still does not show is closed as never listed.
    expect((await other.finish()).ended).toBe('never-listed')
  })

  it('refuses a project without .bmad-loop/, naming it, runs no validate and opens no tab', async () => {
    rmSync(join(project, '.bmad-loop'), { recursive: true })
    await runner.agree(['epic-one'])
    world.calls.length = 0
    await expect(runner.start('epic-one')).rejects.toThrow(`${project} has no .bmad-loop/ folder`)
    expect(world.calls.map(call => call.line)).toEqual(['/bin/orca repo list --json'])
    expect(job.lines.map(line => line.kind)).not.toContain('session_start')
  })

  it('refuses a loop profile that names bypassPermissions, naming the file and the word', async () => {
    mkdirSync(join(project, '.bmad-loop', 'profiles'), { recursive: true })
    writeFileSync(join(project, '.bmad-loop', 'profiles', 'claude.toml'), 'name = "claude"\nadapter = "generic"\nbinary = "claude"\n\nbypass_args = ["--permission-mode", "bypassPermissions"]\n')
    await runner.agree(['epic-one'])
    await expect(runner.start('epic-one')).rejects.toThrow(`${join(project, '.bmad-loop', 'profiles', 'claude.toml')}:5: bypass_args names bypassPermissions`)
    expect(world.calls.some(call => call.line.includes('terminal create'))).toBe(false)
  })

  it('names every problem at once: Orca does not know the project and bmad-loop validate fails', async () => {
    world.repos = ['/somewhere/else']
    world.validate = { ok: false, error: 'FAIL: [tickets] tickets.py not found\nmore' }
    await runner.agree(['epic-one'])
    const refusal = runner.start('epic-one')
    await expect(refusal).rejects.toThrow(`${project} is not ready for a loop run, so nothing started:`)
    await expect(runner.start('epic-one')).rejects.toThrow(`Orca does not know ${project}`)
    await expect(runner.start('epic-one')).rejects.toThrow('bmad-loop validate failed: FAIL: [tickets] tickets.py not found')
    expect(world.calls.some(call => call.line.includes('dry-run') || call.line.includes('terminal create'))).toBe(false)
  })

  it('refuses when Orca cannot list its repositories, naming that', async () => {
    const answer = world.run.bind(world)
    world.run = async (program, args, ms, options) => args.join(' ') === 'repo list --json' ? { ok: false, error: 'Orca is not running\nmore' } : answer(program, args, ms, options)
    await runner.agree(['epic-one'])
    await expect(runner.start('epic-one')).rejects.toThrow('Orca could not list its repositories: Orca is not running')
    expect(job.commands).toContain('orca repo list --json (failed: Orca is not running)')
    expect(world.calls.some(call => call.line.includes('terminal create'))).toBe(false)
  })

  it.skipIf(jobLogFile.startsWith(standInFolder))('with the real readiness check, refuses while Claude Code\'s sandbox is on, naming the settings file', async () => {
    mkdirSync(join(home, '.claude'), { recursive: true })
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ sandbox: { enabled: true } }))
    await runner.agree(['epic-one'])
    await expect(runner.start('epic-one')).rejects.toThrow(`Claude Code's sandbox is on (sandbox.enabled is true in ${join(home, '.claude', 'settings.json')})`)
    expect(world.calls.some(call => call.line.includes('terminal create'))).toBe(false)
  })

  it('refuses to start while bmad-loop lists a live run in the project, naming it', async () => {
    world.runs = [{ run_id: '20261204-010825-18eb', status: 'finished' }, { run_id: '20261204-024037-a41e', status: 'paused' }]
    await runner.agree(['epic-one'])
    await expect(runner.start('epic-one')).rejects.toThrow('The run 20261204-024037-a41e is paused in')
    expect(world.calls.some(call => call.line.includes('dry-run') || call.line.includes('terminal create'))).toBe(false)
  })

  it('refuses a second start while its own run is open, for the same epic or another', async () => {
    await runner.agree(['epic-one', 'epic-two'])
    await runner.start('epic-one')
    const before = world.calls.length
    await expect(runner.start('epic-one')).rejects.toThrow('already started a run of epic-one (Orca tab term_tab-1)')
    await expect(runner.start('epic-two')).rejects.toThrow('The run of epic-one (Orca tab term_tab-1) is still open in this project: one run at a time')
    expect(world.calls).toHaveLength(before)
  })

  it('runs a batch of two one after the other: the first run\'s tabs close before the second run\'s tab opens', async () => {
    await runner.agree(['epic-one', 'epic-two'])
    const first = await runner.start('epic-one')
    await expect(runner.finish()).rejects.toThrow(`The run ${first.run} of epic-one has not finished (its status is running), so nothing was closed`)
    expect(world.calls.some(call => call.line.includes('terminal close') || call.line === 'bmad-loop cleanup')).toBe(false)
    world.finish(first.run!)
    const done = await runner.finish()
    expect(done).toMatchObject({ epic: 'epic-one', run: first.run, closed: ['term_tab-1', 'term_tab-2'], problems: [], batchDone: false })
    expect(done.next).toMatchObject({ epic: 'epic-two', handle: 'term_tab-3', attach: 'term_tab-4' })
    const lines = world.calls.map(call => call.line)
    const cleanup = lines.indexOf('bmad-loop cleanup')
    const closeRun = lines.indexOf('/bin/orca terminal close --terminal term_tab-1 --tab')
    const closeAttach = lines.indexOf('/bin/orca terminal close --terminal term_tab-2 --tab')
    const secondRun = lines.findIndex(line => line.endsWith('--command bmad-loop run --epic epic-two --json'))
    expect(cleanup).toBeGreaterThan(-1)
    expect(closeRun).toBeGreaterThan(cleanup)
    expect(closeAttach).toBeGreaterThan(cleanup)
    expect(secondRun).toBeGreaterThan(Math.max(closeRun, closeAttach))
    world.finish(done.next!.run!)
    expect(await runner.finish()).toMatchObject({ epic: 'epic-two', closed: ['term_tab-3', 'term_tab-4'], batchDone: true })
    expect(runner.running).toEqual([])
    await expect(runner.finish()).rejects.toThrow('No run of this job is open')
  })

  it('when the next epic is not ready, finishes the first and says why the next did not start', async () => {
    await runner.agree(['epic-one', 'epic-two'])
    const first = await runner.start('epic-one')
    world.finish(first.run!)
    world.validate = { ok: false, error: 'FAIL: something' }
    const done = await runner.finish()
    expect(done.closed).toEqual(['term_tab-1', 'term_tab-2'])
    expect(done.nextRefused).toContain('bmad-loop validate failed: FAIL: something')
    world.validate = { ok: true, stdout: 'ok' }
    expect(await runner.start('epic-two')).toMatchObject({ epic: 'epic-two' })
  })

  it('stops the batch at the owner\'s word: one batch_stopped line, the live run left running, and no further epic starts', async () => {
    await expect(runner.stop()).rejects.toThrow('No batch is agreed in this job, so there is none to stop')
    await runner.agree(['epic-one', 'epic-two'])
    const first = await runner.start('epic-one')
    expect(await runner.stop()).toEqual({ stopped: ['epic-one', 'epic-two'], live: first })
    expect(job.lines.filter(line => line.kind === 'batch_stopped')).toEqual([{ kind: 'batch_stopped', project, summary: 'The owner stopped the batch epic-one, epic-two' }])
    expect(world.calls.some(call => call.line.startsWith('bmad-loop stop'))).toBe(false)
    world.finish(first.run!)
    const done = await runner.finish()
    expect(done).toMatchObject({ closed: ['term_tab-1', 'term_tab-2'], batchDone: false, batchStopped: true })
    expect(done.next).toBeUndefined()
    expect(world.calls.some(call => call.line.endsWith('--command bmad-loop run --epic epic-two --json'))).toBe(false)
  })

  it.each([
    ['stopped', 'stopped'],
    ['crashed', 'crashed'],
  ])('closes a run that ended %s without finishing, starts no next epic, and lets a start go on', async (_case, status) => {
    await runner.agree(['epic-one', 'epic-two'])
    const first = await runner.start('epic-one')
    world.finish(first.run!, status)
    const done = await runner.finish()
    expect(done).toMatchObject({ epic: 'epic-one', closed: ['term_tab-1', 'term_tab-2'], batchDone: false })
    expect(done.next).toBeUndefined()
    expect(done.ended).toBe(status)
    expect(world.calls.map(call => call.line)).toContain('bmad-loop cleanup')
    expect(runner.running).toEqual([])
    expect(await runner.start('epic-two')).toMatchObject({ epic: 'epic-two' })
  })

  it('does not count a crashed or interrupted run of the past as live', async () => {
    world.runs = [{ run_id: '20261201-000000-aaaa', status: 'crashed' }, { run_id: '20261202-000000-bbbb', status: 'interrupted' }, { run_id: '20261203-000000-cccc', status: 'stopped' }]
    await runner.agree(['epic-one'])
    expect(await runner.start('epic-one')).toMatchObject({ epic: 'epic-one', attach: 'term_tab-2' })
  })

  it('counts a run of unknown status as live', async () => {
    world.runs = [{ run_id: '20261203-000000-dddd', status: 'unknown' }]
    await runner.agree(['epic-one'])
    await expect(runner.start('epic-one')).rejects.toThrow('The run 20261203-000000-dddd is unknown in')
  })

  it('learns the id of a run that showed late when asked to finish, and closes a run that never showed in bmad-loop list', async () => {
    await runner.agree(['epic-one', 'epic-two'])
    world.hideNewRun = LoopRunner.RUN_ID_TRIES + 1
    const first = await runner.start('epic-one')
    expect(first.run).toBeUndefined()
    world.finish(world.runs[0]!.run_id)
    const late = await runner.finish()
    expect(late).toMatchObject({ epic: 'epic-one', run: world.runs[0]!.run_id, closed: ['term_tab-1'] })
    expect(late.next).toMatchObject({ epic: 'epic-two' })
    // A run tab whose run never shows in the list: bmad-loop stopped at once. Finish closes its tab and starts nothing more.
    const other = make()
    world.runs = []
    await other.agree(['epic-one', 'epic-two'])
    world.hideNewRun = 1000
    const never = await other.start('epic-one')
    world.runs = []
    world.hideNewRun = 0
    const closed = await other.finish()
    expect(closed).toMatchObject({ epic: 'epic-one', closed: [never.handle], ended: 'never-listed' })
    expect(closed.next).toBeUndefined()
    expect(other.running).toEqual([])
  })

  it('reports a failed clean-up and a tab that would not close, and still releases the run', async () => {
    await runner.agree(['epic-one'])
    const first = await runner.start('epic-one')
    world.finish(first.run!)
    world.failing.set('bmad-loop cleanup', 'tmux not found')
    world.failing.set('/bin/orca terminal close --terminal term_tab-2 --tab', 'no such terminal')
    const done = await runner.finish()
    expect(done.closed).toEqual(['term_tab-1'])
    expect(done.problems).toEqual(['bmad-loop cleanup failed: tmux not found', 'Orca could not close the tab term_tab-2: no such terminal'])
    expect(runner.running).toEqual([])
    expect(done.batchDone).toBe(true)
  })

  it('a new batch runs an epic again that an earlier batch of this job finished', async () => {
    await runner.agree(['epic-one'])
    const first = await runner.start('epic-one')
    world.finish(first.run!)
    expect(await runner.finish()).toMatchObject({ batchDone: true })
    await runner.agree(['epic-two', 'epic-one'])
    const second = await runner.start('epic-two')
    world.finish(second.run!)
    expect((await runner.finish()).next).toMatchObject({ epic: 'epic-one' })
  })

  it('ends a batch once its last epic finished, so stop has none to stop', async () => {
    await runner.agree(['epic-one'])
    const first = await runner.start('epic-one')
    world.finish(first.run!)
    await runner.finish()
    expect(runner.agreed).toBeUndefined()
    await expect(runner.stop()).rejects.toThrow('No batch is agreed')
  })

  it.each([
    ['an Orca failure', 'no such worktree\nmore', 'no such worktree'],
  ])('on %s it records the command with the failure, opens no session line and refuses', async (_case, error, said) => {
    await runner.agree(['epic-one'])
    world.tabFailure = error
    await expect(runner.start('epic-one')).rejects.toThrow(said)
    expect(job.commands.at(-1)).toBe(`bmad-loop run --epic epic-one (not started: ${said})`)
    expect(job.lines.map(line => line.kind)).not.toContain('session_start')
    expect(runner.running).toEqual([])
  })

  it.each([
    ['before any batch', undefined, 'epic-one', 'No batch is agreed'],
    ['for an epic off the batch', ['epic-one'], 'other-epic', 'not on the agreed batch'],
    ['for a value that is not text', ['epic-one'], 7, 'not on the agreed batch'],
    ['for an epic of an older batch', ['epic-one'], 'epic-one', 'not on the agreed batch'],
  ])('refuses a start %s and runs nothing', async (name, batch, epic, said) => {
    if (batch !== undefined) await runner.agree(batch)
    if (name === 'for an epic of an older batch') await runner.agree(['epic-two'])
    world.calls.length = 0
    await expect(runner.start(epic)).rejects.toThrow(said)
    expect(world.calls).toEqual([])
  })

  it.each([
    ['an empty list', [], 'A batch is a list'],
    ['not a list', 'epic-one', 'A batch is a list'],
    ['a name with a space', ['epic one'], 'not a plain epic name'],
    ['a path', ['../x'], 'not a plain epic name'],
    ['an epic twice', ['epic-one', 'epic-one'], 'named twice'],
  ])('refuses a batch that is %s', async (_case, epics, said) => {
    await expect(runner.agree(epics)).rejects.toThrow(said)
    expect(job.lines).toEqual([])
  })

  it('closes only tabs it opened, and never with --all', async () => {
    await expect(runner.close('term_not-mine')).rejects.toThrow('not opened by this job')
    await expect(runner.close('--all')).rejects.toThrow(LoopRefusal)
    expect(world.calls).toEqual([])
  })

  it('refuses everything without a home project, without Orca, or without the factory\'s files', async () => {
    job.home = undefined
    await expect(runner.agree(['epic-one'])).rejects.toThrow('This job has no project')
    job.home = project
    const noOrca = make({ orca: undefined })
    await noOrca.agree(['epic-one'])
    world.calls.length = 0
    await expect(noOrca.start('epic-one')).rejects.toThrow('Orca\'s command-line tool was not found')
    expect(world.calls.some(call => call.line.includes('terminal create'))).toBe(false)
    await expect(make({ table: LoopTable.beside(undefined) }).agree(['epic-one'])).rejects.toThrow('not configured')
    await expect(make({ table: new LoopTable(join(standInFolder, 'missing', 'x.js')) }).agree(['epic-one'])).rejects.toThrow('could not be loaded')
  })

  describe('a helper (story 8.6)', () => {
    const TASK = 'The file broken.json has a trailing comma. Fix it so it parses.'
    let folder: string
    /** The epic's folder in the project, and a run of it open with a known id. */
    const opened = async () => {
      folder = join(project, '_bmad-output', 'initiative-x', 'tickets', 'epic-one')
      mkdirSync(folder, { recursive: true })
      await runner.agree(['epic-one'])
      return runner.start('epic-one')
    }
    /** The helper's tab command as recorded: the real table quotes the fixed line for the shell, the stand-in joins with spaces. */
    const helperLine = (run: string, n: number) => {
      const line = `Read the file operator-${run}/helper-${n}.md in the folder of epic epic-one, do what it says, `
        + `write your result to helper-${n}-result.md beside it, and end.`
      return `claude --permission-mode default ${jobLogFile.startsWith(standInFolder) ? line : `'${line}'`}`
    }

    it('writes the task into the open run\'s operator folder and opens Claude Code with prompts on in a tab of its own, recorded', async () => {
      const run = await opened()
      world.calls.length = 0
      const helper = await runner.startHelper(TASK)
      const operator = join(folder, `operator-${run.run}`)
      expect(helper).toMatchObject({ number: 1, epic: 'epic-one', run: run.run, project, handle: 'term_tab-3', taskFile: join(operator, 'helper-1.md'), resultFile: join(operator, 'helper-1-result.md') })
      const task = readFileSync(helper.taskFile, 'utf8')
      expect(task).toContain(TASK)
      expect(task).toContain('helper-1-result.md')
      expect(world.calls.map(call => call.line)).toEqual([
        `/bin/orca terminal create --worktree path:${project} --title bmad-loop helper 1 --command ${helperLine(run.run!, 1)} --json`,
      ])
      // The task text is in the file only, never on the command line.
      expect(world.calls[0]!.line).not.toContain('trailing comma')
      expect(job.lines.slice(-2).map(line => [line.kind, line.summary])).toEqual([['loop_command', helperLine(run.run!, 1)], ['session_start', 'term_tab-3']])
    })

    it('refuses a second helper while the first is at work, with no file and no tab', async () => {
      const run = await opened()
      await runner.startHelper(TASK)
      const calls = world.calls.length
      await expect(runner.startHelper('another task')).rejects.toThrow('Helper 1 is still at work (Orca tab term_tab-3)')
      expect(world.calls.length).toBe(calls)
      expect(existsSync(join(folder, `operator-${run.run}`, 'helper-2.md'))).toBe(false)
    })

    it('refuses a helper with no open run, a blank or an overlong task, or no single epic folder', async () => {
      await expect(runner.startHelper(TASK)).rejects.toThrow('No bmad-loop run of this job is open')
      await opened()
      await expect(runner.startHelper('  ')).rejects.toThrow('A helper needs a task')
      await expect(runner.startHelper('x'.repeat(LoopRunner.TASK_CHARS + 1))).rejects.toThrow('longer than')
      await expect(runner.startHelper(42)).rejects.toThrow('A helper needs a task')
      mkdirSync(join(project, '_bmad-output', 'initiative-y', 'tickets', 'epic-one'), { recursive: true })
      await expect(runner.startHelper(TASK)).rejects.toThrow('epic-one has 2 folders')
      rmSync(join(project, '_bmad-output'), { recursive: true, force: true })
      await expect(runner.startHelper(TASK)).rejects.toThrow('No folder of epic-one was found')
      expect(runner.helperAtWork).toBeUndefined()
    })

    it('keeps the task file when Orca refuses the tab, marks no helper at work, and the next one takes the next number', async () => {
      await opened()
      world.tabFailure = 'no such worktree'
      await expect(runner.startHelper(TASK)).rejects.toThrow('Orca could not open the tab')
      expect(runner.helperAtWork).toBeUndefined()
      expect(job.commands.at(-1)).toContain('(not started: no such worktree)')
      world.tabFailure = undefined
      expect((await runner.startHelper(TASK)).number).toBe(2)
    })

    it('closes the helper\'s tab by handle once its result file appears, says so with the result, and then allows the next one', async () => {
      await opened()
      const helper = await runner.startHelper(TASK)
      expect(await runner.helperLook()).toBeUndefined()
      writeFileSync(helper.resultFile, 'Removed the trailing comma; broken.json parses now.\n')
      const news = await runner.helperLook()
      expect(news?.number).toBe(1)
      expect(news?.text).toContain('helper 1 finished; its tab term_tab-3 is closed')
      expect(news?.text).toContain('broken.json parses now')
      expect(job.commands.at(-1)).toBe('orca terminal close --terminal term_tab-3 --tab')
      expect(runner.helperAtWork).toBeUndefined()
      expect(await runner.helperLook()).toBeUndefined()
      expect((await runner.startHelper(TASK)).number).toBe(2)
    })

    it('closes the tab of a helper that wrote no result by the deadline', async () => {
      await opened()
      await runner.startHelper(TASK)
      clock += LoopRunner.HELPER_MS - 1_000
      expect(await runner.helperLook()).toBeUndefined()
      clock += 1_000
      const news = await runner.helperLook()
      expect(news?.text).toContain(`helper 1 wrote no result in ${LoopRunner.HELPER_MS / 60_000} minutes; its tab term_tab-3 is closed`)
      expect(runner.helperAtWork).toBeUndefined()
    })

    it('counts a helper\'s tab the owner closed by hand as closed, so the next helper can start', async () => {
      await opened()
      const helper = await runner.startHelper(TASK)
      writeFileSync(helper.resultFile, 'done')
      world.failing.set('/bin/orca terminal close --terminal term_tab-3 --tab', 'terminal_handle_stale\nNext step: Terminal handles belong to the Orca server that issued them.')
      expect((await runner.helperLook())?.text).toContain('helper 1 finished; its tab term_tab-3 is closed')
      expect(job.commands.at(-1)).toBe('orca terminal close --terminal term_tab-3 --tab (already closed)')
      expect(runner.helperAtWork).toBeUndefined()
      expect((await runner.startHelper(TASK)).number).toBe(2)
    })

    it('tells once that the helper\'s tab would not close, and closes it at a later look', async () => {
      await opened()
      const helper = await runner.startHelper(TASK)
      writeFileSync(helper.resultFile, 'done')
      world.failing.set('/bin/orca terminal close --terminal term_tab-3 --tab', 'Orca is busy')
      expect((await runner.helperLook())?.text).toContain('could not be closed (Orca could not close the tab term_tab-3: Orca is busy)')
      expect(await runner.helperLook()).toBeUndefined()
      expect(runner.helperAtWork?.number).toBe(1)
      world.failing.clear()
      expect((await runner.helperLook())?.text).toContain('helper 1 finished')
      expect(runner.helperAtWork).toBeUndefined()
    })
  })
})

describe('reading the answers of Orca, bmad-loop and the ticket script', () => {
  it('reads the handle only from Orca\'s terminal answer', () => {
    expect(LoopRunner.handleOf(JSON.stringify({ result: { terminal: { handle: 'term_0a1b' } } }))).toBe('term_0a1b')
    for (const answer of ['', 'not json', '{"result":{"terminal":{"handle":"x; rm"}}}', '{"result":{}}']) expect(LoopRunner.handleOf(answer)).toBeUndefined()
  })
  it('reads bmad-loop\'s run list, and nothing from another shape', () => {
    expect(LoopRunner.runsOf('{"schema_version":1,"runs":[{"ref":"a41e","run_id":"20261204-024037-a41e","status":"running","paused_stage":""}],"listing_fault":null}'))
      .toEqual([{ run_id: '20261204-024037-a41e', status: 'running' }])
    for (const answer of ['', '[]', '{"runs":"x"}', '{"runs":[{"run_id":1}]}']) expect(LoopRunner.runsOf(answer)).toBeUndefined()
  })
  it('counts the tickets of an epic, and none when the script failed', () => {
    expect(LoopRunner.ticketCount({ ok: true, stdout: '{"tickets":[{"id":1},{"id":2}]}' })).toBe(2)
    expect(LoopRunner.ticketCount({ ok: false, error: '{"error":"not a folder"}' })).toBe(0)
    expect(LoopRunner.ticketCount({ ok: true, stdout: '{"tickets":"x"}' })).toBe(0)
  })
  it('knows a project Orca lists, by its real folder', () => {
    const answer = JSON.stringify({ ok: true, result: { repos: [{ path: '/work/a' }, { path: tmpdir() }] } })
    expect(LoopRunner.orcaKnows(answer, '/work/a')).toBe(true)
    expect(LoopRunner.orcaKnows(answer, '/work/b')).toBe(false)
    expect(LoopRunner.orcaKnows('not json', '/work/a')).toBe(false)
  })
})

describe('the loop tools', () => {
  type Registered = { name: string; execute: (args: unknown) => Promise<{ text: string }> }
  const agent = (sessionId: string) => {
    const tools: Registered[] = []
    return { tools, agent: { id: sessionId, session: { id: sessionId }, ctx: { tools: { register: (tool: unknown) => { tools.push(tool as Registered) } } } } }
  }
  let project: string
  let job: FakeJob
  let world: World
  let runner: LoopRunner
  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'factory-loop-tools-'))
    mkdirSync(join(project, '.bmad-loop'))
    job = new FakeJob(project)
    world = new World(project)
    world.stories = { 'epic-one': 2, 'epic-two': 1 }
    runner = new LoopRunner({ job, table: LoopTable.beside(join(standInFolder, 'jobLog.js')), orca: '/bin/orca', runner: world, sleep: async () => {} })
  })
  afterEach(() => { rmSync(project, { recursive: true, force: true }) })
  const tools = () => new LoopTools(runner, id => id === 'main', id => id.startsWith('factory-judge-'))

  it('gives every agent but a judge the five tools, and they work only in the main session', async () => {
    const main = agent('main')
    const other = agent('other')
    const judge = agent('factory-judge-1')
    const loop = tools()
    for (const each of [main, other, judge]) loop.attach(each.agent)
    expect(main.tools.map(tool => tool.name)).toEqual(['agree_batch', 'start_loop', 'finish_loop', 'stop_batch', 'start_helper'])
    expect(judge.tools).toEqual([])
    for (const [index, args] of [{ epics: ['epic-one'] }, { epic: 'epic-one' }, {}, {}].entries()) expect((await other.tools[index]!.execute(args)).text).toBe(LoopTools.NOT_MAIN)
    expect(job.lines).toEqual([])
    expect((await main.tools[0]!.execute({ epics: ['epic-one', 'epic-two'] })).text).toBe('Batch agreed, in this order: epic-one, epic-two.')
    const started = (await main.tools[1]!.execute({ epic: 'epic-one' })).text
    const runId = world.runs[0]!.run_id
    expect(started).toBe(`Started \`bmad-loop run --epic epic-one\` in Orca tab term_tab-1 of ${project}. Its build sessions show in Orca tab term_tab-2 (\`bmad-loop attach ${runId}\`).\nDry-run plan:\nplan: 2 stories of epic-one`)
    expect((await main.tools[2]!.execute({})).text).toBe(`Refused: The run ${runId} of epic-one has not finished (its status is running), so nothing was closed`)
    world.finish(runId)
    const finished = (await main.tools[2]!.execute({})).text
    expect(finished.split('\n')[0]).toBe(`The run ${runId} of epic-one finished: bmad-loop cleanup ran and Orca tab(s) term_tab-1, term_tab-2 closed.`)
    expect(finished.split('\n')[1]).toBe(`Next epic: Started \`bmad-loop run --epic epic-two\` in Orca tab term_tab-3 of ${project}. Its build sessions show in Orca tab term_tab-4 (\`bmad-loop attach ${world.runs[1]!.run_id}\`).`)
    expect((await main.tools[3]!.execute({})).text).toBe('Batch stopped: no further epic of epic-one, epic-two starts. The run of epic-two (Orca tab term_tab-3) is still running; it was not stopped.')
    world.finish(world.runs[1]!.run_id)
    expect((await main.tools[2]!.execute({})).text.split('\n')[1]).toBe('The owner stopped the batch, so no further epic starts.')
  })

  it('answers a refusal in words, never by throwing', async () => {
    const loop = tools()
    expect(await loop.start('main', { epic: 'other-epic' })).toBe('Refused: No batch is agreed in this job yet, so no run starts')
    expect(await loop.agree('main', null)).toMatch(/^Refused: A batch is a list/)
    expect(await loop.start('main', 'epic')).toMatch(/^Refused: /)
    expect(await loop.finish('main')).toBe('Refused: No run of this job is open, so there is nothing to finish')
    expect(await loop.stop('main')).toBe('Refused: No batch is agreed in this job, so there is none to stop')
    expect(world.calls).toEqual([])
  })

  it('registers through agent/created', () => {
    let listener: ((event: { agent: unknown }) => unknown) | undefined
    tools().install({ on: (_name: string, fn: (event: { agent: unknown }) => unknown) => { listener = fn; return () => {} } } as never)
    const main = agent('main')
    listener!({ agent: main.agent })
    expect(main.tools).toHaveLength(5)
  })

  it('starts a helper only from the main session, and says where its task is and how its result comes', async () => {
    mkdirSync(join(project, '_bmad-output', 'initiative-x', 'tickets', 'epic-one'), { recursive: true })
    const loop = tools()
    expect(await loop.helper('other', { task: 'fix it' })).toBe(LoopTools.NOT_MAIN)
    expect(await loop.helper('main', { task: 'fix it' })).toContain('Refused: No bmad-loop run of this job is open')
    await loop.agree('main', { epics: ['epic-one'] })
    await loop.start('main', { epic: 'epic-one' })
    const answer = await loop.helper('main', { task: 'fix it' })
    expect(answer).toMatch(/^Helper 1 started in Orca tab term_tab-3\. Its task: .*operator-.*\/helper-1\.md\. Its result will come to you as a message\.$/)
    expect(await loop.helper('main', { task: 'fix it' })).toContain('Refused: Helper 1 is still at work')
  })
})
