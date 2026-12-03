/**
 * The owner's "Test environments" page, served at `/environments` on DSH's web server: what the factory's test environment server lends out right now,
 * for every project together. The four figures (running; idle, can be taken back; waiting; free for new environments), one bar for the whole Mac's memory
 * with the memory always kept free as its own hatched part, the table of running environments, and the waiting line with why each request waits.
 * Beside them, the detail panel: for a selected environment its facts, its log lines and up to five earlier environments for the same worktree and app;
 * with nothing selected, recent activity of every project and one line of today's totals. Each row has one action, Close.
 * It refreshes itself every 5 seconds: its one script fetches `/environments/part` (with `?env=<id>` while a row is selected) and swaps the content in,
 * without moving focus or scroll.
 *
 * It reads the ledger the managers of every project share and each project's log, `.factory/environments.jsonl`, and runs no container command. Its one
 * write is Close: `POST /environments/close` passes the request, with the shared token that no agent session holds, to that project's manager over its
 * socket; the manager closes the environment whatever its holders. The ledger's and the log's shapes, where they live, and the socket's messages come
 * from the factory's built contract, `lib/dist/environments.js`, found beside the configured `recordsModule` (`lib/dist/jobLog.js`), so the page reads
 * and asks exactly as the managers expect (factory architecture AD-13, AD-19).
 * It is protected exactly as `/review` is: loopback only, no foreign Origin, and DSH's own sign-in (`ReviewAccess`, `ReviewSignIn`).
 * The page loads nothing from anywhere else and brings no colours of its own: its style names DSH's design tokens, with the review page's fallbacks.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { randomBytes } from 'node:crypto'
import { open, readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createConnection } from 'node:net'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ReviewAccess, ReviewPage, ReviewRefusal, ReviewSignIn } from './review.ts'

/** One running or starting copy, as the ledger has it (factory `lib/environments.script.ts`, `LedgerCopy`). */
export interface LedgerCopy {
  env_id: string; project: string; app: string; worktree: string; state: 'starting' | 'running'; holders: string[]; size_mib: number
  started_at: string; last_used_at: string; address?: string; used_mib?: number; cpu_percent?: number; peak_mib?: number
}
/** One request in the waiting line (`LedgerPlace`). */
export interface LedgerPlace { project: string; app: string; worktree: string; holder: string; size_mib: number; joined_at: string; last_asked_at: string }
/** The Mac's memory and the limits a manager last decided by, written on its heartbeat (`LedgerFigures`). */
export interface LedgerFigures { measured_at: string; total_mib: number; available_mib: number; keep_free_mib: number; idle_seconds: number; idle_seconds_when_waiting: number }
/** A manager's row (`LedgerManager`): the page reads only which projects have one. */
export interface LedgerManager { project: string }
/** The parts of the ledger this page shows. */
export interface LedgerState { version: 1; copies: LedgerCopy[]; line: LedgerPlace[]; managers?: LedgerManager[]; figures?: LedgerFigures }
/** One line of a project's `environments.jsonl` (factory `EnvironmentLogLine`); a line leaves out the fields its event does not have. */
export interface EnvironmentLogLine {
  ts: string; project: string; event: 'ask' | 'open' | 'close' | 'refuse' | 'full'; env_id?: string; app: string; worktree: string; holder?: string
  address?: string; position?: number; size_mib?: number; available_mib?: number; reserved_mib?: number; reason?: string; peak_mib?: number; lived_seconds?: number
}
/** One project's log as the page read it: its checked lines, oldest first, or `unreadable` when the file is there but could not be read. */
export interface ProjectLog { project: string; lines: EnvironmentLogLine[]; unreadable: boolean }
/** Where the page reads the projects' logs from. */
export interface LogSource { read(projects: readonly string[]): Promise<ProjectLog[]> }
/** What a close asked of a manager came to: closed, refused with its reason, or no answer at all. */
export type CloseOutcome = { kind: 'closed' } | { kind: 'refused'; reason: string } | { kind: 'silent' }
/** Who passes the page's Close to a project's manager. */
export interface CloseSender { close(project: string, envId: string): Promise<CloseOutcome> }

/** What one read of the ledger found: no ledger yet, one the page cannot read, or the ledger. */
export type LedgerRead = { kind: 'none' } | { kind: 'broken' } | { kind: 'ledger'; ledger: LedgerState }
/** Where the page reads the ledger from. */
export interface LedgerSource { read(): Promise<LedgerRead> }

/** The parts of the factory's built contract the page uses. */
export interface ContractModule {
  Ledger?: { check?: (value: unknown) => LedgerState }
  StateFolder?: new () => { ledgerPath(): string; socketPath?: (mainCheckout: string) => string }
  EnvironmentLog?: { FILE?: string; checkLine?: (value: unknown) => EnvironmentLogLine }
  EnvironmentSocket?: { VERSION?: number }
  EnvironmentAnswers?: { check?: (request: 'close', value: unknown) => { state: 'closed'; env_id: string } | { state: 'refused'; reason: string } }
}

/**
 * Reads the ledger through the factory's built contract: the module's `StateFolder` says where the ledger is (it honours the factory's
 * `ZEES_TEST_ENVIRONMENTS_DIR`), and its `Ledger.check` refuses anything not in the agreed shape. A module that cannot be loaded is tried again on the
 * next read.
 */
export class EnvironmentsLedger implements LedgerSource {
  /** The built contract's file name, beside the job log's built file. */
  static readonly MODULE = 'environments.js'
  private loaded: ContractModule | undefined
  constructor(readonly modulePath: string | undefined) {}

  /** The ledger of the contract file beside `recordsModule` (`lib/dist/jobLog.js`); none when that is not configured. */
  static beside(recordsModule: string | undefined): EnvironmentsLedger {
    return new EnvironmentsLedger(recordsModule === undefined || recordsModule === '' ? undefined : join(dirname(recordsModule), EnvironmentsLedger.MODULE))
  }

  async read(): Promise<LedgerRead> {
    const contract = await this.contract()
    if (contract?.Ledger?.check === undefined || contract.StateFolder === undefined) return { kind: 'broken' }
    let text: string
    try { text = await readFile(new contract.StateFolder().ledgerPath(), 'utf8') }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'none' } : { kind: 'broken' } }
    try { return { kind: 'ledger', ledger: contract.Ledger.check(JSON.parse(text)) } }
    catch { return { kind: 'broken' } }
  }

  /** The built contract, loaded once; `undefined` while it cannot be loaded. */
  async contract(): Promise<ContractModule | undefined> {
    if (this.loaded !== undefined) return this.loaded
    if (this.modulePath === undefined || !isAbsolute(this.modulePath)) return undefined
    try { this.loaded = await import(pathToFileURL(this.modulePath).href) as ContractModule }
    catch { return undefined }
    return this.loaded
  }
}

/**
 * Reads each project's `.factory/environments.jsonl`: the last `TAIL_BYTES` of it, each line checked with the contract's `EnvironmentLog.checkLine`. A line
 * the contract refuses (such as one still being written) is left out; a missing file is a project with no lines; any other failure marks the log
 * unreadable, and the panel says so. The projects are the ones the ledger names plus the plugin's configured `projects`.
 */
export class EnvironmentsLogs implements LogSource {
  static readonly TAIL_BYTES = 1024 * 1024
  constructor(private readonly ledger: EnvironmentsLedger, private readonly configured: readonly string[] = []) {}

