/**
 * The owner's "Test environments" page, served at `/environments` on DSH's web server: what the factory's test environment server lends out right now,
 * for every project together. The four figures (running; idle, can be taken back; waiting; free for new environments), one bar for the whole Mac's memory
 * with the memory always kept free as its own hatched part, the table of running environments, and the waiting line with why each request waits.
 * It refreshes itself every 5 seconds: its one script fetches `/environments/part` and swaps the content in, without moving focus or scroll.
 *
 * It reads one file, the ledger the managers of every project share, and nothing else: no log, no settings, no socket, and it runs no container command.
 * The ledger's shape and where it lives come from the factory's built contract, `lib/dist/environments.js`, found beside the configured `recordsModule`
 * (`lib/dist/jobLog.js`), so the page checks the ledger exactly as the managers do (factory architecture AD-13, AD-19).
 * It is protected exactly as `/review` is: loopback only, no foreign Origin, and DSH's own sign-in (`ReviewAccess`, `ReviewSignIn`).
 * The page loads nothing from anywhere else and brings no colours of its own: its style names DSH's design tokens, with the review page's fallbacks.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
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
/** The parts of the ledger this page shows. */
export interface LedgerState { version: 1; copies: LedgerCopy[]; line: LedgerPlace[]; figures?: LedgerFigures }

/** What one read of the ledger found: no ledger yet, one the page cannot read, or the ledger. */
export type LedgerRead = { kind: 'none' } | { kind: 'broken' } | { kind: 'ledger'; ledger: LedgerState }
/** Where the page reads the ledger from. */
export interface LedgerSource { read(): Promise<LedgerRead> }

/** The parts of the factory's built contract the page uses. */
interface ContractModule {
  Ledger?: { check?: (value: unknown) => LedgerState }
  StateFolder?: new () => { ledgerPath(): string }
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
    const contract = await this.load()
    if (contract?.Ledger?.check === undefined || contract.StateFolder === undefined) return { kind: 'broken' }
    let text: string
    try { text = await readFile(new contract.StateFolder().ledgerPath(), 'utf8') }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'none' } : { kind: 'broken' } }
    try { return { kind: 'ledger', ledger: contract.Ledger.check(JSON.parse(text)) } }
    catch { return { kind: 'broken' } }
  }

  private async load(): Promise<ContractModule | undefined> {
    if (this.loaded !== undefined) return this.loaded
    if (this.modulePath === undefined || !isAbsolute(this.modulePath)) return undefined
    try { this.loaded = await import(pathToFileURL(this.modulePath).href) as ContractModule }
    catch { return undefined }
    return this.loaded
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

  /** When something happened: relative under an hour ("20 s ago"), the clock time after ("10:51"). */
  static ago(ts: string, now: Date): string {
    const seconds = Math.max(0, Math.floor((now.getTime() - Date.parse(ts)) / 1000))
    if (seconds < 3600) return `${EnvironmentsView.span(seconds)} ago`
    return new Date(ts).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false })
  }
}

