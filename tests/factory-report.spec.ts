/**
 * The report's text (story 8.12), built from sources given whole: the follow-up each contradicted line calls for, the stories read from bmad-loop's merge
 * subjects and its in-place story commits, what counts as this batch's, the open run's states, and the sections that say "none". The runner's reads are tested in factory-loop.spec.ts.
 */
import { describe, expect, it } from 'vitest'
import { LoopReport, type ReportSources } from '../src/factory/report.ts'
import { LOOP_WAIT_PREFIX, type LoopDecision } from '../src/factory/records.ts'

const AGREED = '2026-12-04T01:00:00.000Z'
const sources = (extra: Partial<ReportSources> = {}): ReportSources => ({ batch: ['epic-one'], agreedAt: AGREED, stopped: false, epics: [], tabs: [], unread: [], ...extra })
const line = (id: string, extra: Partial<LoopDecision> = {}): LoopDecision => ({
  ts: '2026-12-04T02:00:00.000Z', project: '/p', decision_id: id, run: 'r1', epic: 'epic-one', story: null, blocker: 'b', background: 'g', options: [],
  team: [], choice: 'Resume', reason: 'It is fixed.', by: 'super_agent', contradicts: [], critical: false, ...extra,
})
const section = (text: string, name: string) => {
  const lines = text.split('\n')
  const from = lines.indexOf(name)
  const to = lines.indexOf('', from)
  return lines.slice(from + 1, to < 0 ? undefined : to)
}