  async read(projects: readonly string[]): Promise<ProjectLog[]> {
    const contract = await this.ledger.contract()
    const check = contract?.EnvironmentLog?.checkLine
    const file = contract?.EnvironmentLog?.FILE
    const all = [...new Set([...projects, ...this.configured])].filter(project => isAbsolute(project))
    return Promise.all(all.map(async project => {
      if (check === undefined || file === undefined) return { project, lines: [], unreadable: true }
      try { return { project, lines: EnvironmentsLogs.parse(await EnvironmentsLogs.tail(join(project, '.factory', file)), check), unreadable: false } }
      catch (error) { return { project, lines: [], unreadable: (error as NodeJS.ErrnoException).code !== 'ENOENT' } }
    }))
  }

  /** The file's last `TAIL_BYTES`, starting at a whole line. */
  private static async tail(path: string): Promise<string> {
    const handle = await open(path, 'r')
    try {
      const { size } = await handle.stat()
      const start = Math.max(0, size - EnvironmentsLogs.TAIL_BYTES)
      const bytes = Buffer.alloc(size - start)
      await handle.read(bytes, 0, bytes.length, start)
      const text = bytes.toString('utf8')
      return start === 0 ? text : text.slice(text.indexOf('\n') + 1)
    } finally { await handle.close() }
  }

  private static parse(text: string, check: (value: unknown) => EnvironmentLogLine): EnvironmentLogLine[] {
    const lines: EnvironmentLogLine[] = []
    for (const raw of text.split('\n')) {
      if (raw.trim() === '') continue
      try { lines.push(check(JSON.parse(raw))) } catch { /* not a line of the agreed shape: left out */ }
    }
    return lines
  }
}

/**
 * Passes the page's Close to a project's manager: one JSON line on the manager's unix socket (the contract's `StateFolder#socketPath`), carrying the
 * shared token, and one JSON line back, checked with the contract's `EnvironmentAnswers.check`. A socket that is missing, refuses, or stays silent for
 * `TIMEOUT_MS` (a stop takes seconds) is `silent`.
 */
export class EnvironmentsCloser implements CloseSender {
  static readonly TIMEOUT_MS = 30_000
  constructor(private readonly ledger: EnvironmentsLedger, private readonly tokens: { read(): string | undefined }, private readonly timeoutMs = EnvironmentsCloser.TIMEOUT_MS) {}

  async close(project: string, envId: string): Promise<CloseOutcome> {
    const contract = await this.ledger.contract()
    const version = contract?.EnvironmentSocket?.VERSION, check = contract?.EnvironmentAnswers?.check
    if (contract?.StateFolder === undefined || version === undefined || check === undefined) return { kind: 'refused', reason: 'the test environment records could not be read' }
    const token = this.tokens.read()
    if (token === undefined) return { kind: 'refused', reason: 'there is no usable shared token on this Mac' }
    let path: string | undefined
    try { path = new contract.StateFolder().socketPath?.(project) } catch { return { kind: 'silent' } }
    if (path === undefined) return { kind: 'refused', reason: 'the test environment records could not be read' }
    const reply = await this.exchange(path, `${JSON.stringify({ version, type: 'close', env_id: envId, token })}\n`)
    if (reply === undefined) return { kind: 'silent' }
    try {
      const answer = check('close', JSON.parse(reply))
      return answer.state === 'closed' ? { kind: 'closed' } : { kind: 'refused', reason: answer.reason }
    } catch { return { kind: 'refused', reason: 'the server\'s answer was not in the agreed shape' } }
  }

  /** Writes one line and resolves with the first line back, or `undefined` when there is none in time. */
  private exchange(path: string, line: string): Promise<string | undefined> {
    return new Promise(resolve => {
      let buffer = '', done = false
      const socket = createConnection(path)
      const finish = (value: string | undefined) => { if (done) return; done = true; clearTimeout(timer); socket.destroy(); resolve(value) }
      const timer = setTimeout(() => { finish(undefined) }, this.timeoutMs)
      socket.setEncoding('utf8')
      socket.on('connect', () => { socket.write(line) })
      socket.on('data', (chunk: string) => { buffer += chunk; const end = buffer.indexOf('\n'); if (end !== -1) finish(buffer.slice(0, end)) })
      socket.on('error', () => { finish(undefined) })
      socket.on('close', () => { finish(buffer === '' ? undefined : buffer) })
    })
  }
}

/** The four parts of the memory bar, left to right, in MiB; they add up to the Mac's memory. */
export interface MemoryParts { total: number; other: number; held: number; free: number; kept: number }
/** How a running environment is doing: in use, idle (with when it closes), or still starting. */
export type CopyMood = 'in-use' | 'idle' | 'starting'
/** One row of the running table, in words. */
export interface RunningRow {
  envId: string; app: string; worktree: string; project: string; mood: CopyMood; state: string; address?: string; usedMib?: number; sizeMib: number
  cpuPercent?: number; lastUsed: string
}
/** One row of the waiting line, in words. */
export interface WaitingRow { position: number; app: string; worktree: string; project: string; reason: string; waited: string }

/**
 * What the page shows for one ledger at one moment: the figures, the memory bar's parts and both lists, in words. Pure: no file, no clock of its own.
 * An environment is "in use" when it was asked for in the last `IN_USE_SECONDS`. It can be taken back once nobody asked for it past the shorter idle
 * limit while the head of the line does not fit, or past the longer one otherwise: the ones the server would close next, as the managers decide.
 */
export class EnvironmentsView {
  static readonly IN_USE_SECONDS = 60
  /** Figures measured longer ago than this are from a server that is no longer beating (a manager writes them every 5 seconds). */
  static readonly STALE_SECONDS = 30
  readonly running: number
  readonly idle: number
  readonly waiting: number
  /** What a new environment could still take, never below zero; `undefined` before a manager wrote the Mac's figures. */
  readonly freeMib: number | undefined
  readonly memory: MemoryParts | undefined
  /** When the Mac's figures were measured, in words, once they are older than `STALE_SECONDS`; `undefined` while they are current. */
  readonly measured: string | undefined
  readonly rows: RunningRow[]
  readonly line: WaitingRow[]

