/**
 * The super agent's main session, watched from DSH's own session events: which session it is, and which of its events are messages into or out of it.
 * DSH has no fixed main session: its web client opens sessions after DSH starts. So the main session is the first top-level session, not a judge, that
 * the owner writes in, or, after a restart, the session the running batch was agreed in (`adopt`); the sessions opened after it, such as a review
 * talk, are not part of the job and are not watched.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { JudgeSessions } from './judge.ts'
import type { OwnerMessages } from './loop.ts'

/**
 * What the watcher tells the job: the main session's id once, with the folder that session works in when DSH says it, and each message in and out
 * (`FactoryJob` in `job.ts`).
 */
export interface MainSessionJob {
  noteMainSession(id: string, folder?: string): Promise<void>
  messageIn(from: string, text: string): Promise<void>
  messageOut(to: string, text: string): Promise<void>
}

/**
 * Watches every session event and passes the main session's messages to the job.
 * - Into it: a message the owner wrote (`source.kind` `user`) or a subagent's closing report (`subagent-settled`). The other kinds are context
 *   that DSH or a plugin adds to a turn, and are left out.
 * - What the owner wrote is also kept, newest `KEPT` messages, in memory only: the loop runner records an owner's answer only from these
 *   (`OwnerMessages`), so a message a plugin steered in, or words the model made up, never count as the owner's.
 * - Out of it: the reply of each turn, which is the turn's last assistant text, told when the turn ends. A step that only calls tools has no text.
 */
export class MainSessionWatch implements OwnerMessages {
  /** How many of the owner's newest messages are kept for `typedSince`. */
  static readonly KEPT = 50
  /** Who a message into the main session is from, by the kind of its source. */
  static readonly SENDERS: Readonly<Record<string, string>> = { 'user': 'owner', 'subagent-settled': 'subagent' }
  /** Whom the main session's replies go to. */
  static readonly OWNER = 'owner'
  private main: string | undefined
  /** Whether the job was told the main session's folder: an adopted session is known by its id only, until its first message. */
  private folderTold = false
  /** The newest text of the turn under way, by turn number. */
  private readonly replies = new Map<number, string>()
  /** The owner's newest messages in the main session, oldest first, with the time each came in. */
  private readonly typed: { id: number; at: number; text: string }[] = []
  private typedCount = 0
  constructor(private readonly job: MainSessionJob, private readonly now: () => number = Date.now) {}

  /** The messages the owner typed in the main session at or after `since`, oldest first. Kept in memory only: a restart of DSH empties them. */
  typedSince(since: number): readonly { id: number; text: string }[] {
    return this.typed.filter(message => message.at >= since).map(({ id, text }) => ({ id, text }))
  }

  /** The main session's id, once the owner has written in it or it was adopted; `undefined` before. */
  get mainSession(): string | undefined { return this.main }

  /**
   * Takes `id` as the main session when none is known yet: after a restart, the session the batch was agreed in (`LoopRunner.restore`), so the
   * replies it gives to the loop watcher's news are recorded before the owner writes again. A main session already known is kept.
   */
  adopt(id: string): void {
    if (this.main !== undefined) return
    this.main = id
    void this.job.noteMainSession(id)
  }

  install(ctx: Pick<Context, 'on'>): void {
    ctx.on('session/event', (session, event) => { this.observe(session, event) })
  }

  private observe(session: Session, event: SessionEvent): void {
    if (event.type === 'user/message') this.received(session, event.data)
    else if (session.id !== this.main) return
    else if (event.type === 'assistant/message') {
      const text = MainSessionWatch.textOf(event.data.message.content)
      if (text !== '') this.replies.set(event.data.turn, text)
    } else if (event.type === 'turn/end') {
      const text = this.replies.get(event.data.turn)
      this.replies.delete(event.data.turn)
      if (text !== undefined) void this.job.messageOut(MainSessionWatch.OWNER, text)
    }
  }
  private received(session: Session, message: Extract<SessionEvent, { type: 'user/message' }>['data']): void {
    const kind = (message.source as { kind?: unknown } | undefined)?.kind
    const fresh = this.main === undefined && kind === 'user' && MainSessionWatch.candidate(session)
    if (fresh) this.main = session.id
    if (session.id === this.main && !this.folderTold) {
      const folder = MainSessionWatch.folderOf(session)
      // Told once a folder was sent: a session whose first event carries none is asked again at its next message.
      this.folderTold = folder !== undefined
      // An adopted session was already noted by its id: it is noted again only to add its folder.
      if (fresh || folder !== undefined) void this.job.noteMainSession(session.id, folder)
    }
    const from = typeof kind === 'string' ? MainSessionWatch.SENDERS[kind] : undefined
    if (session.id !== this.main || from === undefined) return
    const text = MainSessionWatch.textOf(message.content)
    if (kind === 'user') {
      this.typed.push({ id: ++this.typedCount, at: this.now(), text })
      if (this.typed.length > MainSessionWatch.KEPT) this.typed.shift()
    }
    void this.job.messageIn(from, text)
  }
  /**
   * Whether a session could be the main one: top-level, and not one of the factory's judges. Top-level is DSH's own test, `(delegationDepth ?? 0) > 0`
   * being a delegated one: a session DSH reloads from disk after a restart carries `delegationDepth: 0` in its header, and must still count.
   */
  private static candidate(session: Session): boolean {
    const header = session.header as { origin?: string; delegationDepth?: number } | undefined
    return header?.origin !== 'subagent' && (header?.delegationDepth ?? 0) === 0 && !session.id.startsWith(JudgeSessions.PREFIX)
  }
  /** The folder a session was created in, from its header (`cwd`): DSH groups its sessions by project, so this is the session's project. */
  private static folderOf(session: Session): string | undefined {
    const cwd = (session.header as { cwd?: unknown } | undefined)?.cwd
    return typeof cwd === 'string' && cwd !== '' ? cwd : undefined
  }
  /** The text blocks of a message, joined by line breaks; tool calls and reasoning are left out. */
  private static textOf(content: readonly unknown[]): string {
    return content.flatMap(block => {
      const { type, text } = block as { type?: unknown; text?: unknown }
      return type === 'text' && typeof text === 'string' ? [text] : []
    }).join('\n').trim()
  }
}
