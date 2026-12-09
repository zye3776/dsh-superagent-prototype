/**
 * The report on the batch (the factory's architecture AD-12, story 8.12): what the super agent answers when the owner asks "report" in its dsh session.
 * The loop runner gathers the sources (`LoopRunner.report`): the batch the job agreed and when, each epic's tickets (`tickets.py status`), the open run's
 * `bmad-loop status --json`, the commits that finish a story (`git log`: bmad-loop's merge commits, or its in-place story commits when the project
 * works without branches), the loop decisions (`loop-decisions.jsonl`), the handover sessions the
 * document-managing skill started (`handovers.jsonl`) and the tabs Orca has open (`orca terminal list`). This file only turns them into text, in a fixed
 * order: the figures, then what needs the owner (a technical fork that waits for them first, with its question, its options and the reason), then what was built and merged, what is running, what is left, and every decision in one line.
 * No report file is kept: the text is the tool's answer, and the super agent's reply to the owner is the job log's `message_out` line.
 */
import { LOOP_WAIT_PREFIX, isOwnerWait, waitAnsweredBy, type LoopDecision } from './records.ts'

/** One ticket of an epic, as `tickets.py status <epic>` lists it. */
export interface ReportTicket { ref: string; title: string; status: string; state: string; hitl: boolean }
/** One epic of the batch and its tickets; `tickets` is left out when the ticket script could not be read. */
export interface ReportEpic { epic: string; tickets?: ReportTicket[] }
/**
 * A story bmad-loop finished, read from a commit's subject. Either its merge commit (`Merge bmad-loop/<run>/<epic>/<story> into <branch> …`), which names
 * the run and the epic, or, in a project whose `.bmad-loop/policy.toml` sets `[scm] isolation = "none"` (bmad-loop works in place and makes no branch
 * and no merge), its in-place story commit (`story <story>: implemented and reviewed via bmad-loop`), which names only the story: `inPlace` marks it,
 * and the report finds its epic from the batch's tickets.
 */
export interface ReportMerge { sha: string; at: string; run?: string; epic?: string; story: string; inPlace?: true }
/** A handover session the document-managing skill started, and whether Orca still shows its tab (`undefined` when Orca could not be read). */
export interface ReportHandover { orcaId: string; worktree: string; ts: string; open: boolean | undefined }
/** A tab the loop runner opened and has not closed, what it is for, and whether Orca still shows it. */
export interface ReportTab { handle: string; what: string; open: boolean | undefined }
/** The open run: its id (when known), its epic, and its `status --json` (left out when it could not be read). */
export interface ReportRun { run?: string; epic: string; status?: Record<string, unknown> }

/** Everything the report is built from. A source that could not be read is left out and named in `unread`. */
export interface ReportSources {
  batch: readonly string[]
  /** When the batch was agreed: the `ts` of its `batch_agreed` job log line. Only what came after it is this batch's. */
  agreedAt: string
  /** Whether the owner stopped the batch since. */
  stopped: boolean
  epics: ReportEpic[]
  live?: ReportRun
  helper?: { number: number; handle: string }
  merges?: ReportMerge[]
  decisions?: LoopDecision[]
  handovers?: ReportHandover[]
  tabs: ReportTab[]
  /** Each source that could not be read, with why, in the runner's words. */
  unread: string[]
}

/** The report's figures, as its first line gives them. */
export interface ReportFigures { merged: number; running: number; left: number; decisions: number; needsOwner: number }
export interface BatchReport { text: string; figures: ReportFigures }

