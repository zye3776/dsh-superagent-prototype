/**
 * The loop runner with the real Orca, bmad-loop, ticket script and job recorder, and the factory's real built files, in the factory's throwaway loop
 * testbed (stories 8.1 and 8.4). Opt-in: it runs only with ZEES_LIVE_LOOP=1, ZEES_FACTORY_DIR set to the factory's folder and ZEES_LOOP_TESTBED set
 * to the testbed that the factory's `lib/loopTestbed.script.ts` made.
 * - Until the owner has set bmad-loop up in the testbed (`bmad-loop init`, then the factory's loop profile), the first case shows a start refused
 *   with the missing `.bmad-loop/` named and no tab opened; once it is set up, that case is skipped.
 * - The second case runs on a copy of the testbed in a temporary folder whose loop profile names bypassPermissions: refused, naming the file.
 * - The third case runs only once the testbed is set up: a batch of the two sample epics runs one after the other with real build sessions (it can
 *   take many minutes), the first run's tabs closed before the second run's tab opens. Every tab it opens is closed by its handle at the end.
 */
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { FactoryJob } from '../src/factory/job.ts'
import { LoopRunner, LoopTable, LoopTools, type LoopJob } from '../src/factory/loop.ts'
import { FactoryRecordsModule, JobRecorder } from '../src/factory/records.ts'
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
  .map(line => JSON.parse(line) as { job_id: string; kind: string; summary: string }).filter(line => line.job_id === jobId)

/** A job log kept in memory, for the copy of the testbed, which no recorder lists. */
class MemoryJob implements LoopJob {
  readonly lines: { kind: string; summary: string }[] = []
  constructor(private readonly home: string) {}
  async homeProject() { return this.home }
  async batchAgreed(_project: string, epics: readonly string[]) { this.lines.push({ kind: 'batch_agreed', summary: epics.join(', ') }) }
  async batchStopped(_project: string, summary: string) { this.lines.push({ kind: 'batch_stopped', summary }) }
  async loopCommand(_project: string, command: string) { this.lines.push({ kind: 'loop_command', summary: command }) }
  async sessionStarted(_project: string, handle: string) { this.lines.push({ kind: 'session_start', summary: handle }) }
}

describe.skipIf(!LIVE)(title, () => {
  const runners: LoopRunner[] = []
  afterAll(async () => {
    for (const runner of runners) for (const run of runner.running) for (const handle of [run.handle, run.attach]) if (handle !== undefined) await runner.close(handle).catch(() => {})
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
    const job = new FactoryJob(new JobRecorder(new FactoryRecordsModule(recordsModule()), [project]), project, () => {})
    const runner = new LoopRunner({ job, table: LoopTable.beside(recordsModule()), orca, runner: new ExecFileRunner() })
    runners.push(runner)
    await runner.agree(EPICS)
    const first = await runner.start(EPICS[0])
    expect(first.run, 'the run id showed in bmad-loop list').toBeDefined()
    expect(first.attach).toBeDefined()
    await expect(runner.start(EPICS[1])).rejects.toThrow('one run at a time')

    const finish = async () => {
      for (let tries = 0; tries < 120; tries++) {
        try { return await runner.finish() } catch (error) {
          if (!(error as Error).message.includes('has not finished')) throw error
          await sleep(15_000)
        }
      }
      throw new Error('the run did not finish within 30 minutes')
    }
    const done = await finish()
    expect(done.closed).toEqual([first.handle, first.attach])
    for (const handle of done.closed) expect(terminals(project).some(terminal => terminal.handle === handle)).toBe(false)
    expect(done.next?.epic).toBe(EPICS[1])
    const kinds = jobLines(project, job.id).map(line => `${line.kind} ${line.summary}`)
    const closeAttach = kinds.indexOf(`loop_command orca terminal close --terminal ${first.attach} --tab`)
    const secondRun = kinds.indexOf(`loop_command bmad-loop run --epic ${EPICS[1]}`)
    expect(closeAttach).toBeGreaterThan(-1)
    expect(secondRun).toBeGreaterThan(closeAttach)
    expect((await finish()).batchDone).toBe(true)
    await job.stop()
  }, 3_600_000)
})
