/**
 * The loop runner and its two main-session tools (story 8.1), with a fake Orca and a fake job log. The command table is a stand-in with the same
 * exports as the factory's built `lib/dist/loopCommands.js`; the last block loads the real built file when ZEES_FACTORY_DIR says where the factory is.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { LoopRefusal, LoopRunner, LoopTable, LoopTools, type LoopJob } from '../src/factory/loop.ts'
import type { OrcaRun, OrcaRunner } from '../src/factory/talk.ts'

const STAND_IN = `export class LoopCommands {
  static titleOf(command) { return 'bmad-loop ' + (command.values.epic ?? command.name) }
  static shellText(argv) { return argv.join(' ') }
  fill(name, values = {}) {
    const rows = { run: ['bmad-loop', 'run', '--epic', '<epic>'], close: ['orca', 'terminal', 'close', '--terminal', '<handle>', '--tab'] }
    const places = { epic: /^[a-z0-9][a-z0-9-]{0,69}$/, handle: /^term_[A-Za-z0-9-]{1,100}$/ }
    const row = rows[name]
    if (row === undefined) { const e = new Error('"' + name + '" is not a command in the loop runner\\'s table'); e.name = 'LoopCommandRefusal'; throw e }
    const argv = row.map(arg => {
      const place = /^<([a-z]+)>$/.exec(arg)?.[1]
      if (place === undefined) return arg
      const value = values[place]
      if (typeof value !== 'string' || !places[place].test(value)) { const e = new Error('The value for ' + place + ' is not a plain ' + place + ' name'); e.name = 'LoopCommandRefusal'; throw e }
      return value
    })
    return { name, argv, tab: name === 'run', values: { ...values } }
  }
  tabOpen(root, title, argv) { return ['orca', 'terminal', 'create', '--worktree', 'path:' + root, '--title', title, '--command', argv.join(' '), '--json'] }
}
`
const folder = mkdtempSync(join(tmpdir(), 'factory-loop-'))
writeFileSync(join(folder, 'loopCommands.js'), STAND_IN)
const standIn = LoopTable.beside(join(folder, 'jobLog.js'))
afterAll(() => { rmSync(folder, { recursive: true, force: true }) })

const PROJECT = '/work/testbed'
const HANDLE = 'term_0a1b-2c3d'

class FakeJob implements LoopJob {
  readonly lines: { kind: string; project: string; summary: string; ms?: number }[] = []
  home: string | undefined = PROJECT
  async homeProject() { return this.home }
  async batchAgreed(project: string, epics: readonly string[]) { this.lines.push({ kind: 'batch_agreed', project, summary: epics.join(', ') }) }
  async loopCommand(project: string, command: string, ms?: number) { this.lines.push({ kind: 'loop_command', project, summary: command, ms }) }
  async sessionStarted(project: string, handle: string) { this.lines.push({ kind: 'session_start', project, summary: handle }) }
}
class FakeOrca implements OrcaRunner {
  readonly calls: { program: string; args: readonly string[] }[] = []
  answer: OrcaRun = { ok: true, stdout: JSON.stringify({ ok: true, result: { terminal: { handle: HANDLE } } }) }
  async run(program: string, args: readonly string[]) { this.calls.push({ program, args }); return this.answer }
}

let job: FakeJob
let orca: FakeOrca
let runner: LoopRunner
let clock = 0
beforeEach(() => {
  job = new FakeJob()
  orca = new FakeOrca()
  clock = 1000
  runner = new LoopRunner({ job, table: standIn, orca: '/bin/orca', runner: orca, now: () => (clock += 5) })
})

describe('the loop runner', () => {
  it('records the agreed batch in its order', async () => {
    expect(await runner.agree(['epic-loop-sample', 'epic-b'])).toEqual(['epic-loop-sample', 'epic-b'])
    expect(job.lines).toEqual([{ kind: 'batch_agreed', project: PROJECT, summary: 'epic-loop-sample, epic-b' }])
    expect(orca.calls).toEqual([])
  })

  it('starts an epic on the batch in a new Orca tab of the job\'s project, and records the command and the tab', async () => {
    await runner.agree(['epic-loop-sample'])
    const run = await runner.start('epic-loop-sample')
    expect(orca.calls).toEqual([{ program: '/bin/orca', args: ['terminal', 'create', '--worktree', `path:${PROJECT}`, '--title', 'bmad-loop epic-loop-sample',
      '--command', 'bmad-loop run --epic epic-loop-sample', '--json'] }])
    expect(run).toEqual({ epic: 'epic-loop-sample', command: 'bmad-loop run --epic epic-loop-sample', handle: HANDLE, project: PROJECT })
    expect(job.lines.slice(1)).toEqual([
      { kind: 'loop_command', project: PROJECT, summary: 'bmad-loop run --epic epic-loop-sample', ms: 5 },
      { kind: 'session_start', project: PROJECT, summary: HANDLE },
    ])
  })

  it.each([
    ['an Orca failure', { ok: false, error: 'no such worktree\nmore' } as OrcaRun, 'no such worktree'],
    ['an answer without a handle', { ok: true, stdout: '{"ok":true}' } as OrcaRun, 'Orca gave no terminal handle'],
  ])('on %s it records the command with the failure, opens no session line and refuses', async (_name, answer, said) => {
    await runner.agree(['epic-loop-sample'])
    orca.answer = answer
    await expect(runner.start('epic-loop-sample')).rejects.toThrow(said)
    expect(job.lines.map(line => line.kind)).toEqual(['batch_agreed', 'loop_command'])
    expect(job.lines[1]!.summary).toBe(`bmad-loop run --epic epic-loop-sample (not started: ${said})`)
    expect(runner.running).toEqual([])
  })

  it.each([
    ['before any batch', undefined, 'epic-loop-sample', 'No batch is agreed'],
    ['for an epic off the batch', ['epic-loop-sample'], 'other-epic', 'not on the agreed batch'],
    ['for a value that is not text', ['epic-loop-sample'], 7, 'not on the agreed batch'],
    ['for an epic of an older batch', ['epic-old'], 'epic-old', 'not on the agreed batch'],
  ])('refuses a start %s, and runs and records nothing', async (name, batch, epic, said) => {
    if (batch !== undefined) await runner.agree(batch)
    if (name === 'for an epic of an older batch') await runner.agree(['epic-new'])
    const before = job.lines.length
    await expect(runner.start(epic)).rejects.toThrow(said)
    expect(orca.calls).toEqual([])
    expect(job.lines).toHaveLength(before)
  })

  it.each([
    [['a;rm -rf ~'], 'not a plain epic name'],
    [['../epic-a'], 'not a plain epic name'],
    [['--dry-run'], 'not a plain epic name'],
    [[''], 'not a plain epic name'],
    [[], 'list of 1 to 20'],
    ['epic-a', 'list of 1 to 20'],
    [['epic-a', 'epic-a'], 'named twice'],
  ])('refuses the batch %j before anything is recorded', async (epics, said) => {
    await expect(runner.agree(epics)).rejects.toThrow(said)
    expect(job.lines).toEqual([])
    expect(runner.agreed).toBeUndefined()
  })

  it('refuses to start an epic again while its run is open, starts the next epic of the batch, and starts it again once that tab is closed', async () => {
    await runner.agree(['epic-loop-sample', 'epic-b'])
    await runner.start('epic-loop-sample')
    const opened = orca.calls.length
    await expect(runner.start('epic-loop-sample')).rejects.toThrow(`already started a run of epic-loop-sample (Orca tab ${HANDLE})`)
    expect(orca.calls).toHaveLength(opened)
    orca.answer = { ok: true, stdout: JSON.stringify({ result: { terminal: { handle: 'term_second-1' } } }) }
    expect(await runner.start('epic-b')).toMatchObject({ epic: 'epic-b', handle: 'term_second-1' })
    orca.answer = { ok: true, stdout: '{}' }
    await runner.close(HANDLE)
    expect(orca.calls.at(-1)).toEqual({ program: '/bin/orca', args: ['terminal', 'close', '--terminal', HANDLE, '--tab'] })
    expect(job.lines.at(-1)).toMatchObject({ kind: 'loop_command', summary: `orca terminal close --terminal ${HANDLE} --tab` })
    expect(runner.running.map(run => run.epic)).toEqual(['epic-b'])
    orca.answer = { ok: true, stdout: JSON.stringify({ result: { terminal: { handle: 'term_third-1' } } }) }
    expect(await runner.start('epic-loop-sample')).toMatchObject({ handle: 'term_third-1' })
  })

  it('closes only a tab it opened', async () => {
    await expect(runner.close('term_not-mine')).rejects.toThrow('not opened by this job')
    await expect(runner.close('--all')).rejects.toThrow(LoopRefusal)
    expect(orca.calls).toEqual([])
  })

  it('refuses everything without a home project, without Orca, or without the command table', async () => {
    job.home = undefined
    await expect(runner.agree(['epic-a'])).rejects.toThrow('This job has no project')
    job.home = PROJECT
    const noOrca = new LoopRunner({ job, table: standIn, orca: undefined, runner: orca })
    await noOrca.agree(['epic-a'])
    await expect(noOrca.start('epic-a')).rejects.toThrow('Orca\'s command-line tool was not found')
    expect(orca.calls).toEqual([])
    const noTable = new LoopRunner({ job, table: LoopTable.beside(undefined), orca: '/bin/orca', runner: orca })
    await expect(noTable.agree(['epic-a'])).rejects.toThrow('not configured')
    const badTable = new LoopRunner({ job, table: new LoopTable(join(folder, 'missing.js')), orca: '/bin/orca', runner: orca })
    await expect(badTable.agree(['epic-a'])).rejects.toThrow('could not be loaded')
  })

  it('reads the handle only from Orca\'s terminal answer', () => {
    expect(LoopRunner.handleOf(JSON.stringify({ result: { terminal: { handle: HANDLE } } }))).toBe(HANDLE)
    for (const answer of ['', 'not json', '{"result":{"terminal":{"handle":"x; rm"}}}', '{"result":{}}']) expect(LoopRunner.handleOf(answer)).toBeUndefined()
  })
})

describe('the loop tools', () => {
  type Registered = { name: string; execute: (args: unknown) => Promise<{ text: string }> }
  const agent = (sessionId: string) => {
    const tools: Registered[] = []
    return { tools, agent: { id: sessionId, session: { id: sessionId }, ctx: { tools: { register: (tool: unknown) => { tools.push(tool as Registered) } } } } }
  }
  const tools = () => new LoopTools(runner, id => id === 'main', id => id.startsWith('factory-judge-'))

  it('gives every agent but a judge the two tools, and they work only in the main session', async () => {
    const main = agent('main')
    const other = agent('other')
    const judge = agent('factory-judge-1')
    const loop = tools()
    for (const each of [main, other, judge]) loop.attach(each.agent)
    expect(main.tools.map(tool => tool.name)).toEqual(['agree_batch', 'start_loop'])
    expect(judge.tools).toEqual([])
    expect((await other.tools[0]!.execute({ epics: ['epic-loop-sample'] })).text).toBe(LoopTools.NOT_MAIN)
    expect((await other.tools[1]!.execute({ epic: 'epic-loop-sample' })).text).toBe(LoopTools.NOT_MAIN)
    expect(job.lines).toEqual([])
    expect((await main.tools[0]!.execute({ epics: ['epic-loop-sample'] })).text).toBe('Batch agreed, in this order: epic-loop-sample.')
    expect((await main.tools[1]!.execute({ epic: 'epic-loop-sample' })).text).toBe(`Started \`bmad-loop run --epic epic-loop-sample\` in Orca tab ${HANDLE} of ${PROJECT}.`)
    expect(job.lines.map(line => line.kind)).toEqual(['batch_agreed', 'loop_command', 'session_start'])
  })

  it('answers a refusal in words, never by throwing', async () => {
    const loop = tools()
    expect(await loop.start('main', { epic: 'other-epic' })).toBe('Refused: No batch is agreed in this job yet, so no run starts')
    expect(await loop.agree('main', null)).toMatch(/^Refused: A batch is a list/)
    expect(await loop.start('main', 'epic')).toMatch(/^Refused: /)
    expect(orca.calls).toEqual([])
  })

  it('registers through agent/created', () => {
    let listener: ((event: { agent: unknown }) => unknown) | undefined
    tools().install({ on: (_name: string, fn: (event: { agent: unknown }) => unknown) => { listener = fn; return () => {} } } as never)
    const main = agent('main')
    listener!({ agent: main.agent })
    expect(main.tools).toHaveLength(2)
  })
})

const FACTORY = process.env.ZEES_FACTORY_DIR?.trim() ?? ''
describe.skipIf(FACTORY === '')(FACTORY === '' ? 'the factory\'s real command table (SKIPPED: set ZEES_FACTORY_DIR to the factory\'s folder)' : 'the factory\'s real command table', () => {
  it('fills the run row, refuses a command it does not hold, and a value that is not a plain name', async () => {
    const real = LoopTable.beside(join(FACTORY, 'lib', 'dist', 'jobLog.js'))
    const { LoopCommands } = await real.module()
    const table = new LoopCommands()
    expect(table.fill('run', { epic: 'epic-loop-sample' }).argv).toEqual(['bmad-loop', 'run', '--epic', 'epic-loop-sample'])
    for (const name of ['delete', 'init', 'plugins', 'archive']) expect(() => table.fill(name, {})).toThrow('is not a command')
    const realRunner = new LoopRunner({ job, table: real, orca: '/bin/orca', runner: orca })
    await expect(realRunner.agree(['epic a'])).rejects.toThrow('not a plain epic name')
    await realRunner.agree(['epic-loop-sample'])
    await realRunner.start('epic-loop-sample')
    expect(orca.calls[0]!.args).toEqual(['terminal', 'create', '--worktree', `path:${PROJECT}`, '--title', 'bmad-loop epic-loop-sample',
      '--command', 'bmad-loop run --epic epic-loop-sample', '--json'])
  })
})