  constructor(readonly ledger: LedgerState, readonly now: Date) {
    const figures = ledger.figures
    const unused = (copy: LedgerCopy) => Math.max(0, Math.floor((now.getTime() - Date.parse(copy.last_used_at)) / 1000))
    const reserved = ledger.copies.reduce((sum, copy) => sum + EnvironmentsView.reserveOf(copy), 0)
    const used = ledger.copies.reduce((sum, copy) => sum + (copy.state === 'running' ? copy.used_mib ?? 0 : 0), 0)
    // What a new environment could take before the kept-free memory is touched; below zero when the budget is used up.
    const room = figures === undefined ? undefined : figures.available_mib - reserved - figures.keep_free_mib
    // The managers close early only while the head of the line does not fit.
    const head = ledger.line[0]
    const headWaits = head !== undefined && room !== undefined && room < head.size_mib
    const limit = figures === undefined ? undefined : headWaits ? figures.idle_seconds_when_waiting : figures.idle_seconds
    const age = figures === undefined ? 0 : Math.floor((now.getTime() - Date.parse(figures.measured_at)) / 1000)
    this.measured = figures !== undefined && age > EnvironmentsView.STALE_SECONDS ? EnvironmentsView.ago(figures.measured_at, now) : undefined
    this.running = ledger.copies.length
    this.idle = limit === undefined ? 0 : ledger.copies.filter(copy => copy.state === 'running' && unused(copy) > limit).length
    this.waiting = ledger.line.length
    this.freeMib = room === undefined ? undefined : Math.max(0, room)
    if (figures !== undefined && room !== undefined) {
      const held = used + reserved, free = Math.max(0, room), kept = figures.keep_free_mib
      this.memory = { total: figures.total_mib, other: Math.max(0, figures.total_mib - held - free - kept), held, free, kept }
    }
    this.rows = [...ledger.copies].sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at)).map(copy => {
      const idleFor = unused(copy)
      let mood: CopyMood = 'in-use', state = 'in use'
      if (copy.state === 'starting') { mood = 'starting'; state = 'starting' }
      else if (idleFor > EnvironmentsView.IN_USE_SECONDS) {
        mood = 'idle'
        state = limit === undefined ? 'idle' : limit - idleFor > 0 ? `idle, closes in ${EnvironmentsView.span(limit - idleFor)}` : 'idle, closing'
      }
      return {
        envId: copy.env_id, app: copy.app, worktree: basename(copy.worktree), project: basename(copy.project), mood, state, sizeMib: copy.size_mib,
        lastUsed: EnvironmentsView.ago(copy.last_used_at, now),
        ...(copy.address === undefined ? {} : { address: copy.address }), ...(copy.used_mib === undefined ? {} : { usedMib: copy.used_mib }),
        ...(copy.cpu_percent === undefined ? {} : { cpuPercent: copy.cpu_percent }),
      }
    })
    // The soonest an idle environment is closed for the head of the line, in seconds; `undefined` when none will be.
    const closings = figures === undefined ? [] : ledger.copies.filter(copy => copy.state === 'running').map(copy => figures.idle_seconds_when_waiting - unused(copy))
    const soonest = closings.length === 0 ? undefined : Math.min(...closings)
    this.line = ledger.line.map((place, index) => ({
      position: index + 1, app: place.app, worktree: basename(place.worktree), project: basename(place.project),
      reason: EnvironmentsView.reasonOf(place, index, room, soonest), waited: EnvironmentsView.span(Math.max(0, Math.floor((now.getTime() - Date.parse(place.joined_at)) / 1000))),
    }))
  }

  /** Why a request waits, in one or two sentences. Only the head of the line is let in; the others wait behind it. */
  private static reasonOf(place: LedgerPlace, index: number, room: number | undefined, soonest: number | undefined): string {
    const needs = `Needs ${place.size_mib} MiB`
    if (index > 0) return `${needs}; waits behind ${index} earlier request${index === 1 ? '' : 's'}.`
    if (room === undefined) return `${needs}.`
    if (room >= place.size_mib) return `${needs}; it fits and starts when the server next checks.`
    const free = `${needs}; ${EnvironmentsView.gb(Math.max(0, room))} is free for new environments.`
    if (soonest === undefined) return free
    return soonest > 0 ? `${free} An idle environment closes in ${EnvironmentsView.span(soonest)}.` : `${free} An idle environment is being closed.`
  }

  /** What a copy holds: all of its size until it runs and has been measured, else what it uses and may still grow into (factory `Copy.reserveOf` plus its use). */
  private static reserveOf(copy: LedgerCopy): number {
    return copy.state === 'starting' || copy.used_mib === undefined ? copy.size_mib : Math.max(0, copy.size_mib - copy.used_mib)
  }

  /** A size in GB with one decimal, without a trailing ".0": "0.3 GB", "2 GB". */
  static gb(mib: number): string {
    const value = (mib / 1024).toFixed(1)
    return `${value.endsWith('.0') ? value.slice(0, -2) : value} GB`
  }

  /** A length of time in words: "40 s", "1 min 20 s" under five minutes, "6 min" under an hour, then "2 h 5 min". */
  static span(seconds: number): string {
    if (seconds < 60) return `${seconds} s`
    const minutes = Math.floor(seconds / 60)
    if (minutes < 5) return seconds % 60 === 0 ? `${minutes} min` : `${minutes} min ${seconds % 60} s`
    if (minutes < 60) return `${minutes} min`
    return `${Math.floor(minutes / 60)} h ${minutes % 60} min`
  }

  /** When something happened: relative under an hour ("20 s ago"), the clock time after ("10:51"), with the day when it was not today ("1 Dec 14:02"). */
  static ago(ts: string, now: Date): string {
    const seconds = Math.max(0, Math.floor((now.getTime() - Date.parse(ts)) / 1000))
    if (seconds < 3600) return `${EnvironmentsView.span(seconds)} ago`
    const at = new Date(ts)
    const clock = at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false })
    return at.toDateString() === now.toDateString() ? clock : `${at.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${clock}`
  }
}

/** One log line in words: when, the event word, and one line of text. */
export interface LogEntry { when: string; event: string; text: string; project?: string }
/** One earlier environment of the same worktree and app: when it closed, and how long it lived, its peak and why it closed, in words. */
export interface HistoryEntry { when: string; text: string }
/** What the detail panel shows for a selected environment, running or gone. */
export interface SelectedPanel {
  kind: 'selected'; envId: string; app: string; worktree: string
  /** Label and value pairs; empty for an environment that has gone. */
  facts: [string, string][]
  /** The environment's address, when it runs and has one. */
  address?: string
  /** "This environment was closed at 10:51 (idle)." for one that has gone; `undefined` while it runs. */
  gone?: string
  log: LogEntry[]; history: HistoryEntry[]; unreadable: string[]
}
/** What the detail panel shows with nothing selected. */
export interface ActivityPanel { kind: 'activity'; today: string; recent: LogEntry[]; unreadable: string[] }

/**
 * What the detail panel says, from the ledger, the projects' logs and the selected environment. Pure: no file, no clock of its own. The words are the
 * page's own (its EXPERIENCE.md, Voice and Tone).
 */
export class EnvironmentsPanel {
  /** The close reasons in the page's words; a lost manager counts as a stopped server. */
  static readonly REASONS: Record<string, string> = {
    handed_back: 'handed back', idle: 'idle', idle_waiting: 'idle, someone was waiting', owner: 'closed by you', failed: 'failed to start',
    manager_stop: 'server stopped', manager_lost: 'server stopped',
  }
  static readonly RECENT = 10
  static readonly HISTORY = 5
  static readonly LOG = 50

  /** The panel for `selected`, or the recent activity when nothing is selected. */
  static of(view: EnvironmentsView, logs: readonly ProjectLog[], selected: string | undefined): SelectedPanel | ActivityPanel {
    const unreadable = (of: readonly ProjectLog[]) => of.filter(log => log.unreadable).map(log => `The log of ${basename(log.project)} could not be read.`)
    if (selected === undefined) return { kind: 'activity', today: EnvironmentsPanel.today(logs, view.now), recent: EnvironmentsPanel.recent(logs, view.now), unreadable: unreadable(logs) }
    const copy = view.ledger.copies.find(each => each.env_id === selected)
    const own = logs.filter(log => copy === undefined ? log.lines.some(line => line.env_id === selected) : log.project === copy.project)
    const lines = own.flatMap(log => log.lines)
    const log = lines.filter(line => line.env_id === selected).slice(-EnvironmentsPanel.LOG).map(line => EnvironmentsPanel.entry(line, view.now))
    const closed = [...lines].reverse().find(line => line.event === 'close' && line.env_id === selected)
    const first = copy ?? lines.find(line => line.env_id === selected)
    // Earlier means closed before the selected environment started: a gone one's later successors are not its history.
    const started = first === undefined ? 0 : Date.parse(copy?.started_at ?? (first as EnvironmentLogLine).ts)
    const history = first === undefined ? [] : lines.filter(line => line.event === 'close' && line.env_id !== selected && line.app === first.app && line.worktree === first.worktree
      && Date.parse(line.ts) < started)
      .reverse().slice(0, EnvironmentsPanel.HISTORY).map(line => ({ when: EnvironmentsView.ago(line.ts, view.now), text: EnvironmentsPanel.closeText(line) }))
    const base = { kind: 'selected' as const, envId: selected, app: first?.app ?? selected, worktree: first === undefined ? '' : basename(first.worktree), log, history, unreadable: unreadable(own) }
    if (copy === undefined) {
      const gone = closed === undefined ? 'This environment was closed.'
        : `This environment was closed at ${EnvironmentsPanel.clock(closed.ts)} (${EnvironmentsPanel.REASONS[closed.reason ?? ''] ?? closed.reason}).`
      return { ...base, facts: [], gone }
    }
    const row = view.rows.find(each => each.envId === selected)!
    const memory = `${copy.used_mib === undefined ? '–' : copy.used_mib} of ${copy.size_mib} MiB${copy.peak_mib === undefined ? '' : ` · peak ${copy.peak_mib} MiB`}`
    const facts: [string, string][] = [['Project', basename(copy.project)], ['Worktree', basename(copy.worktree)], ['State', row.state], ['Memory', memory],
      ['CPU', copy.cpu_percent === undefined ? '–' : `${Math.round(copy.cpu_percent)}%`], ['Started', EnvironmentsView.ago(copy.started_at, view.now)],
      ['Last used', row.lastUsed], ['Asked by', `${copy.holders.length} session${copy.holders.length === 1 ? '' : 's'}`], ['Environment', copy.env_id]]
    return { ...base, facts, ...(copy.address === undefined ? {} : { address: copy.address }) }
  }