describe('the report', () => {
  it('names the BMad skill each contradicted line calls for', () => {
    expect(LoopReport.followUp('PRD FR-3: the cache is on disk')).toBe('update the PRD through bmad-prd')
    expect(LoopReport.followUp('architecture AD-12: one run at a time')).toBe('update the architecture through bmad-architecture')
    expect(LoopReport.followUp('AD-7 says the gate decides')).toBe('update the architecture through bmad-architecture')
    expect(LoopReport.followUp('decision loop-17: keep the cache')).toBe('replan the tickets through bmad-agent-po (Sofia)')
  })

  it('reads a story from bmad-loop\'s merge subject, and nothing from any other merge', () => {
    expect(LoopReport.mergeOf('abc\t2026-12-04T02:00:00+08:00\tMerge bmad-loop/20261204-024037-a41e/epic-super-agent-runs-loops/8.9 into zty3776/epic-8 (bmad-loop)'))
      .toEqual({ sha: 'abc', at: '2026-12-04T02:00:00+08:00', run: '20261204-024037-a41e', epic: 'epic-super-agent-runs-loops', story: '8.9' })
    for (const text of ['abc\t2026-12-04T02:00:00Z\tMerge branch \'main\' into x', 'abc\t2026-12-04T02:00:00Z', '', 'abc\t2026\tMerge bmad-loop/r/e into x'])
      expect(LoopReport.mergeOf(text)).toBeUndefined()
  })

  it.each([
    ['story 3.1: implemented and reviewed via bmad-loop', '3.1'],
    ['story 3.2: implemented via bmad-loop', '3.2'],
    ['story 3.4: implemented and reviewed via bmad-loop (awaiting operator)', '3.4'],
    ['story 3.5: implemented via bmad-loop (awaiting operator)', '3.5'],
  ])('reads a story from bmad-loop\'s in-place commit subject: %s', (subject, story) => {
    expect(LoopReport.mergeOf(`abc\t2026-12-04T02:00:00+08:00\t${subject}`)).toEqual({ sha: 'abc', at: '2026-12-04T02:00:00+08:00', story, inPlace: true })
  })

  it('reads nothing from a commit bmad-loop did not write', () => {
    for (const subject of ['Fix the cache', 'story 3.1: tidy the tests', 'story 3.1: implemented and reviewed via bmad-loop, then amended', 'Revert "story 3.1: implemented via bmad-loop"', 'story : implemented via bmad-loop'])
      expect(LoopReport.mergeOf(`abc\t2026-12-04T02:00:00Z\t${subject}`)).toBeUndefined()
  })

  it('counts an in-place story commit like a merge, for the one batch epic whose tickets have that story', () => {
    const ticket = (ref: string, title: string) => ({ ref, title, status: '', state: 'planned', hitl: false })
    const report = LoopReport.build(sources({
      batch: ['epic-one', 'epic-two'],
      epics: [
        { epic: 'epic-one', tickets: [ticket('1.1', 'First'), ticket('1.2', 'Second'), ticket('9.9', 'Shared'), ticket('1.0', 'Before')] },
        { epic: 'epic-two', tickets: [ticket('2.1', 'Other'), ticket('9.9', 'Shared too')] },
        // An epic outside the batch does not make a story its own.
        { epic: 'epic-three', tickets: [ticket('3.1', 'Outside')] },
      ],
      merges: [
        { sha: 'f'.repeat(40), at: '2026-12-04T06:00:00+00:00', story: '3.1', inPlace: true },
        { sha: 'e'.repeat(40), at: '2026-12-04T05:30:00+00:00', story: '7.7', inPlace: true },
        { sha: 'd'.repeat(40), at: '2026-12-04T05:00:00+00:00', story: '9.9', inPlace: true },
        { sha: 'c'.repeat(40), at: '2026-12-04T04:00:00+00:00', story: '1.1', inPlace: true },
        { sha: 'b'.repeat(40), at: '2026-12-04T03:00:00+00:00', run: 'r1', epic: 'epic-two', story: '2.1' },
        { sha: 'a'.repeat(40), at: '2026-12-04T02:00:00+00:00', story: '1.1', inPlace: true },
        { sha: '9'.repeat(40), at: '2026-12-03T02:00:00+00:00', story: '1.0', inPlace: true },
      ],
    }))
    // 1.1 counts once, in its first commit's place with its newer commit; 9.9 is in two batch epics, 7.7 in none, 3.1 only in an epic outside the batch, and 1.0 came before the batch.
    expect(section(report.text, 'Built and merged:')).toEqual([
      '- 1.1 of epic-one: First (commit ccccccc, 2026-12-04 04:00)',
      '- 2.1 of epic-two: Other (merge bbbbbbb, 2026-12-04 03:00)',
    ])
    expect(report.figures.merged).toBe(2)
    // A story committed in place is no longer left; the ones that did not count still are.
    expect(section(report.text, 'Left:')).toEqual(['- 1.2 of epic-one: Second', '- 9.9 of epic-one: Shared', '- 1.0 of epic-one: Before', '- 9.9 of epic-two: Shared too', '- 3.1 of epic-three: Outside'])
  })

  it('counts only this batch\'s merges and decisions: its epics, since it was agreed, a story merged twice once', () => {
    const report = LoopReport.build(sources({
      merges: [
        { sha: 'c'.repeat(40), at: '2026-12-04T05:00:00+00:00', run: 'r2', epic: 'epic-one', story: '1.1' },
        { sha: 'b'.repeat(40), at: '2026-12-04T03:00:00+00:00', run: 'r1', epic: 'epic-two', story: '2.1' },
        { sha: 'a'.repeat(40), at: '2026-12-04T02:00:00+00:00', run: 'r1', epic: 'epic-one', story: '1.1' },
        { sha: 'd'.repeat(40), at: '2026-12-03T02:00:00+00:00', run: 'r0', epic: 'epic-one', story: '1.0' },
      ],
      decisions: [line('old', { ts: '2026-12-03T00:00:00.000Z' }), line('other', { epic: 'epic-two' }), line('mine')],
    }))
    expect(report.figures).toEqual({ merged: 1, running: 0, left: 0, decisions: 1, needsOwner: 0 })
    expect(section(report.text, 'Built and merged:')).toEqual(['- 1.1 of epic-one (merge ccccccc, 2026-12-04 05:00)'])
    expect(section(report.text, 'Decisions:')).toEqual(['- 2026-12-04 02:00 · super agent · whole run · Resume — It is fixed. (mine)'])
  })

  it('says none for an empty section, and no run open', () => {
    const text = LoopReport.build(sources()).text
    // The report starts with the figures line; the line that names the batch comes under it.
    expect(text.split('\n').slice(0, 2)).toEqual(['Built and merged: 0 · Running: 0 · Left: 0 · Decisions: 0 · Needs you: 0', 'Report on the batch epic-one, agreed 2026-12-04 01:00 UTC; every time is UTC.'])
    for (const name of ['Needs you:', 'Built and merged:', 'Left:', 'Decisions:']) expect(section(text, name)).toEqual(['- none'])
    expect(section(text, 'Running:')).toEqual(['- No run is open.'])
  })

  it.each([
    [{ crashed: true, crash_error: 'disk full' }, 'crashed: disk full'],
    [{ finished: true }, 'finished'],
    [{ stopped: true }, 'stopped'],
    [{ status: 'in-progress', paused_stage: null }, 'in-progress'],
    [{ paused_stage: 'environment', paused_story_key: null, paused_reason: 'probe failed\nsecond line' }, 'paused at environment: probe failed'],
  ])('says the open run\'s state: %j', (status, said) => {
    expect(section(LoopReport.build(sources({ live: { run: 'r1', epic: 'epic-one', status } })).text, 'Running:')[0]).toBe(`- Run r1 of epic-one: ${said}.`)
  })

  it('says when the run\'s id or status is not known, and names the helper at work and a tab Orca no longer shows', () => {
    const running = section(LoopReport.build(sources({
      live: { epic: 'epic-one' }, helper: { number: 2, handle: 'term_h' },
      tabs: [{ handle: 'term_a', what: 'the run of epic-one', open: false }],
    })).text, 'Running:')
    expect(running).toEqual([
      '- Run (id not known yet) of epic-one: its status could not be read.',
      '- Helper 2 is at work (Orca tab term_h).',
      '- Orca tab term_a, the run of epic-one: no longer open.',
    ])
  })

  it('lists a wait for the owner until an answer names it, with a critical mark', () => {
    const wait = line('w1', { by: 'owner', choice: `${LOOP_WAIT_PREFIX}Drop the epic?`, reason: 'The super agent judged the question critical, so the owner answers it. More.', critical: true })
    const open = LoopReport.build(sources({ decisions: [wait] }))
    expect(section(open.text, 'Needs you:')).toEqual(['- Question w1 of epic-one (critical): Drop the epic? Why it is yours: The super agent judged the question critical, so the owner answers it.'])
    const answer = line('a1', { by: 'owner', choice: 'Keep it.', reason: 'The owner answered in the session (wait w1): Keep it.' })
    const answered = LoopReport.build(sources({ decisions: [wait, answer] }))
    expect(section(answered.text, 'Needs you:')).toEqual(['- none'])
    expect(answered.figures.decisions).toBe(2)
  })

  it('lists a technical fork that waits for the owner first and whole: its story, its question, every option and the reason (story 13.6)', () => {
    const hitl = line('w1', { by: 'owner', story: '1.3', choice: `${LOOP_WAIT_PREFIX}Will you build story 1.3 yourself?`, reason: 'The story is marked for a person (hitl): bmad-loop never builds it, so it is the owner\'s.' })
    const critical = line('w3', { by: 'owner', choice: `${LOOP_WAIT_PREFIX}Drop the epic?`, reason: 'The super agent judged the question critical, so the owner answers it.', critical: true })
    // An option and a reason longer than a one-line entry shows: neither is cut.
    const long = `b: Write it to disk, ${'and keep every entry there '.repeat(12)}(adds a running cost)`
    const why = `${LoopReport.FORK_WHY} The fork judge handed it over: ${'option b adds a running cost. '.repeat(10)}That is the owner's call.`
    const fork = line('w2', {
      ts: '2026-12-04T03:00:00.000Z', by: 'owner', story: '1.2', choice: `${LOOP_WAIT_PREFIX}Which store holds\nthe cache?`, options: ['a: Keep it in memory', long], reason: why,
    })
    expect(long.length).toBeGreaterThan(LoopReport.LINE_CHARS)
    expect(LoopReport.isForkWait(fork)).toBe(true)
    expect(LoopReport.isForkWait(hitl)).toBe(false)
    const epics = [{ epic: 'epic-one', tickets: [{ ref: '1.3', title: 'By hand', status: '', state: 'planned', hitl: true }] }]
    // The fork is the newest line, and still comes first.
    const report = LoopReport.build(sources({ decisions: [hitl, critical, fork], epics }))
    expect(section(report.text, 'Needs you:')).toEqual([
      `- Technical fork, question w2 on story 1.2 of epic-one: Which store holds the cache? Options: a: Keep it in memory | ${long}. Why it is yours: ${why}`,
      '- Question w3 of epic-one (critical): Drop the epic? Why it is yours: The super agent judged the question critical, so the owner answers it.',
      '- Story 1.3 of epic-one, "By hand", needs a person\'s hand (hitl): it is yours to build. Its question w1 waits for your answer.',
    ])
    expect(report.figures.needsOwner).toBe(3)
    // Once the owner answered, the fork needs them no more.
    const answer = line('a2', { ts: '2026-12-04T04:00:00.000Z', by: 'owner', story: '1.2', choice: 'Take a.', reason: 'The owner answered in the session (wait w2): Take a.' })
    expect(section(LoopReport.build(sources({ decisions: [hitl, critical, fork, answer], epics })).text, 'Needs you:')).toHaveLength(2)
  })

  it('lists a fork that waits on a story marked for a person as the fork it is, beside the story\'s own line (story 13.6)', () => {
    const fork = line('w2', { by: 'owner', story: '1.3', choice: `${LOOP_WAIT_PREFIX}Which store?`, options: ['a: memory', 'b: disk'], reason: LoopReport.FORK_WHY })
    const needs = section(LoopReport.build(sources({ decisions: [fork], epics: [{ epic: 'epic-one', tickets: [{ ref: '1.3', title: 'By hand', status: '', state: 'planned', hitl: true }] }] })).text, 'Needs you:')
    expect(needs).toEqual([
      `- Technical fork, question w2 on story 1.3 of epic-one: Which store? Options: a: memory | b: disk. Why it is yours: ${LoopReport.FORK_WHY}`,
      '- Story 1.3 of epic-one, "By hand", needs a person\'s hand (hitl): it is yours to build.',
    ])
  })

  it('names each source it could not read right under the figures', () => {
    const lines = LoopReport.build(sources({ unread: ['the tickets of epic-one (no list)'], epics: [{ epic: 'epic-one' }] })).text.split('\n')
    expect(lines[0]).toBe('Built and merged: 0 · Running: 0 · Left: 0 · Decisions: 0 · Needs you: 0')
    expect(lines[1]).toBe('Could not read: the tickets of epic-one (no list); the figures leave it out.')
    expect(lines[2]).toBe('Report on the batch epic-one, agreed 2026-12-04 01:00 UTC; every time is UTC.')
  })

  it('keeps a long choice to one line', () => {
    const text = LoopReport.decisionLine(line('long', { choice: `${'word '.repeat(80)}\nmore` }))
    expect(text).not.toContain('\n')
    expect(text).toContain('…')
  })

  it('shows every time in UTC, a merge from git\'s local zone too', () => {
    const text = LoopReport.build(sources({
      merges: [{ sha: 'abcdef1234', at: '2026-12-04T11:00:00+01:00', run: 'r', epic: 'epic-one', story: '1.1' }],
      decisions: [line('d', { ts: '2026-12-04T10:30:00.000Z' })],
    })).text
    expect(section(text, 'Built and merged:')).toEqual(['- 1.1 of epic-one (merge abcdef1, 2026-12-04 10:00)'])
    expect(section(text, 'Decisions:')[0]).toMatch(/^- 2026-12-04 10:30 · /)
  })

  it('counts every unmerged task of the open run as running, an escalated or awaiting one too, and none of them as left', () => {
    const report = LoopReport.build(sources({
      epics: [{ epic: 'epic-one', tickets: ['1', '2', '3'].map(ref => ({ ref, title: `T${ref}`, status: '', state: 'backlog', hitl: false })) }],
      live: { run: 'r1', epic: 'epic-one', status: { status: 'in-progress', tasks: [{ story_key: '1', phase: 'escalated' }, { story_key: '2', phase: 'awaiting-operator' }, { story_key: '3', phase: 'dev-running' }] } },
    }))
    expect(report.figures).toMatchObject({ running: 3, left: 0, needsOwner: 0 })
    expect(section(report.text, 'Running:').slice(1)).toEqual(['  - 1: escalated', '  - 2: awaiting-operator', '  - 3: dev-running'])
  })

  it('keeps the stories of two epics apart, the same story id in both', () => {
    const report = LoopReport.build(sources({
      batch: ['epic-one', 'epic-two'],
      epics: ['epic-one', 'epic-two'].map(epic => ({ epic, tickets: [{ ref: '1', title: `${epic} first`, status: '', state: 'backlog', hitl: epic === 'epic-two' }] })),
      merges: [{ sha: 'a'.repeat(40), at: '2026-12-04T02:00:00Z', run: 'r1', epic: 'epic-one', story: '1' }],
    }))
    expect(report.figures).toMatchObject({ merged: 1, left: 1, needsOwner: 1 })
    expect(section(report.text, 'Built and merged:')).toEqual(['- 1 of epic-one: epic-one first (merge aaaaaaa, 2026-12-04 02:00)'])
    expect(section(report.text, 'Left:')).toEqual(['- 1 of epic-two: epic-two first (hitl)'])
  })

  it.each([['built', 'review'], ['in-review', 'review'], ['done', 'done'], ['dropped', 'dropped']])('a hitl story %s is neither left nor the owner\'s to build', (status, state) => {
    const report = LoopReport.build(sources({ epics: [{ epic: 'epic-one', tickets: [{ ref: '1', title: 'H', status, state, hitl: true }] }] }))
    expect(report.figures).toMatchObject({ left: 0, needsOwner: 0 })
  })

  it('counts a story already done, or built before, neither as left nor as needing the owner', () => {
    const report = LoopReport.build(sources({
      epics: [{ epic: 'epic-one', tickets: [
        { ref: '1.1', title: 'Done', status: 'done', state: 'done', hitl: true },
        { ref: '1.2', title: 'Built', status: 'built', state: 'review', hitl: false },
        { ref: '1.3', title: 'Planned', status: '', state: 'planned', hitl: false },
      ] }],
    }))
    expect(report.figures).toEqual({ merged: 0, running: 0, left: 1, decisions: 0, needsOwner: 0 })
    expect(section(report.text, 'Left:')).toEqual(['- 1.3 of epic-one: Planned'])
  })
})
