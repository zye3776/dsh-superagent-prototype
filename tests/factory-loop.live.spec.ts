/**
 * The loop runner with the real Orca, the real job recorder and the factory's real built files, in the factory's throwaway loop testbed (story 8.1).
 * Opt-in: it opens a real Orca tab that starts a real `bmad-loop run`, so it runs only with ZEES_LIVE_LOOP=1, ZEES_FACTORY_DIR set to the factory's
 * folder and ZEES_LOOP_TESTBED set to the testbed that the factory's `lib/loopTestbed.script.ts` made. The test closes the tab it opened.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { FactoryJob } from '../src/factory/job.ts'
import { LoopRunner, LoopTable, LoopTools } from '../src/factory/loop.ts'
import { FactoryRecordsModule, JobRecorder } from '../src/factory/records.ts'
import { ExecFileRunner, OrcaLauncher } from '../src/factory/talk.ts'

const FACTORY = process.env.ZEES_FACTORY_DIR?.trim() ?? ''
const TESTBED = process.env.ZEES_LOOP_TESTBED?.trim() ?? ''
const LIVE = process.env.ZEES_LIVE_LOOP === '1' && FACTORY !== '' && TESTBED !== ''
const title = LIVE ? 'live loop runner' : 'live loop runner (SKIPPED: set ZEES_LIVE_LOOP=1, ZEES_FACTORY_DIR and ZEES_LOOP_TESTBED to run it)'
const EPIC = 'epic-loop-sample'

interface Terminal { handle: string; worktreePath?: string; preview?: string }
const orca = OrcaLauncher.find(undefined)
/** Orca's live terminals of the testbed. */
const terminals = (project: string): Terminal[] => {
  const answer = execFileSync(orca!, ['terminal', 'list', '--worktree', `path:${project}`, '--json'], { encoding: 'utf8' })
  return (JSON.parse(answer) as { result: { terminals: Terminal[] } }).result.terminals
}
const sleep = (ms: number) => new Promise(resolve => { setTimeout(resolve, ms) })

describe.skipIf(!LIVE)(title, () => {
  const opened: string[] = []
  let runner: LoopRunner | undefined
  afterAll(async () => { for (const handle of opened) await runner?.close(handle).catch(() => {}) })

  it('after the batch is agreed, a tab of the testbed runs bmad-loop for the epic, the job log has the three lines, and an epic off the batch starts nothing', async () => {
    const project = realpathSync(TESTBED)
    expect(existsSync(join(project, '.factory')), 'make the testbed with the factory\'s lib/loopTestbed.script.ts first').toBe(true)
    expect(orca, 'Orca\'s command-line tool').toBeDefined()
    const recordsModule = join(FACTORY, 'lib', 'dist', 'jobLog.js')
    const warnings: string[] = []
    const job = new FactoryJob(new JobRecorder(new FactoryRecordsModule(recordsModule), [project]), project, warning => { warnings.push(warning) })
    runner = new LoopRunner({ job, table: LoopTable.beside(recordsModule), orca, runner: new ExecFileRunner() })
    const tools = new LoopTools(runner, id => id === 'main', () => false)
    const before = new Set(terminals(project).map(terminal => terminal.handle))

    // The owner said yes in the main session, and the super agent called its two tools.
    expect(await tools.agree('main', { epics: [EPIC] })).toBe(`Batch agreed, in this order: ${EPIC}.`)
    const started = await tools.start('main', { epic: EPIC })
    expect(started).toMatch(new RegExp(`^Started \`bmad-loop run --epic ${EPIC}\` in Orca tab (term_[A-Za-z0-9-]+) of `))
    const handle = runner.running[0]!.handle
    opened.push(handle)

    // Orca lists the new tab in the testbed, and the command was typed into it.
    let tab: Terminal | undefined
    for (let tries = 0; tries < 40; tries++) {
      tab = terminals(project).find(terminal => terminal.handle === handle)
      if (tab?.preview?.includes(`bmad-loop run --epic ${EPIC}`)) break
      await sleep(250)
    }
    expect(before.has(handle)).toBe(false)
    expect(tab?.preview).toContain(`bmad-loop run --epic ${EPIC}`)

    // The job log of the testbed holds the job's lines, in order.
    await job.homeProject()
    const lines = readFileSync(join(project, '.factory', 'actions.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as { job_id: string; kind: string; summary: string })
    const mine = lines.filter(line => line.job_id === job.id)
    expect(mine.map(line => line.kind)).toEqual(['job_start', 'batch_agreed', 'loop_command', 'session_start'])
    expect(mine.slice(1).map(line => line.summary)).toEqual([EPIC, `bmad-loop run --epic ${EPIC}`, handle])
    expect(warnings).toEqual([])

    // An epic that is not on the agreed batch starts nothing and writes nothing.
    const count = terminals(project).length
    expect(await tools.start('main', { epic: 'epic-not-agreed' })).toMatch(/^Refused: That epic is not on the agreed batch/)
    expect(terminals(project).length).toBe(count)
    expect(readFileSync(join(project, '.factory', 'actions.jsonl'), 'utf8').trim().split('\n')).toHaveLength(lines.length)

    // The runner closes the tab it opened, and records that command too.
    await runner.close(handle)
    opened.splice(0)
    // Orca may list a closed tab for a moment after the close returns.
    let still = true
    for (let tries = 0; tries < 40 && still; tries++) {
      still = terminals(project).some(terminal => terminal.handle === handle)
      if (still) await sleep(250)
    }
    expect(still).toBe(false)
    await job.stop()
  }, 60_000)
})
