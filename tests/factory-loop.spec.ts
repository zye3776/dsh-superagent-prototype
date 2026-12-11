/**
 * The loop runner and its four main-session tools (stories 8.1 and 8.4), against a scripted world: a fake Orca, a fake bmad-loop and a fake ticket
 * script answer the commands the runner runs, and a fake job log keeps its lines. The factory's built files are stand-ins with the same exports as
 * `lib/dist/loopCommands.js`, `loopReady.js` and `loopWatch.js`; when ZEES_FACTORY_DIR says where the factory is, every case runs again with the real
 * built files (the project is then a temporary folder holding the factory's own loop settings, and the home folder a temporary one).
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'


import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LoopRefusal, LoopRunner, LoopTable, LoopTools, type LoopJob } from '../src/factory/loop.ts'
import { FactoryRecordFile, LOOP_WAIT_PREFIX, RecordsRefusal, isOwnerWait, type LoopDecision } from '../src/factory/records.ts'
import { ForkSummary, type ForkRequest } from '../src/factory/fork.ts'
import { LoopReport } from '../src/factory/report.ts'
import type { OrcaRun, OrcaRunner, RunOptions } from '../src/factory/talk.ts'
import type { DoorCaller } from '../src/factory/door.ts'

const COMMANDS = `const ROWS = {
  validate: ['bmad-loop', 'validate'], list: ['bmad-loop', 'list', '--json'], status: ['bmad-loop', 'status', '<run>', '--json'],
  'dry-run': ['bmad-loop', 'run', '--epic', '<epic>', '--dry-run'], cleanup: ['bmad-loop', 'cleanup'], repos: ['orca', 'repo', 'list', '--json'],
  stories: ['uv', 'run', '--no-cache', '_bmad/method/scripts/tickets.py', 'status', '<epic>'],
  run: ['bmad-loop', 'run', '--epic', '<epic>'], attach: ['bmad-loop', 'attach', '<run>'], close: ['orca', 'terminal', 'close', '--terminal', '<handle>', '--tab'],
  helper: ['claude', '--permission-mode', 'default', 'Read the file operator-<run>/helper-<number>.md in the folder of epic <epic>, do what it says, write your result to helper-<number>-result.md beside it, and end.'],
  diagnose: ['bmad-loop', 'diagnose', '<run>', '--json'], 'confirm-list': ['bmad-loop', 'confirm', '--list', '--json'],
  confirm: ['bmad-loop', 'confirm', '<story>', '--yes', '--reverify'], 'decisions-list': ['bmad-loop', 'decisions', '--list', '--json'],
  resume: ['bmad-loop', 'resume', '<run>'], 'resume-accept-baseline': ['bmad-loop', 'resume', '<run>', '--accept-baseline'],
  'resolve-reverify': ['bmad-loop', 'resolve', '<run>', '--story', '<story>', '--reverify'],
  'resolve-resume': ['bmad-loop', 'resolve', '<run>', '--story', '<story>', '--no-interactive', '--resume'],
  'resolve-abandon': ['bmad-loop', 'resolve', '<run>', '--story', '<story>', '--abandon'], stop: ['bmad-loop', 'stop', '<run>'],
  terminals: ['orca', 'terminal', 'list', '--json'], merges: ['git', 'log', '--format=%H%x09%cI%x09%s', '-n', '1000'],
}
const PLACES = { epic: /^[a-z0-9][a-z0-9-]{0,69}$/, handle: /^term_[A-Za-z0-9-]{1,100}$/, run: /^[0-9a-z][0-9a-z-]{0,63}$/, number: /^[1-9][0-9]{0,3}$/, story: /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/ }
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
    for (const place of Object.keys(values)) if (!row.some(arg => arg.includes('<' + place + '>'))) refuse('The command ' + name + ' has no place for ' + place)
    return { name, argv, tab: ['run', 'attach', 'helper', 'resume', 'resume-accept-baseline', 'resolve-reverify', 'resolve-resume', 'resolve-abandon'].includes(name), values: { ...values } }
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
  static FORK_MARKERS = { ask_owner: 'Technical fork for the owner (ask_owner):', 'no-answer': 'Technical fork with no answer (no-answer):' }
  static forkPause(reason) {
    if (!reason) return undefined
    if (reason.includes(LoopWatch.FORK_MARKERS.ask_owner)) return { why: 'ask_owner' }
    if (reason.includes(LoopWatch.FORK_MARKERS['no-answer'])) return { why: 'no-answer' }
    return undefined
  }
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
  readonly lines: { kind: string; project: string; summary: string; ms?: number; ref?: string }[] = []
  /** The loop decisions written, in order; `refuseDecisions` makes the next write fail as the records module would. */
  readonly decisions: unknown[] = []
  refuseDecisions: string | undefined
  home: string | undefined
  /** The session's own folder, when it is not the project itself: a worktree of it. */
  root: string | undefined
  constructor(home: string) { this.home = home }
  async homeProject() { return this.home }
  sourceRoot(project: string) { return this.root ?? project }
  async batchAgreed(project: string, epics: readonly string[]) { this.lines.push({ kind: 'batch_agreed', project, summary: epics.join(', ') }) }
  async batchStopped(project: string, summary: string) { this.lines.push({ kind: 'batch_stopped', project, summary }) }
  async loopCommand(project: string, command: string, ms?: number) { this.lines.push({ kind: 'loop_command', project, summary: command, ms }) }
  async sessionStarted(project: string, handle: string) { this.lines.push({ kind: 'session_start', project, summary: handle }) }
  /** What the records module's mask makes of a line before it is written; by default nothing changes. */
  mask: (line: LoopDecision) => LoopDecision = line => line
  async loopDecided(line: LoopDecision) {
    if (this.refuseDecisions !== undefined) throw new RecordsRefusal(503, this.refuseDecisions)
    this.decisions.push(line)
    this.lines.push({ kind: 'loop_decision', project: line.project, summary: `${line.blocker}: ${line.choice}`, ref: line.decision_id })
    return this.mask(line)
  }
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
  /** What `status --json` adds for a run: its pause, its tasks. */
  paused = new Map<string, Record<string, unknown>>()
  /** Whether a `resume`, `resolve` or `confirm` moves the run on: its pause is lifted and it reads running. */
  clearingMoves = true
  /** Each epic's tickets in full, as `tickets.py status` lists them; an epic not named here gets `stories` tickets with an id only. */
  tickets: Record<string, Record<string, unknown>[]> = {}
  /** The tabs Orca shows open: each one a `terminal create` opened and no `close` closed, and these besides. */
  readonly openTabs = new Set<string>()
  /** The lines `git log --format=%H%x09%cI%x09%s` prints, newest first. */
  merges: string[] = []
  private tabs = 0
  constructor(project: string) { this.repos = [project] }

  /** The run `run` moves on: no pause left, and it reads running. */
  lift(run: string) {
    this.paused.delete(run)
    this.runs = this.runs.map(each => each.run_id === run ? { ...each, status: 'running' } : each)
  }
  /** The run `run` pauses at `stage`, for `reason`, on `story`. */
  pause(run: string, stage: string, reason: string, story: string | null = null, tasks: Record<string, unknown>[] = []) {
    this.runs = this.runs.map(each => each.run_id === run ? { ...each, status: 'paused' } : each)
    this.paused.set(run, { paused_stage: stage, paused_reason: reason, paused_story_key: story, tasks })
  }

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
      const cleared = /^bmad-loop (?:resume|resolve) (\S+)/.exec(typed)?.[1]
      if (cleared !== undefined && this.clearingMoves) this.lift(cleared)
      if (epic !== undefined) this.runs.push({ run_id: `20261204-0000${this.runs.length}0-${epic.slice(0, 4)}`, status: 'running' })
      this.openTabs.add(`term_tab-${++this.tabs}`)
      return json({ ok: true, result: { terminal: { handle: `term_tab-${this.tabs}` } } })
    }
    if (program === '/bin/orca' && args[0] === 'terminal' && args[1] === 'close') { this.openTabs.delete(args[3]!); return json({ ok: true }) }
    if (program === '/bin/orca' && args.join(' ') === 'terminal list --json') return json({ id: 'x', ok: true, result: { terminals: [...this.openTabs].map(handle => ({ handle, title: 'a tab' })) } })
    if (program === 'git' && args.join(' ') === 'log --format=%H%x09%cI%x09%s -n 1000') return { ok: true, stdout: this.merges.join('\n') }
    if (program === '/bin/orca' && args.join(' ') === 'repo list --json') return json({ ok: true, result: { repos: this.repos.map(path => ({ path })) } })
    if (program === 'uv') {
      const epic = args.at(-1)!
      if (this.tickets[epic] !== undefined) return json({ tickets: this.tickets[epic] })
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
        // bmad-loop's status says in-progress for a run its list shows running or interrupted (a dead engine).
        const word = run === undefined ? 'unknown' : ['running', 'interrupted'].includes(run.status) ? 'in-progress' : run.status
        return json({ run_id: status[1], status: word, finished: run?.status === 'finished', stopped: run?.status === 'stopped', crashed: run?.status === 'crashed', ...this.paused.get(status[1]!) })
      }
      const stop = /^stop (\S+)$/.exec(rest)
      if (stop !== null) {
        // As bmad-loop does: a paused run stays listed as paused and its status says stopped (`runs._classify` checks paused first).
        const pause = this.paused.get(stop[1]!)
        if (pause !== undefined) this.paused.set(stop[1]!, { ...pause, stopped: true })
        else this.finish(stop[1]!, 'stopped')
        return { ok: true, stdout: `run ${stop[1]} stopped` }
      }
      const diagnose = /^diagnose (\S+) --json$/.exec(rest)
      if (diagnose !== null) return json({ run_id: diagnose[1], cause: 'the engine died on a full disk' })
      if (rest === 'confirm --list --json') return json({ awaiting: [{ story_key: '1.2', owes: 'publish the changelog page' }] })
      if (rest === 'decisions --list --json') return json([])
      const confirm = /^confirm (\S+) --yes --reverify$/.exec(rest)
      if (confirm !== null) {
        if (this.clearingMoves) for (const [run, extra] of this.paused) this.paused.set(run, { ...extra, tasks: [{ story_key: confirm[1], phase: 'verifying' }] })
        return json({ confirmed: confirm[1] })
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
  let ids = 0
  /** What the owner typed in the main session, with the fake clock's time. */
  let typed: { id: number; at: number; text: string }[] = []
  const owner = { typedSince: (since: number) => typed.filter(message => message.at >= since).map(({ id, text }) => ({ id, text })) }
  const says = (text: string) => { typed.push({ id: typed.length + 1, at: clock, text }) }
  /** The owner types `words` in the session, and the super agent records them as their answer. */
  const answered = (who: LoopRunner, waitId: string, words: string) => { says(words); return who.answerOwner(waitId, words) }
  const make = (options: { orca?: string | undefined; table?: LoopTable } = {}) =>
    new LoopRunner({ job, table: options.table ?? table, orca: 'orca' in options ? options.orca : '/bin/orca', owner, runner: world, now: () => (clock += 5), sleep: async () => {}, newId: () => `id-${++ids}` })

  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'factory-loop-project-'))
    home = mkdtempSync(join(tmpdir(), 'factory-loop-home-'))
    savedHome = process.env.HOME
    process.env.HOME = home
    // A ready project: the factory's own loop settings when the real files are used, an empty .bmad-loop/ for the stand-in.
    // The real files also want the render step's allow rule in the project's settings (story 8.14).
    if (FACTORY !== '') {
      cpSync(join(FACTORY, 'tools', 'loop-policy'), join(project, '.bmad-loop'), { recursive: true })
      mkdirSync(join(project, '.claude'))
      const render = `Bash(uv run --no-cache "${join(project, '_bmad', 'scripts', 'render_skill.py')}" *)`
      writeFileSync(join(project, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: [render] } }))
    } else mkdirSync(join(project, '.bmad-loop'))
    job = new FakeJob(project)
    world = new World(project)
    world.stories = { 'epic-one': 2, 'epic-two': 2, 'epic-empty': 0 }
    clock = 1000
    ids = 0
    typed = []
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

  // Only the factory's real readiness check reads the render rule; the stand-in does not (story 8.14).
  it.skipIf(FACTORY === '' || !jobLogFile.startsWith(FACTORY))('refuses to start, naming the settings file and the rule, when the render step is not allowed (real files)', async () => {
    rmSync(join(project, '.claude'), { recursive: true, force: true })
    await runner.agree(['epic-one'])
    const refusal = await runner.start('epic-one').then(() => 'started', (error: Error) => error.message)
    expect(refusal).toContain(`${join(project, '.claude', 'settings.json')} does not allow bmad-build's render step`)
    expect(refusal).toContain(`Bash(uv run --no-cache "${join(project, '_bmad', 'scripts', 'render_skill.py')}" *)`)
    expect(world.calls.some(call => call.line.includes('terminal create'))).toBe(false)
  })

  // bmad-loop lists a run stopped while it was paused as paused; its status says stopped (story 8.14).
  it('starts when the only listed run was stopped while paused, reading its status without a job log line', async () => {
    world.runs = [{ run_id: '20261204-090324-8ddb', status: 'paused' }]
    world.paused.set('20261204-090324-8ddb', { paused_stage: 'environment', stopped: true })
    await runner.agree(['epic-one'])
    const run = await runner.start('epic-one')
    expect(run.run).toBeDefined()
    expect(world.calls.map(call => call.line)).toContain('bmad-loop status 20261204-090324-8ddb --json')
    expect(job.commands).not.toContain('bmad-loop status 20261204-090324-8ddb --json')
  })

  it('still refuses when the listed run\'s status cannot be read: a live run cannot be ruled out', async () => {
    world.runs = [{ run_id: '20261204-090324-8ddb', status: 'paused' }]
    world.failing.set('bmad-loop status 20261204-090324-8ddb --json', 'no such run')
    await runner.agree(['epic-one'])
    await expect(runner.start('epic-one')).rejects.toThrow('The run 20261204-090324-8ddb is paused in')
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

  it('closes a run whose engine died (in-progress in its status, interrupted in the list) as crashed, and starts no next epic (review F2)', async () => {
    await runner.agree(['epic-one', 'epic-two'])
    const first = await runner.start('epic-one')
    world.finish(first.run!, 'interrupted')
    const done = await runner.finish()
    expect(done).toMatchObject({ epic: 'epic-one', run: first.run, ended: 'crashed', closed: ['term_tab-1', 'term_tab-2'], problems: [] })
    expect(done.next).toBeUndefined()
    expect(job.commands).toContain('bmad-loop cleanup')
    expect(runner.running).toEqual([])
    // The project is free again: the epic can be started anew.
    expect((await runner.start('epic-one')).epic).toBe('epic-one')
  })

  it('runs a batch of two one after the other: the first run\'s tabs close before the second run\'s tab opens', async () => {
    await runner.agree(['epic-one', 'epic-two'])
    const first = await runner.start('epic-one')
    await expect(runner.finish()).rejects.toThrow(`The run ${first.run} of epic-one has not finished (its status is in-progress), so nothing was closed`)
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

  it('refuses a new batch while a run of this job is live, also after the batch was stopped, and takes it once the run is closed (review follow-up 4)', async () => {
    await runner.agree(['epic-one'])
    const run = await runner.start('epic-one')
    const said = `The run of epic-one (${run.run}) is still live: finish or stop the current run first, then agree the new batch; nothing was agreed`
    await expect(runner.agree(['epic-two'])).rejects.toThrow(said)
    expect(runner.agreed).toEqual(['epic-one'])
    await runner.stop()
    await expect(runner.agree(['epic-two'])).rejects.toThrow(said)
    expect(job.lines.filter(line => line.kind === 'batch_agreed')).toHaveLength(1)
    expect(runner.running).toHaveLength(1)
    world.finish(run.run!)
    await runner.finish()
    expect(await runner.agree(['epic-two'])).toEqual(['epic-two'])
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

  describe('through the door to the Mac (the factory\'s epic 16, story 10)', () => {
    /**
     * A stand-in door: it gets only a row's name and values, fills the row with the same table as the real door, and runs it in the scripted world
     * in the project's folder; a tab row through Orca's tab command, as the real door does with the Mac's orca.
     */
    class StandInDoor implements DoorCaller {
      readonly calls: { name: string; values: Record<string, string> }[] = []
      /** The project each call named, in order. */
      readonly projects: string[] = []
      unreachable: string | undefined
      async call(name: string, values: Readonly<Record<string, string>>, _timeoutMs: number, named: string): Promise<OrcaRun> {
        this.calls.push({ name, values: { ...values } })
        this.projects.push(named)
        if (this.unreachable !== undefined) return { ok: false, error: this.unreachable }
        const { LoopCommands } = await table.module()
        const commands = new LoopCommands()
        const filled = commands.fill(name, values)
        const argv = filled.tab ? commands.tabOpen(project, LoopCommands.titleOf(filled), filled.argv) : filled.argv
        const [program, ...args] = argv
        return world.run(program === 'orca' ? '/bin/orca' : program!, args, 0, filled.tab ? {} : { cwd: project })
      }
    }
    let door: StandInDoor
    let through: LoopRunner
    beforeEach(() => {
      door = new StandInDoor()
      through = new LoopRunner({ job, table, orca: undefined, owner, runner: world, door, now: () => (clock += 5), sleep: async () => {}, newId: () => `id-${++ids}` })
    })

    it('starts a run with no orca of its own: each row goes to the door by name and values, and the job log reads as on the Mac', async () => {
      await through.agree(['epic-one'])
      const run = await through.start('epic-one')
      const runId = world.runs[0]!.run_id
      expect(door.calls).toEqual([
        { name: 'stories', values: { epic: 'epic-one' } },
        { name: 'validate', values: {} },
        { name: 'list', values: {} },
        { name: 'dry-run', values: { epic: 'epic-one' } },
        { name: 'run', values: { epic: 'epic-one' } },
        { name: 'list', values: {} },
        { name: 'attach', values: { run: runId } },
      ])
      // Orca's repository list is not compared with the copy's own path for the project: the door's tab names the Mac's folder.
      expect(world.calls.map(call => call.line)).not.toContain('/bin/orca repo list --json')
      // Every row named the project the runner works in: one-shot rows and tab rows alike.
      expect(door.projects).toEqual(door.calls.map(() => project))
      expect(run).toMatchObject({ epic: 'epic-one', handle: 'term_tab-1', attach: 'term_tab-2', run: runId })
      expect(job.commands.slice(-3)).toEqual(['bmad-loop run --epic epic-one', 'bmad-loop list --json', `bmad-loop attach ${runId}`])
    })

    it('tells the door the session\'s own folder, a worktree of the project, while the job log stays with the project', async () => {
      job.root = '/Users/pat/orca/workspaces/app/feature'
      await through.agree(['epic-one'])
      await through.start('epic-one')
      expect(door.calls.length).toBeGreaterThan(0)
      expect(door.projects.every(named => named === '/Users/pat/orca/workspaces/app/feature')).toBe(true)
      expect(job.lines.every(line => line.project === project)).toBe(true)
    })

    it('records a failed row with the door\'s error text, and a tab the owner closed already counts as closed', async () => {
      await through.agree(['epic-one'])
      const run = await through.start('epic-one')
      world.failing.set('bmad-loop cleanup', 'boom')
      world.failing.set(`/bin/orca terminal close --terminal ${run.attach} --tab`, 'terminal_handle_stale')
      world.finish(run.run!)
      const finished = await through.finish()
      expect(job.commands).toContain('bmad-loop cleanup (failed: boom)')
      expect(job.commands).toContain(`orca terminal close --terminal ${run.attach} --tab (already closed)`)
      // The close rows named the project too.
      expect(door.projects.every(named => named === project)).toBe(true)
      expect(finished.problems.some(problem => problem.includes('terminal_handle_stale'))).toBe(false)
    })

    it('refuses to start when the door does not answer, in the door\'s words, and opens no tab', async () => {
      await through.agree(['epic-one'])
      door.unreachable = 'the door to the Mac (http://127.0.0.1:7777/mcp) did not answer: fetch failed'
      await expect(through.start('epic-one')).rejects.toThrow('the door to the Mac')
      expect(world.calls.some(call => call.line.includes('terminal create'))).toBe(false)
    })

    it('starts no helper: the task file would go into the read-only project, so nothing is written and no tab opens', async () => {
      const folder = join(project, '_bmad-output', 'initiative-x', 'tickets', 'epic-one')
      mkdirSync(folder, { recursive: true })
      await through.agree(['epic-one'])
      const run = await through.start('epic-one')
      const before = door.calls.length
      await expect(through.startHelper('Fix broken.json.')).rejects.toThrow('No helper can start from a container copy yet')
      expect(existsSync(join(folder, `operator-${run.run}`))).toBe(false)
      expect(door.calls.length).toBe(before)
    })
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

  describe('clearing a blocker (story 8.7)', () => {
    const DECISION = {
      blocker: 'paused at environment: probe `false` failed', background: 'The probe failed before the dev session; ATTENTION says so.',
      options: ['fix the probe, then resume', 'leave it for the owner'], choice: 'fix the probe, then resume', reason: 'One right answer: the environment, not the story.',
    }
    const LONG_REASON = `environment fault before dev session dispatch: ${'probe output line. '.repeat(30)}end of reason`
    /** A run of epic-one open with a known id, paused at `stage`. */
    const paused = async (stage = 'environment', story: string | null = null, tasks: Record<string, unknown>[] = []) => {
      await runner.agree(['epic-one'])
      const run = await runner.start('epic-one')
      world.pause(run.run!, stage, LONG_REASON, story, tasks)
      return run.run!
    }

    it('reads the status with the whole paused reason, the tasks not done and the end of the ATTENTION file, recorded as a loop command', async () => {
      const run = await paused('escalation', '1.2', [{ story_key: '1.1', phase: 'done' }, { story_key: '1.2', phase: 'escalated', defer_reason: 'verify failed' }])
      mkdirSync(join(project, '.bmad-loop', 'runs', run), { recursive: true })
      writeFileSync(join(project, '.bmad-loop', 'runs', run, 'ATTENTION'), `${'x'.repeat(5000)}\n[2026-12-04 08:00:00] escalation: story 1.2 needs a look\n`)
      const read = await runner.readRun('status')
      expect(read).toContain(`run ${run}: status paused`)
      expect(read).toContain('paused_stage: escalation')
      expect(read).toContain('paused_story_key: 1.2')
      expect(read).toContain(`paused_reason: ${LONG_REASON}`)
      expect(read).toContain('- 1.2: escalated, defer_reason: verify failed')
      expect(read).not.toContain('- 1.1:')
      expect(read).toContain('ATTENTION (its end):')
      expect(read).toContain('escalation: story 1.2 needs a look')
      expect(read.length).toBeLessThan(LONG_REASON.length + LoopRunner.ATTENTION_CHARS + 1_000)
      expect(job.commands.at(-1)).toBe(`bmad-loop status ${run} --json`)
    })

    it('says when the run has no ATTENTION file, and reads diagnose, confirm-list and decisions-list as they answer', async () => {
      const run = await paused()
      expect(await runner.readRun()).toContain('ATTENTION: no file')
      expect(await runner.readRun('diagnose')).toContain('the engine died on a full disk')
      expect(await runner.readRun('confirm-list')).toContain('publish the changelog page')
      expect(await runner.readRun('decisions-list')).toBe('[]')
      expect(job.commands.slice(-3)).toEqual([`bmad-loop diagnose ${run} --json`, 'bmad-loop confirm --list --json', 'bmad-loop decisions --list --json'])
      await expect(runner.readRun('cleanup')).rejects.toThrow('read_run reads only status, diagnose, confirm-list, decisions-list')
    })

    it('records a decision for the open run before anything acts: no team, by the super agent, its id returned', async () => {
      const run = await paused('environment', '1.2')
      const calls = world.calls.length
      const line = await runner.decide({ ...DECISION, story: '1.2' })
      expect(line).toMatchObject({ decision_id: 'loop-id-1', run, epic: 'epic-one', story: '1.2', project, team: [], by: 'super_agent', contradicts: [], critical: false, ...DECISION })
      expect(job.decisions).toEqual([line])
      expect(job.lines.at(-1)).toMatchObject({ kind: 'loop_decision', ref: 'loop-id-1' })
      // A decision reads the run's status once, to see that no technical fork holds the story, or the story the run is paused on (story 13.6); the read is no job log line.
      expect(world.calls.slice(calls).map(call => call.line)).toEqual([`bmad-loop status ${run} --json`])
      expect((await runner.decide(DECISION)).story).toBeNull()
      expect(world.calls.slice(calls).map(call => call.line)).toEqual([`bmad-loop status ${run} --json`, `bmad-loop status ${run} --json`])
      expect(job.commands).not.toContain(`bmad-loop status ${run} --json`)
    })

    it.each([
      [{ ...DECISION, blocker: ' ' }, 'A decision needs blocker'],
      [{ ...DECISION, reason: undefined }, 'A decision needs reason'],
      [{ ...DECISION, options: [] }, 'A decision needs options'],
      [{ ...DECISION, options: ['ok', ''] }, 'Option 2 is empty'],
      [{ ...DECISION, background: 'x'.repeat(LoopRunner.DECISION_CHARS + 1) }, 'longer than'],
      [{ ...DECISION, story: '../etc' }, 'story'],
    ])('refuses a decision with a missing, empty or too long field, or a story the table would not take, writing nothing (%#)', async (fields, said) => {
      await paused()
      await expect(runner.decide(fields)).rejects.toThrow(said)
      expect(job.decisions).toEqual([])
    })

    it('refuses to read, decide or clear with no open run', async () => {
      await expect(runner.readRun()).rejects.toThrow('No bmad-loop run of this job is open')
      await expect(runner.decide(DECISION)).rejects.toThrow('No bmad-loop run of this job is open')
      await expect(runner.clear('loop-id-1', 'resume')).rejects.toThrow('No bmad-loop run of this job is open')
      expect(world.calls).toEqual([])
    })

    it('when the decision cannot be written, refuses and lets nothing act on it', async () => {
      await paused()
      job.refuseDecisions = 'The configured recordsModule cannot check a loop decision, so it is not written'
      await expect(runner.decide(DECISION)).rejects.toThrow('The decision was not recorded, so nothing may act on it: The configured recordsModule cannot check')
      const calls = world.calls.length
      await expect(runner.clear('loop-id-1', 'resume')).rejects.toThrow('No decision with that id was recorded')
      expect(world.calls.length).toBe(calls)
    })

    it('clears under a recorded decision only, and only with a clearing row', async () => {
      await paused()
      let calls = world.calls.length
      await expect(runner.clear('loop-made-up', 'resume')).rejects.toThrow('record it first with decide_blocker')
      expect(world.calls.length).toBe(calls)
      const { decision_id: id } = await runner.decide(DECISION)
      // The decision read the run's status once (story 13.6); the refused clears below run and read nothing.
      calls = world.calls.length
      await expect(runner.clear(id, 'cleanup')).rejects.toThrow('clear_blocker runs only resume, resume-accept-baseline, resolve-reverify, confirm')
      await expect(runner.clear(id, 'resolve-reverify')).rejects.toThrow('resolve-reverify needs the story it is for')
      await expect(runner.clear(id, 'confirm', '../x')).rejects.toThrow('story')
      expect(world.calls.length).toBe(calls)
    })

    it('resumes in a tab kept with the run, after the decision line, and says the run moves again', async () => {
      const run = await paused()
      const { decision_id: id } = await runner.decide(DECISION)
      const cleared = await runner.clear(id, 'resume')
      expect(cleared).toEqual({ command: `bmad-loop resume ${run}`, handle: 'term_tab-3', moved: true, status: 'status in-progress, bmad-loop list says running' })
      const kinds = job.lines.slice(-3).map(line => [line.kind, line.kind === 'loop_decision' ? line.ref : line.summary])
      expect(kinds).toEqual([['loop_decision', id], ['loop_command', `bmad-loop resume ${run}`], ['session_start', 'term_tab-3']])
      expect(runner.running[0]?.tabs).toEqual(['term_tab-3'])
      // The finished run closes the resume tab with its own.
      world.finish(run)
      expect((await runner.finish()).closed).toEqual(['term_tab-1', 'term_tab-2', 'term_tab-3'])
    })

    it('says the run has not moved when its status still shows the same pause after every read', async () => {
      const run = await paused()
      world.clearingMoves = false
      const { decision_id: id } = await runner.decide(DECISION)
      const before = world.calls.filter(call => call.line === `bmad-loop status ${run} --json`).length
      expect(await runner.clear(id, 'resume-accept-baseline')).toMatchObject({ moved: false, status: 'status paused, paused at environment, bmad-loop list says paused' })
      // One read before the act, then MOVE_TRIES after it; none of them a job log line.
      expect(world.calls.filter(call => call.line === `bmad-loop status ${run} --json`).length - before).toBe(1 + LoopRunner.MOVE_TRIES)
      expect(job.commands.at(-1)).toBe(`bmad-loop resume ${run} --accept-baseline`)
    })

    it('confirms a story as a one-shot command and sees the run move by the story\'s phase', async () => {
      const run = await paused('escalation', null, [{ story_key: '1.2', phase: 'awaiting-operator' }])
      const { decision_id: id } = await runner.decide({ ...DECISION, story: '1.2' })
      expect(await runner.clear(id, 'confirm', '1.2')).toEqual({ command: 'bmad-loop confirm 1.2 --yes --reverify', moved: true, status: 'status paused, paused at escalation, bmad-loop list says paused' })
      expect(job.commands.at(-1)).toBe('bmad-loop confirm 1.2 --yes --reverify')
      expect(runner.running[0]?.tabs).toBeUndefined()
      expect(run).toBeDefined()
    })

    it('tells a clearing command that failed in its first line, and makes no move check', async () => {
      const run = await paused()
      world.failing.set('bmad-loop confirm 1.2 --yes --reverify', 'error: story 1.2 is not awaiting the operator\nmore')
      const { decision_id: id } = await runner.decide(DECISION)
      const reads = world.calls.filter(call => call.line === `bmad-loop status ${run} --json`).length
      expect(await runner.clear(id, 'confirm', '1.2')).toEqual({ command: 'bmad-loop confirm 1.2 --yes --reverify', failed: 'error: story 1.2 is not awaiting the operator', moved: false, status: 'status paused, paused at environment, bmad-loop list says paused' })
      expect(world.calls.filter(call => call.line === `bmad-loop status ${run} --json`).length - reads).toBe(1)
    })

    it('re-verifies a story with resolve in a tab', async () => {
      const run = await paused('escalation', '1.2')
      const { decision_id: id } = await runner.decide({ ...DECISION, story: '1.2' })
      expect(await runner.clear(id, 'resolve-reverify', '1.2')).toMatchObject({ command: `bmad-loop resolve ${run} --story 1.2 --reverify`, moved: true })
    })

    it('judges a move by bmad-loop\'s own words: a live engine in the list, a finish, or a new pause; never a crash, a stop or a dead engine', () => {
      const paused = { status: { status: 'paused', paused_stage: 'environment', paused_story_key: null }, listed: 'paused' }
      expect(LoopRunner.moved(paused, { status: { status: 'in-progress', paused_stage: null }, listed: 'running' })).toBe(true)
      expect(LoopRunner.moved(paused, { status: { status: 'finished', finished: true } })).toBe(true)
      expect(LoopRunner.moved(paused, { status: { status: 'paused', paused_stage: 'escalation', paused_story_key: '1.2' }, listed: 'paused' })).toBe(true)
      expect(LoopRunner.moved(paused, paused)).toBe(false)
      // A dead engine still reads in-progress in its status: only the list tells.
      const dead = { status: { status: 'in-progress', paused_stage: null }, listed: 'interrupted' }
      expect(LoopRunner.moved(dead, dead)).toBe(false)
      expect(LoopRunner.moved(dead, { status: dead.status, listed: 'running' })).toBe(true)
      expect(LoopRunner.moved(paused, { status: { status: 'stopped', stopped: true, paused_stage: null }, listed: 'stopped' })).toBe(false)
      expect(LoopRunner.moved(paused, { status: { status: 'crashed', crashed: true }, listed: 'crashed' })).toBe(false)
      expect(LoopRunner.moved(paused, {})).toBe(false)
      expect(LoopRunner.moved({}, { status: { status: 'paused', paused_stage: 'environment' } })).toBe(false)
      expect(LoopRunner.moved({}, { status: { status: 'in-progress' }, listed: 'running' })).toBe(true)
    })

    it('resumes a run whose engine died (in-progress in its status, interrupted in the list) and sees it move once the list shows it running', async () => {
      const run = await paused()
      world.paused.delete(run)
      world.runs = world.runs.map(each => each.run_id === run ? { ...each, status: 'interrupted' } : each)
      const { decision_id: id } = await runner.decide({ ...DECISION, blocker: 'crashed: its engine died' })
      expect(await runner.clear(id, 'resume')).toMatchObject({ moved: true, status: 'status in-progress, bmad-loop list says running' })
    })

    it('says a run that stopped after the clearing command has not moved', async () => {
      const run = await paused()
      world.clearingMoves = false
      const { decision_id: id } = await runner.decide(DECISION)
      world.finish(run, 'stopped')
      world.paused.delete(run)
      expect(await runner.clear(id, 'resume')).toMatchObject({ moved: false, status: 'status stopped, bmad-loop list says stopped' })
    })

    it('refuses a decision of an earlier run for the run open now', async () => {
      const first = await paused()
      const { decision_id: id } = await runner.decide(DECISION)
      world.finish(first)
      world.paused.delete(first)
      await runner.finish()
      await runner.agree(['epic-two'])
      await runner.start('epic-two')
      await expect(runner.clear(id, 'resume')).rejects.toThrow('No decision with that id was recorded for the open run')
    })

    it('takes an empty story as none: the blocker is the whole run\'s', async () => {
      await paused()
      expect((await runner.decide({ ...DECISION, story: '' })).story).toBeNull()
    })

    it('the clear tool says plainly when the command failed and when the run has not moved', async () => {
      const run = await paused()
      const tools = new LoopTools(runner, id => id === 'main-1', () => false)
      await tools.decide('main-1', DECISION)
      world.failing.set('bmad-loop confirm 1.2 --yes --reverify', 'error: story 1.2 is not awaiting the operator')
      expect(await tools.clear('main-1', { decision_id: 'loop-id-1', row: 'confirm', story: '1.2' }))
        .toBe(`\`bmad-loop confirm 1.2 --yes --reverify\` failed: error: story 1.2 is not awaiting the operator. The run is as it was (status paused, paused at environment, bmad-loop list says paused); read it before you try anything else.\n${LoopTools.TELL_OWNER}`)
      world.clearingMoves = false
      expect(await tools.clear('main-1', { decision_id: 'loop-id-1', row: 'resume' }))
        .toBe(`Ran \`bmad-loop resume ${run}\` in Orca tab term_tab-3. The run has not moved in 60 seconds: status paused, paused at environment, bmad-loop list says paused. Read it again before you try anything else.\n${LoopTools.TELL_OWNER}`)
    })

    it('the three tools answer only the main session, and in plain words', async () => {
      const run = await paused()
      const tools = new LoopTools(runner, id => id === 'main-1', () => false)
      for (const answer of [await tools.read('other', {}), await tools.decide('other', DECISION), await tools.clear('other', { decision_id: 'x', row: 'resume' })]) {
        expect(answer).toBe(LoopTools.NOT_MAIN)
      }
      expect(await tools.read('main-1', {})).toContain('paused_stage: environment')
      const decided = await tools.decide('main-1', DECISION)
      expect(decided).toBe(`Decision recorded as loop-id-1 for the run ${run} of epic-one. Clear the blocker under this id.\n${LoopTools.TELL_OWNER}`)
      expect(await tools.clear('main-1', { decision_id: 'loop-id-1', row: 'resume' })).toBe(`Ran \`bmad-loop resume ${run}\` in Orca tab term_tab-3. The run moves again: status in-progress, bmad-loop list says running.\n${LoopTools.TELL_OWNER}`)
      expect(await tools.clear('main-1', { decision_id: 'nope', row: 'resume' })).toMatch(/^Refused: No decision with that id/)
    })

    it('registers thirteen tools, the three of story 8.7, the two of story 8.8, the two of story 8.9 and the report of story 8.12 among them', () => {
      const names: string[] = []
      new LoopTools(runner, () => true, () => false).attach({ id: 'a', session: { id: 'main-1' }, ctx: { tools: { register: (tool: { name: string }) => { names.push(tool.name) } } } } as never)
      expect(names).toEqual(['agree_batch', 'start_loop', 'finish_loop', 'stop_batch', 'start_helper', 'read_run', 'decide_blocker', 'clear_blocker', 'call_team', 'carry_out_decision', 'wait_for_owner', 'answer_owner', 'report_batch'])
    })

    describe('a judgement call (story 8.8)', () => {
      const ASK = { question: 'Should GOODBYE.md get a "# Goodbye" heading the spec does not ask for?', evidence: 'paused_reason: CRITICAL escalation: the spec says nothing of a heading; the PRD FR-2 says every page has one.', story: '1.2' }
      const epicFolder = () => join(project, '_bmad-output', 'initiative-x', 'tickets', 'epic-one')
      /** A meeting result in the fork's shape: `leanings` gives each member's option, in the order architect, product owner, developer, product manager. */
      const result = (leanings: number[], drop?: string) => [
        '## Question', 'Should GOODBYE.md get a heading?', '', '## Options', '1. Add the heading: follows the PRD, goes beyond the spec.', '2. Leave it out: follows the spec, breaks PRD FR-2.', '3. Ask the owner.', '',
        ...LoopRunner.TEAM.filter(({ role }) => role !== drop).flatMap(({ role }, index) => [`## ${role}`, `Leans to: ${leanings[index]}`, `The ${role} view, checked against the files.`, '']),
        '## Decision', 'None. The team does not decide; the super agent decides.', '',
      ].join('\n')
      /** A spec-gap pause of story 1.2 with the epic's folder made, and a team meeting held whose result is `text`; its number. */
      const met = async (text: string | undefined) => {
        mkdirSync(epicFolder(), { recursive: true })
        const run = await paused('escalation', '1.2', [{ story_key: '1.2', phase: 'escalated' }])
        const meeting = await runner.callTeam(ASK)
        writeFileSync(meeting.resultFile, text ?? 'gone')
        await runner.helperLook()
        // No text: the meeting ended (its tab is closed) and its result is gone.
        if (text === undefined) rmSync(meeting.resultFile)
        return { run, meeting }
      }
      const TEAM_DECISION = { blocker: 'paused at escalation: spec gap on story 1.2', background: 'The spec is silent on a heading; the PRD asks for one.', choice: 'Add the heading', reason: 'The PRD rules every page; the spec only forgot it.', story: '1.2' }

      it('calls the team in a helper whose task the fork writes: party mode, the four roles, the result shape, the question and the evidence', async () => {
        mkdirSync(epicFolder(), { recursive: true })
        const run = await paused('escalation', '1.2')
        const meeting = await runner.callTeam(ASK)
        expect(meeting).toMatchObject({ number: 1, kind: 'meeting', handle: 'term_tab-3' })
        const task = readFileSync(meeting.taskFile, 'utf8')
        expect(task.split('\n')[0]).toBe(`# Team meeting (helper 1) for epic-one, bmad-loop run ${run}`)
        for (const part of ['`bmad-party-mode`', '`--non-interactive --mode subagent`', 'the architect (Winston), the product owner (Sofia), the developer (Amelia), the product manager (John)', 'You decide nothing',
          join(epicFolder(), '.memlog.md'), 'Story: 1.2', ASK.question, ASK.evidence, 'helper-1-result.md', '## Options', 'Leans to:', 'None. The team does not decide; the super agent decides.']) {
          expect(task).toContain(part)
        }
        for (const { role } of LoopRunner.TEAM) expect(task).toContain(`## ${role}\nLeans to:`)
        expect(job.lines.slice(-2).map(line => line.kind)).toEqual(['loop_command', 'session_start'])
        // The team meets in the 8.6 helper row: Claude Code with prompts on.
        expect(job.commands.at(-1)).toMatch(/^claude --permission-mode default /)
        expect(world.calls.at(-1)!.line).not.toContain('GOODBYE')
      })

      it.each([
        [{ ...ASK, question: ' ' }, 'A team meeting needs the question'],
        [{ ...ASK, evidence: undefined }, 'A team meeting needs the evidence'],
        [{ ...ASK, story: '../x' }, 'story'],
      ])('refuses a meeting with no question, no evidence or a bad story, writing nothing (%#)', async (ask, said) => {
        mkdirSync(epicFolder(), { recursive: true })
        await paused('escalation', '1.2')
        const calls = world.calls.length
        await expect(runner.callTeam(ask)).rejects.toThrow(said)
        expect(world.calls.length).toBe(calls)
        expect(runner.helperAtWork).toBeUndefined()
      })

      it('refuses a meeting with no open run, or while a helper is at work', async () => {
        await expect(runner.callTeam(ASK)).rejects.toThrow('No bmad-loop run of this job is open')
        mkdirSync(epicFolder(), { recursive: true })
        await paused('escalation', '1.2')
        await runner.startHelper('fix a file')
        await expect(runner.callTeam(ASK)).rejects.toThrow('Helper 1 is still at work')
      })

      it('tells the meeting\'s end with the next step: decide with the meeting, by the guideline', async () => {
        mkdirSync(epicFolder(), { recursive: true })
        await paused('escalation', '1.2')
        const meeting = await runner.callTeam(ASK)
        writeFileSync(meeting.resultFile, result([1, 1, 1, 2]))
        const news = await runner.helperLook()
        expect(news?.text).toContain('team meeting (helper 1) finished; its tab term_tab-3 is closed')
        expect(news?.text).toContain(LoopRunner.NEXT.meeting)
      })

      it('records the decision with the four views taken from the meeting\'s result, the meeting\'s options, and the lines it contradicts', async () => {
        const { run } = await met(result([1, 1, 2, 1]))
        const line = await runner.decide({ ...TEAM_DECISION, meeting: 1, option: 1, contradicts: ['PRD FR-2: every page has a heading'] })
        expect(line).toMatchObject({ run, story: '1.2', by: 'super_agent', contradicts: ['PRD FR-2: every page has a heading'], critical: false, reason: TEAM_DECISION.reason })
        expect(line.options).toEqual(['Add the heading: follows the PRD, goes beyond the spec.', 'Leave it out: follows the spec, breaks PRD FR-2.', 'Ask the owner.'])
        expect(line.team).toEqual([
          { role: 'architect', view: 'Leans to option 1: The architect view, checked against the files.' },
          { role: 'product_owner', view: 'Leans to option 1: The product_owner view, checked against the files.' },
          { role: 'developer', view: 'Leans to option 2: The developer view, checked against the files.' },
          { role: 'product_manager', view: 'Leans to option 1: The product_manager view, checked against the files.' },
        ])
        expect(job.decisions).toEqual([line])
        // Options given with a meeting are the ones recorded, in place of the meeting's (the plan's matrix: "the given ones or else the meeting's").
        expect((await runner.decide({ ...TEAM_DECISION, meeting: 1, option: 0, options: ['Split the story'], against_team: 'A smaller story is safer.' })).options).toEqual(['Split the story'])
      })

      it('names a meeting\'s option by its text where the options given with the meeting hold another under its number (review F6)', async () => {
        await met(result([1, 1, 2, 1]))
        const first = 'Add the heading: follows the PRD, goes beyond the spec.'
        const second = 'Leave it out: follows the spec, breaks PRD FR-2.'
        // Own options in another order, with one of their own: the meeting's option 1 is stored as the second, and its option 2 is not stored.
        const line = await runner.decide({ ...TEAM_DECISION, meeting: 1, option: 2, options: ['Split the story', first], against_team: 'The spec is what was agreed.' })
        expect(line.options).toEqual(['Split the story', first])
        expect(line.team.map(each => each.view)).toEqual([
          `Leans to the meeting's option 1 ("${first}"): The architect view, checked against the files.`,
          `Leans to the meeting's option 1 ("${first}"): The product_owner view, checked against the files.`,
          `Leans to the meeting's option 2 ("${second}"): The developer view, checked against the files.`,
          `Leans to the meeting's option 1 ("${first}"): The product_manager view, checked against the files.`,
        ])
        expect(line.reason).toBe(`${TEAM_DECISION.reason}\nAgainst the team's majority (the meeting's option 1 ("${first}"), 3 of 4): The spec is what was agreed.`)
        // An option stored under the meeting's own number keeps its plain number, in a wait for the owner too.
        const wait = await runner.waitForOwner({ why: 'critical', question: 'Add the heading?', blocker: 'spec gap', background: 'The spec is silent.', meeting: 1, options: [first, 'Drop the story'] })
        expect(wait.team.map(each => each.view.split(':')[0])).toEqual(['Leans to option 1', 'Leans to option 1', 'Leans to the meeting\'s option 2 ("Leave it out', 'Leans to option 1'])
      })

      it('reads a meeting result the way a model writes it: headings by title or persona, bold or same-line leanings, sub-headings and long options', () => {
        const text = [
          '### Options:', '**1.** Add the heading', '   because the PRD asks for one', '   1. a note under it, not an option', '- Option 2: Leave it out', '',
          '## Architect (Winston)', '**Leans to:** 1', 'The PRD rules.', '', '## Risks', 'A risk the architect sees.', '',
          '## Product Owner', 'Leans toward option 2 — the spec is what was agreed.', '',
          '## Amelia, developer', 'Leans to: **2**', 'Smaller change.', '',
          '## product-manager', 'Leaning to #1: users expect a heading.', '',
          '## Decision', 'None. The team does not decide; the super agent decides.',
        ].join('\n')
        const meeting = LoopRunner.meetingOf(text, 1)
        expect(meeting.options).toEqual(['Add the heading because the PRD asks for one 1. a note under it, not an option', 'Leave it out'])
        expect(meeting.team).toEqual([
          { role: 'architect', option: 1, view: 'The PRD rules.\n\n## Risks\nA risk the architect sees.' },
          { role: 'product_owner', option: 2, view: 'the spec is what was agreed.' },
          { role: 'developer', option: 2, view: 'Smaller change.' },
          { role: 'product_manager', option: 1, view: 'users expect a heading.' },
        ])
      })

      it('keeps a sub-heading of one member\'s view that names another role in that view, and still finds that role\'s own section (review F8)', () => {
        const text = [
          '## Options', '1. Add the heading', '2. Leave it out', '',
          '## Architect', 'Leans to: 1', 'The PRD rules.', '### What the developer will say', 'That it is more work.', '### Decision drivers', 'FR-2.', '',
          '## Product Owner', 'Leans to: 2', 'The spec is what was agreed.', '',
          '## Developer', 'Leans to: 2', 'Smaller change.', '',
          '## Product Manager (John)', 'Leans to: 1', 'Users expect a heading.', '### Sofia is right on one point', 'The spec was agreed.',
        ].join('\n')
        expect(LoopRunner.meetingOf(text, 1).team).toEqual([
          { role: 'architect', option: 1, view: 'The PRD rules.\n### What the developer will say\nThat it is more work.\n### Decision drivers\nFR-2.' },
          { role: 'product_owner', option: 2, view: 'The spec is what was agreed.' },
          { role: 'developer', option: 2, view: 'Smaller change.' },
          { role: 'product_manager', option: 1, view: 'Users expect a heading.\n### Sofia is right on one point\nThe spec was agreed.' },
        ])
        // Members under `###` headings, below a `##` that is none of them, are still each a section.
        const nested = ['## Options', '1. A', '', '## Views', ...LoopRunner.TEAM.flatMap(({ role }) => [`### ${role}`, 'Leans to: 1', `The ${role} view.`])].join('\n')
        expect(LoopRunner.meetingOf(nested, 1).team.map(each => each.view)).toEqual(LoopRunner.TEAM.map(({ role }) => `The ${role} view.`))
      })

      it.each([
        [['## Options', '1. A', '3. B'], 'does not number its options 1, 2, 3 in order'],
        [['## Options', ...Array.from({ length: LoopRunner.MAX_OPTIONS + 1 }, (_, at) => `${at + 1}. option ${at + 1}`)], `lists more than ${LoopRunner.MAX_OPTIONS} options`],
      ])('refuses options out of order or too many (%#)', (lines, said) => {
        expect(() => LoopRunner.meetingOf(lines.join('\n'), 1)).toThrow(said)
      })

      it('takes a decision that goes against a PRD line all the same, naming the line', async () => {
        await met(result([2, 2, 2, 2]))
        const line = await runner.decide({ ...TEAM_DECISION, choice: 'Leave it out', meeting: 1, option: 2, contradicts: ['PRD FR-2: every page has a heading'] })
        expect(line.contradicts).toEqual(['PRD FR-2: every page has a heading'])
        expect(job.lines.at(-1)).toMatchObject({ kind: 'loop_decision', ref: line.decision_id })
      })

      it('asks why when the choice goes against 3 or 4 of the members, and says so in the reason', async () => {
        await met(result([2, 2, 1, 2]))
        await expect(runner.decide({ ...TEAM_DECISION, meeting: 1, option: 1 })).rejects.toThrow('3 of 4 members lean to option 2 and your choice is not it: say why in against_team')
        await expect(runner.decide({ ...TEAM_DECISION, meeting: 1, option: 1, against_team: '  ' })).rejects.toThrow('say why in against_team')
        // A way none of the members named goes against the majority too.
        await expect(runner.decide({ ...TEAM_DECISION, meeting: 1, option: 0 })).rejects.toThrow('say why in against_team')
        expect(job.decisions).toEqual([])
        const line = await runner.decide({ ...TEAM_DECISION, meeting: 1, option: 1, against_team: 'The guideline puts the PRD first.' })
        expect(line.reason).toBe(`${TEAM_DECISION.reason}\nAgainst the team's majority (option 2, 3 of 4): The guideline puts the PRD first.`)
        expect((await runner.decide({ ...TEAM_DECISION, meeting: 1, option: 2 })).reason).toBe(TEAM_DECISION.reason)
      })

      it.each([[[1, 1, 2, 2]], [[1, 2, 3, 1]]])('needs no reason against the team when it has no majority (%j)', async leanings => {
        await met(result(leanings))
        expect((await runner.decide({ ...TEAM_DECISION, meeting: 1, option: 3 })).reason).toBe(TEAM_DECISION.reason)
      })

      it.each([
        [undefined, {}, 'wrote no result file'],
        [result([1, 1, 1, 1], 'developer'), {}, 'has no view of the developer'],
        [result([1, 1, 1, 1]).replace('## product_owner\nLeans to: 1', '## product_owner\nI lean to the first'), {}, 'the product owner\'s section does not start with "Leans to: <an option\'s number>"'],
        [result([1, 1, 9, 1]), {}, 'the developer\'s section does not start with "Leans to'],
        [result([1, 1, 1, 1]).replace('The architect view, checked against the files.', ''), {}, 'the architect gave no view'],
        [result([1, 1, 1, 1]).replace(/^[123]\. .*$/gm, ''), {}, 'lists no options'],
        [result([1, 1, 1, 1]), { option: 4 }, 'option says which of its 3 options'],
        [result([1, 1, 1, 1]), { option: undefined }, 'option says which of its 3 options'],
        [result([1, 1, 1, 1]), { meeting: 7 }, 'was not a team meeting'],
        [result([1, 1, 1, 1]), { meeting: 'one' }, 'meeting is the number call_team gave'],
      ])('refuses a decision on a meeting whose result is missing, incomplete or misread, writing nothing (%#)', async (text, extra, said) => {
        await met(text)
        await expect(runner.decide({ ...TEAM_DECISION, meeting: 1, option: 1, ...extra })).rejects.toThrow(said)
        expect(job.decisions).toEqual([])
      })

      it('refuses a decision on a meeting still at work, and one on a plain helper', async () => {
        mkdirSync(epicFolder(), { recursive: true })
        await paused('escalation', '1.2')
        const meeting = await runner.callTeam(ASK)
        writeFileSync(meeting.resultFile, result([1, 1, 1, 1]))
        await expect(runner.decide({ ...TEAM_DECISION, meeting: 1, option: 1 })).rejects.toThrow('The team meeting (helper 1) is still at work')
        await runner.helperLook()
        const plain = await runner.startHelper('look at the logs')
        writeFileSync(plain.resultFile, result([1, 1, 1, 1]))
        await runner.helperLook()
        await expect(runner.decide({ ...TEAM_DECISION, meeting: 2, option: 1 })).rejects.toThrow('Helper 2 of this run was not a team meeting')
      })

      it('refuses contradicts that is not a short list of filled lines', async () => {
        await met(result([1, 1, 1, 1]))
        await expect(runner.decide({ ...TEAM_DECISION, meeting: 1, option: 1, contradicts: 'PRD FR-2' })).rejects.toThrow('contradicts is a list')
        await expect(runner.decide({ ...TEAM_DECISION, meeting: 1, option: 1, contradicts: [' '] })).rejects.toThrow('contradicts entry 1 is empty')
        expect(job.decisions).toEqual([])
      })

      it('carries the recorded decision out in a second helper, after its decision line, with the marker, the memlog line and no planning change', async () => {
        const { run } = await met(result([1, 1, 1, 1]))
        const line = await runner.decide({ ...TEAM_DECISION, meeting: 1, option: 1 })
        const helper = await runner.carryOut(line.decision_id, 'Add a "# Goodbye" heading to the spec\'s acceptance criteria.')
        expect(helper).toMatchObject({ number: 2, kind: 'carry-out' })
        const task = readFileSync(helper.taskFile, 'utf8')
        expect(task.split('\n')[0]).toBe(`# Carry out decision ${line.decision_id} (helper 2) for epic-one, bmad-loop run ${run}`)
        for (const part of [`- Choice: ${TEAM_DECISION.choice}`, `- Reason: ${TEAM_DECISION.reason}`, '- Story: 1.2', 'Add a "# Goodbye" heading', '`bmad-loop-resolve` skill',
          LoopRunner.resolutionFile(project, run, '1.2'), '`story_key` "1.2"', `uv run _bmad/scripts/memlog.py append --workspace ${epicFolder()} --type decision`, `decision ${line.decision_id}`,
          'Change no planning document', 'Run no `bmad-loop` command other than one the task above names (such as `bmad-loop sweep --only <DW-id>`', 'never `resolve`, `resume`, `run` or `stop`',
          'If the story is re-armed after this decision', 'replace a marker already there', 'For any other pause (a checkpoint, a ticket, a story gate) write no marker']) {
          expect(task).toContain(part)
        }
        const kinds = job.lines.map(each => each.kind)
        expect(kinds.lastIndexOf('loop_decision')).toBeLessThan(kinds.lastIndexOf('loop_command'))
        writeFileSync(helper.resultFile, 'Edited the spec; wrote resolution.json; appended the memlog line.')
        const news = await runner.helperLook()
        expect(news?.text).toContain('carry-out helper 2 finished')
        expect(news?.text).toContain(LoopRunner.NEXT['carry-out'])
      })

      it('writes no marker step for a decision of the whole run', async () => {
        await met(result([1, 1, 1, 1]))
        const line = await runner.decide({ ...TEAM_DECISION, story: undefined, meeting: 1, option: 1 })
        const helper = await runner.carryOut(line.decision_id, 'Note the checkpoint passed.')
        expect(readFileSync(helper.taskFile, 'utf8')).not.toContain('resolution.json')
      })

      it('refuses to carry out an unknown decision, an empty task, or while a helper is at work, writing nothing', async () => {
        await met(result([1, 1, 1, 1]))
        await expect(runner.carryOut('loop-made-up', 'do it')).rejects.toThrow('No decision with that id was recorded for the open run')
        const line = await runner.decide({ ...TEAM_DECISION, meeting: 1, option: 1 })
        await expect(runner.carryOut(line.decision_id, ' ')).rejects.toThrow('A helper needs a task')
        await runner.startHelper('something else')
        await expect(runner.carryOut(line.decision_id, 'do it')).rejects.toThrow('Helper 2 is still at work')
        expect(existsSync(join(epicFolder(), `operator-${line.run}`, 'helper-3.md'))).toBe(false)
      })

      it('re-arms the story with resolve-resume only once the marker is there and no helper is at work, in a tab kept with the run', async () => {
        const { run } = await met(result([1, 1, 1, 1]))
        const line = await runner.decide({ ...TEAM_DECISION, meeting: 1, option: 1 })
        const calls = world.calls.length
        await expect(runner.clear(line.decision_id, 'resolve-resume')).rejects.toThrow('resolve-resume needs the story it is for')
        await expect(runner.clear(line.decision_id, 'resolve-resume', '1.2')).rejects.toThrow('No resolution.json for story 1.2')
        const helper = await runner.carryOut(line.decision_id, 'Edit the spec.')
        const marker = LoopRunner.resolutionFile(project, run, '1.2')
        mkdirSync(join(marker, '..'), { recursive: true })
        writeFileSync(marker, JSON.stringify({ story_key: '1.2', decision: 'Add the heading.' }))
        const opened = world.calls.length
        await expect(runner.clear(line.decision_id, 'resolve-resume', '1.2')).rejects.toThrow(`Helper 2 is still at work (Orca tab ${helper.handle}): wait until its result is told before the story is re-armed`)

        expect(world.calls.length).toBe(opened)
        writeFileSync(helper.resultFile, 'done')
        await runner.helperLook()
        const cleared = await runner.clear(line.decision_id, 'resolve-resume', '1.2')
        expect(cleared).toMatchObject({ command: `bmad-loop resolve ${run} --story 1.2 --no-interactive --resume`, moved: true })
        expect(runner.running[0]?.tabs).toEqual([cleared.handle])
        expect(job.commands.at(-1)).toBe(`bmad-loop resolve ${run} --story 1.2 --no-interactive --resume`)
        const kinds = job.lines.map(each => each.kind)
        expect(kinds.indexOf('loop_decision')).toBeLessThan(kinds.lastIndexOf('loop_command'))
        expect(calls).toBeLessThan(world.calls.length)
      })

      it('refuses a marker an earlier pause left, older than the decision (a story that paused twice in one run)', async () => {
        const { run } = await met(result([1, 1, 1, 1]))
        const marker = LoopRunner.resolutionFile(project, run, '1.2')
        mkdirSync(join(marker, '..'), { recursive: true })
        writeFileSync(marker, JSON.stringify({ story_key: '1.2', decision: 'the first pause\'s decision' }))
        const line = await runner.decide({ ...TEAM_DECISION, meeting: 1, option: 1 })
        const before = new Date(Date.parse(line.ts) - 60_000)
        utimesSync(marker, before, before)
        const calls = world.calls.length
        await expect(runner.clear(line.decision_id, 'resolve-resume', '1.2')).rejects.toThrow(`The resolution.json for story 1.2 is older than decision ${line.decision_id}: an earlier pause left it`)
        expect(world.calls.length).toBe(calls)
        // The carry-out writes a new one: then the story is re-armed.
        writeFileSync(marker, JSON.stringify({ story_key: '1.2', decision: 'Add the heading.' }))
        expect((await runner.clear(line.decision_id, 'resolve-resume', '1.2')).command).toBe(`bmad-loop resolve ${run} --story 1.2 --no-interactive --resume`)
      })

      it('refuses to re-arm under a decision whose line cannot be read back after a restart, so the marker is never taken unchecked (review F7)', async () => {
        const { run } = await met(result([1, 1, 1, 1]))
        const line = await runner.decide({ ...TEAM_DECISION, meeting: 1, option: 1 })
        const marker = LoopRunner.resolutionFile(project, run, '1.2')
        mkdirSync(join(marker, '..'), { recursive: true })
        writeFileSync(marker, JSON.stringify({ story_key: '1.2', decision: 'Add the heading.' }))
        const file = join(project, '.factory', 'loop-decisions.jsonl')
        // Not a plain file, so it cannot be read; and a file larger than is read is not read either.
        mkdirSync(file, { recursive: true })
        const fresh = make()
        await fresh.restore(project, { actions: async () => job.lines as never })
        const calls = world.calls.length
        const said = `Decision ${line.decision_id} could not be read back from .factory/loop-decisions.jsonl, so it cannot be checked that it is no wait for the owner: nothing was cleared`
        await expect(fresh.clear(line.decision_id, 'resolve-resume', '1.2')).rejects.toThrow(said)
        rmSync(file, { recursive: true })
        writeFileSync(file, `${JSON.stringify(line)}\n${' '.repeat(LoopRunner.DECISIONS_BYTES)}`)
        await expect(fresh.clear(line.decision_id, 'resolve-resume', '1.2')).rejects.toThrow(said)
        expect(world.calls.length).toBe(calls)
        // Once the line can be read, the marker is checked against it and the story is re-armed.
        writeFileSync(file, `${JSON.stringify(line)}\n`)
        expect((await fresh.clear(line.decision_id, 'resolve-resume', '1.2')).command).toBe(`bmad-loop resolve ${run} --story 1.2 --no-interactive --resume`)
      })

      it('offers the model the fields and rows of a judgement call in its tool schemas', () => {
        expect(Object.keys(LoopTools.DECIDE_PARAMETERS.properties)).toEqual(expect.arrayContaining(['meeting', 'option', 'against_team', 'contradicts', 'story']))
        expect(LoopTools.DECIDE_PARAMETERS.required).toEqual(['blocker', 'background', 'choice', 'reason'])
        expect(LoopTools.CLEAR_PARAMETERS.properties.row.enum).toEqual(expect.arrayContaining(['resolve-resume', 'resolve-abandon']))
        expect(LoopTools.CALL_TEAM_PARAMETERS.required).toEqual(['question', 'evidence'])
        expect(LoopTools.CARRY_OUT_PARAMETERS.required).toEqual(['decision_id', 'task'])
      })

      it('refuses a marker that is a link, and abandons a story with resolve-abandon', async () => {
        const { run } = await met(result([1, 1, 1, 1]))
        const line = await runner.decide({ ...TEAM_DECISION, meeting: 1, option: 1 })
        const marker = LoopRunner.resolutionFile(project, run, '1.2')
        mkdirSync(join(marker, '..'), { recursive: true })
        writeFileSync(join(project, 'elsewhere.json'), '{}')
        symlinkSync(join(project, 'elsewhere.json'), marker)
        await expect(runner.clear(line.decision_id, 'resolve-resume', '1.2')).rejects.toThrow('No resolution.json for story 1.2')
        await expect(runner.clear(line.decision_id, 'resolve-abandon')).rejects.toThrow('resolve-abandon needs the story it is for')
        const dropped = await runner.clear(line.decision_id, 'resolve-abandon', '1.2')
        expect(dropped.command).toBe(`bmad-loop resolve ${run} --story 1.2 --abandon`)
      })

      it('the two tools answer only the main session, in plain words', async () => {
        mkdirSync(epicFolder(), { recursive: true })
        await paused('escalation', '1.2')
        const tools = new LoopTools(runner, id => id === 'main-1', () => false)
        expect(await tools.callTeam('other', ASK)).toBe(LoopTools.NOT_MAIN)
        expect(await tools.carryOut('other', { decision_id: 'x', task: 'y' })).toBe(LoopTools.NOT_MAIN)
        expect(await tools.callTeam('main-1', ASK)).toMatch(/^The team meets in helper 1, Orca tab term_tab-3\. Its task: .*helper-1\.md\. Its result will come to you as a message; then decide with decide_blocker, meeting 1\.$/)
        writeFileSync(runner.helperAtWork!.resultFile, result([1, 1, 1, 1]))
        await runner.helperLook()
        const decided = await tools.decide('main-1', { ...TEAM_DECISION, meeting: 1, option: 1 })
        expect(decided).toMatch(/^Decision recorded as loop-id-1 /)
        expect(await tools.carryOut('main-1', { decision_id: 'loop-id-1', task: 'Edit the spec.' })).toMatch(/^Helper 2 carries the decision out in Orca tab term_tab-4\. .*then re-arm with clear_blocker\.$/)
        expect(await tools.carryOut('main-1', { decision_id: 'nope', task: 'Edit the spec.' })).toMatch(/^Refused: No decision with that id/)
      })

      describe('a technical fork that went to the owner (story 13.6)', () => {
        const MARKERS = { ask_owner: 'Technical fork for the owner (ask_owner):', 'no-answer': 'Technical fork with no answer (no-answer):' }
        const QUESTION = 'Which store holds the cache?'
        const OPTIONS = ['a: Keep it in memory', 'b: Write it to disk (adds a running cost)']
        const WHY = 'Option b adds a running cost, which the fork judge leaves to the owner.'
        const FORK = { why: 'fork', question: QUESTION, options: OPTIONS, reason: WHY, blocker: 'paused at escalation: a technical fork for the owner on story 1.2', background: 'The worker asked which store to use and the answer was ask_owner.', story: '1.2' }
        const reasonOf = (marker: string) => `CRITICAL escalation from dev session: ${marker} ${QUESTION} Options: ${OPTIONS.join('; ')}. Reason: ${WHY}`
        const HELD = 'Story 1.2 is held by a technical fork that went to the owner, so nothing was decided'
        /** Epic-one's run paused at `stage` on story 1.2 for `reason`; its run id. */
        const pausedFor = async (reason: string, stage = 'escalation') => {
          const run = await paused()
          world.pause(run, stage, reason, '1.2', [{ story_key: '1.1', phase: 'done' }, { story_key: '1.2', phase: 'escalated' }])
          return run
        }
        /** A `fork_answer` line of the job log for a fork in the story titled `title`, written at the fake clock's time. */
        const forkAnswered = (title: string, decision: 'approve' | 'ask_owner', at = clock + 1) => {
          mkdirSync(join(project, FactoryRecordFile.FOLDER), { recursive: true })
          const request: ForkRequest = { request_id: `req-${at}`, story: title, question: QUESTION, options: [{ id: 'a', summary: 'Keep it in memory' }, { id: 'b', summary: 'Write it to disk' }], plan_ref: 'plan.md', project, session_id: 's1' }
          const summary = ForkSummary.of(request, { decision, choice: decision === 'approve' ? 'a' : null })
          writeFileSync(join(project, FactoryRecordFile.FOLDER, FactoryRecordFile.ACTIONS),
            `${JSON.stringify({ ts: new Date(at).toISOString(), project, job_id: 'job-1', step_id: `step-${at}`, kind: 'fork_answer', summary, ref: `dec-${at}` })}\n`, { flag: 'a' })
        }
        /** The tickets of epic-one with their titles, as the ticket script lists them. */
        const titled = () => { world.tickets['epic-one'] = [{ ref: '1.1', title: 'Show the page' }, { ref: '1.2', title: 'Store the cache' }] }

        it('gives the fork its own reason for the owner, in the words the report reads', () => {
          expect(LoopRunner.OWNER_WHY.fork).toBe('A technical fork the worker could not settle went to the owner (AD-15).')
          expect(LoopRunner.OWNER_WHY.fork).toBe(LoopReport.FORK_WHY)
          expect(LoopTools.WAIT_PARAMETERS.properties.why.enum).toContain('fork')
          expect(LoopTools.WAIT_DESCRIPTION).toContain('fork (a technical fork the worker could not settle')
        })

        it.each(Object.entries(MARKERS))('refuses to decide a story whose escalation names a fork for the owner (%s), writing nothing, and takes its wait with why fork', async (_why, marker) => {
          const run = await pausedFor(reasonOf(marker))
          const lines = job.lines.length
          await expect(runner.decide({ ...DECISION, story: '1.2' })).rejects.toThrow(HELD)
          await expect(runner.decide({ ...DECISION, story: '1.2' })).rejects.toThrow('Record it with wait_for_owner, why fork')
          expect(job.decisions).toEqual([])
          expect(job.lines.length).toBe(lines)
          // Only that story waits: another story of the run is decided as before.
          expect(await runner.decide({ ...DECISION, story: '1.1' })).toMatchObject({ story: '1.1', by: 'super_agent' })
          const wait = await runner.waitForOwner(FORK)
          expect(wait).toMatchObject({ run, epic: 'epic-one', story: '1.2', by: 'owner', critical: false, team: [], contradicts: [], options: OPTIONS, choice: `${LOOP_WAIT_PREFIX}${QUESTION}`, reason: `${LoopRunner.OWNER_WHY.fork} ${WHY}` })
          expect(LoopRunner.whyOf(wait)).toBe('fork')
          expect(LoopReport.isForkWait(wait)).toBe(true)
          // Nothing was cleared, and the story still takes no decision of the super agent's.
          expect(world.paused.get(run)).toMatchObject({ paused_stage: 'escalation', paused_story_key: '1.2' })
          await expect(runner.decide({ ...DECISION, story: '1.2' })).rejects.toThrow(`The owner's answer is still awaited on story 1.2 (wait ${wait.decision_id})`)
          // The owner answers in the session; the answer is the decision that is carried out, and the super agent's own is still refused while the fork pause stands.
          const answer = await answered(runner, wait.decision_id, 'Take a.')
          expect(answer).toMatchObject({ by: 'owner', story: '1.2', choice: 'Take a.', options: OPTIONS })
          await expect(runner.decide({ ...DECISION, story: '1.2' })).rejects.toThrow(HELD)
          expect(job.decisions.filter(line => (line as LoopDecision).story === '1.2' && (line as LoopDecision).by === 'super_agent')).toEqual([])
        })

        it('decides any other pause of the same story as before: a failed check at escalation, and a marker at another stage', async () => {
          const run = await pausedFor('CRITICAL escalation from dev session: the check `bun test` failed three times')
          expect(await runner.decide({ ...DECISION, story: '1.2' })).toMatchObject({ story: '1.2', by: 'super_agent' })
          world.pause(run, 'plan-checkpoint', reasonOf(MARKERS.ask_owner), '1.2')
          expect(await runner.decide({ ...DECISION, story: '1.2' })).toMatchObject({ story: '1.2', by: 'super_agent' })
          // A fork pause on another story does not hold this one.
          world.pause(run, 'escalation', reasonOf(MARKERS.ask_owner), '1.1')
          expect(await runner.decide({ ...DECISION, story: '1.2' })).toMatchObject({ story: '1.2', by: 'super_agent' })
          await expect(runner.decide({ ...DECISION, story: '1.1' })).rejects.toThrow('Story 1.1 is held by a technical fork')
        })

        it('holds a story whose worker left the marker out, when the record says its newest fork went to the owner', async () => {
          await pausedFor('CRITICAL escalation from dev session: I cannot go on, the fork was handed to the owner')
          titled()
          // No fork recorded, a fork of another story, or a fork the judge settled: not held.
          forkAnswered('Show the page', 'ask_owner')
          expect(await runner.decide({ ...DECISION, story: '1.2' })).toMatchObject({ by: 'super_agent' })
          forkAnswered('Store the cache', 'ask_owner')
          const lines = job.lines.length
          await expect(runner.decide({ ...DECISION, story: '1.2' })).rejects.toThrow(HELD)
          expect(job.lines.length).toBe(lines)
          // The reads are the status and the story's title, neither a job log line.
          expect(world.calls.slice(-2).map(call => call.line)).toEqual([expect.stringMatching(/^bmad-loop status \S+ --json$/), expect.stringMatching(/tickets\.py status epic-one$/)])
          expect(await runner.waitForOwner(FORK)).toMatchObject({ by: 'owner', story: '1.2' })
        })

        it('does not hold a story whose newest fork the judge settled, nor one whose fork record cannot be read', async () => {
          await pausedFor('CRITICAL escalation from dev session: the check failed')
          titled()
          forkAnswered('Store the cache', 'ask_owner')
          forkAnswered('Store the cache', 'approve', clock + 2)
          expect(await runner.decide({ ...DECISION, story: '1.2' })).toMatchObject({ by: 'super_agent' })
          // The actions file is not a plain file: the record check counts as not held.
          rmSync(join(project, FactoryRecordFile.FOLDER, FactoryRecordFile.ACTIONS))
          mkdirSync(join(project, FactoryRecordFile.FOLDER, FactoryRecordFile.ACTIONS))
          expect(await runner.decide({ ...DECISION, story: '1.2' })).toMatchObject({ by: 'super_agent' })
        })

        /** Writes the story's resolution.json now, as a carry-out does, so `resolve-resume` finds it newer than any decision so far. */
        const carriedOut = (run: string, story = '1.2') => {
          const marker = LoopRunner.resolutionFile(project, run, story)
          mkdirSync(join(marker, '..'), { recursive: true })
          writeFileSync(marker, JSON.stringify({ story_key: story, decision: 'done' }))
        }

        it.each(['resolve-resume', 'resolve-abandon', 'resolve-reverify'])('refuses to clear a held story with %s under an earlier decision of that story, running nothing; the owner\'s answer to the fork clears it', async row => {
          // The story paused on a spec gap first, and the super agent decided it and carried it out.
          const run = await pausedFor('CRITICAL escalation from dev session: the spec does not say where the cache lives')
          const earlier = await runner.decide({ ...DECISION, story: '1.2' })
          carriedOut(run)
          // Driven again, the worker met a fork that went to the owner.
          world.pause(run, 'escalation', reasonOf(MARKERS.ask_owner), '1.2')
          const calls = world.calls.filter(call => /bmad-loop resolve|terminal create/.test(call.line)).length
          await expect(runner.clear(earlier.decision_id, row, '1.2')).rejects.toThrow('Story 1.2 is held by a technical fork that went to the owner, so nothing was cleared')
          expect(world.calls.filter(call => /bmad-loop resolve|terminal create/.test(call.line)).length).toBe(calls)
          expect(world.paused.get(run)).toMatchObject({ paused_stage: 'escalation', paused_story_key: '1.2' })
          // A row on another story is not the fork's.
          const other = await runner.decide({ ...DECISION, story: '1.1' })
          expect(await runner.clear(other.decision_id, 'confirm', '1.1')).toMatchObject({ command: 'bmad-loop confirm 1.1 --yes --reverify' })
          // The owner's answer to the fork's wait is the one decision that clears the story.
          const wait = await runner.waitForOwner(FORK)
          const answer = await answered(runner, wait.decision_id, 'Take a.')
          await expect(runner.clear(earlier.decision_id, row, '1.2')).rejects.toThrow('held by a technical fork')
          carriedOut(run)
          expect(await runner.clear(answer.decision_id, 'resolve-resume', '1.2')).toMatchObject({ command: `bmad-loop resolve ${run} --story 1.2 --no-interactive --resume`, moved: true })
        })

        it('refuses a decision on the whole run, and a resume under one, while the run is paused on a held story', async () => {
          const run = await paused()
          // Decided while the run was paused for something else: a decision on the whole run.
          const whole = await runner.decide(DECISION)
          world.pause(run, 'escalation', reasonOf(MARKERS['no-answer']), '1.2')
          const lines = job.lines.length
          await expect(runner.decide(DECISION)).rejects.toThrow('The run is paused on story 1.2, which is held by a technical fork that went to the owner, so nothing was decided')
          expect(job.lines.length).toBe(lines)
          for (const row of ['resume', 'resume-accept-baseline']) {
            await expect(runner.clear(whole.decision_id, row)).rejects.toThrow('The run is paused on story 1.2, which is held by a technical fork that went to the owner, so nothing was cleared')
          }
          expect(world.calls.some(call => /bmad-loop resume/.test(call.line))).toBe(false)
          // An answer of the owner's to another question is not the fork's answer either.
          const owed = await runner.waitForOwner({ ...FORK, why: 'never-decide', story: '1.1' })
          const done = await answered(runner, owed.decision_id, 'I signed in.')
          await expect(runner.clear(done.decision_id, 'resume')).rejects.toThrow('held by a technical fork')
          // Once the pause is no fork, the whole-run decision clears as before.
          world.pause(run, 'environment', 'probe failed')
          expect(await runner.clear(whole.decision_id, 'resume')).toMatchObject({ command: `bmad-loop resume ${run}`, moved: true })
        })

        it('does not hold a story for a fork an earlier run had, which the owner settled there', async () => {
          // Run R1: the story's fork went to the owner, who answered; the lines are in the files, as a later session of DSH finds them.
          mkdirSync(join(project, FactoryRecordFile.FOLDER), { recursive: true })
          titled()
          forkAnswered('Store the cache', 'ask_owner', 100)
          const old = (id: string, at: number, extra: Partial<LoopDecision>): LoopDecision => ({
            ts: new Date(at).toISOString(), project, decision_id: id, run: 'run-r1', epic: 'epic-one', story: '1.2', blocker: 'b', background: 'g', options: OPTIONS, team: [],
            choice: 'c', reason: 'r', by: 'owner', contradicts: [], critical: false, ...extra,
          })
          const decisions = join(project, FactoryRecordFile.FOLDER, FactoryRecordFile.LOOP_DECISIONS)
          writeFileSync(decisions, [
            old('loop-r1-wait', 200, { choice: `${LOOP_WAIT_PREFIX}${QUESTION}`, reason: LoopRunner.OWNER_WHY.fork }),
            old('loop-r1-answer', 300, { choice: 'Take a.', reason: 'The owner answered in the session (wait loop-r1-wait): Take a.' }),
          ].map(line => JSON.stringify(line)).join('\n') + '\n')
          // Run R2 pauses the same story on a failed check, with no marker and no decision line of its own yet.
          const run = await pausedFor('CRITICAL escalation from dev session: the check `bun test` failed')
          expect(run).not.toBe('run-r1')
          titled()
          expect(await runner.decide({ ...DECISION, story: '1.2' })).toMatchObject({ run, story: '1.2', by: 'super_agent' })
          // A new fork of the story in R2 that goes to the owner holds it again.
          forkAnswered('Store the cache', 'ask_owner')
          await expect(runner.decide({ ...DECISION, story: '1.2' })).rejects.toThrow(HELD)
        })

        it('reads a fork as the story\'s only when the record names exactly its title: not a story whose longer title starts with it', async () => {
          await pausedFor('CRITICAL escalation from dev session: blocked')
          world.tickets['epic-one'] = [{ ref: '1.1', title: 'Store the cache: on disk' }, { ref: '1.2', title: 'Store the cache' }, { ref: '1.3', title: 'Store the cachet' }]
          // Forks of the two other stories, whose titles start with this story's.
          forkAnswered('Store the cache: on disk', 'ask_owner')
          forkAnswered('Store the cachet', 'ask_owner', clock + 2)
          expect(await runner.decide({ ...DECISION, story: '1.2' })).toMatchObject({ story: '1.2', by: 'super_agent' })
          forkAnswered('Store the cache', 'ask_owner')
          await expect(runner.decide({ ...DECISION, story: '1.2' })).rejects.toThrow(HELD)
        })

        it('does not hold a story for an old fork: after the owner answered, a later failed check of the same story is decided as before', async () => {
          const run = await pausedFor('CRITICAL escalation from dev session: blocked, the fork went to the owner')
          titled()
          forkAnswered('Store the cache', 'ask_owner')
          await expect(runner.decide({ ...DECISION, story: '1.2' })).rejects.toThrow(HELD)
          const wait = await runner.waitForOwner(FORK)
          await answered(runner, wait.decision_id, 'Take b.')
          // The story was driven again under the owner's answer, and now fails a check: the fork answer is older than the story's newest loop line.
          world.pause(run, 'escalation', 'CRITICAL escalation from dev session: the check `bun test` failed', '1.2')
          const line = await runner.decide({ ...DECISION, story: '1.2' })
          expect(line).toMatchObject({ story: '1.2', by: 'super_agent' })
          expect(isOwnerWait(line)).toBe(false)
        })
      })

      describe('what still comes to the owner (story 8.9)', () => {
        const HITL = { why: 'hitl', question: 'Story 1.3 is marked for a person: will you build it yourself?', blocker: 'paused at ticket-hitl: story 1.3', background: 'paused_reason: 1.3 is a hitl ticket; stories 1.1 and 1.2 are done.', story: '1.3' }
        /** Epic-one's run paused at ticket-hitl on story 1.3, after 1.1 and 1.2 were built; its run id. */
        const atHitl = async () => {
          mkdirSync(epicFolder(), { recursive: true })
          return paused('ticket-hitl', '1.3', [{ story_key: '1.1', phase: 'done' }, { story_key: '1.2', phase: 'done' }])
        }

        it('writes a hitl wait as a line by the owner with the question, clears nothing, and keeps the run paused', async () => {
          const run = await atHitl()
          const calls = world.calls.length
          const wait = await runner.waitForOwner(HITL)
          expect(wait).toMatchObject({
            run, epic: 'epic-one', story: '1.3', by: 'owner', critical: false, team: [], contradicts: [], options: [LoopRunner.OWNER_OPTION],
            choice: `${LOOP_WAIT_PREFIX}${HITL.question}`, reason: LoopRunner.OWNER_WHY.hitl, blocker: HITL.blocker, background: HITL.background,
          })
          expect(isOwnerWait(wait)).toBe(true)
          expect(LoopRunner.whyOf(wait)).toBe('hitl')
          expect(job.decisions).toEqual([wait])
          expect(job.lines.at(-1)).toMatchObject({ kind: 'loop_decision', ref: wait.decision_id })
          // Nothing ran: no clearing row, no read.
          expect(world.calls.length).toBe(calls)
          expect(world.paused.get(run)).toMatchObject({ paused_stage: 'ticket-hitl' })
        })

        it('marks only a critical question critical, with the meeting\'s four views, and a never-decide one not', async () => {
          await met(result([1, 2, 1, 3]))
          const critical = await runner.waitForOwner({ ...HITL, why: 'critical', story: '1.2', meeting: 1, question: 'May the page break PRD FR-2?' })
          expect(critical).toMatchObject({ by: 'owner', critical: true, options: expect.arrayContaining([expect.stringMatching(/^Add the heading/)]) })
          expect(critical.team.map(member => member.role)).toEqual(['architect', 'product_owner', 'developer', 'product_manager'])
          expect(critical.reason.startsWith(LoopRunner.OWNER_WHY.critical)).toBe(true)
          const owed = await runner.waitForOwner({ ...HITL, why: 'never-decide', story: '1.2', reason: 'It owes a cloud sign-in.', options: ['The owner signs in'] })
          expect(owed).toMatchObject({ critical: false, options: ['The owner signs in'], reason: `${LoopRunner.OWNER_WHY['never-decide']} It owes a cloud sign-in.` })
          expect(LoopRunner.whyOf(owed)).toBe('never-decide')
        })

        it.each([
          [{ ...HITL, why: 'because' }, 'A wait for the owner needs why'],
          [{ ...HITL, why: undefined }, 'A wait for the owner needs why'],
          [{ ...HITL, question: ' ' }, 'A wait for the owner needs question'],
          [{ ...HITL, background: '' }, 'A wait for the owner needs background'],
          [{ ...HITL, options: [] }, 'A decision needs options'],
          [{ ...HITL, story: '../x' }, 'The value for story'],
        ])('refuses a wait that is not whole, writing nothing (%#)', async (fields, said) => {
          await atHitl()
          await expect(runner.waitForOwner(fields)).rejects.toThrow(said)
          expect(job.decisions).toEqual([])
        })

        it('refuses a wait with no open run', async () => {
          await expect(runner.waitForOwner(HITL)).rejects.toThrow('No bmad-loop run of this job is open')
          expect(job.decisions).toEqual([])
        })

        it('acts on nothing under a wait\'s own id: no clear, no carry-out, no close', async () => {
          await atHitl()
          const wait = await runner.waitForOwner(HITL)
          const calls = world.calls.length
          await expect(runner.clear(wait.decision_id, 'resume')).rejects.toThrow(LoopRunner.WAITS)
          await expect(runner.carryOut(wait.decision_id, 'Mark it theirs.')).rejects.toThrow(LoopRunner.WAITS)
          await expect(runner.finish(wait.decision_id)).rejects.toThrow(LoopRunner.WAITS)
          expect(world.calls.length).toBe(calls)
          expect(existsSync(join(epicFolder(), `operator-${wait.run}`, 'helper-1.md'))).toBe(false)
        })

        it('records the owner\'s answer as a line of its own by the owner, under the wait, and refuses one that answers no wait', async () => {
          const run = await atHitl()
          const wait = await runner.waitForOwner(HITL)
          await expect(runner.answerOwner('loop-made-up', 'Yes.')).rejects.toThrow('No wait for the owner with that id')
          await expect(runner.answerOwner(wait.decision_id, ' ')).rejects.toThrow('The owner\'s answer is needed')
          // A decision on another story: story 1.3 itself takes none while its wait is open.
          const decided = await runner.decide({ ...DECISION, story: '1.2' })
          await expect(runner.answerOwner(decided.decision_id, 'Yes.')).rejects.toThrow('No wait for the owner with that id')
          expect(job.decisions).toHaveLength(2)
          const answer = await answered(runner, wait.decision_id, 'I build it!')
          expect(answer).toMatchObject({
            run, epic: 'epic-one', story: '1.3', by: 'owner', critical: false, blocker: HITL.blocker, background: HITL.background, options: wait.options,
            choice: 'I build it!',
          })
          expect(answer.decision_id).not.toBe(wait.decision_id)
          expect(answer.reason).toBe(`The owner answered in the session (wait ${wait.decision_id}): The owner builds the story themselves. I build it!`)
          expect(LoopRunner.builderOf(answer)).toBe('owner')
          expect(isOwnerWait(answer)).toBe(false)
          // An answer is no wait, so it cannot be answered again.
          await expect(runner.answerOwner(answer.decision_id, 'No.')).rejects.toThrow('No wait for the owner with that id')
        })

        it('carries a hitl answer out with the owner\'s words and the rule that marks the story theirs; other answers get no such rule', async () => {
          await atHitl()
          const wait = await runner.waitForOwner(HITL)
          const answer = await answered(runner, wait.decision_id, 'I build it.')
          const helper = await runner.carryOut(answer.decision_id, 'Leave 1.3 to the owner.')
          const task = readFileSync(helper.taskFile, 'utf8')
          for (const part of ['the owner answered it in the super agent\'s session. Carry their answer out.', '- Choice: I build it.',
            'Mark story 1.3 the owner\'s: `uv run --no-cache _bmad/method/scripts/tickets.py mark epic-one 1.3 in-progress --assignee owner`', 'commit the plan file it names, and nothing else',
            'Build nothing of the story yourself.', `(owner, run ${answer.run}, decision ${answer.decision_id})`]) {
            expect(task).toContain(part)
          }
          expect(task).not.toContain('The super agent decided a judgement call')
          writeFileSync(helper.resultFile, 'marked and committed')
          await runner.helperLook()
          const owed = await runner.waitForOwner({ ...HITL, why: 'never-decide', story: '1.2' })
          const done = await answered(runner, owed.decision_id, 'I signed in.')
          const other = readFileSync((await runner.carryOut(done.decision_id, 'Check the sign-in.')).taskFile, 'utf8')
          expect(other).toContain('Carry their answer out.')
          expect(other).not.toContain('tickets.py mark')
        })

        it('records as the owner\'s answer only one whole message the owner typed in the session since the question, and nothing otherwise (F9)', async () => {
          says('I build it.')
          await atHitl()
          const wait = await runner.waitForOwner(HITL)
          const refused = 'The owner typed no such message in this session since the question was recorded, so nothing was recorded as their answer'
          // Typed before the question was written down: it answers nothing.
          await expect(runner.answerOwner(wait.decision_id, 'I build it.')).rejects.toThrow(refused)
          says('Yes, start epic two after this one. How far is it?')
          says('The  Factory\nbuilds it!')
          // Words the owner did not type, and words cut out of a longer message of theirs: a "yes" about something else is no answer.
          await expect(runner.answerOwner(wait.decision_id, 'I build it')).rejects.toThrow(refused)
          await expect(runner.answerOwner(wait.decision_id, 'Yes')).rejects.toThrow(refused)
          await expect(runner.answerOwner(wait.decision_id, 'Yes, start epic two after this one.')).rejects.toThrow(refused)
          await expect(runner.answerOwner(wait.decision_id, 'the factory builds it')).rejects.toThrow(refused)
          // A runner that cannot see what the owner typed records no answer at all.
          const blind = new LoopRunner({ job, table, orca: '/bin/orca', runner: world, now: () => (clock += 5), sleep: async () => {}, newId: () => `id-${++ids}` })
          mkdirSync(join(project, '.factory'), { recursive: true })
          writeFileSync(join(project, '.factory', 'loop-decisions.jsonl'), `${JSON.stringify(wait)}\n`)
          await blind.restore(project, { actions: async () => job.lines as never })
          await expect(blind.answerOwner(wait.decision_id, 'The factory builds it!')).rejects.toThrow(refused)
          expect(job.decisions).toEqual([wait])
          // Their whole message, whatever the case and spacing.
          const answer = await runner.answerOwner(wait.decision_id, 'the factory builds it!')
          expect(answer).toMatchObject({ by: 'owner', story: '1.3', choice: 'the factory builds it!' })
          expect(job.decisions).toEqual([wait, answer])
        })

        it('refuses an owner\'s message too long to record, asking for a shorter one, not for other words (F9)', async () => {
          await atHitl()
          const wait = await runner.waitForOwner({ ...HITL, why: 'never-decide' })
          const long = `I signed in. ${'And more. '.repeat(LoopRunner.DECISION_CHARS / 10)}`
          says(long)
          await expect(runner.answerOwner(wait.decision_id, long)).rejects.toThrow(`The owner's message is too long to record (more than ${LoopRunner.DECISION_CHARS} characters), so nothing was recorded as their answer: ask the owner to send a shorter message`)
          expect(job.decisions).toEqual([wait])
        })

        it('takes one typed message as the answer to one question only (F9)', async () => {
          await atHitl()
          const wait = await runner.waitForOwner(HITL)
          const owed = await runner.waitForOwner({ ...HITL, why: 'never-decide', story: '1.2' })
          says('I build it.')
          const answer = await runner.answerOwner(wait.decision_id, 'I build it.')
          await expect(runner.answerOwner(owed.decision_id, 'I build it.')).rejects.toThrow('not one already recorded as an answer')
          expect(job.decisions).toEqual([wait, owed, answer])
          // A message whose record failed was not used up, and one typed again counts again.
          const second = await runner.waitForOwner({ ...HITL, why: 'never-decide', story: '1.1' })
          says('Done.')
          job.refuseDecisions = 'the records module is missing'
          await expect(runner.answerOwner(owed.decision_id, 'Done.')).rejects.toThrow('The decision was not recorded')
          job.refuseDecisions = undefined
          expect(await runner.answerOwner(owed.decision_id, 'Done.')).toMatchObject({ story: '1.2', choice: 'Done.' })
          await expect(runner.answerOwner(second.decision_id, 'Done.')).rejects.toThrow('not one already recorded as an answer')
          says('Done.')
          expect(await runner.answerOwner(second.decision_id, 'Done.')).toMatchObject({ story: '1.1', choice: 'Done.' })
        })

        it.each([
          ['I build it', 'owner'],
          ['I build it.', 'owner'],
          ['  i  BUILD\nit!  ', 'owner'],
          ['The factory builds it.', 'factory'],
          ['the factory builds it', 'factory'],
          ['Should I build it?', undefined],
          ['What happens if the factory builds it?', undefined],
          ['Yes, I build it.', undefined],
          ['No. The factory builds it, please.', undefined],
          ['Let the factory build it.', undefined],
          ['Don\'t let the factory build it.', undefined],
          ['I do not build it.', undefined],
          ['Not the factory builds it.', undefined],
          ['I build it, or the factory builds it.', undefined],
          ['I build it. I build it.', undefined],
          ['Yes.', undefined],
          ['', undefined],
        ])('reads who builds a hitl story from the owner\'s typed message %j: %s (F10)', (message, builder) => {
          expect(LoopRunner.builderIn(message)).toBe(builder)
        })

        it('takes who builds a hitl story from the owner\'s message, never from the super agent, and keeps it in the answer\'s reason (F10)', async () => {
          await atHitl()
          const wait = await runner.waitForOwner(HITL)
          const unclear = `The owner's message does not say who builds story 1.3, so nothing was recorded as their answer. Ask the owner to type one of these two phrases alone, as their whole message: "I build it" or "the factory builds it".`
          for (const message of ['Let the factory build it.', 'Don\'t let the factory build it.', 'Should I build it?', 'What happens if the factory builds it?', 'Yes, I build it myself.']) {
            says(message)
            // A builder the super agent passes is not taken: the tool has no such field, and the runner no such argument.
            await expect((runner.answerOwner as (...args: unknown[]) => Promise<unknown>)(wait.decision_id, message, 'factory')).rejects.toThrow(unclear)
          }
          expect(job.decisions).toEqual([wait])
          const answer = await answered(runner, wait.decision_id, 'The factory builds it.')
          expect(answer.reason).toBe(`The owner answered in the session (wait ${wait.decision_id}): The owner lets the factory build the story. The factory builds it.`)
          expect(LoopRunner.builderOf(answer)).toBe('factory')
          expect(LoopRunner.builderOf(wait)).toBeUndefined()
          // An answer on any other wait names no builder, whatever its words.
          const owed = await runner.waitForOwner({ ...HITL, why: 'never-decide', story: '1.2' })
          const done = await answered(runner, owed.decision_id, 'I signed in, and I build it.')
          expect(done.reason).toBe(`The owner answered in the session (wait ${owed.decision_id}): I signed in, and I build it.`)
          expect(LoopRunner.builderOf(done)).toBeUndefined()
          expect(LoopTools.ANSWER_PARAMETERS.properties).not.toHaveProperty('builder')
        })

        it('carries out "the factory builds it" by taking the hitl mark off, never by marking the story the owner\'s, and does not close the run for them (F10)', async () => {
          const run = await atHitl()
          const wait = await runner.waitForOwner(HITL)
          const answer = await answered(runner, wait.decision_id, 'The factory builds it.')
          const helper = await runner.carryOut(answer.decision_id, 'Let bmad-loop build 1.3.')
          const task = readFileSync(helper.taskFile, 'utf8')
          const file = join(epicFolder(), 'tickets', 'tickets.toml')
          for (const part of ['Carry their answer out.', '- Choice: The factory builds it.', 'The owner lets the factory build story 1.3: do not mark it theirs, and give it no assignee.',
            `The files are ${file} and, when there is one whose frontmatter sets \`hitl\`, the story's own ticket file in that folder`, 'a ticket file\'s `hitl` wins over the entry\'s, so both must say false.',
            '(1) Run `git status --porcelain -- <the files>`: when it prints anything, one of them has a change that is not committed, so stop, change nothing',
            '(2) Change only the value of `hitl` from `true` to `false`: in the entry of story 1.3 in `tickets.toml`, and in the frontmatter of the ticket file when it sets `hitl`. Change nothing else, in these files or any other.',
            '(3) Run `git diff -- <the files>` and check that exactly those `hitl` lines changed, one in each file you edited, and nothing else', '(4) Commit only those files (`git commit <the files>`)', 'tickets.py status epic-one',
            'Build nothing of the story yourself.']) {
            expect(task).toContain(part)
          }
          expect(task).not.toContain('tickets.py mark')
          expect(task).not.toContain('--assignee')
          writeFileSync(helper.resultFile, 'hitl mark taken off')
          await runner.helperLook()
          expect(await runner.clear(answer.decision_id, 'resume')).toMatchObject({ command: `bmad-loop resume ${run}`, moved: true })
          world.pause(run, 'ticket-tree', 'only tickets this run did not start stand in the way: 1.3 (in-progress)', '1.3')
          const calls = job.commands.length
          await expect(runner.finish(answer.decision_id)).rejects.toThrow('The owner lets the factory build story 1.3 by that answer, so the run is not closed for them')
          expect(job.commands.length).toBe(calls)
          expect(runner.running).toHaveLength(1)
        })

        it('refuses to carry out, or close a run under, a hitl answer that does not say who builds the story, as one recorded before the builder was kept (F10)', async () => {
          await atHitl()
          const wait = await runner.waitForOwner(HITL)
          const old = { ...wait, decision_id: 'loop-old', choice: 'No, let the factory build it.', reason: `The owner answered in the session (wait ${wait.decision_id}): No, let the factory build it.` }
          mkdirSync(join(project, '.factory'), { recursive: true })
          writeFileSync(join(project, '.factory', 'loop-decisions.jsonl'), `${JSON.stringify(wait)}\n${JSON.stringify(old)}\n`)
          job.lines.push({ kind: 'loop_decision', project, summary: `${old.blocker}: ${old.choice}`, ref: 'loop-old' })
          const fresh = make()
          await fresh.restore(project, { actions: async () => job.lines as never })
          const said = 'That answer does not say who builds story 1.3: ask the owner again, record their answer with answer_owner, and act under the new id'
          await expect(fresh.carryOut('loop-old', 'Leave 1.3 to the owner.')).rejects.toThrow(`${said}: nothing was carried out`)
          await expect(fresh.finish('loop-old')).rejects.toThrow(`${said}: nothing was closed`)
          expect(existsSync(join(epicFolder(), `operator-${wait.run}`, 'helper-1.md'))).toBe(false)
        })

        it('resumes under the answer, then stops and closes a run only the owner\'s story holds, and starts the next epic', async () => {
          await runner.agree(['epic-one', 'epic-two'])
          mkdirSync(epicFolder(), { recursive: true })
          const run = (await runner.start('epic-one')).run!
          world.pause(run, 'ticket-hitl', '1.3 is a hitl ticket', '1.3', [{ story_key: '1.1', phase: 'done' }, { story_key: '1.2', phase: 'done' }])
          const wait = await runner.waitForOwner(HITL)
          const answer = await answered(runner, wait.decision_id, 'I build it.')
          const resumed = await runner.clear(answer.decision_id, 'resume')
          expect(resumed).toMatchObject({ command: `bmad-loop resume ${run}`, moved: true })
          // bmad-loop skips the story now marked the owner's and pauses with only it in its way.
          world.pause(run, 'ticket-tree', 'only tickets this run did not start stand in the way: 1.3 (in-progress)', '1.3')
          await expect(runner.finish()).rejects.toThrow('has not finished')
          const decisionsBefore = job.decisions.length
          const closed = await runner.finish(answer.decision_id)
          expect(closed).toMatchObject({ epic: 'epic-one', run, ownerStory: '1.3', batchDone: false })
          expect(closed.ended).toBeUndefined()
          expect(closed.next?.epic).toBe('epic-two')
          const commands = job.commands
          expect(commands.indexOf(`bmad-loop stop ${run}`)).toBeGreaterThan(commands.indexOf(`bmad-loop resume ${run}`))
          expect(commands.indexOf('bmad-loop cleanup')).toBeGreaterThan(commands.indexOf(`bmad-loop stop ${run}`))
          expect(commands).toContain('bmad-loop run --epic epic-two')
          expect(job.decisions.length).toBe(decisionsBefore)
          expect(LoopTools.finished(closed)).toContain('Story 1.3 is left to the owner: the run was stopped at their answer and closed as done.')
          // The wait belongs to the closed run: it is not answered again under the next epic's run.
          await expect(runner.answerOwner(wait.decision_id, 'Again.')).rejects.toThrow('No wait for the owner with that id')
        })

        it('refuses to close for the owner a run still building, or under an answer that is no hitl answer, running nothing', async () => {
          const run = await atHitl()
          const wait = await runner.waitForOwner(HITL)
          const answer = await answered(runner, wait.decision_id, 'I build it.')
          const owed = await runner.waitForOwner({ ...HITL, why: 'never-decide', story: '1.2' })
          const other = await answered(runner, owed.decision_id, 'Done.')
          const decided = await runner.decide({ ...DECISION, story: '1.3' })
          const calls = job.commands.length
          for (const id of [other.decision_id, decided.decision_id, 'loop-made-up', '']) {
            await expect(runner.finish(id)).rejects.toThrow('owner_answer must be the id answer_owner gave')
          }
          world.lift(run)
          await expect(runner.finish(answer.decision_id)).rejects.toThrow(`The run ${run} of epic-one is not paused (its status is in-progress)`)
          expect(job.commands.slice(calls)).toEqual([`bmad-loop status ${run} --json`])
        })

        it('refuses to close for the owner a run paused for anything but their story alone, running nothing', async () => {
          const run = await atHitl()
          const wait = await runner.waitForOwner(HITL)
          const answer = await answered(runner, wait.decision_id, 'I build it.')
          const calls = job.commands.length
          // Still at the hitl pause, before the story was marked theirs and the run resumed.
          await expect(runner.finish(answer.decision_id)).rejects.toThrow(`The run ${run} of epic-one is not paused with only story 1.3 left (paused at ticket-hitl, story 1.3)`)
          // Another story escalated after the resume.
          world.pause(run, 'escalation', 'story 1.2 hit a spec gap', '1.2')
          await expect(runner.finish(answer.decision_id)).rejects.toThrow('(paused at escalation, story 1.2)')
          expect(job.commands.slice(calls)).toEqual([`bmad-loop status ${run} --json`, `bmad-loop status ${run} --json`])
          expect(runner.running).toHaveLength(1)
        })

        it('finds a wait recorded before a restart of DSH in loop-decisions.jsonl, and takes the answer under it', async () => {
          await atHitl()
          const wait = await runner.waitForOwner(HITL)
          mkdirSync(join(project, '.factory'), { recursive: true })
          writeFileSync(join(project, '.factory', 'loop-decisions.jsonl'), `${JSON.stringify({ ...wait, decision_id: 'loop-other' })}\n${JSON.stringify(wait)}\n`)
          const fresh = make()
          await fresh.restore(project, { actions: async () => job.lines as never })
          const answer = await answered(fresh, wait.decision_id, 'I build it.')
          expect(answer).toMatchObject({ story: '1.3', by: 'owner', choice: 'I build it.' })
          const helper = await fresh.carryOut(answer.decision_id, 'Leave 1.3 to the owner.')
          expect(readFileSync(helper.taskFile, 'utf8')).toContain('tickets.py mark epic-one 1.3 in-progress --assignee owner')
          writeFileSync(helper.resultFile, 'marked')
          await fresh.helperLook()
          // A wait the file does not hold is not found.
          rmSync(join(project, '.factory', 'loop-decisions.jsonl'))
          const later = make()
          await later.restore(project, { actions: async () => job.lines as never })
          await expect(later.answerOwner(wait.decision_id, 'Yes.')).rejects.toThrow('No wait for the owner with that id')
          // An answer given before a restart is found there too: it is carried out, and closes the run, after the restart.
          writeFileSync(join(project, '.factory', 'loop-decisions.jsonl'), `${JSON.stringify(wait)}\n${JSON.stringify(answer)}\n`)
          const again = make()
          await again.restore(project, { actions: async () => job.lines as never })
          const task = readFileSync((await again.carryOut(answer.decision_id, 'Leave 1.3 to the owner.')).taskFile, 'utf8')
          expect(task).toContain('tickets.py mark epic-one 1.3 in-progress --assignee owner')
          writeFileSync(join(epicFolder(), `operator-${wait.run}`, 'helper-2-result.md'), 'marked again')
          await again.helperLook()
          world.pause(wait.run, 'ticket-tree', 'only tickets this run did not start stand in the way: 1.3 (in-progress)', '1.3')
          expect(await again.finish(answer.decision_id)).toMatchObject({ ownerStory: '1.3' })
        })

        it('lets nothing be decided, carried out or cleared for a story whose wait the owner has not answered, and takes all three up again under the answer (review follow-up 1)', async () => {
          await atHitl()
          const early = await runner.decide({ ...DECISION, story: '1.3' })
          const elsewhere = await runner.decide({ ...DECISION, story: '1.2' })
          const wait = await runner.waitForOwner({ ...HITL, why: 'never-decide' })
          const written = job.decisions.length
          const calls = world.calls.length
          const awaited = `The owner's answer is still awaited on story 1.3 (wait ${wait.decision_id})`
          await expect(runner.decide({ ...DECISION, story: '1.3' })).rejects.toThrow(`${awaited}, so nothing was decided`)
          await expect(runner.carryOut(early.decision_id, 'Fix the probe.')).rejects.toThrow(`${awaited}, so nothing was carried out`)
          await expect(runner.clear(early.decision_id, 'confirm', '1.3')).rejects.toThrow(`${awaited}, so nothing was cleared`)
          await expect(runner.clear(early.decision_id, 'resume')).rejects.toThrow(awaited)
          // A decision of another story does not open the waiting story either.
          await expect(runner.clear(elsewhere.decision_id, 'confirm', '1.3')).rejects.toThrow(awaited)
          expect(job.decisions).toHaveLength(written)
          expect(world.calls.length).toBe(calls)
          expect(runner.helperAtWork).toBeUndefined()
          // Only that story waits: another story is still decided and cleared.
          const other = await runner.decide({ ...DECISION, story: '1.2' })
          expect((await runner.clear(other.decision_id, 'confirm', '1.2')).command).toBe('bmad-loop confirm 1.2 --yes --reverify')
          // Under the wait's own answer the story moves again.
          const answer = await answered(runner, wait.decision_id, 'I signed in.')
          const helper = await runner.carryOut(answer.decision_id, 'Check the sign-in.')
          writeFileSync(helper.resultFile, 'checked')
          await runner.helperLook()
          expect((await runner.clear(answer.decision_id, 'confirm', '1.3')).command).toBe('bmad-loop confirm 1.3 --yes --reverify')
          expect((await runner.decide({ ...DECISION, story: '1.3' })).story).toBe('1.3')
        })

        it('holds every story while a wait on the whole run is open, until the owner answers it (review follow-up 1)', async () => {
          await atHitl()
          const early = await runner.decide({ ...DECISION, story: '1.2' })
          const { story: _story, ...wholeRun } = HITL
          const wait = await runner.waitForOwner({ ...wholeRun, why: 'never-decide', question: 'May the run go on without the staging sign-in?' })
          expect(wait.story).toBeNull()
          const calls = world.calls.length
          const awaited = `The owner's answer is still awaited on a question about the whole run (wait ${wait.decision_id})`
          await expect(runner.decide({ ...DECISION, story: '1.2' })).rejects.toThrow(awaited)
          await expect(runner.decide(DECISION)).rejects.toThrow(awaited)
          await expect(runner.carryOut(early.decision_id, 'Fix the probe.')).rejects.toThrow(awaited)
          await expect(runner.clear(early.decision_id, 'confirm', '1.2')).rejects.toThrow(awaited)
          expect(world.calls.length).toBe(calls)
          const answer = await answered(runner, wait.decision_id, 'Yes, go on.')
          expect((await runner.clear(answer.decision_id, 'resume')).command).toContain('bmad-loop resume')
          expect((await runner.clear(early.decision_id, 'confirm', '1.2')).command).toBe('bmad-loop confirm 1.2 --yes --reverify')
        })

        it('still holds a waiting story after a restart of DSH, from the wait in loop-decisions.jsonl (review follow-up 1)', async () => {
          await atHitl()
          const early = await runner.decide({ ...DECISION, story: '1.3' })
          const wait = await runner.waitForOwner(HITL)
          mkdirSync(join(project, '.factory'), { recursive: true })
          writeFileSync(join(project, '.factory', 'loop-decisions.jsonl'), `${JSON.stringify(early)}\n${JSON.stringify(wait)}\n`)
          const fresh = make()
          await fresh.restore(project, { actions: async () => job.lines as never })
          await expect(fresh.clear(early.decision_id, 'confirm', '1.3')).rejects.toThrow(`still awaited on story 1.3 (wait ${wait.decision_id})`)
          await expect(fresh.decide({ ...DECISION, story: '1.3' })).rejects.toThrow('still awaited on story 1.3')
          // A file that cannot be read may hide a wait, so nothing is decided over it.
          rmSync(join(project, '.factory', 'loop-decisions.jsonl'))
          const blind = make()
          await blind.restore(project, { actions: async () => job.lines as never })
          await expect(blind.decide({ ...DECISION, story: '1.2' })).rejects.toThrow('could not all be read back from .factory/loop-decisions.jsonl, so it cannot be checked that no answer of the owner is awaited: nothing was decided')
        })

        it('takes one answer to a wait: a second message of the owner is refused, in this session and after a restart (review follow-up 2)', async () => {
          await atHitl()
          const wait = await runner.waitForOwner(HITL)
          const answer = await answered(runner, wait.decision_id, 'I build it.')
          const written = job.decisions.length
          const said = `Wait ${wait.decision_id} already has the owner's answer (${answer.decision_id}), so nothing was recorded`
          await expect(answered(runner, wait.decision_id, 'The factory builds it.')).rejects.toThrow(said)
          expect(job.decisions).toHaveLength(written)
          // After a restart the answer is found in the file, also when the job log lost its line.
          mkdirSync(join(project, '.factory'), { recursive: true })
          writeFileSync(join(project, '.factory', 'loop-decisions.jsonl'), `${JSON.stringify(wait)}\n${JSON.stringify(answer)}\n`)
          const fresh = make()
          await fresh.restore(project, { actions: async () => job.lines as never })
          await expect(answered(fresh, wait.decision_id, 'The factory builds it.')).rejects.toThrow(said)
          const lost = make()
          await lost.restore(project, { actions: async () => job.lines.filter(line => line.ref !== answer.decision_id) as never })
          await expect(answered(lost, wait.decision_id, 'The factory builds it.')).rejects.toThrow(said)
          expect(job.decisions).toHaveLength(written)
          // A new question on the same story is a new wait, with an answer of its own.
          const next = await runner.waitForOwner(HITL)
          expect((await answered(runner, next.decision_id, 'The factory builds it.')).choice).toBe('The factory builds it.')
        })

        it('keeps and hands on only the masked line the job wrote: a helper\'s task file never holds what the mask took out (review follow-up 5)', async () => {
          await atHitl()
          const SECRET = 'hunter2-planted-secret'
          const masked = (text: string) => text.replaceAll(SECRET, '[masked]')
          job.mask = line => ({ ...line, choice: masked(line.choice), reason: masked(line.reason), background: masked(line.background) })
          const line = await runner.decide({ ...DECISION, story: '1.2', choice: `use the token ${SECRET}, then resume`, reason: `The probe wants ${SECRET}.`, background: `ATTENTION shows ${SECRET}.` })
          expect(JSON.stringify(line)).not.toContain(SECRET)
          expect(line.choice).toBe('use the token [masked], then resume')
          const task = readFileSync((await runner.carryOut(line.decision_id, 'Fix the probe.')).taskFile, 'utf8')
          expect(task).not.toContain(SECRET)
          expect(task).toContain('use the token [masked], then resume')
          expect(task).toContain('The probe wants [masked].')
          writeFileSync(join(epicFolder(), `operator-${line.run}`, 'helper-1-result.md'), 'fixed')
          await runner.helperLook()
          // The owner's words are masked the same way before they are kept.
          const wait = await runner.waitForOwner({ ...HITL, why: 'never-decide' })
          const answer = await answered(runner, wait.decision_id, `Use ${SECRET}.`)
          expect(JSON.stringify(answer)).not.toContain(SECRET)
          expect(readFileSync((await runner.carryOut(answer.decision_id, 'Sign in.')).taskFile, 'utf8')).not.toContain(SECRET)
          // A job that gives no written line back leaves nothing to act on.
          job.mask = () => undefined as never
          await expect(runner.decide({ ...DECISION, story: '1.2' })).rejects.toThrow('its masked line was not given back, so nothing may act on it')
        })

        it('refuses to clear under an id whose line cannot be read back, with any row: it could be a wait (review follow-up 6)', async () => {
          await atHitl()
          const wait = await runner.waitForOwner(HITL)
          const decided = await runner.decide({ ...DECISION, story: '1.2' })
          const fresh = make()
          await fresh.restore(project, { actions: async () => job.lines as never })
          const calls = world.calls.length
          for (const id of [wait.decision_id, decided.decision_id]) {
            const said = `Decision ${id} could not be read back from .factory/loop-decisions.jsonl, so it cannot be checked that it is no wait for the owner: nothing was cleared`
            await expect(fresh.clear(id, 'resume')).rejects.toThrow(said)
            await expect(fresh.clear(id, 'confirm', '1.3')).rejects.toThrow(said)
          }
          expect(world.calls.length).toBe(calls)
          // Once the lines can be read, the wait is told as a wait and the decision clears.
          mkdirSync(join(project, '.factory'), { recursive: true })
          writeFileSync(join(project, '.factory', 'loop-decisions.jsonl'), `${JSON.stringify(wait)}\n${JSON.stringify(decided)}\n`)
          await expect(fresh.clear(wait.decision_id, 'confirm', '1.3')).rejects.toThrow('That id is a wait for the owner\'s answer')
          expect((await fresh.clear(decided.decision_id, 'confirm', '1.2')).command).toBe('bmad-loop confirm 1.2 --yes --reverify')
        })

        it('the two tools answer only the main session, tell the super agent to say the question now, and finish_loop takes owner_answer', async () => {
          await atHitl()
          const tools = new LoopTools(runner, id => id === 'main-1', () => false)
          expect(await tools.waitForOwner('other', HITL)).toBe(LoopTools.NOT_MAIN)
          expect(await tools.answerOwner('other', { wait_id: 'x', answer: 'y' })).toBe(LoopTools.NOT_MAIN)
          expect(job.decisions).toEqual([])
          const said = await tools.waitForOwner('main-1', HITL)
          expect(said).toBe(`Recorded as loop-id-1: Story 1.3 waits for the owner; nothing was cleared, and bmad-loop picks no further story of this epic until their answer is carried out. Tell the owner now, in this session, in plain words: ${HITL.question} ${LoopRunner.ASK_PHRASE} When they answer here, record it with answer_owner, wait_id loop-id-1.\n${LoopTools.TELL_OWNER}`)
          expect(await tools.waitForOwner('main-1', { ...HITL, why: 'never-decide', story: '1.2' })).toContain('nothing was cleared, and the run goes on as far as bmad-loop lets it.')
          expect(await tools.answerOwner('main-1', { wait_id: 'loop-id-1', answer: 'I build it.' })).toMatch(/^Refused: The owner typed no such message in this session/)
          says('I build it.')
          expect(await tools.answerOwner('main-1', { wait_id: 'loop-id-1', answer: 'I build it.' })).toBe(`The owner's answer is recorded as loop-id-3 for story 1.3. The owner builds it themselves. Carry it out with carry_out_decision under this id, then clear_blocker under it.\n${LoopTools.TELL_OWNER}`)
          expect(await tools.clear('main-1', { decision_id: 'loop-id-1', row: 'resume' })).toBe(`Refused: ${LoopRunner.WAITS}`)
          expect(await tools.finish('main-1', { owner_answer: 'loop-id-1' })).toBe(`Refused: ${LoopRunner.WAITS}`)
          expect(await tools.finish('main-1', { owner_answer: 'loop-made-up' })).toMatch(/^Refused: owner_answer must be the id answer_owner gave/)
        })
      })
    })
  })

  describe('the report (story 8.12)', () => {
    const AGREED = '2026-12-04T01:00:00.000Z'
    const ticket = (ref: string, title: string, extra: Record<string, unknown> = {}) => ({ ref, title, status: '', state: 'planned', hitl: false, ...extra })
    const decision = (id: string, ts: string, extra: Record<string, unknown> = {}) => ({
      ts, project, decision_id: id, run: world.runs[0]?.run_id ?? 'r', epic: 'epic-one', story: '1.2', blocker: 'paused at environment', background: 'the probe failed',
      options: ['Fix the probe', 'Drop the story'], team: [], choice: 'Fix the probe', reason: 'The tooling was missing. Nothing else was wrong.', by: 'super_agent',
      contradicts: [], critical: false, ...extra,
    })
    const merge = (sha: string, at: string, story: string, epic = 'epic-one') => `${sha}\t${at}\tMerge bmad-loop/20261204-0000-x/${epic}/${story} into feature (bmad-loop)`
    /** The job log as the records module reads it back: the runner's lines, the batch agreed at `AGREED`. */
    const history = () => ({ actions: async () => job.lines.map(line => ({ ...line, ts: line.kind === 'batch_agreed' ? AGREED : '2026-12-04T01:30:00.000Z' })) as never })
    const writeRecord = (file: string, lines: unknown[]) => {
      mkdirSync(join(project, '.factory'), { recursive: true })
      writeFileSync(join(project, '.factory', file), `${lines.map(line => JSON.stringify(line)).join('\n')}\n`)
    }

    /** The ticket's sample batch: one epic of three stories, 1.1 and 1.2 merged, 1.3 marked hitl; the run paused with 1.3 left; three decisions, one against the PRD. */
    const sample = async () => {
      world.tickets['epic-one'] = [ticket('1.1', 'First story', { status: 'built', state: 'review' }), ticket('1.2', 'Second story', { status: 'built', state: 'review' }), ticket('1.3', 'Third story', { hitl: true })]
      await runner.agree(['epic-one'])
      await runner.start('epic-one')
      const run = world.runs[0]!.run_id
      world.pause(run, 'ticket-hitl', 'ticket 1.3 is marked hitl', '1.3', [
        { story_key: '1.1', phase: 'done', ticket: { title: 'First story' } },
        { story_key: '1.2', phase: 'awaiting-operator', ticket: { title: 'Second story' } },
        { story_key: '1.4', phase: 'dev-running', ticket: { title: 'Fourth story' } },
      ])
      world.merges = [merge('b'.repeat(40), '2026-12-04T03:00:00+00:00', '1.2'), merge('a'.repeat(40), '2026-12-04T02:00:00+00:00', '1.1'),
        merge('c'.repeat(40), '2026-12-03T23:00:00+00:00', '0.9'), 'd'.repeat(40) + '\t2026-12-04T02:30:00+00:00\tMerge branch \'main\' into feature']
      writeRecord('loop-decisions.jsonl', [
        decision('loop-old', '2026-12-03T22:00:00.000Z'),
        decision('loop-a', '2026-12-04T01:10:00.000Z'),
        decision('loop-b', '2026-12-04T01:20:00.000Z', { story: '1.2', choice: 'Build the cache in memory', reason: 'Faster to ship. The PRD can follow.', contradicts: ['PRD FR-3: the cache is on disk'] }),
        decision('loop-c', '2026-12-04T01:40:00.000Z', { story: null, choice: 'Resume the run', reason: 'The environment is fixed.' }),
      ])
      return run
    }

    it('starts with what needs the owner: the contradicting decision and the hitl story, then the two merged stories, then every decision in one line', async () => {
      const run = await sample()
      const logged = job.lines.length
      const report = await runner.report(history())
      // Every read is a read: the report adds no job log line.
      expect(job.lines.length).toBe(logged)
      const lines = report.text.split('\n')
      expect(lines[0]).toBe('Built and merged: 2 · Running: 1 · Left: 1 · Decisions: 3 · Needs you: 2')
      expect(lines[1]).toBe('Report on the batch epic-one, agreed 2026-12-04 01:00 UTC; every time is UTC.')
      const section = (name: string) => { const from = lines.indexOf(name); const to = lines.indexOf('', from); return lines.slice(from + 1, to < 0 ? undefined : to) }
      expect(lines.indexOf('Needs you:')).toBe(3)
      expect(section('Needs you:')).toEqual([
        '- Decision loop-b on story 1.2 of epic-one goes against the plans: Build the cache in memory Follow-up: "PRD FR-3: the cache is on disk": update the PRD through bmad-prd. The super agent changes no planning document.',
        '- Story 1.3 of epic-one, "Third story", needs a person\'s hand (hitl): it is yours to build.',
      ])
      expect(section('Built and merged:')).toEqual([
        `- 1.1 of epic-one: First story (merge aaaaaaa, 2026-12-04 02:00)`,
        `- 1.2 of epic-one: Second story (merge bbbbbbb, 2026-12-04 03:00)`,
      ])
      expect(section('Running:')).toEqual([
        `- Run ${run} of epic-one: paused at ticket-hitl on story 1.3: ticket 1.3 is marked hitl.`,
        '  - 1.4 Fourth story: dev-running',
        '- Orca tab term_tab-1, the run of epic-one: open.',
        '- Orca tab term_tab-2, its build sessions (bmad-loop attach): open.',
      ])
      expect(section('Left:')).toEqual(['- 1.3 of epic-one: Third story (hitl)'])
      expect(section('Decisions:')).toEqual([
        '- 2026-12-04 01:10 · super agent · story 1.2 · Fix the probe — The tooling was missing. (loop-a)',
        '- 2026-12-04 01:20 · super agent · story 1.2 · Build the cache in memory — Faster to ship. [contradicts the plans] (loop-b)',
        '- 2026-12-04 01:40 · super agent · whole run · Resume the run — The environment is fixed. (loop-c)',
      ])
    })

    it('gives the figures bmad-loop\'s status and the record give, counted on their own', async () => {
      const run = await sample()
      const report = await runner.report(history())
      // Counted from the raw answers and files the fake world and the project hold, not from the report.
      const answer = await world.run('bmad-loop', ['status', run, '--json'], 0)
      const tasks = (JSON.parse(answer.ok ? answer.stdout : '{}') as { tasks: { story_key: string }[] }).tasks.map(task => task.story_key)
      const merged = world.merges.filter(text => text.includes('Merge bmad-loop/') && text.split('\t')[1]! >= '2026-12-04T01:00').map(text => text.split('/').at(-1)!.split(' ')[0]!)
      const tickets = world.tickets['epic-one']! as { ref: string; state: string; hitl: boolean }[]
      const recorded = readFileSync(join(project, '.factory', 'loop-decisions.jsonl'), 'utf8').trim().split('\n').map(text => JSON.parse(text) as { ts: string; contradicts: string[] })
        .filter(line => line.ts >= AGREED)
      expect(merged).toEqual(['1.2', '1.1'])
      expect(report.figures).toEqual({
        merged: merged.length,
        running: tasks.filter(story => !merged.includes(story)).length,
        left: tickets.filter(ticket => !merged.includes(ticket.ref) && ticket.state === 'planned' && !tasks.includes(ticket.ref)).length,
        decisions: recorded.length,
        needsOwner: recorded.filter(line => line.contradicts.length > 0).length + tickets.filter(ticket => ticket.hitl && !merged.includes(ticket.ref)).length,
      })
      expect(report.text.split('\n')[0]).toBe(`Built and merged: ${report.figures.merged} · Running: ${report.figures.running} · Left: ${report.figures.left} · Decisions: ${report.figures.decisions} · Needs you: ${report.figures.needsOwner}`)
    })

    it('lists a question still waiting and a handover session at the top, and an answered question only among the decisions', async () => {
      await sample()
      writeRecord('loop-decisions.jsonl', [
        decision('loop-w1', '2026-12-04T01:10:00.000Z', { story: '1.3', by: 'owner', choice: `${LOOP_WAIT_PREFIX}Do you build 1.3 yourself?`, reason: LoopRunner.OWNER_WHY.hitl, options: ['The owner answers'] }),
        decision('loop-w2', '2026-12-04T01:11:00.000Z', { story: '1.2', by: 'owner', choice: `${LOOP_WAIT_PREFIX}May the key be rotated?`, reason: LoopRunner.OWNER_WHY['never-decide'] }),
        decision('loop-w3', '2026-12-04T01:12:00.000Z', { story: null, by: 'owner', choice: `${LOOP_WAIT_PREFIX}Drop the epic?`, reason: LoopRunner.OWNER_WHY.critical, critical: true }),
        decision('loop-a3', '2026-12-04T01:13:00.000Z', { story: null, by: 'owner', choice: 'Keep it.', reason: 'The owner answered in the session (wait loop-w3): Keep it.' }),
      ])
      writeRecord('handovers.jsonl', [
        { worktree: '/work/docs', orca_id: 'term_handover-old', ts: '2026-12-03T10:00:00.000Z', project },
        { worktree: '/work/docs', orca_id: 'term_handover-1', ts: '2026-12-04T01:50:00.000Z', project },
        { worktree: '/work/docs', orca_id: 'term_handover-2', ts: '2026-12-04T01:55:00.000Z', project },
      ])
      world.openTabs.add('term_handover-1')
      const text = (await runner.report(history())).text
      const lines = text.split('\n')
      const needs = lines.slice(lines.indexOf('Needs you:') + 1, lines.indexOf('Built and merged:') - 1)
      expect(needs).toEqual([
        '- Question loop-w2 on story 1.2 of epic-one: May the key be rotated? Why it is yours: It asks for an action on the never-decide list (secrets and credentials, cloud sign-ins, agent permission settings), which only the owner takes.',
        '- Story 1.3 of epic-one, "Third story", needs a person\'s hand (hitl): it is yours to build. Its question loop-w1 waits for your answer.',
        '- A /bmad session waits for you in Orca (tab term_handover-1, /work/docs), handed over at 2026-12-04 01:50.',
      ])
      expect(text).toContain('- Handover sessions since the batch was agreed that are closed now: 1.')
      expect(text).toContain('- 2026-12-04 01:12 · owner · whole run · asks the owner: Drop the epic? — The super agent judged the question critical, so the owner answers it. [critical] (loop-w3)')
      expect(text).toContain('- 2026-12-04 01:13 · owner · whole run · Keep it. — The owner answered in the session (wait loop-w3): Keep it. (loop-a3)')
    })

    it('counts the stories bmad-loop committed in place, in a project that works without branches and has no merge', async () => {
      const commit = (sha: string, at: string, subject: string) => `${sha}\t${at}\t${subject}`
      world.tickets['epic-one'] = [ticket('1.1', 'First story'), ticket('1.2', 'Second story'), ticket('1.3', 'Third story'), ticket('1.4', 'Fourth story'), ticket('9.9', 'Shared story')]
      world.tickets['epic-two'] = [ticket('9.9', 'Shared story too')]
      await runner.agree(['epic-one', 'epic-two'])
      world.merges = [
        commit('7'.repeat(40), '2026-12-04T03:30:00+00:00', 'story 7.7: implemented via bmad-loop'),
        commit('6'.repeat(40), '2026-12-04T03:20:00+00:00', 'story 9.9: implemented and reviewed via bmad-loop'),
        commit('5'.repeat(40), '2026-12-04T03:10:00+00:00', 'Tidy the README'),
        commit('4'.repeat(40), '2026-12-04T03:00:00+00:00', 'story 1.4: implemented via bmad-loop (awaiting operator)'),
        commit('3'.repeat(40), '2026-12-04T02:30:00+00:00', 'story 1.3: implemented and reviewed via bmad-loop (awaiting operator)'),
        commit('2'.repeat(40), '2026-12-04T02:20:00+00:00', 'story 1.2: implemented via bmad-loop'),
        commit('1'.repeat(40), '2026-12-04T02:10:00+00:00', 'story 1.1: implemented and reviewed via bmad-loop'),
      ]
      const lines = (await runner.report(history())).text.split('\n')
      const section = (name: string) => { const from = lines.indexOf(name); const to = lines.indexOf('', from); return lines.slice(from + 1, to < 0 ? undefined : to) }
      // 9.9 is a ticket of both epics and 7.7 of neither, so neither counts; the README commit is not bmad-loop's.
      expect(lines[0]).toMatch(/^Built and merged: 4 · Running: 0 · Left: 2 · /)
      expect(section('Built and merged:')).toEqual([
        '- 1.1 of epic-one: First story (commit 1111111, 2026-12-04 02:10)',
        '- 1.2 of epic-one: Second story (commit 2222222, 2026-12-04 02:20)',
        '- 1.3 of epic-one: Third story (commit 3333333, 2026-12-04 02:30)',
        '- 1.4 of epic-one: Fourth story (commit 4444444, 2026-12-04 03:00)',
      ])
      expect(section('Left:')).toEqual(['- 9.9 of epic-one: Shared story', '- 9.9 of epic-two: Shared story too'])
    })

    it('names a source it cannot read and gives the rest; says so when no batch was agreed', async () => {
      expect((await runner.report(history())).text).toBe('No batch has been agreed in this job yet, so there is nothing to report.')
      await sample()
      world.failing.set('git log --format=%H%x09%cI%x09%s -n 1000', 'fatal: not a git repository')
      world.failing.set('/bin/orca terminal list --json', 'Orca is not running')
      const text = (await runner.report(history())).text
      expect(text).toContain('Could not read: the project\'s commits (fatal: not a git repository); the figures leave it out.')
      expect(text).toContain('Could not read: Orca\'s open tabs (Orca is not running); the figures leave it out.')
      expect(text).toContain('- Orca tab term_tab-1, the run of epic-one: whether it is open could not be read.')
      // Without the commits nothing counts as merged: 1.1 (done), 1.2 (awaiting the operator) and 1.4 are the run's; 1.3 is left.
      expect(text.split('\n')[0]).toBe('Built and merged: 0 · Running: 3 · Left: 1 · Decisions: 3 · Needs you: 2')
      // A record that is no plain file, and a ticket script that fails, are named too.
      rmSync(join(project, '.factory', 'loop-decisions.jsonl'))
      mkdirSync(join(project, '.factory', 'loop-decisions.jsonl'))
      delete world.tickets['epic-one']
      world.stories = {}
      const worse = (await runner.report(history())).text
      expect(worse).toContain('Could not read: .factory/loop-decisions.jsonl (not a plain file, too large or unreadable); the figures leave it out.')
      expect(worse).toMatch(/Could not read: the tickets of epic-one \(.*not a folder: epic-one.*\); the figures leave it out\./)
      expect(worse.split('\n')[0]).toBe('Built and merged: 0 · Running: 3 · Left: 0 · Decisions: 0 · Needs you: 0')
      expect(text).toContain('  - 1.1 First story: done\n  - 1.2 Second story: awaiting-operator\n  - 1.4 Fourth story: dev-running')
    })

    it('reports a batch whose run closed, and one the owner stopped, from the job log alone', async () => {
      const run = await sample()
      world.finish(run)
      await runner.finish()
      const done = (await runner.report(history())).text
      expect(done).toContain('Running:\n- No run is open.\n')
      expect(done).toContain('Built and merged:\n- 1.1 of epic-one')
      await runner.agree(['epic-one'])
      await runner.stop()
      const stopped = (await runner.report(history())).text
      expect(stopped.split('\n')[1]).toBe('Report on the batch epic-one, agreed 2026-12-04 01:00 UTC (the owner stopped it since); every time is UTC.')
      expect(stopped).toContain('- No run is open; the owner stopped the batch.')
    })

    it('answers report_batch only in the main session, and refuses without a job log', async () => {
      await sample()
      const tools = new LoopTools(runner, id => id === 'main-1', () => false, history())
      expect(await tools.report('other')).toBe(LoopTools.NOT_MAIN)
      expect(await tools.report('main-1')).toMatch(/^Built and merged: 2 · .*\nReport on the batch epic-one, agreed 2026-12-04 01:00 UTC; every time is UTC\.\n/)
      expect(await new LoopTools(runner, () => true, () => false).report('main-1')).toBe('Refused: The job log cannot be read here, so no report can be made')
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

  it('gives every agent but a judge the thirteen tools, and they work only in the main session', async () => {
    const main = agent('main')
    const other = agent('other')
    const judge = agent('factory-judge-1')
    const loop = tools()
    for (const each of [main, other, judge]) loop.attach(each.agent)
    expect(main.tools.map(tool => tool.name)).toEqual(['agree_batch', 'start_loop', 'finish_loop', 'stop_batch', 'start_helper', 'read_run', 'decide_blocker', 'clear_blocker', 'call_team', 'carry_out_decision', 'wait_for_owner', 'answer_owner', 'report_batch'])
    expect(judge.tools).toEqual([])
    for (const [index, args] of [{ epics: ['epic-one'] }, { epic: 'epic-one' }, {}, {}].entries()) expect((await other.tools[index]!.execute(args)).text).toBe(LoopTools.NOT_MAIN)
    expect(job.lines).toEqual([])
    expect((await main.tools[0]!.execute({ epics: ['epic-one', 'epic-two'] })).text).toBe('Batch agreed, in this order: epic-one, epic-two.')
    const started = (await main.tools[1]!.execute({ epic: 'epic-one' })).text
    const runId = world.runs[0]!.run_id
    expect(started).toBe(`Started \`bmad-loop run --epic epic-one\` in Orca tab term_tab-1 of ${project}. Its build sessions show in Orca tab term_tab-2 (\`bmad-loop attach ${runId}\`).\nDry-run plan:\nplan: 2 stories of epic-one\n${LoopTools.TELL_OWNER}`)
    expect((await main.tools[2]!.execute({})).text).toBe(`Refused: The run ${runId} of epic-one has not finished (its status is in-progress), so nothing was closed`)
    world.finish(runId)
    const finished = (await main.tools[2]!.execute({})).text
    expect(finished.split('\n')[0]).toBe(`The run ${runId} of epic-one finished: bmad-loop cleanup ran and Orca tab(s) term_tab-1, term_tab-2 closed.`)
    expect(finished.split('\n').at(-1)).toBe(LoopTools.TELL_OWNER)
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
    expect(main.tools).toHaveLength(13)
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
