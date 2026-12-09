/**
 * What the super agent does about each kind of bmad-loop pause, in its own words: the instructions for a mechanical blocker it clears alone, written from
 * loop-operator's blocker table (the factory's `skills/loop-operator/references/blockers.md`; architecture AD-12, "Clearing a blocker"). The pause is
 * classified by the factory's `lib/dist/loopWatch.js`, the one definition of the kinds; this file only says what to do about a kind it was given. The
 * loop watcher (`loopwatch.ts`) puts the instruction under each pause it tells the main session.
 * Every mechanical kind follows the same order: read the run (`read_run`), record the decision (`decide_blocker`), have a helper change what must change
 * (`start_helper`), then clear it with one row of the factory's table (`clear_blocker`), which checks that the run moves again.
 * A judgement call (story 8.8) goes to the decision team for its views and is decided by the super agent: `call_team`, then `decide_blocker` with the
 * meeting, then `carry_out_decision`, then `clear_blocker` with the row for its kind. Any kind this file does not know is told as one the super agent
 * does not clear.
 * What is the owner's (story 8.9): a ticket marked for a person (`ticket-hitl`), an owed action on the never-decide list, and a judgement call the super
 * agent judges critical go to `wait_for_owner`, which records the question and clears nothing, so only that story waits; the owner's answer in the
 * session goes to `answer_owner`, and the story goes on under the answer. What the owner does in a run's own tab is left alone.
 * A technical fork a worker could not settle (story 13.6, architecture AD-15) is the owner's too: the factory classifies its pause as `fork_owner`,
 * and `FORK` sends it to `wait_for_owner` with why `fork`, with no team and no decision of the super agent's.
 * This file imports nothing, so a test can run it with plain Node straight from source.
 */

/** A pause as the factory's `LoopWatch.pauses` gives it. */
export interface GuidedPause { kind: string; story?: string; text: string }