  /** One line of text for a log line: what happened, with the memory figures an open or full line carries. */
  static text(line: EnvironmentLogLine): string {
    const gb = EnvironmentsView.gb
    const figures = line.available_mib === undefined || line.reserved_mib === undefined ? '' : ` · ${gb(line.available_mib)} available, ${gb(line.reserved_mib)} reserved`
    switch (line.event) {
      case 'ask': return `asked by ${line.holder ?? 'a session'}`
      case 'open': return `opened at ${(line.address ?? '').replace(/^http:\/\//, '').replace(/\/$/, '')} · ${line.size_mib ?? 0} MiB${figures}`
      case 'full': return `full, place ${line.position ?? 0} · needs ${line.size_mib ?? 0} MiB${figures}`
      case 'refuse': return line.reason ?? ''
      case 'close': return EnvironmentsPanel.closeText(line)
    }
  }

  /** "idle · lived 12 min · peak 640 MiB" */
  static closeText(line: EnvironmentLogLine): string {
    return [EnvironmentsPanel.REASONS[line.reason ?? ''] ?? line.reason ?? 'closed', `lived ${EnvironmentsView.span(line.lived_seconds ?? 0)}`,
      ...(line.peak_mib === undefined ? [] : [`peak ${line.peak_mib} MiB`])].join(' · ')
  }

  /**
   * Today's totals on the server's local day: environments opened, the longest wait (from a holder's first `full` for a worktree and app to its next
   * `open` of them), and environments closed as idle.
   */
  static today(logs: readonly ProjectLog[], now: Date): string {
    const day = now.toDateString()
    let opened = 0, idle = 0, longest = -1
    for (const log of logs) {
      const waiting = new Map<string, number>()
      for (const line of log.lines) {
        const at = Date.parse(line.ts), key = `${line.holder ?? ''}\u0000${line.app}\u0000${line.worktree}`
        if (line.event === 'full' && !waiting.has(key)) waiting.set(key, at)
        const today = new Date(at).toDateString() === day
        if (line.event === 'open') {
          const since = waiting.get(key)
          waiting.delete(key)
          if (today) { opened += 1; if (since !== undefined) longest = Math.max(longest, Math.floor((at - since) / 1000)) }
        }
        if (today && line.event === 'close' && (line.reason === 'idle' || line.reason === 'idle_waiting')) idle += 1
      }
    }
    return `Today: opened ${opened} · longest wait ${longest < 0 ? '–' : EnvironmentsView.span(longest)} · closed idle ${idle}`
  }

  private static recent(logs: readonly ProjectLog[], now: Date): LogEntry[] {
    return logs.flatMap(log => log.lines).sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts)).slice(-EnvironmentsPanel.RECENT)
      .map(line => ({ ...EnvironmentsPanel.entry(line, now), project: basename(line.project) }))
  }

  private static entry(line: EnvironmentLogLine, now: Date): LogEntry {
    return { when: EnvironmentsView.ago(line.ts, now), event: line.event, text: EnvironmentsPanel.text(line) }
  }

  /** The clock time of `ts` on this Mac: "10:51". */
  private static clock(ts: string): string {
    return new Date(ts).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false })
  }
}

/** Builds the page's HTML. Every text from the ledger and the logs is escaped before it goes into the page. */
export class EnvironmentsPage {
  static readonly TITLE = 'Test environments'
  static readonly SIGNED_OUT = 'Open dsh first, then use its Test environments link.'
  static readonly NONE_STARTED = 'No test environment has been started on this Mac yet.'
  static readonly UNREADABLE = 'The test environment records could not be read.'
  static readonly NOTHING_RUNNING = 'No test environment is running. Agents start one by asking the test environment server.'
  static readonly NOBODY_WAITING = 'Nobody is waiting.'
  static readonly NO_FIGURES = 'The Mac\'s memory figures appear once a test environment server has run.'
  static readonly NO_ACTIVITY = 'Nothing has happened yet.'
  static readonly NO_LOG = 'No log lines yet.'
  static readonly NO_HISTORY = 'None.'
  static readonly NOT_ANSWERED = 'the server did not answer.'
  static readonly JUST_NOW = 'updated just now'
  static readonly REFRESH_MS = 5000

