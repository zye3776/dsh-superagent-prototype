/**
 * What the super agent is told to do about each kind of pause (story 8.7): the mechanical kinds of loop-operator's blocker table get their clearing
 * steps, every other kind says it is not cleared alone. With ZEES_FACTORY_DIR set, the pauses also come from the factory's real `lib/dist/loopWatch.js`.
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

  it.each(['spec-approval', 'plan-checkpoint', 'story-checkpoint', 'story-gate', 'ticket-refine', 'ticket-hitl', 'ticket-tree', '', 'constructor', '__proto__'])(
    'says a pause at "%s" is not cleared alone', stage => {
      expect(guide.forPause(paused(stage))).toBe(LoopBlockerGuide.NOT_MECHANICAL)
    })

  it('gives a crash, a story awaiting the operator, an escalated task and open sweep questions their instruction', () => {
    expect(guide.forPause({ kind: 'crashed', text: 'crashed: boom' })).toBe(LoopBlockerGuide.CRASH)
    expect(guide.forPause({ kind: 'task_awaiting_operator', story: '1.2', text: 'task awaiting-operator story=1.2' })).toBe(LoopBlockerGuide.AWAITING)
    expect(guide.forPause({ kind: 'confirm_pending', text: 'confirm pending=1' })).toBe(LoopBlockerGuide.AWAITING)
    expect(guide.forPause({ kind: 'task_escalated', story: '1.2', text: 'task escalated story=1.2' })).toBe(LoopBlockerGuide.ESCALATION)
    expect(guide.forPause({ kind: 'decisions_pending', text: 'decisions pending=2' })).toBe(LoopBlockerGuide.NOT_MECHANICAL)
  })

  it.each(['finished', 'stopped', 'attention', 'unreadable', 'resolve_done', 'resolve_owner_needed'])('gives "%s" no instruction', kind => {
    expect(guide.forPause({ kind, text: kind })).toBeUndefined()
  })

  it.each(['a_kind_added_later', 'toString', '__proto__'])('tells a kind it does not know ("%s") as not cleared alone', kind => {
    expect(guide.forPause({ kind, text: kind })).toBe(LoopBlockerGuide.NOT_MECHANICAL)
  })

  it('keeps the owner\'s categories with the owner and the accept-baseline check in its instructions', () => {
    expect(LoopBlockerGuide.AWAITING).toContain('secret or credential, a cloud sign-in or an agent permission setting, it is the owner\'s')
    expect(LoopBlockerGuide.CRASH).toContain('resume-accept-baseline only after a helper has read `git log <baseline>..HEAD`')
    expect(LoopBlockerGuide.ESCALATION).toContain('attempts.script.ts cleanup --run')
    // A crash can leave a stopped worker's attempts behind; an epic boundary is closed only after its retrospective is checked (blockers.md).
    expect(LoopBlockerGuide.CRASH).toContain(LoopBlockerGuide.ATTEMPTS)
    expect(LoopBlockerGuide.EPIC_BOUNDARY).toContain('retrospective')
    expect(LoopBlockerGuide.ORDER).toMatch(/read_run, then decide_blocker .* then start_helper .* then clear_blocker/)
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
    expect(guide.forPause(first({ status: 'paused', paused_stage: 'ticket-hitl', paused_reason: 'hitl', paused_story_key: '1.3', tasks: [] }))).toBe(LoopBlockerGuide.NOT_MECHANICAL)
  })
})