/** The instructions for each kind of pause the super agent may meet. */
export class LoopBlockerGuide {
  static readonly ORDER = 'Decide before you act: read_run, then decide_blocker (one decision for this pause, whatever it takes), then start_helper for'
    + ' any file to change or command to run in the project, then clear_blocker with the decision\'s id. For a judgement call, call_team comes'
    + ' before decide_blocker, and carry_out_decision takes the place of start_helper. A question that is the owner\'s goes to wait_for_owner'
    + ' instead of decide_blocker, and nothing is cleared until they answer.'
  /** What follows a wait for the owner, for every kind that goes to them. */
  static readonly OWNER = 'Tell the owner the question in this session at once; the run goes on as far as bmad-loop lets it. When the owner'
    + ' answers here, answer_owner with their words under the wait\'s id, then carry_out_decision and clear_blocker under the answer\'s id. What'
    + ' the owner types or does in a run\'s own tab is theirs: leave it, and record no answer for it.'
  /** The route of every judgement call; the kind's own instruction adds what the carry-out does and which row clears it. */
  static readonly TEAM = 'A judgement call: the decision team gives its views and you decide. read_run, then call_team with the question and the'
    + ' evidence (the paused reason, the ATTENTION text, the spec and code they point at). When its result is told, decide_blocker with meeting set to'
    + ' its number: weigh each view against your decision guideline rather than adopting the majority, give option, give against_team when you go'
    + ' against 3 of the 4, and name in contradicts every PRD, architecture or earlier-decision line your choice goes against, taking it all the same.'
    + ' Change no planning document: name the follow-up for the owner instead. Then carry_out_decision with what must change; it also writes the'
    + ' memlog line. If by your decision guideline the question is critical, decide nothing: wait_for_owner with why critical and meeting set'
    + ' instead, and only this story waits. ' + LoopBlockerGuide.OWNER
  static readonly SPEC_GAP = LoopBlockerGuide.TEAM + ' A spec gap, a contradiction or a blocked plan: the carry-out edits the spec and writes the'
    + ' story\'s resolution.json. When its result is told, clear_blocker row resolve-resume with the story, or resolve-abandon with the story when'
    + ' the decision is to drop it. A story whose attempts are used up is decided the same way: re-spec it (resolve-resume) or drop it (resolve-abandon).'
  static readonly CHECKPOINT = LoopBlockerGuide.TEAM + ' A configured checkpoint (spec, plan or story): the team reviews it against the PRD, the'
    + ' architecture and CLAUDE.md; the carry-out makes any correction the decision names. Then clear_blocker row resume.'
  static readonly TICKET = LoopBlockerGuide.TEAM + ' A ticket that is not refined, or the ticket tree itself: decide whether the ticket can be built as'
    + ' it stands or what in the story\'s own plan must change; a new scope or acceptance check is a planning change, named for the owner. Then'
    + ' clear_blocker row resume. But a ticket-tree pause whose reason says only tickets this run did not start stand in its way, when those are'
    + ' stories left to the owner at their answer, is no judgement call: call no team, and finish_loop with owner_answer set to that answer\'s id.'
  static readonly STORY_GATE = LoopBlockerGuide.TEAM + ' A deferred-work entry gates the story: decide whether to lift the gate or sweep it; the'
    + ' carry-out runs `bmad-loop sweep --only <DW-id>` when the decision is to sweep. Then clear_blocker row resume.'
  static readonly SWEEP = LoopBlockerGuide.TEAM + ' Sweep questions left open (read_run decisions-list shows them): the carry-out gives bmad-loop the'
    + ' answer (`bmad-loop decisions` asks for it). Then read_run status, and clear_blocker row resume only if the run is still paused.'
  static readonly HITL = 'A ticket marked for a person (human in the loop): the owner\'s, not yours or the team\'s. read_run status, then'
    + ' wait_for_owner with why hitl, the story and the question: will they build it themselves, or let the factory build it? bmad-loop picks no'
    + ' further story until then. ' + LoopBlockerGuide.OWNER + ' Ask them to answer with one of the two phrases wait_for_owner names: the factory reads who builds the story from their message. When they build'
    + ' it themselves, the carry-out of'
    + ' their answer marks the story theirs; then clear_blocker row resume, and bmad-loop builds what does not wait on it. When the run then pauses'
    + ' at ticket-tree because only tickets it did not start are left, and those are the owner\'s, finish_loop with owner_answer set to the answer\'s'
    + ' id: the run is stopped, closed as done, and the next epic starts. When they let the factory build it, the carry-out takes the story\'s'
    + ' hitl mark off and assigns it to nobody; then clear_blocker row resume, and bmad-loop builds it like any story.'
  /**
   * A technical fork that went to the owner (architecture AD-15): the worker asked which way to take, and the answer was `ask_owner`, or no answer
   * came (`no-answer`). The factory's pause classification gives it the kind `fork_owner`, in place of the escalation it would otherwise be.
   */
  static readonly FORK = 'A technical fork the worker could not settle: the owner\'s, not yours or the team\'s. The worker asked which way to take,'
    + ' and the fork went to the owner (ask_owner) or got no answer (no-answer). Call no team and decide nothing: no call_team, no decide_blocker.'
    + ' read_run status: the paused reason holds the fork\'s question, its options and the reason. Then wait_for_owner with why fork, the story,'
    + ' question set to the fork\'s question, options set to every option the worker offered, each written as `<id>: <summary>`, and reason set to'
    + ' why it went to the owner. Only this story waits. ' + LoopBlockerGuide.OWNER + ' The owner answers here, in this session, naming the option'
    + ' they take. The carry-out of their answer follows the rules of bmad-loop-resolve: it edits the story\'s spec so it says which way the fork'
    + ' goes, and writes the story\'s resolution.json. When its result is told, clear_blocker row resolve-resume with the story.'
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
    + LoopBlockerGuide.ATTEMPTS + ', and adds a missing run record to the story\'s plan file; then clear_blocker row resolve-reverify with the story.'
    + ' A reason that names a technical fork for the owner (it holds "Technical fork for the owner" or "Technical fork with no answer") is not a'
    + ' judgement call: it is the owner\'s, by wait_for_owner with why fork, and you call no team and decide nothing.'
    + ' Any other escalation (a spec gap or contradiction, a blocked plan, a story whose attempts are used up) is a judgement call, as follows. '
    + LoopBlockerGuide.SPEC_GAP
  static readonly CRASH = 'Mechanical, clear it alone. The engine died: read_run diagnose, have a helper fix the cause, then clear_blocker row resume.'
    + ' A story it stopped may have left parallel-attempts runs behind (.attempts/ in its story folder): ' + LoopBlockerGuide.ATTEMPTS + ', before the resume.'
    + ' Use resume-accept-baseline only after a helper has read `git log <baseline>..HEAD` and found only commits to keep.'
  static readonly AWAITING = 'The story is committed but owes an action: read_run confirm-list says what. If it is writing or sending a secret or'
    + ' credential, a cloud sign-in or an agent permission setting, it is on the never-decide list and the owner\'s: wait_for_owner with why'
    + ' never-decide and the story, and do none of it yourself. ' + LoopBlockerGuide.OWNER + ' Otherwise it is mechanical,'
    + ' clear it alone: a helper does the action, then clear_blocker row confirm with the story.'
  static readonly EPIC_BOUNDARY = 'Mechanical, clear it alone. The epic is done and awaits closure: check bmad-loop\'s retrospective first'
    + ' (read_run status and the ATTENTION text say where it is), then clear_blocker row resume.'
  static readonly NOT_MECHANICAL = 'Not a mechanical blocker: not cleared alone. Tell the owner in the session what it is and what it asks.'
  /** The pause stages, of `paused stage=<stage> …`, whose instruction is not `NOT_MECHANICAL`. */
  private static readonly STAGES: ReadonlyMap<string, string> = new Map([
    ['environment', LoopBlockerGuide.ENVIRONMENT],
    ['escalation', LoopBlockerGuide.ESCALATION],
    ['epic-boundary', LoopBlockerGuide.EPIC_BOUNDARY],
    ['spec-approval', LoopBlockerGuide.CHECKPOINT],
    ['plan-checkpoint', LoopBlockerGuide.CHECKPOINT],
    ['story-checkpoint', LoopBlockerGuide.CHECKPOINT],
    ['ticket-refine', LoopBlockerGuide.TICKET],
    ['ticket-tree', LoopBlockerGuide.TICKET],
    ['story-gate', LoopBlockerGuide.STORY_GATE],
    ['ticket-hitl', LoopBlockerGuide.HITL],
  ])
  /** The kinds that ask nothing of the super agent here; see `forPause`. */
  private static readonly SILENT: ReadonlySet<string> = new Set(['finished', 'stopped', 'attention', 'unreadable', 'resolve_done', 'resolve_owner_needed'])
  /** The kinds whose instruction does not depend on the stage. A kind neither here nor in `SILENT`, one the factory added later, is not mechanical. */
  private static readonly KINDS: ReadonlyMap<string, string> = new Map([
    ['crashed', LoopBlockerGuide.CRASH],
    ['task_escalated', LoopBlockerGuide.ESCALATION],
    ['task_awaiting_operator', LoopBlockerGuide.AWAITING],
    ['confirm_pending', LoopBlockerGuide.AWAITING],
    ['decisions_pending', LoopBlockerGuide.SWEEP],
    ['fork_owner', LoopBlockerGuide.FORK],

  ])

  /**
   * The instruction for `pause`, or `undefined` for a kind that asks nothing of the super agent here: the run finished or stopped (the factory
   * and `finish_loop` handle those), the ATTENTION file changed (the pause it belongs to carries the instruction), a status that could not be read,
   * or the resolve markers of loop-operator's own resolve session, which the super agent does not use. Any kind this file does not know is told as
   * not mechanical, so a kind the factory adds later is never cleared alone by mistake.
   */
  /** Whether `instruction` is one the super agent acts on (mechanical, a judgement call, or a wait it records for the owner), not one it only tells. */
  static acts(instruction: string): boolean {
    return instruction !== LoopBlockerGuide.NOT_MECHANICAL
  }

  forPause(pause: GuidedPause): string | undefined {

    if (pause.kind === 'paused') {
      const stage = /^paused stage=(\S*)/.exec(pause.text)?.[1] ?? ''
      return LoopBlockerGuide.STAGES.get(stage) ?? LoopBlockerGuide.NOT_MECHANICAL
    }
    if (LoopBlockerGuide.SILENT.has(pause.kind)) return undefined
    return LoopBlockerGuide.KINDS.get(pause.kind) ?? LoopBlockerGuide.NOT_MECHANICAL
  }
}