  private static token(name: string, light: string, dark: string): string { return `var(--dsw-alias-${name}, light-dark(${light}, ${dark}))` }
  private static readonly INK = EnvironmentsPage.token('label-primary', '#1b1c1f', '#eceef2')
  private static readonly INK2 = EnvironmentsPage.token('label-secondary', '#55585f', '#b3b7bf')
  private static readonly INK3 = EnvironmentsPage.token('label-tertiary', '#7c8088', '#8b9099')
  private static readonly LINE = EnvironmentsPage.token('border-l3', '#e3e5e9', '#2e3138')
  private static readonly LINE2 = EnvironmentsPage.token('border-l2', '#cfd2d8', '#3d414a')
  private static readonly BG = EnvironmentsPage.token('bg-layer-1', '#ffffff', '#17181c')
  private static readonly WELL = EnvironmentsPage.token('bg-module-platform', '#f1f2f5', '#24262c')
  private static readonly HOVER = EnvironmentsPage.token('interactive-bg-hover', '#eceef2', '#2a2d34')
  private static readonly BRAND = EnvironmentsPage.token('brand-primary', '#3b5bdb', '#7c93f5')
  private static readonly OK = EnvironmentsPage.token('state-success-primary', '#2b8a3e', '#69db7c')
  private static readonly LINK = EnvironmentsPage.token('link', '#3b5bdb', '#7c93f5')
  private static readonly MONO = 'var(--ds-font-family-code, ui-monospace, Menlo, monospace)'
  private static readonly HATCH = `repeating-linear-gradient(45deg, ${EnvironmentsPage.LINE2} 0 3px, transparent 3px 6px)`
  /** The look: a 44px top bar, then one area that scrolls on its own. Sizes from the page's DESIGN.md; the rest is the review page's. */
  private static readonly STYLE = [
    ':root { color-scheme: light dark; }',
    ':root[data-theme="light"] { color-scheme: light; }',
    ':root[data-theme="dark"] { color-scheme: dark; }',
    '* { box-sizing: border-box; }',
    'html, body { height: 100%; margin: 0; }',
    `body { display: flex; flex-direction: column; font: 13px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; color: ${EnvironmentsPage.INK}; background: ${EnvironmentsPage.BG}; }`,
    `a { color: ${EnvironmentsPage.LINK}; }`,
    `:focus-visible { outline: 2px solid ${EnvironmentsPage.BRAND}; outline-offset: 2px; }`,
    `.top { display: flex; align-items: center; gap: 12px; flex: none; height: 44px; padding: 0 16px 0 10px; border-bottom: 1px solid ${EnvironmentsPage.LINE}; }`,
    'h1 { margin: 0; font-size: 13px; font-weight: 600; }',
    `.home { display: flex; align-items: center; justify-content: center; width: 28px; height: 28px; border-radius: 6px; color: ${EnvironmentsPage.INK2}; }`,
    `.home:hover { color: ${EnvironmentsPage.INK}; background: ${EnvironmentsPage.HOVER}; }`,
    `.age { margin-left: auto; color: ${EnvironmentsPage.INK3}; font-size: 12px; }`,
    'main { flex: 1; min-height: 0; overflow: auto; }',
    'main > p { margin: 16px; }',
    // Two areas side by side that scroll on their own: the lists, never under 560px, and the 380px detail panel; under 1100px the panel goes below.
    '.cols { display: flex; height: 100%; }',
    '.left { flex: 1; min-width: 560px; overflow: auto; padding: 16px; }',
    '.left > section + section { margin-top: 20px; }',
    `.detail { flex: none; width: 380px; overflow: auto; padding: 16px; border-left: 1px solid ${EnvironmentsPage.LINE}; }`,
    '@media (max-width: 1100px) { .cols { display: block; height: auto; } .left, .detail { overflow: visible; } '
      + `.detail { width: auto; border-left: 0; border-top: 1px solid ${EnvironmentsPage.LINE}; } }`,
    'h3 { margin: 16px 0 6px; font-size: 12px; font-weight: 600; }',
    '.detail h2 { display: flex; align-items: center; gap: 6px; }',
    '.facts { display: grid; grid-template-columns: max-content 1fr; gap: 4px 12px; margin: 8px 0 0; }',
    `.facts dt { color: ${EnvironmentsPage.INK2}; }`,
    '.facts dd { margin: 0; overflow-wrap: anywhere; }',
    '.log { margin: 0; padding: 0; list-style: none; }',
    '.log li { display: grid; grid-template-columns: 5.5em 1fr; gap: 0 8px; padding: 3px 0; }',
    `.log .when { color: ${EnvironmentsPage.INK3}; font-size: 12px; }`,
    '.log b { margin-right: 6px; }',
    '.today { margin-bottom: 8px; }',
    `tbody tr[data-env] { cursor: pointer; }`,
    `tbody tr[data-env]:hover { background: ${EnvironmentsPage.HOVER}; }`,
    `tbody tr.selected { background: ${EnvironmentsPage.WELL}; }`,
    `.close { padding: 3px 10px; font: inherit; font-size: 12px; color: ${EnvironmentsPage.INK}; background: transparent; border: 1px solid ${EnvironmentsPage.LINE2}; border-radius: 8px; cursor: pointer; }`,
    `.close:hover:not(:disabled) { background: ${EnvironmentsPage.HOVER}; }`,
    '.close:disabled { cursor: default; opacity: .6; }',
    `.note { font-size: 12px; color: ${EnvironmentsPage.INK2}; }`,
    '.note:empty { display: none; }',
    'h2 { margin: 0 0 8px; font-size: 13px; font-weight: 600; }',
    'p { margin: 0; }',
    `.quiet { color: ${EnvironmentsPage.INK2}; }`,
    '.figs { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; }',
    `.fig { padding: 10px 12px; border: 1px solid ${EnvironmentsPage.LINE}; border-radius: 8px; }`,
    '.fig .n { font-size: 22px; font-weight: 600; line-height: 1.2; }',
    `.fig .l { font-size: 12px; color: ${EnvironmentsPage.INK2}; }`,
    `.bar { display: block; width: 100%; height: 22px; border: 1px solid ${EnvironmentsPage.LINE2}; border-radius: 6px; overflow: hidden; }`,
    '.bar svg { display: block; width: 100%; height: 100%; }',
    `.seg-other { fill: ${EnvironmentsPage.INK3}; fill-opacity: .45; }`,
    `.seg-held { fill: ${EnvironmentsPage.BRAND}; }`,
    // The free part's colour is close to the page's in a dark theme, so it carries a thin outline to stay visible.
    `.seg-free { fill: ${EnvironmentsPage.WELL}; stroke: ${EnvironmentsPage.INK3}; stroke-width: 1; stroke-opacity: .6; }`,
    `.hatch-line { stroke: ${EnvironmentsPage.LINE2}; stroke-width: 3; }`,
    `.legend { display: flex; flex-wrap: wrap; gap: 4px 16px; margin-top: 6px; color: ${EnvironmentsPage.INK2}; font-size: 12px; }`,
    '.stale { margin-top: 6px; font-size: 12px; }',
    '.key { display: inline-block; width: 10px; height: 10px; margin-right: 6px; border-radius: 2px; vertical-align: -1px; }',
    `.key-other { background: ${EnvironmentsPage.INK3}; opacity: .45; }`,
    `.key-held { background: ${EnvironmentsPage.BRAND}; }`,
    `.key-free { background: ${EnvironmentsPage.WELL}; border: 1px solid ${EnvironmentsPage.INK3}; }`,
    `.key-kept { background: ${EnvironmentsPage.HATCH}; border: 1px solid ${EnvironmentsPage.LINE2}; }`,
    'table { width: 100%; border-collapse: collapse; }',
    `th { padding: 6px 8px; text-align: left; font-size: 12px; font-weight: 500; color: ${EnvironmentsPage.INK2}; border-bottom: 1px solid ${EnvironmentsPage.LINE}; }`,
    `td { padding: 8px; vertical-align: top; border-bottom: 1px solid ${EnvironmentsPage.LINE}; }`,
    '.name { display: flex; align-items: center; gap: 6px; font-weight: 600; }',
    `.sub { font-size: 12px; color: ${EnvironmentsPage.INK2}; }`,
    '.dot { flex: none; width: 8px; height: 8px; border-radius: 9999px; }',
    `.dot-in-use { background: ${EnvironmentsPage.OK}; }`,
    `.dot-idle, .dot-starting { border: 1.5px solid ${EnvironmentsPage.INK3}; }`,
    `.mono { font-family: ${EnvironmentsPage.MONO}; font-size: 12px; }`,
    `.mini { display: block; width: 100%; max-width: 120px; height: 3px; margin-top: 4px; border-radius: 9999px; background: ${EnvironmentsPage.WELL}; overflow: hidden; }`,
    `.mini rect { fill: ${EnvironmentsPage.BRAND}; }`,
    '.pos { width: 2.5em; font-weight: 600; }',
    '.hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }',
    '@media (max-width: 700px) { .col-project, .col-cpu { display: none; } .left { min-width: 0; } }',
  ].join('\n')

  /** `nonce` is the one-time word the answer's content security policy allows the style and the scripts to carry. */
  constructor(private readonly nonce: string) {}

  /** As the review page: nothing loads but the one style and the scripts with the nonce, and the page talks only to its own web server. */
  policy(): string {
    return `default-src 'none'; style-src 'nonce-${this.nonce}'; script-src 'nonce-${this.nonce}'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`
  }