/** Builds the report's text from its sources. */
export class LoopReport {
  static readonly NO_BATCH = 'No batch has been agreed in this job yet, so there is nothing to report.'
  static readonly NONE = '- none'
  /** The longest piece of a decision or a reason a one-line entry shows. */
  static readonly LINE_CHARS = 200
  /**
   * The first sentence of the reason of a wait for a technical fork the worker could not settle (architecture AD-15); the loop runner's
   * `OWNER_WHY.fork` is this text. A wait whose reason starts with it is listed first, whole.
   */
  static readonly FORK_WHY = 'A technical fork the worker could not settle went to the owner (AD-15).'
  /** What a decision's `contradicts` entry calls for: the planning document's BMad skill (principle 8), by what the entry names. */
  static readonly FOLLOW_UPS: readonly { test: RegExp; text: string }[] = [
    { test: /\bPRD\b/i, text: 'update the PRD through bmad-prd' },
    { test: /architecture|\bAD-\d+/i, text: 'update the architecture through bmad-architecture' },
  ]
  static readonly OTHER_FOLLOW_UP = 'replan the tickets through bmad-agent-po (Sofia)'
  /** The ticket states (`tickets.py`'s `STATE_OF`) of a story that is handed in, done or dropped: neither left nor the owner's to build. */
  static readonly SETTLED_STATES: readonly string[] = ['review', 'done', 'dropped']
  /** A merge commit's subject as bmad-loop writes it. */
  static readonly MERGE = /^Merge bmad-loop\/([^/\s]+)\/([^/\s]+)\/(\S+) into \S+/
  /**
   * An in-place story commit's subject as bmad-loop 0.13.2 writes it (`_base_commit_message` in its `engine.py`): "and reviewed" is there when review
   * is on, and " (awaiting operator)" ends it when the story still owes the operator an action.
   */
  static readonly IN_PLACE = /^story (\S+): implemented(?: and reviewed)? via bmad-loop(?: \(awaiting operator\))?$/

  /** The follow-up one contradicted line calls for. */
  static followUp(contradicted: string): string {
    return LoopReport.FOLLOW_UPS.find(each => each.test.test(contradicted))?.text ?? LoopReport.OTHER_FOLLOW_UP
  }

  /**
   * One line of `git log --format=%H%x09%cI%x09%s` read as a story bmad-loop finished: its merge commit, or its in-place story commit;
   * `undefined` for any other commit.
   */
  static mergeOf(line: string): ReportMerge | undefined {
    const [sha, at, subject] = line.split('\t')
    if (sha === undefined || at === undefined || subject === undefined) return undefined
    const merge = LoopReport.MERGE.exec(subject)
    if (merge !== null) return { sha, at, run: merge[1]!, epic: merge[2]!, story: merge[3]! }
    const inPlace = LoopReport.IN_PLACE.exec(subject)
    return inPlace === null ? undefined : { sha, at, story: inPlace[1]!, inPlace: true }
  }