/** Builds the page's HTML. Every text from the ledger is escaped before it goes into the page. */
export class EnvironmentsPage {
  static readonly TITLE = 'Test environments'
  static readonly SIGNED_OUT = 'Open dsh first, then use its Test environments link.'
  static readonly NONE_STARTED = 'No test environment has been started on this Mac yet.'
  static readonly UNREADABLE = 'The test environment records could not be read.'
  static readonly NOTHING_RUNNING = 'No test environment is running. Agents start one by asking the test environment server.'
  static readonly NOBODY_WAITING = 'Nobody is waiting.'
  static readonly NO_FIGURES = 'The Mac\'s memory figures appear once a test environment server has run.'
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
    'main { flex: 1; min-height: 0; overflow: auto; padding: 16px; }',
    'main > * { min-width: 560px; }',
    'main > section + section { margin-top: 20px; }',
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
    '@media (max-width: 700px) { .col-project, .col-cpu { display: none; } main > * { min-width: 0; } }',
  ].join('\n')

  /** `nonce` is the one-time word the answer's content security policy allows the style and the scripts to carry. */
  constructor(private readonly nonce: string) {}

  /** As the review page: nothing loads but the one style and the scripts with the nonce, and the page talks only to its own web server. */
  policy(): string {
    return `default-src 'none'; style-src 'nonce-${this.nonce}'; script-src 'nonce-${this.nonce}'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`
  }

  /** The whole page for what one read of the ledger found, with the script that refreshes it. */
  page(read: LedgerRead, now: Date): string { return this.document(`<main id="now">${EnvironmentsPage.part(read, now)}</main>`, true) }

  /** The page of a browser not signed in to DSH: one line, and nothing else. */
  signedOut(): string { return this.document(`<main><p>${ReviewPage.escape(EnvironmentsPage.SIGNED_OUT)}</p></main>`, false, false) }

  /** A page that says one thing, such as a refusal. */
  notice(text: string): string { return this.document(`<main><p>${ReviewPage.escape(text)}</p></main>`) }

  /** The content of the page's main area, which the refresh swaps in: figures, memory bar, running table and waiting line, or one line. */
  static part(read: LedgerRead, now: Date): string {
    if (read.kind === 'none') return `<p class="quiet">${EnvironmentsPage.NONE_STARTED}</p>`
    if (read.kind === 'broken') return `<p class="quiet">${EnvironmentsPage.UNREADABLE}</p>`
    const view = new EnvironmentsView(read.ledger, now)
    return [EnvironmentsPage.figures(view), EnvironmentsPage.memory(view), EnvironmentsPage.running(view), EnvironmentsPage.waitingLine(view)].join('\n')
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

  private static running(view: EnvironmentsView): string {
    if (view.rows.length === 0) return `<section aria-label="Running"><h2>Running</h2><p class="quiet">${EnvironmentsPage.NOTHING_RUNNING}</p></section>`
    const e = ReviewPage.escape
    const rows = view.rows.map(row => {
      const address = row.address === undefined ? '<span class="quiet">–</span>' : EnvironmentsPage.link(row.address, row.envId)
      const width = row.usedMib === undefined || row.sizeMib === 0 ? 0 : Math.min(100, (row.usedMib / row.sizeMib) * 100)
      const memory = `${row.usedMib === undefined ? '–' : row.usedMib} of ${row.sizeMib} MiB<svg class="mini" aria-hidden="true"><rect width="${width.toFixed(1)}%" height="100%"/></svg>`
      const cpu = row.cpuPercent === undefined ? '–' : `${Math.round(row.cpuPercent)}%`
      return `<tr data-env="${e(row.envId)}"><td><div class="name"><span class="dot dot-${row.mood}"></span>${e(row.app)}</div><div class="sub">${e(row.worktree)} · ${e(row.state)}</div></td>\
<td class="col-project">${e(row.project)}</td><td>${address}</td><td>${memory}</td><td class="col-cpu">${cpu}</td><td>${e(row.lastUsed)}</td></tr>`
    }).join('\n')
    return `<section aria-label="Running"><h2>Running</h2><table>
<thead><tr><th scope="col">Environment</th><th scope="col" class="col-project">Project</th><th scope="col">Address</th><th scope="col">Memory</th>\
<th scope="col" class="col-cpu">CPU</th><th scope="col">Last used</th></tr></thead>
<tbody>
${rows}
</tbody></table></section>`
  }

  /** The address as a link that opens the environment in a new tab, when it is one on this Mac; otherwise as plain text. */
  private static link(address: string, envId: string): string {
    const e = ReviewPage.escape
    const local = /^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}\/?$/.exec(address)
    const shown = address.replace(/^http:\/\//, '').replace(/\/$/, '')
    if (local === null) return `<span class="mono">${e(shown)}</span>`
    return `<a class="mono" href="${e(address)}" target="_blank" rel="noopener noreferrer" data-key="address-${e(envId)}">${e(shown)}</a>`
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
   * The page's one script: every 5 seconds it fetches the main area's content and swaps it in, keeping the focused link (or the one after it when it
   * left) and the scroll position. Every second it says how old the figures are; when a refresh fails the last figures stay and it says "not refreshing".
   */
  static script(): string {
    return `(() => {
  const main = document.getElementById('now'), age = document.getElementById('age')
  if (!main || !age) return
  let at = Date.now(), failing = false
  const span = s => s < 60 ? s + ' s' : Math.floor(s / 60) + ' min'
  const show = () => {
    const s = Math.max(0, Math.round((Date.now() - at) / 1000))
    age.textContent = (s < 2 ? ${JSON.stringify(EnvironmentsPage.JUST_NOW)} : 'updated ' + span(s) + ' ago') + (failing ? ' · not refreshing' : '')
  }
  const refresh = async () => {
    try {
      const res = await fetch(${JSON.stringify(EnvironmentsRoute.PART_PATH)}, { cache: 'no-store', credentials: 'same-origin' })
      if (!res.ok) throw new Error('status ' + res.status)
      const html = await res.text()
      const keyed = () => [...main.querySelectorAll('[data-key]')]
      const focused = document.activeElement
      const was = focused && main.contains(focused) ? keyed().indexOf(focused) : -1
      const key = was >= 0 ? focused.getAttribute('data-key') : null
      const top = main.scrollTop, left = main.scrollLeft
      main.innerHTML = html
      main.scrollTop = top; main.scrollLeft = left
      if (key !== null) {
        const all = keyed(), same = all.find(el => el.getAttribute('data-key') === key)
        const next = same || all[Math.min(was, all.length - 1)]
        if (next) next.focus({ preventScroll: true })
      }
      at = Date.now(); failing = false
    } catch { failing = true }
    show()
  }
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

type EnvironmentsTarget = 'page' | 'part'
/** DSH's web server route that skips DSH's own sign-in check: the page asks DSH's connection service itself, as `/review` does. */
type AnonymousRoute = { kind: 'exact'; path: string; auth: 'anonymous'; handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> }

/**
 * Serves the page (`/environments`) and the content its script refreshes (`/environments/part`), both GET only. Every request passes the review page's
 * own checks (`ReviewAccess.admit`) and DSH's sign-in (`ReviewSignIn`) before the ledger is read.
 */
export class EnvironmentsRoute {
  static readonly PATH = '/environments'
  static readonly PART_PATH = '/environments/part'
  /** DSH's own sign-in; the plugin hands it DSH's connection service (`ReviewSignIn.use`). */
  readonly signIn = new ReviewSignIn()
  private readonly access = new ReviewAccess()
  constructor(private readonly ledger: LedgerSource, private readonly now: () => Date = () => new Date()) {}

  /** Adds the page's two addresses to the web server and returns the function that removes them. */
  register(ctx: Context): () => void {
    if (ctx.webServer.host !== '127.0.0.1') throw new Error('The factory /environments page requires a loopback Web server')
    const targets: [string, EnvironmentsTarget][] = [[EnvironmentsRoute.PATH, 'page'], [EnvironmentsRoute.PART_PATH, 'part']]
    const disposers = targets.map(([path, target]) => {
      const route: AnonymousRoute = { kind: 'exact', path, auth: 'anonymous', handler: (req, res) => this.handle(req, res, ctx.webServer.port, target) }
      return ctx.webServer.register(route)
    })
    return () => { for (const dispose of disposers) dispose() }
  }

  /** Answers one request. A refusal becomes its status, with the signed-out line or the refusal's own words; no ledger content is sent then. */
  async handle(req: IncomingMessage, res: ServerResponse, port: number, target: EnvironmentsTarget): Promise<void> {
    const page = new EnvironmentsPage(randomBytes(16).toString('base64'))
    try {
      this.access.admit(req, port)
      this.signIn.check(req)
      if (req.method !== 'GET') throw Object.assign(new ReviewRefusal(405, 'Only GET is allowed'), { allow: 'GET' })
      const read = await this.ledger.read()
      const now = this.now()
      EnvironmentsRoute.send(res, 200, target === 'part' ? EnvironmentsPage.part(read, now) : page.page(read, now), page)
    } catch (error) {
      req.resume()
      if (res.headersSent) { res.destroy(); return }
      const refusal = error instanceof ReviewRefusal ? error : undefined
      const status = refusal?.status ?? 500, message = refusal?.message ?? 'The test environments page failed'
      const headers: Record<string, string> = status === 405 ? { allow: 'GET' } : {}
      EnvironmentsRoute.send(res, status, status === 401 ? page.signedOut() : page.notice(message), page, headers)
    }
  }

  /** Sends HTML with the review page's headers: its own nonce policy, no caching, no framing, no referrer to another site. */
  private static send(res: ServerResponse, status: number, html: string, page: EnvironmentsPage, headers: Record<string, string> = {}): void {
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin',
      'x-frame-options': 'DENY', 'content-security-policy': page.policy(), ...headers })
    res.end(html)
  }
}