  /** The whole page for what one read of the ledger found, with the script that refreshes it. */
  page(read: LedgerRead, now: Date, logs: readonly ProjectLog[] = []): string {
    return this.document(`<main id="now">${EnvironmentsPage.part(read, now, logs)}</main>`, true)
  }

  /** The page of a browser not signed in to DSH: one line, and nothing else. */
  signedOut(): string { return this.document(`<main><p>${ReviewPage.escape(EnvironmentsPage.SIGNED_OUT)}</p></main>`, false, false) }

  /** A page that says one thing, such as a refusal. */
  notice(text: string): string { return this.document(`<main><p>${ReviewPage.escape(text)}</p></main>`) }

  /**
   * The content of the page's main area, which the refresh swaps in: on the left the figures, memory bar, running table and waiting line, on the right
   * the detail panel for `selected` (or the recent activity); or one line when there is no ledger to show.
   */
  static part(read: LedgerRead, now: Date, logs: readonly ProjectLog[] = [], selected?: string): string {
    if (read.kind === 'none') return `<p class="quiet">${EnvironmentsPage.NONE_STARTED}</p>`
    if (read.kind === 'broken') return `<p class="quiet">${EnvironmentsPage.UNREADABLE}</p>`
    const view = new EnvironmentsView(read.ledger, now)
    const left = [EnvironmentsPage.figures(view), EnvironmentsPage.memory(view), EnvironmentsPage.running(view, selected), EnvironmentsPage.waitingLine(view)].join('\n')
    return `<div class="cols"><div class="left" id="left">
${left}
</div><aside class="detail" id="detail" aria-label="Details">${EnvironmentsPage.detail(EnvironmentsPanel.of(view, logs, selected))}</aside></div>`
  }

  /** The detail panel: a selected environment's facts, log and earlier environments, or the recent activity and today's totals. */
  private static detail(panel: SelectedPanel | ActivityPanel): string {
    const e = ReviewPage.escape
    const notes = panel.unreadable.map(text => `<p class="quiet">${e(text)}</p>`).join('')
    const log = (entries: LogEntry[], empty: string) => entries.length === 0 ? `<p class="quiet">${empty}</p>`
      : `<ol class="log">${entries.map(entry => `<li><span class="when">${e(entry.when)}</span> <span><b>${e(entry.event)}</b> ${entry.project === undefined ? '' : `${e(entry.project)} · `}\
${e(entry.text)}</span></li>`).join('')}</ol>`
    if (panel.kind === 'activity') {
      return `<h2>Recent activity</h2><p class="today">${e(panel.today)}</p>${notes}${log(panel.recent, EnvironmentsPage.NO_ACTIVITY)}`
    }
    const facts = panel.facts.length === 0 ? '' : `<dl class="facts">${panel.facts.map(([label, value]) => `<dt>${e(label)}</dt><dd>${label === 'Environment' ? `<span class="mono">${e(value)}</span>` : e(value)}</dd>`)
      .join('')}${panel.address === undefined ? '' : `<dt>Address</dt><dd>${EnvironmentsPage.link(panel.address, `detail-${panel.envId}`)}</dd>`}</dl>`
    const history = panel.history.length === 0 ? `<p class="quiet">${EnvironmentsPage.NO_HISTORY}</p>`
      : `<ol class="log">${panel.history.map(entry => `<li><span class="when">${e(entry.when)}</span> <span>${e(entry.text)}</span></li>`).join('')}</ol>`
    return `<h2>${e(panel.app)}</h2>${panel.worktree === '' ? '' : `<p class="sub">${e(panel.worktree)}</p>`}${panel.gone === undefined ? '' : `<p class="gone">${e(panel.gone)}</p>`}\
${facts}${notes}<h3>Log</h3>${log(panel.log, EnvironmentsPage.NO_LOG)}<h3>Earlier, same worktree and app</h3>${history}`
  }

  private static figures(view: EnvironmentsView): string {
    const tile = (n: string, label: string) => `<div class="fig"><div class="n">${n}</div><div class="l">${label}</div></div>`
    return `<section class="figs" role="group" aria-label="Summary">${tile(String(view.running), 'running')}${tile(String(view.idle), 'idle, can be taken back')}\
${tile(String(view.waiting), 'waiting')}${tile(view.freeMib === undefined ? '–' : EnvironmentsView.gb(view.freeMib), 'free for new environments')}</section>`
  }

  /** The memory bar: four parts left to right, the kept-free part always last and hatched; a legend with each part's size; a text label for all four. */
  private static memory(view: EnvironmentsView): string {
    const parts = view.memory
    if (parts === undefined) return `<section aria-label="Memory on this Mac"><h2>Memory on this Mac</h2><p class="quiet">${EnvironmentsPage.NO_FIGURES}</p></section>`
    const gb = EnvironmentsView.gb
    const named: [string, string, number][] = [['other', 'macOS and other apps', parts.other], ['held', 'held for environments', parts.held],
      ['free', 'free for new', parts.free], ['kept', 'always kept free', parts.kept]]
    const label = `${gb(parts.other)} used by macOS and other apps, ${gb(parts.held)} held for environments, ${gb(parts.free)} free for new environments, ${gb(parts.kept)} always kept free`
    let x = 0
    const rects = named.map(([key, , mib]) => {
      const width = parts.total === 0 ? 0 : (mib / parts.total) * 100
      const rect = `<rect class="seg-${key}" data-part="${key}" x="${x.toFixed(3)}%" width="${width.toFixed(3)}%" height="100%"${key === 'kept' ? ' fill="url(#kept-hatch)"' : ''}/>`
      x += width
      return rect
    }).join('')
    const hatch = '<defs><pattern id="kept-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line class="hatch-line" x1="0" y1="0" x2="0" y2="6"/></pattern></defs>'
    const legend = named.map(([key, name, mib]) => `<span data-legend="${key}"><span class="key key-${key}"></span>${name} ${gb(mib)}</span>`).join('')
    return `<section aria-label="Memory on this Mac"><h2>Memory on this Mac · ${gb(parts.total)}</h2>
<div class="bar" role="img" aria-label="${ReviewPage.escape(label)}"><svg aria-hidden="true">${hatch}${rects}</svg></div>
<div class="legend">${legend}</div>${view.measured === undefined ? '' : `
<p class="quiet stale">Measured ${ReviewPage.escape(view.measured)}, when a test environment server last ran.</p>`}</section>`
  }

  private static running(view: EnvironmentsView, selected?: string): string {
    if (view.rows.length === 0) return `<section aria-label="Running"><h2>Running</h2><p class="quiet">${EnvironmentsPage.NOTHING_RUNNING}</p></section>`
    const e = ReviewPage.escape
    const rows = view.rows.map(row => {
      const address = row.address === undefined ? '<span class="quiet">–</span>' : EnvironmentsPage.link(row.address, row.envId)
      const width = row.usedMib === undefined || row.sizeMib === 0 ? 0 : Math.min(100, (row.usedMib / row.sizeMib) * 100)
      const memory = `${row.usedMib === undefined ? '–' : row.usedMib} of ${row.sizeMib} MiB<svg class="mini" aria-hidden="true"><rect width="${width.toFixed(1)}%" height="100%"/></svg>`
      const cpu = row.cpuPercent === undefined ? '–' : `${Math.round(row.cpuPercent)}%`
      const chosen = row.envId === selected
      // A starting environment cannot be closed yet: its manager is still opening it.
      const close = row.mood === 'starting' ? '' : `<button type="button" class="close" data-close="${e(row.envId)}" data-key="close-${e(row.envId)}">Close</button>`
      return `<tr data-env="${e(row.envId)}" data-key="row-${e(row.envId)}" tabindex="0" aria-selected="${chosen}"${chosen ? ' class="selected"' : ''}>\
<td><div class="name"><span class="dot dot-${row.mood}"></span>${e(row.app)}</div><div class="sub">${e(row.worktree)} · ${e(row.state)}</div>\
<div class="note" data-note="${e(row.envId)}"></div></td>\
<td class="col-project">${e(row.project)}</td><td>${address}</td><td>${memory}</td><td class="col-cpu">${cpu}</td><td>${e(row.lastUsed)}</td><td>${close}</td></tr>`
    }).join('\n')
    return `<section aria-label="Running"><h2>Running</h2><table>
<thead><tr><th scope="col">Environment</th><th scope="col" class="col-project">Project</th><th scope="col">Address</th><th scope="col">Memory</th>\
<th scope="col" class="col-cpu">CPU</th><th scope="col">Last used</th><th scope="col"><span class="hidden">Action</span></th></tr></thead>
<tbody>
${rows}
</tbody></table></section>`
  }

