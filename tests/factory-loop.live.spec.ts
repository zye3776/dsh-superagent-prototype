/**
 * The loop runner with the real Orca, bmad-loop, ticket script and job recorder, and the factory's real built files, in the factory's throwaway loop
 * testbed (stories 8.1 and 8.4). Opt-in: it runs only with ZEES_LIVE_LOOP=1, ZEES_FACTORY_DIR set to the factory's folder and ZEES_LOOP_TESTBED set
 * to the testbed that the factory's `lib/loopTestbed.script.ts` made.
 * - Until the owner has set bmad-loop up in the testbed (`bmad-loop init`, then the factory's loop profile), the first case shows a start refused
 *   with the missing `.bmad-loop/` named and no tab opened; once it is set up, that case is skipped.
 * - The second case runs on a copy of the testbed in a temporary folder whose loop profile names bypassPermissions: refused, naming the file.
 * - The third case runs only once the testbed is set up: a batch of the two sample epics runs one after the other with real build sessions (it can
 *   take many minutes), the first run's tabs closed before the second run's tab opens. Each run pauses at its epic's boundary; the test clears that
 *   pause as the super agent does, with a recorded decision and resume, so nobody resumes a run by hand (story 8.14). Every tab it opens is closed
 *   by its handle at the end.
 * - The fourth case (story 8.5) runs only once the testbed is set up. For its length it plants a failing `[environment]` probe in the testbed's
 *   own bmad-loop policy (a git-ignored file it puts back afterwards), so the run pauses on an environment fault with nobody in the session. The
 *   loop watcher, looking every 2 seconds, must write the `message_in` line within two looks; then DSH "restarts" (a new job, runner and watcher
 *   on the same job log), the run is stopped, and the new watcher must keep the batch, repeat nothing and tell the stop.
 * - The last case (story 8.7) runs only once the testbed is set up: the same planted probe pauses the run at `environment`; the probe is put back
 *   (the fix a helper would make), then the runner reads the run, records the decision and clears it with `resume`. The run must move again, and
 *   the testbed's `loop-decisions.jsonl` must hold one line for it, no team, by the super agent, with its `loop_decision` job log line before the
 *   resume's `loop_command` line.
 * - The judgement-call case (story 8.8) runs only once the testbed is set up: the same planted probe pauses the run, and the runner calls the decision
 *   team on a question about it. A real helper, Claude Code with permission prompts on (so DSH with the factory plugin must be running for the judge to
 *   answer its requests), holds the party-mode meeting and writes the result; the runner records the decision with the four views from it, then a
 *   carry-out helper appends the memlog line. The testbed's memlog, policy and operator folder are put back afterwards.
 */
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { FactoryJob } from '../src/factory/job.ts'
import { LoopRunner, LoopTable, LoopTools, type LoopJob } from '../src/factory/loop.ts'
import { LoopWatcher } from '../src/factory/loopwatch.ts'
import { FactoryRecordsModule, JobRecorder, LoopDecisionWriter } from '../src/factory/records.ts'
import { ExecFileRunner, OrcaLauncher } from '../src/factory/talk.ts'

const FACTORY = process.env.ZEES_FACTORY_DIR?.trim() ?? ''
const TESTBED = process.env.ZEES_LOOP_TESTBED?.trim() ?? ''
const LIVE = process.env.ZEES_LIVE_LOOP === '1' && FACTORY !== '' && TESTBED !== ''
const title = LIVE ? 'live loop runner' : 'live loop runner (SKIPPED: set ZEES_LIVE_LOOP=1, ZEES_FACTORY_DIR and ZEES_LOOP_TESTBED to run it)'
const EPICS = ['epic-loop-sample', 'epic-loop-sample-two']
const SET_UP = LIVE && existsSync(join(TESTBED, '.bmad-loop'))

