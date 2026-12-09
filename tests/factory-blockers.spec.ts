/**
 * What the super agent is told to do about each kind of pause (story 8.7): the mechanical kinds of loop-operator's blocker table get their clearing
 * steps; the judgement kinds (story 8.8) get the team route and the row that clears them; what is the owner's (story 8.9: a ticket marked for a
 * person, an owed action on the never-decide list, a question judged critical; story 13.6: a technical fork the worker could not settle) goes to wait_for_owner; a kind the guide does not know is not cleared alone. With ZEES_FACTORY_DIR set, the pauses also come from the factory's real `lib/dist/loopWatch.js`.
 */
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { LoopBlockerGuide } from '../src/factory/blockers.ts'

const guide = new LoopBlockerGuide()
const paused = (stage: string) => ({ kind: 'paused', story: '1.2', text: `paused stage=${stage} story=1.2 reason=something` })

describe('the blocker guide', () => {
  it.each([
    ['environment', LoopBlockerGuide.ENVIRONMENT, 'resume'],
    ['epic-boundary', LoopBlockerGuide.EPIC_BOUNDARY, 'resume'],
    ['escalation', LoopBlockerGuide.ESCALATION, 'resolve-reverify'],
  ])('gives a pause at %s its clearing steps', (stage, text, row) => {
    expect(guide.forPause(paused(stage))).toBe(text)
    expect(text).toContain(row)
  })

  it.each(['', 'constructor', '__proto__', 'a-stage-added-later'])(
    'says a pause at "%s" is not cleared alone', stage => {
      expect(guide.forPause(paused(stage))).toBe(LoopBlockerGuide.NOT_MECHANICAL)
    })

  it.each([
    ['spec-approval', LoopBlockerGuide.CHECKPOINT, 'clear_blocker row resume'],
    ['plan-checkpoint', LoopBlockerGuide.CHECKPOINT, 'clear_blocker row resume'],
    ['story-checkpoint', LoopBlockerGuide.CHECKPOINT, 'clear_blocker row resume'],
    ['ticket-refine', LoopBlockerGuide.TICKET, 'clear_blocker row resume'],
    ['ticket-tree', LoopBlockerGuide.TICKET, 'clear_blocker row resume'],
    ['story-gate', LoopBlockerGuide.STORY_GATE, 'bmad-loop sweep --only'],
  ])('gives a judgement pause at %s the team route and its clearing row', (stage, text, clearing) => {
    expect(guide.forPause(paused(stage))).toBe(text)
    expect(text.startsWith(LoopBlockerGuide.TEAM)).toBe(true)
    expect(text).toContain(clearing)
    expect(LoopBlockerGuide.acts(text)).toBe(true)
  })

  it('keeps a ticket marked for a person with the owner, not with the team: a wait, their answer, the marking, and the close (story 8.9)', () => {
    expect(guide.forPause(paused('ticket-hitl'))).toBe(LoopBlockerGuide.HITL)
    expect(LoopBlockerGuide.HITL).not.toContain('call_team')
    expect(LoopBlockerGuide.HITL).not.toContain('decide_blocker')
    for (const part of ['wait_for_owner with why hitl', LoopBlockerGuide.OWNER, 'marks the story theirs', 'clear_blocker row resume', 'finish_loop with owner_answer']) {
      expect(LoopBlockerGuide.HITL).toContain(part)
    }
    for (const part of ['in this session at once', 'answer_owner', 'carry_out_decision and clear_blocker under the answer', 'a run\'s own tab is theirs: leave it']) {
      expect(LoopBlockerGuide.OWNER).toContain(part)
    }
    expect(LoopBlockerGuide.HITL).toContain('bmad-loop picks no further story until then.')
    // What happens to the story follows the owner's answer (follow-up review F10).
    for (const part of ['or let the factory build it?', 'Ask them to answer with one of the two phrases wait_for_owner names: the factory reads who builds the story from their message.', 'When they let the factory build it, the carry-out takes the story\'s hitl mark off and assigns it to nobody']) {
      expect(LoopBlockerGuide.HITL).toContain(part)
    }
    expect(LoopBlockerGuide.acts(LoopBlockerGuide.HITL)).toBe(true)
    // The pause the hitl route ends in is told with the close, not only the team route (review 8-9-review-1 c1-1).
    const tree = guide.forPause({ kind: 'paused', story: '1.3', text: 'paused stage=ticket-tree story=1.3 reason=only tickets this run did not start stand in the way: 1.3 (in-progress)' })!
    expect(tree).toContain('only tickets this run did not start stand in its way, when those are stories left to the owner at their answer, is no judgement call: call no team, and finish_loop with owner_answer')
    expect(LoopBlockerGuide.acts(LoopBlockerGuide.NOT_MECHANICAL)).toBe(false)
  })

  it('sends a judgement call the super agent judges critical to the owner instead of deciding it (story 8.9)', () => {
    expect(LoopBlockerGuide.TEAM).toContain('If by your decision guideline the question is critical, decide nothing: wait_for_owner with why critical and meeting set')
    expect(LoopBlockerGuide.TEAM).toContain('only this story waits')
    expect(LoopBlockerGuide.TEAM).toContain(LoopBlockerGuide.OWNER)
    expect(LoopBlockerGuide.ORDER).toContain('A question that is the owner\'s goes to wait_for_owner instead of decide_blocker')
  })

  it('sends a spec gap through the team, the guideline, contradicts, the carry-out and resolve-resume', () => {
    for (const part of ['call_team', 'decide_blocker with meeting', 'decision guideline', 'rather than adopting the majority', 'against_team', 'contradicts', 'taking it all the same', 'carry_out_decision', 'memlog', 'Change no planning document']) {
      expect(LoopBlockerGuide.TEAM).toContain(part)
    }
    expect(LoopBlockerGuide.ESCALATION).toContain(LoopBlockerGuide.SPEC_GAP)
    expect(LoopBlockerGuide.SPEC_GAP).toContain('clear_blocker row resolve-resume with the story')
    expect(LoopBlockerGuide.SPEC_GAP).toContain('resolve-abandon')
    expect(LoopBlockerGuide.ESCALATION).not.toContain('tell the owner')
  })

  it('gives a crash, a story awaiting the operator, an escalated task and open sweep questions their instruction', () => {
    expect(guide.forPause({ kind: 'crashed', text: 'crashed: boom' })).toBe(LoopBlockerGuide.CRASH)
    expect(guide.forPause({ kind: 'task_awaiting_operator', story: '1.2', text: 'task awaiting-operator story=1.2' })).toBe(LoopBlockerGuide.AWAITING)
    expect(guide.forPause({ kind: 'confirm_pending', text: 'confirm pending=1' })).toBe(LoopBlockerGuide.AWAITING)
    expect(guide.forPause({ kind: 'task_escalated', story: '1.2', text: 'task escalated story=1.2' })).toBe(LoopBlockerGuide.ESCALATION)
    expect(guide.forPause({ kind: 'decisions_pending', text: 'decisions pending=2' })).toBe(LoopBlockerGuide.SWEEP)
    expect(LoopBlockerGuide.SWEEP.startsWith(LoopBlockerGuide.TEAM)).toBe(true)
  })

  it('keeps a technical fork that went to the owner with the owner: a wait with why fork, no team and no decision, then the carry-out and resolve-resume (story 13.6)', () => {
    expect(guide.forPause({ kind: 'fork_owner', story: '1.2', text: 'fork for the owner story=1.2 why=ask_owner reason=CRITICAL escalation from dev session: Technical fork for the owner (ask_owner): Which store?' })).toBe(LoopBlockerGuide.FORK)
    for (const part of ['read_run status', 'wait_for_owner with why fork, the story', 'question set to the fork\'s question', 'each written as `<id>: <summary>`', 'reason set to why it went to the owner',
      'Call no team and decide nothing: no call_team, no decide_blocker.', 'Only this story waits.', LoopBlockerGuide.OWNER, 'The owner answers here, in this session',
      'follows the rules of bmad-loop-resolve', 'clear_blocker row resolve-resume with the story']) {
      expect(LoopBlockerGuide.FORK).toContain(part)
    }
    // It is not the team route, and it is an instruction the super agent acts on.
    expect(LoopBlockerGuide.FORK).not.toContain(LoopBlockerGuide.TEAM)
    expect(LoopBlockerGuide.FORK).not.toContain('decide_blocker with meeting')
    expect(LoopBlockerGuide.acts(LoopBlockerGuide.FORK)).toBe(true)
  })

  it('says in the escalation instruction that a reason naming a technical fork for the owner is not a judgement call (story 13.6)', () => {
    expect(LoopBlockerGuide.ESCALATION).toContain('A reason that names a technical fork for the owner (it holds "Technical fork for the owner" or "Technical fork with no answer") is not a judgement call')
    expect(LoopBlockerGuide.ESCALATION).toContain('wait_for_owner with why fork, and you call no team and decide nothing')
    // The sentence comes before the judgement route, so it is read first.
    expect(LoopBlockerGuide.ESCALATION.indexOf('is not a judgement call')).toBeLessThan(LoopBlockerGuide.ESCALATION.indexOf(LoopBlockerGuide.SPEC_GAP))
  })

  it.each(['finished', 'stopped', 'attention', 'unreadable', 'resolve_done', 'resolve_owner_needed'])('gives "%s" no instruction', kind => {
    expect(guide.forPause({ kind, text: kind })).toBeUndefined()
  })

  it.each(['a_kind_added_later', 'toString', '__proto__'])('tells a kind it does not know ("%s") as not cleared alone', kind => {
    expect(guide.forPause({ kind, text: kind })).toBe(LoopBlockerGuide.NOT_MECHANICAL)
  })

  it('keeps the owner\'s categories with the owner and the accept-baseline check in its instructions', () => {
    expect(LoopBlockerGuide.AWAITING).toContain('secret or credential, a cloud sign-in or an agent permission setting, it is on the never-decide list and the owner\'s')
    expect(LoopBlockerGuide.AWAITING).toContain('wait_for_owner with why never-decide and the story, and do none of it yourself. ' + LoopBlockerGuide.OWNER)
    expect(LoopBlockerGuide.CRASH).toContain('resume-accept-baseline only after a helper has read `git log <baseline>..HEAD`')
    expect(LoopBlockerGuide.ESCALATION).toContain('attempts.script.ts cleanup --run')
    // A crash can leave a stopped worker's attempts behind; an epic boundary is closed only after its retrospective is checked (blockers.md).
    expect(LoopBlockerGuide.CRASH).toContain(LoopBlockerGuide.ATTEMPTS)
    expect(LoopBlockerGuide.EPIC_BOUNDARY).toContain('retrospective')
    expect(LoopBlockerGuide.ORDER).toMatch(/read_run, then decide_blocker .* then start_helper .* then clear_blocker/)
    expect(LoopBlockerGuide.ORDER).toContain('call_team comes before decide_blocker')
  })
})