  /** The address as a link that opens the environment in a new tab, when it is one on this Mac; otherwise as plain text. */
  private static link(address: string, key: string): string {
    const e = ReviewPage.escape
    const local = /^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}\/?$/.exec(address)
    const shown = address.replace(/^http:\/\//, '').replace(/\/$/, '')
    if (local === null) return `<span class="mono">${e(shown)}</span>`
    return `<a class="mono" href="${e(address)}" target="_blank" rel="noopener noreferrer" data-key="address-${e(key)}">${e(shown)}</a>`
  }

  private static waitingLine(view: EnvironmentsView): string {
    if (view.line.length === 0) return `<section aria-label="Waiting"><h2>Waiting</h2><p class="quiet">${EnvironmentsPage.NOBODY_WAITING}</p></section>`
    const e = ReviewPage.escape
    const rows = view.line.map(row => `<tr><td class="pos">${row.position}</td><td><div class="name">${e(row.app)}</div><div class="sub">${e(row.worktree)} · ${e(row.project)}</div></td>\
<td>${e(row.reason)}</td><td>${e(row.waited)}</td></tr>`).join('\n')
    return `<section aria-label="Waiting"><h2>Waiting</h2><table>
<thead><tr><th scope="col">Place</th><th scope="col">Asked for</th><th scope="col">Why it waits</th><th scope="col">Waiting for</th></tr></thead>
<tbody>
${rows}
</tbody></table></section>`
  }

  /**
   * The page's one script. Every 5 seconds it fetches the main area's content (for the selected environment, if any) and swaps it in, keeping the focused
   * row, link or button (or the one after it when it left) and the scroll of each area. Every second it says how old the figures are; when a refresh
   * fails the last figures stay and it says "not refreshing". A click or Enter on a row selects it (a second click clears), Up and Down move between rows,
   * Escape clears. Close posts to `/environments/close`; the button reads "Closing…" until the row leaves, or comes back with the reason under the row.
   */
  static script(): string {
    return `(() => {
  const main = document.getElementById('now'), age = document.getElementById('age')
  if (!main || !age) return
  let at = Date.now(), failing = false, selected = null
  const closing = new Set(), notes = new Map()
  const span = s => s < 60 ? s + ' s' : Math.floor(s / 60) + ' min'
  const show = () => {
    const s = Math.max(0, Math.round((Date.now() - at) / 1000))
    age.textContent = (s < 2 ? ${JSON.stringify(EnvironmentsPage.JUST_NOW)} : 'updated ' + span(s) + ' ago') + (failing ? ' · not refreshing' : '')
  }
  const rows = () => [...main.querySelectorAll('tr[data-env]')]
  // What the server cannot know: which closes are under way and why one failed.
  const apply = () => {
    const present = new Set(rows().map(row => row.getAttribute('data-env')))
    for (const id of [...closing]) if (!present.has(id)) closing.delete(id)
    for (const button of main.querySelectorAll('button[data-close]')) {
      const id = button.getAttribute('data-close')
      button.disabled = closing.has(id); button.textContent = closing.has(id) ? 'Closing…' : 'Close'
    }
    for (const note of main.querySelectorAll('[data-note]')) note.textContent = notes.get(note.getAttribute('data-note')) || ''
  }
  const refresh = async () => {
    try {
      const path = ${JSON.stringify(EnvironmentsRoute.PART_PATH)} + (selected === null ? '' : '?env=' + encodeURIComponent(selected))
      const res = await fetch(path, { cache: 'no-store', credentials: 'same-origin' })
      if (!res.ok) throw new Error('status ' + res.status)
      const html = await res.text()
      const keyed = () => [...main.querySelectorAll('[data-key]')]
      const focused = document.activeElement
      const was = focused && main.contains(focused) ? keyed().indexOf(focused) : -1
      const key = was >= 0 ? focused.getAttribute('data-key') : null
      const scrolls = ['now', 'left', 'detail'].map(id => { const el = document.getElementById(id); return [id, el ? el.scrollTop : 0, el ? el.scrollLeft : 0] })
      main.innerHTML = html
      for (const [id, top, left] of scrolls) { const el = document.getElementById(id); if (el) { el.scrollTop = top; el.scrollLeft = left } }
      apply()
      if (key !== null) {
        const all = keyed(), same = all.find(el => el.getAttribute('data-key') === key)
        const next = same || all[Math.min(was, all.length - 1)]
        if (next) next.focus({ preventScroll: true })
      }
      at = Date.now(); failing = false
    } catch { failing = true }
    show()
  }
  const select = id => { selected = id; refresh() }
  const close = async id => {
    closing.add(id); notes.delete(id); apply()
    let reason = ${JSON.stringify(EnvironmentsPage.NOT_ANSWERED)}
    try {
      const res = await fetch(${JSON.stringify(EnvironmentsRoute.CLOSE_PATH)}, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ env_id: id }) })
      if (res.ok) { refresh(); return }
      try { const body = await res.json(); if (body && typeof body.error === 'string' && body.error !== '') reason = body.error } catch {}
    } catch {}
    closing.delete(id); notes.set(id, 'Could not close: ' + reason); apply()
  }
  main.addEventListener('click', event => {
    const button = event.target.closest('button[data-close]')
    if (button) { if (!button.disabled) close(button.getAttribute('data-close')); return }
    if (event.target.closest('a')) return
    const row = event.target.closest('tr[data-env]')
    if (row) { const id = row.getAttribute('data-env'); select(selected === id ? null : id) }
  })
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') { if (selected !== null) select(null); return }
    const row = event.target.closest && event.target.closest('tr[data-env]')
    if (!row || event.target !== row || !main.contains(row)) return
    if (event.key === 'Enter') { event.preventDefault(); select(row.getAttribute('data-env')) }
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const all = rows(), next = all[all.indexOf(row) + (event.key === 'ArrowDown' ? 1 : -1)]
      if (next) next.focus()
    }
  })
  setInterval(refresh, ${EnvironmentsPage.REFRESH_MS})
  setInterval(show, 1000)
  show()
})()`
  }

