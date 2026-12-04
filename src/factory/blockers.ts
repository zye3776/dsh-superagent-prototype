/**
 * What the super agent does about each kind of bmad-loop pause, in its own words: the instructions for a mechanical blocker it clears alone, written from
 * loop-operator's blocker table (the factory's `skills/loop-operator/references/blockers.md`; architecture AD-12, "Clearing a blocker"). The pause is
 * classified by the factory's `lib/dist/loopWatch.js`, the one definition of the kinds; this file only says what to do about a kind it was given. The
 * loop watcher (`loopwatch.ts`) puts the instruction under each pause it tells the main session.
 * Every mechanical kind follows the same order: read the run (`read_run`), record the decision (`decide_blocker`), have a helper change what must change
 * (`start_helper`), then clear it with one row of the factory's table (`clear_blocker`), which checks that the run moves again.
 * This file imports nothing, so a test can run it with plain Node straight from source.
 */

/** A pause as the factory's `LoopWatch.pauses` gives it. */
export interface GuidedPause { kind: string; story?: string; text: string }

/** The instructions for each kind of pause the super agent may meet. */
export class LoopBlockerGuide {
  static readonly ORDER = 'Decide before you act: read_run, then decide_blocker (one decision for this pause, whatever it takes), then start_helper for'
    + ' any file to change or command to run in the project, then clear_blocker with the decision\'s id.'
  static readonly ENVIRONMENT = 'Mechanical, clear it alone. A probe failed before a session started: tooling, auth or network, not the story.'
    + ' read_run status: the reason and the ATTENTION text name the probe. Have a helper fix the cause when something must change, then'
    + ' clear_blocker row resume.'
  /** How a helper clears parallel-attempts runs a worker left behind, as blockers.md says ("Attempts left behind"). */
  static readonly ATTEMPTS = 'a helper runs, for each run folder <story folder>/.attempts/<slug>, `bun <factory>/skills/parallel-attempts/scripts/attempts.script.ts'
    + ' cleanup --run <run folder>` and then `leftovers --run <run folder>` until it answers nothing left'
  static readonly ESCALATION = 'Read the run first (read_run status). If the reason or the ATTENTION text names an environment fault (tooling, auth'
    + ' or network, not the story), it surfaced inside the story: mechanical, clear it alone: a helper fixes the environment, then clear_blocker row'
    + ' resolve-reverify with the story.'
    + ' If the reason is the parallel-attempts check (attempts.script.ts check), a worker left attempts behind: mechanical, clear it alone: '
    + LoopBlockerGuide.ATTEMPTS + ', and adds a missing run record to the story\'s plan file; then clear_blocker row resolve-reverify with the story. Any other escalation (a spec gap or contradiction, a blocked plan) is a judgement'
    + ' call: not cleared alone; tell the owner in the session.'
  static readonly CRASH = 'Mechanical, clear it alone. The engine died: read_run diagnose, have a helper fix the cause, then clear_blocker row resume.'
    + ' A story it stopped may have left parallel-attempts runs behind (.attempts/ in its story folder): ' + LoopBlockerGuide.ATTEMPTS + ', before the resume.'
    + ' Use resume-accept-baseline only after a helper has read `git log <baseline>..HEAD` and found only commits to keep.'
  static readonly AWAITING = 'The story is committed but owes an action: read_run confirm-list says what. If it is writing or sending a secret or'
    + ' credential, a cloud sign-in or an agent permission setting, it is the owner\'s: tell the owner and leave it. Otherwise it is mechanical,'
    + ' clear it alone: a helper does the action, then clear_blocker row confirm with the story.'
  static readonly EPIC_BOUNDARY = 'Mechanical, clear it alone. The epic is done and awaits closure: check bmad-loop\'s retrospective first'
    + ' (read_run status and the ATTENTION text say where it is), then clear_blocker row resume.'
  static readonly NOT_MECHANICAL = 'Not a mechanical blocker: not cleared alone. Tell the owner in the session what it is and what it asks.'
  /** The pause stages, of `paused stage=<stage> …`, whose instruction is not `NOT_MECHANICAL`. */
  private static readonly STAGES: ReadonlyMap<string, string> = new Map([
    ['environment', LoopBlockerGuide.ENVIRONMENT],
    ['escalation', LoopBlockerGuide.ESCALATION],
    ['epic-boundary', LoopBlockerGuide.EPIC_BOUNDARY],
  ])
  /** The kinds that ask nothing of the super agent here; see `forPause`. */
  private static readonly SILENT: ReadonlySet<string> = new Set(['finished', 'stopped', 'attention', 'unreadable', 'resolve_done', 'resolve_owner_needed'])
  /** The kinds whose instruction does not depend on the stage. A kind neither here nor in `SILENT`, one the factory added later, is not mechanical. */
  private static readonly KINDS: ReadonlyMap<string, string> = new Map([
    ['crashed', LoopBlockerGuide.CRASH],
    ['task_escalated', LoopBlockerGuide.ESCALATION],
    ['task_awaiting_operator', LoopBlockerGuide.AWAITING],
    ['confirm_pending', LoopBlockerGuide.AWAITING],
    ['decisions_pending', LoopBlockerGuide.NOT_MECHANICAL],
  ])

  /**
   * The instruction for `pause`, or `undefined` for a kind that asks nothing of the super agent here: the run finished or stopped (the factory
   * and `finish_loop` handle those), the ATTENTION file changed (the pause it belongs to carries the instruction), a status that could not be read,
   * or the resolve markers of loop-operator's own resolve session, which the super agent does not use. Any kind this file does not know is told as
   * not mechanical, so a kind the factory adds later is never cleared alone by mistake.
   */
  forPause(pause: GuidedPause): string | undefined {
    if (pause.kind === 'paused') {
      const stage = /^paused stage=(\S*)/.exec(pause.text)?.[1] ?? ''
      return LoopBlockerGuide.STAGES.get(stage) ?? LoopBlockerGuide.NOT_MECHANICAL
    }
    if (LoopBlockerGuide.SILENT.has(pause.kind)) return undefined
    return LoopBlockerGuide.KINDS.get(pause.kind) ?? LoopBlockerGuide.NOT_MECHANICAL
  }
}