const FACTORY = process.env.ZEES_FACTORY_DIR?.trim() ?? ''
describe.skipIf(FACTORY === '')('the blocker guide on the factory\'s real classification', () => {
  const snapshot = (status: Record<string, unknown>, awaitingOperator = 0) => ({ status, awaitingOperator, pendingDecisions: 0, attentionStamp: '', markers: { resolution: false, ownerNeeded: false } })

  it('finds the instruction for each pause lib/loopWatch gives', async () => {
    const { LoopWatch } = await import(pathToFileURL(join(FACTORY, 'lib', 'dist', 'loopWatch.js')).href) as { LoopWatch: new () => { pauses(s: unknown): { kind: string; story?: string; text: string }[] } }
    const watch = new LoopWatch()
    const first = (status: Record<string, unknown>, awaiting = 0) => watch.pauses(snapshot(status, awaiting))[0]!
    expect(guide.forPause(first({ status: 'paused', paused_stage: 'environment', paused_reason: 'probe failed', paused_story_key: null, tasks: [] }))).toBe(LoopBlockerGuide.ENVIRONMENT)
    expect(guide.forPause(first({ status: 'paused', paused_stage: 'epic-boundary', paused_reason: 'epic done', paused_story_key: null, tasks: [] }))).toBe(LoopBlockerGuide.EPIC_BOUNDARY)
    expect(guide.forPause(first({ status: 'crashed', crashed: true, crash_error: 'boom', tasks: [] }))).toBe(LoopBlockerGuide.CRASH)
    expect(guide.forPause(first({ status: 'running', tasks: [{ story_key: '1.2', phase: 'awaiting-operator' }] }))).toBe(LoopBlockerGuide.AWAITING)
    expect(guide.forPause(first({ status: 'paused', paused_stage: 'ticket-hitl', paused_reason: 'hitl', paused_story_key: '1.3', tasks: [] }))).toBe(LoopBlockerGuide.HITL)
    expect(guide.forPause(first({ status: 'paused', paused_stage: 'spec-approval', paused_reason: 'checkpoint', paused_story_key: '1.3', tasks: [] }))).toBe(LoopBlockerGuide.CHECKPOINT)
    expect(guide.forPause(first({ status: 'paused', paused_stage: 'escalation', paused_reason: 'CRITICAL escalation: spec gap', paused_story_key: '1.3', tasks: [{ story_key: '1.3', phase: 'escalated' }] }))).toBe(LoopBlockerGuide.ESCALATION)

  })

  it('gives a technical fork for the owner the fork instruction only, and any other pause of the same story its instruction as before (story 13.6)', async () => {
    const { LoopWatch } = await import(pathToFileURL(join(FACTORY, 'lib', 'dist', 'loopWatch.js')).href) as {
      LoopWatch: (new () => { pauses(s: unknown): { kind: string; story?: string; text: string }[] }) & { FORK_MARKERS: Record<'ask_owner' | 'no-answer', string> }
    }
    const watch = new LoopWatch()
    const told = (stage: string, reason: string) => watch.pauses(snapshot({ status: 'paused', paused_stage: stage, paused_reason: reason, paused_story_key: '1.3', tasks: [{ story_key: '1.3', phase: 'escalated' }] }))
      .map(pause => guide.forPause(pause))
    for (const why of ['ask_owner', 'no-answer'] as const) {
      // One pause, the fork: no escalation instruction reaches the story beside it.
      expect(told('escalation', `CRITICAL escalation from dev session: ${LoopWatch.FORK_MARKERS[why]} Which store? Options: a: memory; b: disk. Reason: b adds a running cost.`)).toEqual([LoopBlockerGuide.FORK])
    }
    expect(told('escalation', 'CRITICAL escalation from dev session: the check failed')).toEqual([LoopBlockerGuide.ESCALATION, LoopBlockerGuide.ESCALATION])
    expect(told('plan-checkpoint', `${LoopWatch.FORK_MARKERS.ask_owner} Which store?`)[0]).toBe(LoopBlockerGuide.CHECKPOINT)
  })
})