  private document(body: string, withScript = false, heading = true): string {
    const home = `<a class="home" href="/" aria-label="${ReviewPage.HOME}" title="${ReviewPage.HOME}"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" \
stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h5v-6h4v6h5V9.5"/></svg></a>`
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${EnvironmentsPage.TITLE}</title>
<script nonce="${this.nonce}">${ReviewPage.themeBoot()}</script>
<style nonce="${this.nonce}">
${EnvironmentsPage.STYLE}
</style>
</head>
<body>
${heading ? `<header class="top">${home}<h1>${EnvironmentsPage.TITLE}</h1>${withScript ? `<span id="age" class="age">${EnvironmentsPage.JUST_NOW}</span>` : ''}</header>\n` : ''}${body}
${withScript ? `<script nonce="${this.nonce}">${EnvironmentsPage.script()}</script>\n` : ''}</body>
</html>
`
  }
}

type EnvironmentsTarget = 'page' | 'part' | 'close'
/** DSH's web server route that skips DSH's own sign-in check: the page asks DSH's connection service itself, as `/review` does. */
type AnonymousRoute = { kind: 'exact'; path: string; auth: 'anonymous'; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }
/** The page's sources besides the ledger: the projects' logs and who passes Close on. */
export interface EnvironmentsParts { logs?: LogSource; closer?: CloseSender }

/**
 * Serves the page (`/environments`), the content its script refreshes (`/environments/part`, `?env=<id>` for the selected environment), both GET only,
 * and the page's Close (`POST /environments/close` with `{ env_id }`). Every request passes the review page's own checks (`ReviewAccess.admit`: a POST
 * must come from the page itself) and DSH's sign-in (`ReviewSignIn`) before anything is read or sent. Close takes the environment's project from the
 * ledger, never from the request, and answers 200 when the manager closed it, 409 with the manager's reason when it refused, 504 when it did not answer.
 */
export class EnvironmentsRoute {
  static readonly PATH = '/environments'
  static readonly PART_PATH = '/environments/part'
  static readonly CLOSE_PATH = '/environments/close'
  static readonly MAX_BODY_BYTES = 4096
  /** DSH's own sign-in; the plugin hands it DSH's connection service (`ReviewSignIn.use`). */
  readonly signIn = new ReviewSignIn()
  private readonly access = new ReviewAccess()
  private readonly logs: LogSource
  private readonly closer: CloseSender
  constructor(private readonly ledger: LedgerSource, private readonly now: () => Date = () => new Date(), parts: EnvironmentsParts = {}) {
    this.logs = parts.logs ?? { read: async () => [] }
    this.closer = parts.closer ?? { close: async () => ({ kind: 'refused', reason: 'closing is not set up on this page' }) }
  }

  /** Adds the page's three addresses to the web server and returns the function that removes them. */
  register(ctx: Context): () => void {
    if (ctx.webServer.host !== '127.0.0.1') throw new Error('The factory /environments page requires a loopback Web server')
    const targets: [string, EnvironmentsTarget][] = [[EnvironmentsRoute.PATH, 'page'], [EnvironmentsRoute.PART_PATH, 'part'], [EnvironmentsRoute.CLOSE_PATH, 'close']]
    const disposers = targets.map(([path, target]) => {
      const route: AnonymousRoute = { kind: 'exact', path, auth: 'anonymous', handler: (req, res) => this.handle(req, res, ctx.webServer.port, target) }
      return ctx.webServer.register(route)
    })
    return () => { for (const dispose of disposers) dispose() }
  }

  /** Answers one request. A refusal becomes its status, with the signed-out line or the refusal's own words; no ledger content is sent then. */
  async handle(req: IncomingMessage, res: ServerResponse, port: number, target: EnvironmentsTarget): Promise<void> {
    const page = new EnvironmentsPage(randomBytes(16).toString('base64'))
    const method = target === 'close' ? 'POST' : 'GET'
    try {
      this.access.admit(req, port)
      this.signIn.check(req)
      if (req.method !== method) throw Object.assign(new ReviewRefusal(405, `Only ${method} is allowed`), { allow: method })
      if (target === 'close') { await this.close(req, res); return }
      const read = await this.ledger.read()
      const now = this.now()
      const logs = read.kind === 'ledger' ? await this.logs.read(EnvironmentsRoute.projectsOf(read.ledger)) : []
      const selected = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('env') ?? undefined
      EnvironmentsRoute.send(res, 200, target === 'part' ? EnvironmentsPage.part(read, now, logs, selected === '' ? undefined : selected) : page.page(read, now, logs), page)
    } catch (error) {
      req.resume()
      if (res.headersSent) { res.destroy(); return }
      const refusal = error instanceof ReviewRefusal ? error : undefined
      const status = refusal?.status ?? 500, message = refusal?.message ?? 'The test environments page failed'
      const headers: Record<string, string> = status === 405 ? { allow: method } : {}
      if (target === 'close') { EnvironmentsRoute.sendJson(res, status, { error: message }, headers); return }
      EnvironmentsRoute.send(res, status, status === 401 ? page.signedOut() : page.notice(message), page, headers)
    }
  }

  /** `POST /environments/close`: finds the environment's project in the ledger and asks that project's manager to close it. */
  private async close(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let envId: unknown
    try { envId = (JSON.parse(await EnvironmentsRoute.readBody(req)) as { env_id?: unknown } | null)?.env_id } catch (error) {
      if (error instanceof ReviewRefusal) throw error
      throw new ReviewRefusal(400, 'The request is not JSON')
    }
    if (typeof envId !== 'string' || envId === '' || envId.length > 200) throw new ReviewRefusal(400, 'The request names no environment')
    const read = await this.ledger.read()
    if (read.kind !== 'ledger') throw new ReviewRefusal(409, 'the test environment records could not be read')
    const copy = read.ledger.copies.find(each => each.env_id === envId)
    if (copy === undefined) throw new ReviewRefusal(409, 'this environment is no longer running')
    const outcome = await this.closer.close(copy.project, envId)
    if (outcome.kind === 'closed') EnvironmentsRoute.sendJson(res, 200, { state: 'closed', env_id: envId })
    else if (outcome.kind === 'refused') EnvironmentsRoute.sendJson(res, 409, { error: outcome.reason })
    else EnvironmentsRoute.sendJson(res, 504, { error: EnvironmentsPage.NOT_ANSWERED })
  }

  /** Every project the ledger names: its copies', its waiting requests' and its managers'. */
  private static projectsOf(ledger: LedgerState): string[] {
    return [...new Set([...ledger.copies.map(copy => copy.project), ...ledger.line.map(place => place.project), ...(ledger.managers ?? []).map(row => row.project)])]
  }

  /** Reads the body as text, refusing one over `MAX_BODY_BYTES` with 413 (the rest is read and thrown away, as the review page does). */
  private static readBody(req: IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      const tooLarge = () => new ReviewRefusal(413, `Request exceeds ${EnvironmentsRoute.MAX_BODY_BYTES} bytes`)
      if (Number(req.headers['content-length']) > EnvironmentsRoute.MAX_BODY_BYTES) { req.resume(); reject(tooLarge()); return }
      let size = 0, chunks: Buffer[] | undefined = []
      req.on('data', (chunk: Buffer | string) => {
        if (!chunks) return
        const bytes = Buffer.from(chunk); size += bytes.length
        if (size > EnvironmentsRoute.MAX_BODY_BYTES) { chunks = undefined; reject(tooLarge()) } else chunks.push(bytes)
      })
      req.on('error', reject)
      req.on('end', () => { if (chunks) resolve(Buffer.concat(chunks).toString('utf8')) })
    })
  }

  /** Sends HTML with the review page's headers: its own nonce policy, no caching, no framing, no referrer to another site. */
  private static send(res: ServerResponse, status: number, html: string, page: EnvironmentsPage, headers: Record<string, string> = {}): void {
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin',
      'x-frame-options': 'DENY', 'content-security-policy': page.policy(), ...headers })
    res.end(html)
  }

  private static sendJson(res: ServerResponse, status: number, body: object, headers: Record<string, string> = {}): void {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers })
    res.end(JSON.stringify(body))
  }
}