  static build(sources: ReportSources): BatchReport {
    const after = (ts: string) => { const at = Date.parse(ts); return !Number.isNaN(at) && at >= Date.parse(sources.agreedAt) }
    const inBatch = (epic: string) => sources.batch.includes(epic)
    const key = (epic: string, story: string) => `${epic}\u0000${story}`

    // An in-place story commit does not name its epic: it is the one batch epic that has a ticket with that story's ref. None, or more than one, and the
    // commit is not counted, since nothing says whose story it is.
    const epicOf = (merge: ReportMerge) => {
      if (merge.epic !== undefined) return merge.epic
      const holders = sources.epics.filter(each => inBatch(each.epic) && each.tickets?.some(ticket => ticket.ref === merge.story) === true)
      return holders.length === 1 ? holders[0]!.epic : undefined
    }
    // Built and merged: each story of the batch bmad-loop merged, or committed in place, since the batch was agreed, once, oldest first.
    const merged = new Map<string, ReportMerge & { epic: string }>()
    for (const merge of [...sources.merges ?? []].reverse()) {
      const epic = epicOf(merge)
      if (epic !== undefined && inBatch(epic) && after(merge.at)) merged.set(key(epic, merge.story), { ...merge, epic })
    }
    const title = (epic: string, story: string) => sources.epics.find(each => each.epic === epic)?.tickets?.find(ticket => ticket.ref === story)?.title

    // Running: the open run's tasks that are not merged yet, each with its phase (an escalated one too: it is still the run's).
    const listed = sources.live?.status?.tasks
    const tasks = (Array.isArray(listed) ? listed as Record<string, unknown>[] : [])
      .filter(task => typeof task.story_key === 'string' && !merged.has(key(sources.live!.epic, task.story_key)))
    const inRun = new Set(tasks.map(task => task.story_key as string))
    const running = tasks.length

    // Decisions of this batch, oldest first; a wait is open until an answer names it.
    const decisions = (sources.decisions ?? []).filter(line => inBatch(line.epic) && after(line.ts))
    const answered = new Set(decisions.map(line => waitAnsweredBy(line)).filter((id): id is string => id !== undefined))
    const openWaits = decisions.filter(line => isOwnerWait(line) && !answered.has(line.decision_id))

    // Left, and the stories marked for a person.
    const left: string[] = []
    const hitl: string[] = []
    const needsOwner: string[] = []
    for (const epic of sources.epics) {
      if (epic.tickets === undefined) continue
      for (const ticket of epic.tickets) {
        // Merged in this batch, or handed in, done or dropped: not left, and not the owner's to build.
        const settled = merged.has(key(epic.epic, ticket.ref)) || LoopReport.SETTLED_STATES.includes(ticket.state)
        if (ticket.hitl && !settled) {
          const wait = openWaits.find(line => line.epic === epic.epic && line.story === ticket.ref && !LoopReport.isForkWait(line))
          hitl.push(`- Story ${ticket.ref} of ${epic.epic}, "${ticket.title}", needs a person's hand (hitl): it is yours to build.${wait === undefined ? '' : ` Its question ${wait.decision_id} waits for your answer.`}`)
        }
        if (!settled && !(sources.live?.epic === epic.epic && inRun.has(ticket.ref))) {
          left.push(`- ${ticket.ref} of ${epic.epic}: ${ticket.title}${ticket.hitl ? ' (hitl)' : ''}`)
        }
      }
    }
    // A technical fork that waits for the owner comes first, whole: the story, the question, every option and the reason, none of it cut short.
    for (const wait of openWaits.filter(line => LoopReport.isForkWait(line))) {
      needsOwner.push(`- Technical fork, question ${wait.decision_id}${wait.story === null ? '' : ` on story ${wait.story}`} of ${wait.epic}: ${LoopReport.whole(LoopReport.asked(wait))}`
        + ` Options: ${wait.options.map(option => LoopReport.whole(option)).join(' | ')}. Why it is yours: ${LoopReport.whole(wait.reason)}`)
    }
    for (const wait of openWaits) {
      if (LoopReport.isForkWait(wait)) continue
      if (hitl.some(text => text.includes(` ${wait.decision_id} `))) continue
      needsOwner.push(`- Question ${wait.decision_id}${wait.story === null ? '' : ` on story ${wait.story}`} of ${wait.epic}${wait.critical ? ' (critical)' : ''}: ${LoopReport.question(wait)} Why it is yours: ${LoopReport.firstSentence(wait.reason)}`)
    }
    for (const line of decisions.filter(each => each.contradicts.length > 0)) {
      const follow = line.contradicts.map(each => `"${LoopReport.short(each)}": ${LoopReport.followUp(each)}`).join('; ')
      needsOwner.push(`- Decision ${line.decision_id}${line.story === null ? '' : ` on story ${line.story}`} of ${line.epic} goes against the plans: ${LoopReport.short(line.choice)} Follow-up: ${follow}. The super agent changes no planning document.`)
    }
    needsOwner.push(...hitl)
    const handovers = (sources.handovers ?? []).filter(each => after(each.ts))
    for (const each of handovers.filter(one => one.open !== false)) {
      needsOwner.push(`- A /bmad session waits for you in Orca (tab ${each.orcaId}, ${each.worktree}), handed over at ${LoopReport.when(each.ts)}${each.open === undefined ? '; whether it is still open could not be read' : ''}.`)
    }

    const figures: ReportFigures = { merged: merged.size, running, left: left.length, decisions: decisions.length, needsOwner: needsOwner.length }
    const text = [
      // The figures line comes first (story 8.12); what could not be read stays right under it, then which batch this is.
      `Built and merged: ${figures.merged} · Running: ${figures.running} · Left: ${figures.left} · Decisions: ${figures.decisions} · Needs you: ${figures.needsOwner}`,
      ...sources.unread.map(each => `Could not read: ${each}; the figures leave it out.`),
      `Report on the batch ${sources.batch.join(', ')}, agreed ${LoopReport.when(sources.agreedAt)} UTC${sources.stopped ? ' (the owner stopped it since)' : ''}; every time is UTC.`,
      '', 'Needs you:', ...LoopReport.orNone(needsOwner),
      '', 'Built and merged:', ...LoopReport.orNone([...merged.values()].map(merge => {
        const named = title(merge.epic, merge.story)
        return `- ${merge.story} of ${merge.epic}${named === undefined ? '' : `: ${named}`} (${merge.inPlace === true ? 'commit' : 'merge'} ${merge.sha.slice(0, 7)}, ${LoopReport.when(merge.at)})`
      })),
      '', 'Running:', ...LoopReport.running(sources, tasks, handovers),
      '', 'Left:', ...LoopReport.orNone(left),
      '', 'Decisions:', ...LoopReport.orNone(decisions.map(line => LoopReport.decisionLine(line))),
    ].join('\n')
    return { text, figures }
  }