interface Terminal { handle: string; worktreePath?: string; preview?: string }
const orca = OrcaLauncher.find(undefined)
/** Orca's live terminals of a project. */
const terminals = (project: string): Terminal[] => {
  const answer = execFileSync(orca!, ['terminal', 'list', '--worktree', `path:${project}`, '--json'], { encoding: 'utf8' })
  return (JSON.parse(answer) as { result: { terminals: Terminal[] } }).result.terminals
}
const sleep = (ms: number) => new Promise(resolve => { setTimeout(resolve, ms) })
const recordsModule = () => join(FACTORY, 'lib', 'dist', 'jobLog.js')
const jobLines = (project: string, jobId: string) => readFileSync(join(project, '.factory', 'actions.jsonl'), 'utf8').trim().split('\n')
  .map(line => JSON.parse(line) as { job_id: string; kind: string; summary: string; from?: string; ref?: string }).filter(line => line.job_id === jobId)
/** Waits until `found` gives a value, looking every second, for at most `ms`. */
const until = async <T>(found: () => T | undefined, ms: number, what: string): Promise<T> => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(1_000)) {
    const value = found()
    if (value !== undefined) return value
  }
  throw new Error(`${what} did not happen within ${ms / 1000} seconds`)
}

/** A job log kept in memory, for the copy of the testbed, which no recorder lists. */
class MemoryJob implements LoopJob {
  readonly lines: { kind: string; summary: string }[] = []
  constructor(private readonly home: string) {}
  async homeProject() { return this.home }
  async batchAgreed(_project: string, epics: readonly string[]) { this.lines.push({ kind: 'batch_agreed', summary: epics.join(', ') }) }
  async batchStopped(_project: string, summary: string) { this.lines.push({ kind: 'batch_stopped', summary }) }
  async loopCommand(_project: string, command: string) { this.lines.push({ kind: 'loop_command', summary: command }) }
  async sessionStarted(_project: string, handle: string) { this.lines.push({ kind: 'session_start', summary: handle }) }
  async loopDecided(line: { project: string; decision_id: string; blocker: string; choice: string }) { this.lines.push({ kind: 'loop_decision', project: line.project, summary: `${line.blocker}: ${line.choice}`, ref: line.decision_id } as never) }
}

