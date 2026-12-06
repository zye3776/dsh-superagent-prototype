/**
 * A loop decision written to `.factory/loop-decisions.jsonl` (story 8.7): `LoopDecisionWriter` checks and masks it through the factory's job log module
 * first, and `FactoryJob.loopDecided` writes it before the `loop_decision` job log line that points at it. Each case runs on the stand-in module, and
 * again on the factory's real built `lib/dist/jobLog.js` when ZEES_FACTORY_DIR says where the factory is.
 */
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FactoryJob } from '../src/factory/job.ts'
import { FactoryRecordFile, FactoryRecordsModule, JobRecorder, LOOP_WAIT_PREFIX, LoopDecisionWriter, RecordsRefusal, isOwnerWait, type JobLogLine, type LoopDecision } from '../src/factory/records.ts'
import { FAKE_RECORDS, PLANTED, recordsModule } from './fixtures/factory-records.ts'

const FACTORY = process.env.ZEES_FACTORY_DIR?.trim() ?? ''
const MODULES: [string, (root: string) => string][] = [['the stand-in module', root => recordsModule(root)]]
if (FACTORY !== '') MODULES.push(['the factory\'s real built module', () => join(FACTORY, 'lib', 'dist', 'jobLog.js')])

describe.each(MODULES)('loop decisions with %s', (_name, moduleOf) => {
  let root = '', project = ''
  const decision = (fields: Partial<LoopDecision> = {}): LoopDecision => ({
    ts: '2026-12-04T08:00:00.000Z', project, decision_id: 'loop-1', run: '20261204-000000-abcd', epic: 'epic-one', story: '1.2',
    blocker: 'paused at environment: probe `false` failed', background: 'The environment probe failed before the dev session; ATTENTION says the same.',
    options: ['fix the probe and resume', 'leave it for the owner'], team: [], choice: 'fix the probe and resume',
    reason: 'One right answer: the probe is planted to fail and the story is not at fault.', by: 'super_agent', contradicts: [], critical: false, ...fields,
  })
  const decisions = (): Record<string, unknown>[] => {
    const path = join(project, FactoryRecordFile.FOLDER, FactoryRecordFile.LOOP_DECISIONS)
    return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(line => line !== '').map(line => JSON.parse(line) as Record<string, unknown>) : []
  }
  const actions = (): JobLogLine[] => {
    const path = join(project, FactoryRecordFile.FOLDER, FactoryRecordFile.ACTIONS)
    return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(line => line !== '').map(line => JSON.parse(line) as JobLogLine) : []
  }
  const job = (records: FactoryRecordsModule, writer?: LoopDecisionWriter, warnings: string[] = []) => {
    let ticks = 0, steps = 0
    const recorder = new JobRecorder(records, [project], () => new Date(Date.UTC(2026, 11, 4, 8, 0, ticks++)), () => `step-${++steps}`)
    return new FactoryJob(recorder, project, message => { warnings.push(message) }, () => 'job-1', undefined, writer)
  }

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'factory-loop-decisions-')))
    project = join(root, 'project')
    mkdirSync(join(project, FactoryRecordFile.FOLDER), { recursive: true })
  })
  afterEach(() => { rmSync(root, { recursive: true, force: true }) })

  it('writes the decision checked, masked and in the agreed field order, one line per call', async () => {
    const writer = new LoopDecisionWriter(new FactoryRecordsModule(moduleOf(root)))
    await writer.write(decision({ background: `The token ${PLANTED} was in the probe's output.` }))
    await writer.write(decision({ decision_id: 'loop-2', story: null }))
    const lines = decisions()
    expect(lines).toHaveLength(2)
    expect(Object.keys(lines[0]!)).toEqual(['ts', 'project', 'decision_id', 'run', 'epic', 'story', 'blocker', 'background', 'options', 'team', 'choice', 'reason', 'by', 'contradicts', 'critical'])
    expect(lines[0]).toMatchObject({ decision_id: 'loop-1', team: [], by: 'super_agent', contradicts: [], critical: false, story: '1.2' })
    if (moduleOf(root) !== join(FACTORY, 'lib', 'dist', 'jobLog.js')) expect(lines[0]!.background).not.toContain(PLANTED)
    expect(lines[1]).toMatchObject({ decision_id: 'loop-2', story: null })
  })

  it('writes a judgement call with the four members\' views and the lines it contradicts, as the review page reads them (story 8.8)', async () => {
    const writer = new LoopDecisionWriter(new FactoryRecordsModule(moduleOf(root)))
    const team: LoopDecision['team'] = [
      { role: 'architect', view: 'Leans to option 1: the PRD rules every page.' }, { role: 'product_owner', view: 'Leans to option 1: the spec forgot it.' },
      { role: 'developer', view: 'Leans to option 2: the spec is what is built.' }, { role: 'product_manager', view: 'Leans to option 1: users expect a heading.' },
    ]
    await writer.write(decision({ team, contradicts: ['PRD FR-2: every page has a heading'], options: ['add the heading', 'leave it out'], choice: 'leave it out' }))
    expect(decisions()[0]).toMatchObject({ team, contradicts: ['PRD FR-2: every page has a heading'], choice: 'leave it out', by: 'super_agent' })
  })

  it('writes a wait for the owner and the owner\'s answer as two lines by the owner, the wait marked by its prefix (story 8.9)', async () => {
    const writer = new LoopDecisionWriter(new FactoryRecordsModule(moduleOf(root)))
    const wait = decision({ story: '1.3', by: 'owner', critical: true, options: ['The owner answers'], choice: `${LOOP_WAIT_PREFIX}Will you build 1.3 yourself?`, reason: 'The super agent judged the question critical, so the owner answers it.' })
    await writer.write(wait)
    await writer.write({ ...wait, decision_id: 'loop-2', choice: 'Yes, myself.', reason: 'The owner answered wait loop-1 in the session. The question: Will you build 1.3 yourself?' })
    const [written, answered] = decisions() as unknown as LoopDecision[]
    expect(written).toMatchObject({ by: 'owner', critical: true, choice: `${LOOP_WAIT_PREFIX}Will you build 1.3 yourself?` })
    expect(answered).toMatchObject({ decision_id: 'loop-2', by: 'owner', choice: 'Yes, myself.' })
    expect([isOwnerWait(written!), isOwnerWait(answered!)]).toEqual([true, false])
  })

  it('refuses a line not in the agreed shape, naming the field, and writes nothing', async () => {

    const writer = new LoopDecisionWriter(new FactoryRecordsModule(moduleOf(root)))
    await expect(writer.write(decision({ options: [] }))).rejects.toThrow(/not in the agreed shape: options/)
    expect(decisions()).toEqual([])
  })

  it('refuses when the records module cannot check a loop decision, and writes nothing', async () => {
    const old = FAKE_RECORDS.replace(/  maskLoopDecision: line => \{[\s\S]*?\n  \},\n/, '')
    expect(old).not.toContain('maskLoopDecision')
    const writer = new LoopDecisionWriter(new FactoryRecordsModule(recordsModule(root, old)))
    await expect(writer.write(decision())).rejects.toThrow('cannot check a loop decision')
    expect(decisions()).toEqual([])
  })

  it('refuses a symlink where the file goes, as for the other records', async () => {
    symlinkSync(join(root, 'elsewhere.jsonl'), join(project, FactoryRecordFile.FOLDER, FactoryRecordFile.LOOP_DECISIONS))
    const writer = new LoopDecisionWriter(new FactoryRecordsModule(moduleOf(root)))
    await expect(writer.write(decision())).rejects.toThrow('symlink')
    expect(existsSync(join(root, 'elsewhere.jsonl'))).toBe(false)
    expect(lstatSync(join(project, FactoryRecordFile.FOLDER, FactoryRecordFile.LOOP_DECISIONS)).isSymbolicLink()).toBe(true)
  })

  it('the job writes the decision first, then one loop_decision line whose ref is its id', async () => {
    const records = new FactoryRecordsModule(moduleOf(root))
    const running = job(records, new LoopDecisionWriter(records))
    await running.loopDecided(decision())
    expect(decisions().map(line => line.decision_id)).toEqual(['loop-1'])
    const lines = actions()
    expect(lines.map(line => line.kind)).toEqual(['job_start', 'loop_decision'])
    expect(lines[1]).toMatchObject({ ref: 'loop-1', project, job_id: 'job-1', summary: 'paused at environment: probe `false` failed: fix the probe and resume' })
  })

  it('the job gives back the line as it was written, masked, so the runner never keeps the unmasked one (review follow-up 5)', async () => {
    const records = new FactoryRecordsModule(moduleOf(root))
    const running = job(records, new LoopDecisionWriter(records))
    const written = await running.loopDecided(decision({ background: `The token ${PLANTED} was in the probe's output.` }))
    expect(written).toEqual(decisions()[0])
    expect(written).toMatchObject({ decision_id: 'loop-1', choice: 'fix the probe and resume', by: 'super_agent' })
    if (moduleOf(root) !== join(FACTORY, 'lib', 'dist', 'jobLog.js')) expect(written.background).not.toContain(PLANTED)
  })

  it('the job rejects, and writes no loop_decision line, when the decision line is refused or there is no writer', async () => {
    const records = new FactoryRecordsModule(moduleOf(root))
    const running = job(records, new LoopDecisionWriter(records))
    await expect(running.loopDecided(decision({ options: [] }))).rejects.toBeInstanceOf(RecordsRefusal)
    await expect(job(records).loopDecided(decision())).rejects.toThrow('no writer for loop decisions')
    expect(actions().filter(line => line.kind === 'loop_decision')).toEqual([])
    expect(decisions()).toEqual([])
  })

  it('the job writes no decision after it stopped', async () => {
    const records = new FactoryRecordsModule(moduleOf(root))
    const running = job(records, new LoopDecisionWriter(records))
    await running.stop()
    await expect(running.loopDecided(decision())).rejects.toThrow('stopped')
    expect(decisions()).toEqual([])
  })
})