  /** One decision in one line: when, who, which story, the choice (a wait's question) and the first sentence of the reason. */
  static decisionLine(line: LoopDecision): string {
    const who = line.by === 'owner' ? 'owner' : 'super agent'
    const what = isOwnerWait(line) ? `asks the owner: ${LoopReport.question(line)}` : LoopReport.short(line.choice)
    const marks = [line.critical ? 'critical' : '', line.contradicts.length > 0 ? 'contradicts the plans' : ''].filter(Boolean)
    return `- ${LoopReport.when(line.ts)} · ${who} · ${line.story === null ? 'whole run' : `story ${line.story}`} · ${what} — ${LoopReport.firstSentence(line.reason)}${marks.length === 0 ? '' : ` [${marks.join(', ')}]`} (${line.decision_id})`
  }

  private static running(sources: ReportSources, tasks: Record<string, unknown>[], handovers: ReportHandover[]): string[] {
    const lines: string[] = []
    const live = sources.live
    if (live === undefined) lines.push(sources.stopped ? '- No run is open; the owner stopped the batch.' : '- No run is open.')
    else {
      const status = live.status
      let state = 'its status could not be read'
      if (status !== undefined) {
        state = status.crashed === true ? `crashed${typeof status.crash_error === 'string' ? `: ${LoopReport.short(status.crash_error)}` : ''}`
          : status.finished === true ? 'finished' : status.stopped === true ? 'stopped'
          : typeof status.paused_stage === 'string' && status.paused_stage !== ''
            ? `paused at ${status.paused_stage}${typeof status.paused_story_key === 'string' ? ` on story ${status.paused_story_key}` : ''}${typeof status.paused_reason === 'string' ? `: ${LoopReport.short(status.paused_reason.split('\n')[0]!)}` : ''}`
            : String(status.status ?? 'running')
      }
      lines.push(`- Run ${live.run ?? '(id not known yet)'} of ${live.epic}: ${state}.`)
      for (const task of tasks) {
        const ticket = task.ticket as { title?: unknown } | undefined
        lines.push(`  - ${task.story_key as string}${typeof ticket?.title === 'string' ? ` ${ticket.title}` : ''}: ${String(task.phase ?? 'unknown')}`)
      }
    }
    if (sources.helper !== undefined) lines.push(`- Helper ${sources.helper.number} is at work (Orca tab ${sources.helper.handle}).`)
    for (const tab of sources.tabs) lines.push(`- Orca tab ${tab.handle}, ${tab.what}: ${tab.open === undefined ? 'whether it is open could not be read' : tab.open ? 'open' : 'no longer open'}.`)
    const closed = handovers.filter(each => each.open === false).length
    if (closed > 0) lines.push(`- Handover sessions since the batch was agreed that are closed now: ${closed}.`)
    return lines
  }

  /** Whether the wait `line` is for a technical fork that went to the owner: its reason starts with `FORK_WHY`. */
  static isForkWait(line: Pick<LoopDecision, 'by' | 'choice' | 'reason'>): boolean {
    return isOwnerWait(line) && line.reason.startsWith(LoopReport.FORK_WHY)
  }

  /** A wait's question as it was recorded, without the words that mark the line as a wait. */
  private static asked(wait: LoopDecision): string { return wait.choice.startsWith(LOOP_WAIT_PREFIX) ? wait.choice.slice(LOOP_WAIT_PREFIX.length) : wait.choice }
  private static question(wait: LoopDecision): string { return LoopReport.short(LoopReport.asked(wait)) }
  /** A text on one line, whole: line breaks become spaces and nothing is cut. */
  private static whole(text: string): string { return text.replace(/\s+/g, ' ').trim() }
  private static orNone(lines: string[]): string[] { return lines.length === 0 ? [LoopReport.NONE] : lines }
  /** A time in UTC, to the minute: git gives commits in the machine's zone, the records give UTC. */
  private static when(ts: string): string {
    const at = Date.parse(ts)
    return (Number.isNaN(at) ? ts : new Date(at).toISOString()).slice(0, 16).replace('T', ' ')
  }
  private static short(text: string): string {
    const one = LoopReport.whole(text)
    return one.length <= LoopReport.LINE_CHARS ? one : `${one.slice(0, LoopReport.LINE_CHARS - 1)}…`
  }
  private static firstSentence(text: string): string {
    const one = text.replace(/\s+/g, ' ').trim()
    const end = /^(.+?[.!?])(?:\s|$)/.exec(one)?.[1] ?? one
    return LoopReport.short(end)
  }
}