describe.skipIf(!LIVE)(title, () => {
  const runners: LoopRunner[] = []
  afterAll(async () => {
    for (const runner of runners) for (const run of runner.running) for (const handle of [run.handle, run.attach, ...(run.tabs ?? [])]) if (handle !== undefined) await runner.close(handle).catch(() => {})
  })

  it.skipIf(SET_UP)('in the testbed without .bmad-loop/, a start is refused naming it, and no tab opens', async () => {
    const project = realpathSync(TESTBED)
    expect(existsSync(join(project, '.factory')), 'make the testbed with the factory\'s lib/loopTestbed.script.ts first').toBe(true)
    const warnings: string[] = []
    const job = new FactoryJob(new JobRecorder(new FactoryRecordsModule(recordsModule()), [project]), project, warning => { warnings.push(warning) })
    const runner = new LoopRunner({ job, table: LoopTable.beside(recordsModule()), orca, runner: new ExecFileRunner() })
    runners.push(runner)
    const tools = new LoopTools(runner, id => id === 'main', () => false)
    const before = terminals(project).map(terminal => terminal.handle).sort()

    expect(await tools.agree('main', { epics: EPICS })).toBe(`Batch agreed, in this order: ${EPICS.join(', ')}.`)
    const refused = await tools.start('main', { epic: EPICS[0] })
    expect(refused).toContain(`Refused: ${project} is not ready for a loop run, so nothing started:`)
    expect(refused).toContain(`${project} has no .bmad-loop/ folder`)
    expect(terminals(project).map(terminal => terminal.handle).sort()).toEqual(before)

    await job.homeProject()
    const mine = jobLines(project, job.id)
    expect(mine.map(line => line.kind)).toEqual(['job_start', 'loop_command', 'loop_command', 'batch_agreed', 'loop_command'])
    expect(mine.slice(1).map(line => line.summary)).toEqual([
      `uv run --no-cache _bmad/method/scripts/tickets.py status ${EPICS[0]}`,
      `uv run --no-cache _bmad/method/scripts/tickets.py status ${EPICS[1]}`,
      EPICS.join(', '),
      'orca repo list --json',
    ])
    expect(warnings).toEqual([])
    await job.stop()
  }, 120_000)

  it('in a copy of the testbed whose loop profile names bypassPermissions, a start is refused naming the file and the word', async () => {
    const copy = realpathSync(mkdtempSync(join(tmpdir(), 'loop-testbed-copy-')))
    try {
      cpSync(TESTBED, copy, { recursive: true, filter: source => !/\/\.(git|factory)(\/|$)/.test(source) })
      rmSync(join(copy, '.bmad-loop'), { recursive: true, force: true })
      cpSync(join(FACTORY, 'tools', 'loop-policy'), join(copy, '.bmad-loop'), { recursive: true })
      mkdirSync(join(copy, '.bmad-loop', 'profiles'), { recursive: true })
      writeFileSync(join(copy, '.bmad-loop', 'profiles', 'claude.toml'), readFileSync(join(FACTORY, 'lib', 'fixtures', 'bmad-loop-0.13.2-claude-profile.toml'), 'utf8'))
      const job = new MemoryJob(copy)
      const runner = new LoopRunner({ job, table: LoopTable.beside(recordsModule()), orca, runner: new ExecFileRunner() })
      runners.push(runner)
      await runner.agree([EPICS[0]])
      const refusal = await runner.start(EPICS[0]).then(() => 'started', (error: Error) => error.message)
      expect(refusal).toContain(`${join(copy, '.bmad-loop', 'profiles', 'claude.toml')}:5: bypass_args names bypassPermissions, which turns permission prompts off.`)
      expect(job.lines.map(line => line.kind)).not.toContain('session_start')
      expect(runner.running).toEqual([])
    } finally {
      rmSync(copy, { recursive: true, force: true })
    }
  }, 120_000)

  it.skipIf(!SET_UP)('in the set-up testbed, a batch of two epics runs one after the other, the first run\'s tabs closed before the second starts', async () => {
    const project = realpathSync(TESTBED)
    const records = new FactoryRecordsModule(recordsModule())
    const job = new FactoryJob(new JobRecorder(records, [project]), project, () => {}, undefined, undefined, new LoopDecisionWriter(records))
    const runner = new LoopRunner({ job, table: LoopTable.beside(recordsModule()), orca, runner: new ExecFileRunner() })
    runners.push(runner)
    await runner.agree(EPICS)
    const first = await runner.start(EPICS[0])
    expect(first.run, 'the run id showed in bmad-loop list').toBeDefined()
    expect(first.attach).toBeDefined()
    await expect(runner.start(EPICS[1])).rejects.toThrow('one run at a time')

    // Each run pauses at its epic's boundary ("close the epic, then resume"). The test clears that pause as the super agent does (story 8.7):
    // a recorded decision, then resume under its id, which opens a tab that `finish` closes with the run's own.
    const resumed: string[] = []
    const status = (run: string) => JSON.parse(execFileSync('bmad-loop', ['status', run, '--json'], { cwd: project, encoding: 'utf8' })) as { paused_stage?: string | null }
    const finish = async () => {
      for (let tries = 0; tries < 120; tries++) {
        try { return await runner.finish() } catch (error) {
          if (!(error as Error).message.includes('has not finished')) throw error
          const run = runner.running[0]?.run
          if (run !== undefined && status(run).paused_stage === 'epic-boundary') {
            const decision = await runner.decide({
              blocker: 'paused at epic-boundary: the epic is done and awaits closure', background: (await runner.readRun('status')).slice(0, 2_000),
              options: ['resume, so the run finishes', 'leave it for the owner'], choice: 'resume, so the run finishes',
              reason: 'Every story of the sample epic is built; nothing is left to close by hand in the testbed.',
            })
            const cleared = await runner.clear(decision.decision_id, 'resume')
            if (cleared.handle !== undefined) resumed.push(cleared.handle)
            continue
          }
          await sleep(15_000)
        }
      }
      throw new Error('the run did not finish within 30 minutes')
    }
    const done = await finish()
    expect(done.closed).toEqual([first.handle, first.attach, ...resumed])
    resumed.length = 0
    for (const handle of done.closed) expect(terminals(project).some(terminal => terminal.handle === handle)).toBe(false)
    expect(done.next?.epic).toBe(EPICS[1])
    const kinds = jobLines(project, job.id).map(line => `${line.kind} ${line.summary}`)
    expect(kinds, 'the end-of-epic pause was decided and recorded, not resumed by hand').toContain('loop_decision paused at epic-boundary: the epic is done and awaits closure: resume, so the run finishes')
    const closeAttach = kinds.indexOf(`loop_command orca terminal close --terminal ${first.attach} --tab`)
    const secondRun = kinds.indexOf(`loop_command bmad-loop run --epic ${EPICS[1]}`)
    expect(closeAttach).toBeGreaterThan(-1)
    expect(secondRun).toBeGreaterThan(closeAttach)
    expect((await finish()).batchDone).toBe(true)
    // One decision for each run's end-of-epic pause, both recorded (no hand resume).
    expect(jobLines(project, job.id).filter(line => line.kind === 'loop_decision').length).toBeGreaterThanOrEqual(EPICS.length)
    await job.stop()
  }, 3_600_000)

  it.skipIf(!SET_UP)('in the set-up testbed, a pause on an environment fault is in the job log within two looks, and a restart keeps the batch and tells the next change', async () => {
    const project = realpathSync(TESTBED)
    const policy = join(project, '.bmad-loop', 'policy.toml')
    const original = readFileSync(policy, 'utf8')
    const planted = original.replace(/(\[environment\]\n(?:[^\n[][^\n]*\n|\n)*?)probes\s*=\s*\[[^\]]*\]/, '$1probes = ["false"]')
    expect(planted, 'the testbed\'s policy has an [environment] probes line').not.toBe(original)
    const table = LoopTable.beside(recordsModule())
    // The watcher looks every 2 seconds here, not every loop.poll_seconds of the owner's settings.
    const quick = Object.assign(Object.create(table) as LoopTable, { poll: async () => ({ LoopPollSetting: class { read() { return { seconds: 2 } } } }) })
    const told: string[] = []
    const records = new FactoryRecordsModule(recordsModule())
    const boot = () => {
      const job = new FactoryJob(new JobRecorder(records, [project]), project, () => {})
      const runner = new LoopRunner({ job, table, orca, runner: new ExecFileRunner() })
      runners.push(runner)
      const watcher = new LoopWatcher({
        runner, table: quick, job, delivery: { deliver: async (_session, text) => { told.push(text) } },
        history: { actions: async where => (await records.reader()).read(where).actions }, home: () => job.plannedHome(),
        adopt: () => {}, mainSession: () => undefined, warn: () => {},
      })
      return { job, runner, watcher }
    }
    const status = (run: string) => JSON.parse(execFileSync('bmad-loop', ['status', run, '--json'], { cwd: project, encoding: 'utf8' })) as { paused_stage?: string | null; stopped?: boolean }
    const news = (jobId: string) => jobLines(project, jobId).filter(line => line.kind === 'message_in' && line.from === 'bmad-loop').map(line => line.summary)
    const stops: (() => void)[] = []
    writeFileSync(policy, planted)
    try {
      const first = boot()
      await first.runner.agree([EPICS[0]], 'main-live')
      const started = await first.runner.start(EPICS[0])
      expect(started.run, 'the run id showed in bmad-loop list').toBeDefined()
      stops.push(first.watcher.start())
      const pausedAt = await until(() => (status(started.run!).paused_stage === 'environment' ? Date.now() : undefined), 600_000, 'the environment pause')
      const line = await until(() => news(first.job.id).find(text => text.includes('stage=environment')), 30_000, 'the message_in line')
      expect(Date.now() - pausedAt, 'the line came within two looks of 2 seconds (and the time a look takes)').toBeLessThan(2 * 2_000 + 8_000)
      expect(line).toMatch(/- paused \(story [^)]+\): paused stage=environment story=/)
      expect(told).toContain(line)
      stops.pop()!()
      await first.job.stop()

      // DSH restarts: a new job, runner and watcher on the same job log, while the run stays paused. Then the run is stopped: the next change.
      const second = boot()
      stops.push(second.watcher.start())
      await until(() => (second.runner.running.length > 0 ? true : undefined), 30_000, 'the restore')
      expect(second.runner.agreed).toEqual([EPICS[0]])
      expect(second.runner.running[0]).toMatchObject({ run: started.run, handle: started.handle, attach: started.attach })
      writeFileSync(policy, original)
      execFileSync('bmad-loop', ['stop', started.run!], { cwd: project, encoding: 'utf8' })
      const stopped = await until(() => news(second.job.id).find(text => text.includes('- stopped: run stopped')), 120_000, 'the stop message')
      expect(stopped).not.toContain('stage=environment')
      expect(news(second.job.id).filter(text => text.includes('stage=environment'))).toEqual([])
      const done = await second.runner.finish()
      expect(done.ended).toBe('stopped')
      expect(done.closed).toEqual([started.handle, started.attach])
      await second.job.stop()
    } finally {
      for (const stop of stops) stop()
      writeFileSync(policy, original)
    }
  }, 900_000)

  it.skipIf(!SET_UP)('in the set-up testbed, a helper fixes a broken file in a visible tab, its tab is closed and told, and a second one meanwhile is refused', async () => {
    // The helper runs with permission prompts on: its edit goes to the judge, so DSH with the factory plugin must be running for the testbed
    // (or the owner answers the prompt in the helper's tab, which is visible in Orca).
    const project = realpathSync(TESTBED)
    const policy = join(project, '.bmad-loop', 'policy.toml')
    const original = readFileSync(policy, 'utf8')
    // The run pauses on a failing environment probe, so it stays open and quiet while the helper works.
    const planted = original.replace(/(\[environment\]\n(?:[^\n[][^\n]*\n|\n)*?)probes\s*=\s*\[[^\]]*\]/, '$1probes = ["false"]')
    expect(planted, 'the testbed\'s policy has an [environment] probes line').not.toBe(original)
    const broken = join(project, 'helper-check.json')
    const table = LoopTable.beside(recordsModule())
    const quick = Object.assign(Object.create(table) as LoopTable, { poll: async () => ({ LoopPollSetting: class { read() { return { seconds: 2 } } } }) })
    const told: string[] = []
    const records = new FactoryRecordsModule(recordsModule())
    const job = new FactoryJob(new JobRecorder(records, [project]), project, () => {})
    const runner = new LoopRunner({ job, table, orca, runner: new ExecFileRunner() })
    runners.push(runner)
    const watcher = new LoopWatcher({
      runner, table: quick, job, delivery: { deliver: async (_session, text) => { told.push(text) } },
      history: { actions: async where => (await records.reader()).read(where).actions }, home: () => job.plannedHome(),
      adopt: () => {}, mainSession: () => undefined, warn: () => {},
    })
    let stop: (() => void) | undefined
    let run: string | undefined
    let operator: string | undefined
    writeFileSync(policy, planted)
    try {
      await runner.agree([EPICS[0]], 'main-live')
      const started = await runner.start(EPICS[0])
      run = started.run
      expect(run, 'the run id showed in bmad-loop list').toBeDefined()
      // Written after the start: a start is refused while the project has an uncommitted file.
      writeFileSync(broken, '{"fixed": true,}\n')
      const helper = await runner.startHelper(
        `The file helper-check.json in the project folder ${project} does not parse as JSON: it has a trailing comma. `
        + 'Remove that comma so the file is valid JSON, and change nothing else.',
      )
      operator = join(helper.taskFile, '..')
      expect(terminals(project).map(each => each.handle), 'the helper\'s tab is in Orca\'s list').toContain(helper.handle)
      await expect(runner.startHelper('another task')).rejects.toThrow('Helper 1 is still at work')
      stop = watcher.start()
      await until(() => (existsSync(helper.resultFile) ? true : undefined), 900_000, 'the helper\'s result file')
      await until(() => (runner.helperAtWork === undefined ? true : undefined), 60_000, 'the helper\'s tab closed')
      expect(JSON.parse(readFileSync(broken, 'utf8'))).toEqual({ fixed: true })
      // Orca's close answers before its list drops the tab, so the list is given a moment to catch up.
      await until(() => (terminals(project).some(each => each.handle === helper.handle) ? undefined : true), 15_000, 'the helper\'s tab left Orca\'s list')
      const lines = jobLines(project, job.id)
      expect(lines.filter(line => line.kind === 'session_start').map(line => line.summary)).toContain(helper.handle)
      expect(lines.filter(line => line.kind === 'loop_command').map(line => line.summary)).toContain(`orca terminal close --terminal ${helper.handle} --tab`)
      expect(told.some(text => text.startsWith('helper 1 finished'))).toBe(true)
    } finally {
      stop?.()
      writeFileSync(policy, original)
      rmSync(broken, { force: true })
      if (run !== undefined) execFileSync('bmad-loop', ['stop', run], { cwd: project, encoding: 'utf8' })
      await runner.finish().catch(() => {})
      if (operator !== undefined) rmSync(operator, { recursive: true, force: true })
      await job.stop()
    }
  }, 1_200_000)

  it.skipIf(!SET_UP)('in the set-up testbed, an environment pause is read, decided, recorded and cleared with resume, and the run moves again', async () => {
    const project = realpathSync(TESTBED)
    const policy = join(project, '.bmad-loop', 'policy.toml')
    const original = readFileSync(policy, 'utf8')
    const planted = original.replace(/(\[environment\]\n(?:[^\n[][^\n]*\n|\n)*?)probes\s*=\s*\[[^\]]*\]/, '$1probes = ["false"]')
    expect(planted, 'the testbed\'s policy has an [environment] probes line').not.toBe(original)
    const records = new FactoryRecordsModule(recordsModule())
    const job = new FactoryJob(new JobRecorder(records, [project]), project, () => {}, undefined, undefined, new LoopDecisionWriter(records))
    const runner = new LoopRunner({ job, table: LoopTable.beside(recordsModule()), orca, runner: new ExecFileRunner() })
    runners.push(runner)
    const status = (run: string) => JSON.parse(execFileSync('bmad-loop', ['status', run, '--json'], { cwd: project, encoding: 'utf8' })) as { paused_stage?: string | null }
    const decisionsFile = join(project, '.factory', 'loop-decisions.jsonl')
    let run: string | undefined
    writeFileSync(policy, planted)
    try {
      await runner.agree([EPICS[0]], 'main-live')
      const started = await runner.start(EPICS[0])
      run = started.run
      expect(run, 'the run id showed in bmad-loop list').toBeDefined()
      await until(() => (status(run!).paused_stage === 'environment' ? true : undefined), 600_000, 'the environment pause')
      const read = await runner.readRun('status')
      expect(read).toContain('paused_stage: environment')
      writeFileSync(policy, original)
      const decision = await runner.decide({
        blocker: 'paused at environment: the [environment] probe failed', background: read.slice(0, 2_000),
        options: ['put the probe back, then resume', 'leave it for the owner'], choice: 'put the probe back, then resume',
        reason: 'An environment fault with one right answer: the probe was planted to fail and the story is not at fault.',
      })
      const cleared = await runner.clear(decision.decision_id, 'resume')
      expect(cleared.moved, `the run moves again (${cleared.status})`).toBe(true)
      const lines = readFileSync(decisionsFile, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>).filter(line => line.run === run)
      expect(lines).toEqual([expect.objectContaining({ decision_id: decision.decision_id, team: [], by: 'super_agent', story: null })])
      const kinds = jobLines(project, job.id).map(line => [line.kind, line.kind === 'loop_decision' ? line.ref : line.summary])
      const at = kinds.findIndex(([kind]) => kind === 'loop_decision')
      expect(kinds[at]).toEqual(['loop_decision', decision.decision_id])
      expect(kinds.slice(at + 1).find(([kind]) => kind === 'loop_command')?.[1]).toBe(`bmad-loop resume ${run}`)
    } finally {
      writeFileSync(policy, original)
      if (run !== undefined) execFileSync('bmad-loop', ['stop', run], { cwd: project, encoding: 'utf8' })
      await until(() => (run === undefined || status(run).paused_stage !== undefined ? true : undefined), 120_000, 'the stop').catch(() => {})
      await runner.finish().catch(() => {})
      for (const each of runner.running) for (const handle of each.tabs ?? []) await runner.close(handle).catch(() => {})
      await job.stop()
    }
  }, 900_000)

  it.skipIf(!SET_UP)('in the set-up testbed, the team meets in a helper with prompts on, and the decision holds its four views and a memlog line', async () => {
    const project = realpathSync(TESTBED)
    const policy = join(project, '.bmad-loop', 'policy.toml')
    const original = readFileSync(policy, 'utf8')
    const planted = original.replace(/(\[environment\]\n(?:[^\n[][^\n]*\n|\n)*?)probes\s*=\s*\[[^\]]*\]/, '$1probes = ["false"]')
    expect(planted, 'the testbed\'s policy has an [environment] probes line').not.toBe(original)
    const memlog = join(LoopRunner.epicFolder(project, EPICS[0]!), '.memlog.md')
    const memlogBefore = existsSync(memlog) ? readFileSync(memlog, 'utf8') : undefined
    const records = new FactoryRecordsModule(recordsModule())
    const job = new FactoryJob(new JobRecorder(records, [project]), project, () => {}, undefined, undefined, new LoopDecisionWriter(records))
    const runner = new LoopRunner({ job, table: LoopTable.beside(recordsModule()), orca, runner: new ExecFileRunner() })
    runners.push(runner)
    const status = (run: string) => JSON.parse(execFileSync('bmad-loop', ['status', run, '--json'], { cwd: project, encoding: 'utf8' })) as { paused_stage?: string | null }
    const finished = async () => {
      await until(() => (existsSync(runner.helperAtWork!.resultFile) ? true : undefined), 1_200_000, 'the helper\'s result file')
      // The watcher's look, by hand: it closes the helper's tab once its result is there.
      for (const end = Date.now() + 60_000; Date.now() < end; await sleep(1_000)) if (await runner.helperLook() !== undefined) return
      throw new Error('the helper\'s tab did not close within 60 seconds')

    }
    let run: string | undefined
    let operator: string | undefined
    writeFileSync(policy, planted)
    try {
      await runner.agree([EPICS[0]], 'main-live')
      run = (await runner.start(EPICS[0])).run
      expect(run, 'the run id showed in bmad-loop list').toBeDefined()
      await until(() => (status(run!).paused_stage === 'environment' ? true : undefined), 600_000, 'the environment pause')
      const evidence = await runner.readRun('status')
      const meeting = await runner.callTeam({ question: 'The run paused because the [environment] probe `false` failed. Should the probe be put back and the run resumed, or left for the owner?', evidence })
      operator = join(meeting.taskFile, '..')
      await finished()
      const decision = await runner.decide({
        blocker: 'paused at environment: the [environment] probe failed', background: evidence.slice(0, 2_000), meeting: meeting.number, option: 1,
        choice: 'put the probe back, then resume', reason: 'The probe was planted to fail; the story is not at fault.', against_team: 'The guideline puts a planted fault right first.',
      })
      expect(decision.team.map(member => member.role)).toEqual(['architect', 'product_owner', 'developer', 'product_manager'])
      for (const member of decision.team) expect(member.view).toMatch(/^Leans to option [0-9]+: \S/)
      await runner.carryOut(decision.decision_id, 'Nothing in the project changes: only append the memlog line.')
      await finished()
      expect(readFileSync(memlog, 'utf8')).toContain(decision.decision_id)
    } finally {
      writeFileSync(policy, original)
      if (memlogBefore === undefined) rmSync(memlog, { force: true }); else writeFileSync(memlog, memlogBefore)
      if (run !== undefined) execFileSync('bmad-loop', ['stop', run], { cwd: project, encoding: 'utf8' })
      await runner.finish().catch(() => {})
      if (runner.helperAtWork !== undefined) await runner.close(runner.helperAtWork.handle).catch(() => {})
      if (operator !== undefined) rmSync(operator, { recursive: true, force: true })
      await job.stop()
    }
  }, 2_700_000)
})

