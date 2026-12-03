/**
 * The Test environments page (`/environments`): what it shows for a ledger, how it refreshes, and that it is protected exactly as `/review` is.
 * The ledger is read through a stand-in for the factory's built contract (`lib/dist/environments.js`), with the same two exports the page uses; the
 * last block reads the factory's real built file and its sample ledger when `ZEES_FACTORY_DIR` says where the factory is.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createSocketServer, type AddressInfo, type Server as SocketServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { JSDOM } from 'jsdom'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EnvironmentsCloser, EnvironmentsLedger, EnvironmentsLogs, EnvironmentsPage, EnvironmentsPanel, EnvironmentsRoute, EnvironmentsView, type EnvironmentsParts, type LedgerRead,
  type LedgerSource } from '../src/factory/environments.ts'
import { SharedTokenFile } from '../src/factory/token.ts'
import { ReviewPage, ReviewSignIn } from '../src/factory/review.ts'

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>
interface Route { kind: string; path: string; auth?: string; handler: Handler }
interface Answer { status: number; text: string; headers: IncomingMessage['headers'] }

const NOW = new Date('2026-12-03T10:00:00.000Z')
const ago = (seconds: number) => new Date(NOW.getTime() - seconds * 1000).toISOString()
const FACTORY_PROJECT = '/Users/jex/projects/zees-software-factory'
const SHOP_PROJECT = '/Users/jex/projects/shop'

/** The sample of the story: two copies in two projects, one request waiting, the Mac's figures. */
const sampleLedger = () => ({
  version: 1,
  copies: [
    { env_id: 'env-a1', project: FACTORY_PROJECT, app: 'review-page', worktree: `${FACTORY_PROJECT}/.claude/worktrees/story-3-12`, state: 'running', holders: ['h-1'],
      size_mib: 1024, started_at: ago(600), last_used_at: ago(20), address: 'http://127.0.0.1:41872', used_mib: 612, cpu_percent: 4.2, peak_mib: 650 },
    { env_id: 'env-b2', project: SHOP_PROJECT, app: 'web', worktree: `${SHOP_PROJECT}/.claude/worktrees/checkout-fix`, state: 'running', holders: ['h-2'],
      size_mib: 512, started_at: ago(300), last_used_at: ago(80), address: 'http://127.0.0.1:41930', used_mib: 301, cpu_percent: 0 },
  ],
  managers: [{ project: FACTORY_PROJECT, pid: 101, heartbeat_at: ago(2) }, { project: SHOP_PROJECT, pid: 202, heartbeat_at: ago(3) }],
  line: [{ project: FACTORY_PROJECT, app: 'review-page', worktree: `${FACTORY_PROJECT}/.claude/worktrees/story-3-14`, holder: 'h-3', size_mib: 1024,
    joined_at: ago(95), last_asked_at: ago(5) }],
  last_close: [],
  figures: { measured_at: ago(2), total_mib: 16384, available_mib: 3000, keep_free_mib: 2048, idle_seconds: 300, idle_seconds_when_waiting: 120 },
})

/**
 * A stand-in for the factory's built contract: `StateFolder` honours `ZEES_TEST_ENVIRONMENTS_DIR` (a project's socket is named after its folder),
 * `Ledger.check` refuses a wrong version or part, `EnvironmentLog.checkLine` refuses a line without its event, `EnvironmentAnswers.check` a close answer
 * of another state.
 */
const FAKE_CONTRACT = `import { basename, join } from 'node:path'
export class StateFolder {
  ledgerPath() { return join(process.env.ZEES_TEST_ENVIRONMENTS_DIR, 'ledger.json') }
  socketPath(project) { return join(process.env.ZEES_TEST_ENVIRONMENTS_DIR, basename(project) + '.sock') }
}
export const EnvironmentLog = { FILE: 'environments.jsonl', checkLine(value) {
  if (value === null || typeof value !== 'object' || typeof value.event !== 'string' || typeof value.ts !== 'string') throw new Error('event: is missing')
  return value
} }
export const EnvironmentSocket = { VERSION: 1 }
export const EnvironmentAnswers = { check(request, value) {
  if (request !== 'close' || (value.state !== 'closed' && value.state !== 'refused')) throw new Error('state: is not a close answer')
  return value
} }
export const Ledger = { check(value) {
  if (value === null || typeof value !== 'object' || value.version !== 1) throw new Error('version: is not 1')
  for (const part of ['copies', 'managers', 'line', 'last_close']) if (!Array.isArray(value[part])) throw new Error(part + ': is not a list')
  return value
} }
`

let root = '', state = '', contract = '', server: Server | undefined, port = 0, routes: Route[] = [], route: EnvironmentsRoute | undefined
const ledgerFile = () => join(state, 'ledger.json')
const writeLedger = (value: unknown) => { writeFileSync(ledgerFile(), typeof value === 'string' ? value : JSON.stringify(value)) }
const origin = () => `http://127.0.0.1:${port}`

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'factory-environments-'))
  state = join(root, 'test-environments')
  mkdirSync(state)
  contract = join(root, 'environments.js')
  writeFileSync(contract, FAKE_CONTRACT)
  process.env.ZEES_TEST_ENVIRONMENTS_DIR = state
})
afterEach(async () => {
  if (server) await new Promise<void>(resolve => { server!.close(() => { resolve() }) })
  server = undefined
  delete process.env.ZEES_TEST_ENVIRONMENTS_DIR
  rmSync(root, { recursive: true, force: true })
})

/** DSH's sign-in cookie for 127.0.0.1, as the review page's tests name it. */
const DSH_COOKIE = 'dsh-auth-c2lnbmVkLWluLWJ5LWRzaA=v1.signed-by-dsh'
/** A stand-in for DSH's connection service, doing what DSH 0.2.1's `admit` does (see the review page's tests): 403 for a foreign Host or Origin, 401 without the cookie. */
class DshConnection {
  refuse: 401 | 403 | 503 | undefined
  admit(req: { headers: IncomingMessage['headers'] }): { peer: never } | { rejection: 401 | 403 } {
    if (this.refuse !== undefined) return { rejection: this.refuse as 401 }
    const { host, origin: from, cookie } = req.headers
    const hostname = host === undefined ? undefined : new URL(`http://${host}`).hostname
    if (hostname !== '127.0.0.1' && hostname !== 'localhost') return { rejection: 403 }
    if (from !== undefined && from !== `http://${host}`) return { rejection: 403 }
    return (cookie ?? '').split(';').some(part => part.trim() === DSH_COOKIE) ? { peer: {} as never } : { rejection: 401 }
  }
}
let dsh = new DshConnection()

/** Serves the page from a fake DSH web server over real HTTP. */
async function serve(ledger: LedgerSource = new EnvironmentsLedger(contract), signedIn = true, parts: EnvironmentsParts = {}): Promise<void> {
  routes = []
  dsh = new DshConnection()
  server = createServer((req, res) => {
    const found = routes.find(entry => entry.path === new URL(req.url ?? '/', 'http://127.0.0.1').pathname)
    if (found) void found.handler(req, res)
    else { res.writeHead(404); res.end() }
  })
  await new Promise<void>(resolve => { server!.listen(0, '127.0.0.1', resolve) })
  port = (server.address() as AddressInfo).port
  const ctx = { webServer: { host: '127.0.0.1', port, register: (registered: Route) => { routes.push(registered); return () => {} } } }
  route = new EnvironmentsRoute(ledger, () => NOW, parts)
  route.register(ctx as never)
  if (signedIn) route.signIn.use(dsh)
}
function call(method: string, path: string, headers: Record<string, string | undefined> = {}, body?: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const all = Object.fromEntries(Object.entries({ host: `127.0.0.1:${port}`, cookie: DSH_COOKIE, ...headers }).filter(([, value]) => value !== undefined))
    const req = request({ host: '127.0.0.1', port, path, method, headers: all as Record<string, string> }, res => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      res.on('end', () => { resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8'), headers: res.headers }) })
    })
    req.on('error', reject)
    req.end(body)
  })
}
const dom = (html: string) => new JSDOM(html).window.document
const texts = (doc: Document, selector: string) => [...doc.querySelectorAll(selector)].map(node => node.textContent?.replace(/\s+/g, ' ').trim())
async function shown(): Promise<Document> {
  const answer = await call('GET', '/environments')
  expect(answer.status).toBe(200)
  return dom(answer.text)
}

describe('the page for the story\'s sample: two copies in two projects and one request waiting', () => {
  it('shows the four figures, the memory bar with the hatched 2 GB last, both rows newest first and the waiting row with its reason', async () => {
    writeLedger(sampleLedger())
    await serve()
    const doc = await shown()
    expect(doc.title).toBe('Test environments')
    expect(texts(doc, '.figs .n')).toEqual(['2', '0', '1', '0.3 GB'])
    expect(texts(doc, '.figs .l')).toEqual(['running', 'idle, can be taken back', 'waiting', 'free for new environments'])
    // held = 612 + 301 used + 412 + 211 they may still grow into = 1536; free = 3000 - 623 - 2048 = 329; other = 16384 - 1536 - 329 - 2048 = 12471
    expect([...doc.querySelectorAll('.bar rect')].map(rect => [rect.getAttribute('data-part'), rect.getAttribute('width')])).toEqual([
      ['other', '76.117%'], ['held', '9.375%'], ['free', '2.008%'], ['kept', '12.500%']])
    expect(doc.querySelector('.bar rect[data-part="kept"]')!.getAttribute('fill')).toBe('url(#kept-hatch)')
    expect(doc.querySelector('.bar')!.getAttribute('aria-label')).toBe('12.2 GB used by macOS and other apps, 1.5 GB held for environments, 0.3 GB free for new environments, 2 GB always kept free')
    expect(texts(doc, '.legend > span')).toEqual(['macOS and other apps 12.2 GB', 'held for environments 1.5 GB', 'free for new 0.3 GB', 'always kept free 2 GB'])
    expect(texts(doc, 'h2')).toEqual(['Memory on this Mac · 16 GB', 'Running', 'Waiting', 'Recent activity'])
    expect(texts(doc, 'section[aria-label="Running"] th')).toEqual(['Environment', 'Project', 'Address', 'Memory', 'CPU', 'Last used', 'Action'])
    expect([...doc.querySelectorAll('section[aria-label="Running"] tbody tr')].map(row => texts(row as unknown as Document, 'td'))).toEqual([
      ['webcheckout-fix · idle, closes in 40 s', 'shop', '127.0.0.1:41930', '301 of 512 MiB', '0%', '1 min 20 s ago', 'Close'],
      ['review-pagestory-3-12 · in use', 'zees-software-factory', '127.0.0.1:41872', '612 of 1024 MiB', '4%', '20 s ago', 'Close'],
    ])
    const link = doc.querySelector('a[href="http://127.0.0.1:41872"]')!
    expect([link.getAttribute('target'), link.getAttribute('rel')]).toEqual(['_blank', 'noopener noreferrer'])
    expect(doc.querySelector('.dot-in-use')).not.toBeNull()
    expect(doc.querySelector('.dot-idle')).not.toBeNull()
    expect(texts(doc, 'section[aria-label="Waiting"] tbody td')).toEqual(['1', 'review-pagestory-3-14 · zees-software-factory',
      'Needs 1024 MiB; 0.3 GB is free for new environments. An idle environment closes in 40 s.', '1 min 35 s'])
  })

  it('serves the same content without the page around it at /environments/part, for the refresh', async () => {
    writeLedger(sampleLedger())
    await serve()
    const answer = await call('GET', '/environments/part')
    expect(answer.status).toBe(200)
    expect(answer.headers['content-type']).toBe('text/html; charset=utf-8')
    expect(answer.headers['cache-control']).toBe('no-store')
    expect(answer.text).not.toContain('<html')
    expect(answer.text).toBe(EnvironmentsPage.part({ kind: 'ledger', ledger: sampleLedger() as never }, NOW))
  })

  it('escapes every text from the ledger and links only an address on this Mac', async () => {
    const ledger = sampleLedger()
    ledger.copies[0]!.app = '<img src=x onerror=alert(1)>'
    ledger.copies[1]!.address = 'javascript:alert(1)'
    writeLedger(ledger)
    await serve()
    const doc = await shown()
    expect(doc.querySelector('img')).toBeNull()
    expect(texts(doc, '.name')[1]).toBe('<img src=x onerror=alert(1)>')
    expect(doc.querySelector('a[href^="javascript"]')).toBeNull()
  })
})

describe('the page\'s other states', () => {
  it('nothing running: figures at 0, no held part, the empty lines', async () => {
    const ledger = { ...sampleLedger(), copies: [], line: [] }
    writeLedger(ledger)
    await serve()
    const doc = await shown()
    expect(texts(doc, '.figs .n')).toEqual(['0', '0', '0', '0.9 GB'])
    expect(doc.querySelector('.bar rect[data-part="held"]')!.getAttribute('width')).toBe('0.000%')
    expect(texts(doc, 'section[aria-label="Running"] p')).toEqual([EnvironmentsPage.NOTHING_RUNNING])
    expect(texts(doc, 'section[aria-label="Waiting"] p')).toEqual([EnvironmentsPage.NOBODY_WAITING])
  })

  it('budget used up: free for new is 0 GB with no width, still in the legend, and the kept-free part keeps its 2 GB', async () => {
    const ledger = sampleLedger()
    ledger.figures.available_mib = 2200
    writeLedger(ledger)
    await serve()
    const doc = await shown()
    expect(texts(doc, '.figs .n')[3]).toBe('0 GB')
    expect(doc.querySelector('.bar rect[data-part="free"]')!.getAttribute('width')).toBe('0.000%')
    expect(doc.querySelector('.bar rect[data-part="kept"]')!.getAttribute('width')).toBe('12.500%')
    expect(texts(doc, '.legend > span')[2]).toBe('free for new 0 GB')
    expect(texts(doc, 'section[aria-label="Waiting"] tbody td')[2]).toBe('Needs 1024 MiB; 0 GB is free for new environments. An idle environment closes in 40 s.')
  })

  it('no ledger yet: one line saying no environment was ever started', async () => {
    await serve()
    const doc = await shown()
    expect(texts(doc, 'main p')).toEqual([EnvironmentsPage.NONE_STARTED])
    expect(doc.querySelector('.figs')).toBeNull()
  })

  it.each([
    ['a ledger that is not JSON', () => { writeLedger('{ not json') }, () => new EnvironmentsLedger(contract)],
    ['a ledger the contract refuses', () => { writeLedger({ ...sampleLedger(), version: 2 }) }, () => new EnvironmentsLedger(contract)],
    ['no contract file configured', () => { writeLedger(sampleLedger()) }, () => EnvironmentsLedger.beside(undefined)],
    ['a contract file that is missing', () => { writeLedger(sampleLedger()) }, () => new EnvironmentsLedger(join(root, 'missing.js'))],
  ])('%s: one line saying the records could not be read, in place of figures, bar and lists', async (_what, arrange, source) => {
    arrange()
    await serve(source())
    const doc = await shown()
    expect(texts(doc, 'main p')).toEqual([EnvironmentsPage.UNREADABLE])
    expect(doc.querySelector('.figs, .bar, table')).toBeNull()
    expect(texts(doc, 'h1')).toEqual(['Test environments'])
  })

  it('no figures yet: the bar says when they appear and free for new shows a dash', async () => {
    const { figures: _figures, ...ledger } = sampleLedger()
    writeLedger(ledger)
    await serve()
    const doc = await shown()
    expect(texts(doc, '.figs .n')).toEqual(['2', '0', '1', '–'])
    expect(doc.querySelector('.bar')).toBeNull()
    expect(texts(doc, 'section[aria-label="Memory on this Mac"] p')).toEqual([EnvironmentsPage.NO_FIGURES])
    expect(texts(doc, '.sub')[0]).toBe('checkout-fix · idle')
  })

  it('finds the contract beside the configured job log file', () => {
    expect(EnvironmentsLedger.beside('/factory/lib/dist/jobLog.js').modulePath).toBe('/factory/lib/dist/environments.js')
  })
})

describe('what the view says', () => {
  const view = (edit: (ledger: ReturnType<typeof sampleLedger>) => void, at = NOW) => {
    const ledger = sampleLedger()
    edit(ledger)
    return new EnvironmentsView(ledger as never, at)
  }

  it('counts an environment idle past the shorter limit while someone waits, and past the longer one otherwise', () => {
    expect(view(ledger => { ledger.copies[1]!.last_used_at = ago(121) }).idle).toBe(1)
    expect(view(ledger => { ledger.copies[1]!.last_used_at = ago(121); ledger.line = [] }).idle).toBe(0)
    expect(view(ledger => { ledger.copies[1]!.last_used_at = ago(301); ledger.line = [] }).idle).toBe(1)
  })

  it('uses the longer idle limit while the head of the line fits, as the managers do', () => {
    const fits = view(ledger => { ledger.copies[1]!.last_used_at = ago(150); ledger.line[0]!.size_mib = 256 })
    expect([fits.idle, fits.rows[0]!.state]).toEqual([0, 'idle, closes in 2 min 30 s'])
    const waits = view(ledger => { ledger.copies[1]!.last_used_at = ago(150) })
    expect([waits.idle, waits.rows[0]!.state]).toEqual([1, 'idle, closing'])
  })

  it('says when the Mac\'s figures were measured once no server has written them for a while', async () => {
    expect(view(() => {}).measured).toBeUndefined()
    const old = sampleLedger()
    old.figures.measured_at = ago(600)
    writeLedger(old)
    await serve()
    const doc = await shown()
    expect(texts(doc, 'section[aria-label="Memory on this Mac"] .stale')).toEqual(['Measured 10 min ago, when a test environment server last ran.'])
    writeLedger(sampleLedger())
    expect((await shown()).querySelector('.stale')).toBeNull()
  })

  it('names each state in words: starting, in use, idle with when it closes, closing', () => {
    const rows = view(ledger => {
      ledger.copies.push({ ...ledger.copies[0]!, env_id: 'env-c3', state: 'starting', started_at: ago(5), last_used_at: ago(5) } as never)
      delete (ledger.copies[2] as { address?: string }).address
      ledger.copies[0]!.last_used_at = ago(130)
      ledger.line = []
    }).rows
    expect(rows.map(row => [row.envId, row.mood, row.state])).toEqual([['env-c3', 'starting', 'starting'], ['env-b2', 'idle', 'idle, closes in 3 min 40 s'],
      ['env-a1', 'idle', 'idle, closes in 2 min 50 s']])
    expect(view(ledger => { ledger.copies[1]!.last_used_at = ago(125) }).rows[0]!.state).toBe('idle, closing')
  })

  it('says why each request waits: the head by memory and the next idle close, the others behind it', () => {
    const line = view(ledger => {
      ledger.line.push({ ...ledger.line[0]!, app: 'web', size_mib: 512 })
      ledger.copies[1]!.last_used_at = ago(200)
    }).line
    expect(line.map(row => row.reason)).toEqual(['Needs 1024 MiB; 0.3 GB is free for new environments. An idle environment is being closed.',
      'Needs 512 MiB; waits behind 1 earlier request.'])
    expect(view(ledger => { ledger.line[0]!.size_mib = 256 }).line[0]!.reason).toBe('Needs 256 MiB; it fits and starts when the server next checks.')
  })

  it('writes times as the page\'s words say: seconds, minutes, then the clock time after an hour', () => {
    expect([EnvironmentsView.span(40), EnvironmentsView.span(80), EnvironmentsView.span(360), EnvironmentsView.span(7500)]).toEqual(['40 s', '1 min 20 s', '6 min', '2 h 5 min'])
    expect(EnvironmentsView.ago(ago(20), NOW)).toBe('20 s ago')
    expect(EnvironmentsView.ago(ago(7200), NOW)).toMatch(/^\d{2}:\d{2}$/)
    expect([EnvironmentsView.gb(2048), EnvironmentsView.gb(300), EnvironmentsView.gb(16384)]).toEqual(['2 GB', '0.3 GB', '16 GB'])
  })
})

describe('the refresh every 5 seconds', () => {
  /** The page in a browser, with its timers held by the test and `fetch` answering what the test says. */
  function browser(html: string, answer: () => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>) {
    const timers: { fn: () => void; ms: number }[] = []
    const window = new JSDOM(html, { runScripts: 'dangerously', url: 'http://127.0.0.1:3083/environments', beforeParse: view => {
      Object.assign(view, { fetch: (path: string) => { expect(path).toBe('/environments/part'); return answer() } })
      view.setInterval = ((fn: () => void, ms: number) => { timers.push({ fn, ms }); return timers.length }) as never
    } }).window
    const refresh = async () => { timers.find(timer => timer.ms === 5000)!.fn(); await new Promise(resolve => { setTimeout(resolve, 10) }) }
    return { window, doc: window.document, refresh, timers }
  }

  it('swaps in the new content without a reload, keeps the focused address, and says how old the figures are', async () => {
    const page = new EnvironmentsPage('test-nonce').page({ kind: 'ledger', ledger: sampleLedger() as never }, NOW)
    const changed = sampleLedger()
    changed.line = []
    changed.copies[0]!.used_mib = 700
    const { doc, refresh, timers } = browser(page, async () => ({ ok: true, status: 200, text: async () => EnvironmentsPage.part({ kind: 'ledger', ledger: changed as never }, NOW) }))
    expect(timers.map(timer => timer.ms).sort()).toEqual([1000, 5000])
    expect(doc.getElementById('age')!.textContent).toBe('updated just now')
    ;(doc.querySelector('a[data-key="address-env-a1"]') as HTMLElement).focus()
    await refresh()
    expect(texts(doc, '.figs .n')[2]).toBe('0')
    expect(texts(doc, 'section[aria-label="Running"] tbody tr')[1]).toContain('700 of 1024 MiB')
    expect(doc.activeElement?.getAttribute('data-key')).toBe('address-env-a1')
  })

  it('keeps the last figures and says "not refreshing" when a refresh fails', async () => {
    const page = new EnvironmentsPage('test-nonce').page({ kind: 'ledger', ledger: sampleLedger() as never }, NOW)
    const { doc, refresh } = browser(page, async () => ({ ok: false, status: 503, text: async () => 'gone' }))
    const before = doc.getElementById('now')!.innerHTML
    await refresh()
    expect(doc.getElementById('now')!.innerHTML).toBe(before)
    expect(doc.getElementById('age')!.textContent).toBe('updated just now · not refreshing')
  })
})

describe('protected exactly as /review is', () => {
  it.each(['/environments', '/environments/part'])('%s: not signed in to DSH gets only the signed-out line', async path => {
    writeLedger(sampleLedger())
    await serve()
    const answer = await call('GET', path, { cookie: undefined })
    expect(answer.status).toBe(401)
    const doc = dom(answer.text)
    expect(texts(doc, 'body p')).toEqual([EnvironmentsPage.SIGNED_OUT])
    expect(answer.text).not.toContain('review-page')
  })

  it.each([
    ['a Host that is not loopback', { host: 'example.com' }, 403],
    ['another site\'s Origin', { origin: 'http://evil.example' }, 403],
    ['a POST', { origin: undefined }, 403],
  ])('%s is refused', async (_what, headers, status) => {
    writeLedger(sampleLedger())
    await serve()
    const method = _what === 'a POST' ? 'POST' : 'GET'
    expect((await call(method, '/environments', headers)).status).toBe(status)
  })

  it('a POST from the page itself is refused with 405 and Allow: GET', async () => {
    await serve()
    const answer = await call('POST', '/environments', { origin: origin() })
    expect([answer.status, answer.headers.allow]).toEqual([405, 'GET'])
  })

  it('without DSH\'s connection service every request is refused with 503', async () => {
    await serve(undefined, false)
    const answer = await call('GET', '/environments')
    expect(answer.status).toBe(503)
    expect(texts(dom(answer.text), 'main p')).toEqual([ReviewSignIn.NO_SERVICE])
  })

  it('sends the review page\'s headers: a nonce policy that loads nothing else, no caching, no framing', async () => {
    writeLedger(sampleLedger())
    await serve()
    const answer = await call('GET', '/environments')
    const nonce = /<style nonce="([^"]+)"/.exec(answer.text)![1]
    expect(answer.headers['content-security-policy']).toBe(`default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`)
    expect([answer.headers['x-frame-options'], answer.headers['cache-control'], answer.headers['referrer-policy']]).toEqual(['DENY', 'no-store', 'same-origin'])
    expect(answer.text).not.toMatch(/ style="/)
    expect(answer.text).toContain(ReviewPage.themeBoot())
  })

  it('needs a loopback web server', () => {
    const page = new EnvironmentsRoute({ read: async (): Promise<LedgerRead> => ({ kind: 'none' }) })
    expect(() => page.register({ webServer: { host: '0.0.0.0', port: 1, register: () => () => {} } } as never)).toThrow('loopback')
  })
})

/** Two projects on disk with their logs, and a ledger whose copies are theirs: the detail panel's sample. */
describe('the detail panel and Close', () => {
  let factory = '', shop = '', tokenFile = ''
  const TOKEN = 'tok-0123456789abcdefghijklmnopqrstuvwxyz'
  const WORKTREE = () => join(factory, '.claude', 'worktrees', 'story-3-12')
  const line = (seconds: number, event: string, extra: Record<string, unknown> = {}) =>
    ({ ts: ago(seconds), project: factory, event, app: 'review-page', worktree: WORKTREE(), ...extra })
  const writeLog = (project: string, lines: unknown[]) => {
    mkdirSync(join(project, '.factory'), { recursive: true })
    writeFileSync(join(project, '.factory', 'environments.jsonl'), lines.map(each => typeof each === 'string' ? each : JSON.stringify(each)).join('\n') + '\n')
  }
  const ledgerOnDisk = () => {
    const ledger = sampleLedger()
    ledger.copies[0]!.project = factory; ledger.copies[0]!.worktree = WORKTREE()
    ledger.copies[1]!.project = shop; ledger.copies[1]!.worktree = join(shop, '.claude', 'worktrees', 'checkout-fix')
    ledger.copies[0]!.holders = ['h-1', 'h-2']
    ledger.line = []
    ledger.managers = [{ project: factory, pid: 101, heartbeat_at: ago(2) }, { project: shop, pid: 202, heartbeat_at: ago(3) }]
    return ledger
  }
  const factoryLog = () => [
    line(3000, 'open', { env_id: 'env-old1', holder: 'h-1', address: 'http://127.0.0.1:41000', size_mib: 1024 }),
    line(2400, 'close', { env_id: 'env-old1', reason: 'handed_back', lived_seconds: 600, peak_mib: 640 }),
    line(1900, 'open', { env_id: 'env-old2', holder: 'h-1', address: 'http://127.0.0.1:41001', size_mib: 1024 }),
    line(1300, 'close', { env_id: 'env-old2', reason: 'idle', lived_seconds: 600, peak_mib: 655 }),
    { ...line(1200, 'close', { env_id: 'env-other', reason: 'idle', lived_seconds: 60 }), worktree: join(factory, 'elsewhere') },
    line(700, 'full', { holder: 'h-1', position: 1, size_mib: 1024, available_mib: 2500, reserved_mib: 1536 }),
    line(600, 'open', { env_id: 'env-a1', holder: 'h-1', address: 'http://127.0.0.1:41872', size_mib: 1024, available_mib: 6000, reserved_mib: 1536 }),
    '{ a line still being written',
    line(20, 'ask', { env_id: 'env-a1', holder: 'h-2' }),
  ]
  const ledgerSource = () => new EnvironmentsLedger(contract)
  const parts = (timeoutMs = 2000): EnvironmentsParts => ({
    logs: new EnvironmentsLogs(ledgerSource(), []),
    closer: new EnvironmentsCloser(ledgerSource(), new SharedTokenFile(tokenFile), timeoutMs),
  })
  const sockets: SocketServer[] = []
  /** A stand-in for a project's manager on its socket: records each line it gets and answers what `reply` says, or nothing. */
  const manager = async (project: string, reply: ((request: Record<string, unknown>) => unknown) | undefined) => {
    const got: Record<string, unknown>[] = []
    const server = createSocketServer(socket => {
      let buffer = ''
      socket.setEncoding('utf8')
      socket.on('data', (chunk: string) => {
        buffer += chunk
        const end = buffer.indexOf('\n')
        if (end === -1) return
        const request = JSON.parse(buffer.slice(0, end)) as Record<string, unknown>
        got.push(request)
        if (reply !== undefined) socket.end(`${JSON.stringify(reply(request))}\n`)
      })
    })
    sockets.push(server)
    await new Promise<void>(resolve => { server.listen(join(state, `${basename(project)}.sock`), resolve) })
    return got
  }
  const post = (body: unknown, headers: Record<string, string | undefined> = {}) =>
    call('POST', '/environments/close', { origin: origin(), 'content-type': 'application/json', ...headers }, typeof body === 'string' ? body : JSON.stringify(body))
  const json = (answer: Answer) => JSON.parse(answer.text) as Record<string, unknown>

  beforeEach(() => {
    factory = join(root, 'factory'); shop = join(root, 'shop')
    mkdirSync(factory); mkdirSync(shop)
    tokenFile = join(root, 'token')
    writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 })
    writeLedger(ledgerOnDisk())
    writeLog(factory, factoryLog())
  })
  afterEach(async () => {
    for (const server of sockets.splice(0)) await new Promise<void>(resolve => { server.close(() => { resolve() }) })
  })

  it('a selected row: its facts, its log newest last with the open line\'s memory figures, and up to five earlier environments of the same worktree and app', async () => {
    await serve(ledgerSource(), true, parts())
    const answer = await call('GET', '/environments/part?env=env-a1')
    expect(answer.status).toBe(200)
    const doc = dom(answer.text)
    expect(doc.querySelector('tr[data-env="env-a1"]')!.getAttribute('aria-selected')).toBe('true')
    expect(doc.querySelector('tr[data-env="env-a1"]')!.classList.contains('selected')).toBe(true)
    expect(doc.querySelector('tr[data-env="env-b2"]')!.getAttribute('aria-selected')).toBe('false')
    const panel = doc.querySelector('aside.detail')!
    expect(texts(panel as never, 'h2')).toEqual(['review-page'])
    expect([...panel.querySelectorAll('.facts dt')].map((dt, index) => [dt.textContent, panel.querySelectorAll('.facts dd')[index]!.textContent])).toEqual([
      ['Project', 'factory'], ['Worktree', 'story-3-12'], ['State', 'in use'], ['Memory', '612 of 1024 MiB · peak 650 MiB'], ['CPU', '4%'], ['Started', '10 min ago'],
      ['Last used', '20 s ago'], ['Asked by', '2 sessions'], ['Environment', 'env-a1'], ['Address', '127.0.0.1:41872']])
    expect(texts(panel as never, 'h3')).toEqual(['Log', 'Earlier, same worktree and app'])
    const lists = panel.querySelectorAll('ol.log')
    expect(texts(lists[0] as never, 'li')).toEqual(['10 min ago open opened at 127.0.0.1:41872 · 1024 MiB · 5.9 GB available, 1.5 GB reserved', '20 s ago ask asked by h-2'])
    expect(texts(lists[1] as never, 'li')).toEqual(['21 min ago idle · lived 10 min · peak 655 MiB', '40 min ago handed back · lived 10 min · peak 640 MiB'])
  })

  it('a selected row that has gone: when and why it closed, and its log stays', async () => {
    writeLog(factory, [...factoryLog(), line(5, 'close', { env_id: 'env-a1', reason: 'owner', lived_seconds: 595, peak_mib: 650 })])
    const ledger = ledgerOnDisk(); ledger.copies.shift(); writeLedger(ledger)
    await serve(ledgerSource(), true, parts())
    const panel = dom((await call('GET', '/environments/part?env=env-a1')).text).querySelector('aside.detail')!
    const at = new Date(ago(5)).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false })
    expect(texts(panel as never, '.gone')).toEqual([`This environment was closed at ${at} (closed by you).`])
    expect(panel.querySelector('.facts')).toBeNull()
    expect(texts(panel as never, 'ol.log')[0]).toContain('closed by you · lived 9 min · peak 650 MiB')
    const unknown = dom((await call('GET', '/environments/part?env=env-zz')).text).querySelector('aside.detail')!
    expect(texts(unknown as never, '.gone')).toEqual(['This environment was closed.'])
  })

  it('earlier environments: at most five, newest first, and only those that closed before the selected one started', async () => {
    const closes = [7, 6, 5, 4, 3, 2, 1].map(n => line(3000 + n * 100, 'close', { env_id: `env-h${n}`, reason: 'idle', lived_seconds: 60, peak_mib: 600 + n }))
    writeLog(factory, [...closes, ...factoryLog(), line(5, 'close', { env_id: 'env-a1', reason: 'owner', lived_seconds: 595 }),
      line(3, 'close', { env_id: 'env-later', reason: 'handed_back', lived_seconds: 2, peak_mib: 999 })])
    const ledger = ledgerOnDisk(); ledger.copies.shift(); writeLedger(ledger)
    await serve(ledgerSource(), true, parts())
    const panel = dom((await call('GET', '/environments/part?env=env-a1')).text).querySelector('aside.detail')!
    const history = texts(panel.querySelectorAll('ol.log')[1] as never, 'li')
    expect(history).toHaveLength(5)
    expect(history.map(text => /peak (\d+) MiB/.exec(text)?.[1])).toEqual(['655', '640', '601', '602', '603'])
  })

  it('a time from an earlier day says the day as well as the clock time', () => {
    const now = new Date(2026, 11, 3, 10, 0)
    expect(EnvironmentsView.ago(new Date(2026, 11, 3, 8, 5).toISOString(), now)).toBe('08:05')
    expect(EnvironmentsView.ago(new Date(2026, 11, 1, 14, 2).toISOString(), now)).toBe('1 Dec 14:02')
  })

  it('nothing selected: recent activity of every project, newest last, and one line of today\'s totals', async () => {
    const zone = process.env.TZ
    process.env.TZ = 'UTC'
    try {
      writeLog(shop, [{ ts: ago(10), project: shop, event: 'close', app: 'web', worktree: join(shop, 'w'), env_id: 'env-s1', reason: 'idle_waiting', lived_seconds: 200 },
        { ts: new Date(NOW.getTime() - 2 * 86_400_000).toISOString(), project: shop, event: 'close', app: 'web', worktree: join(shop, 'w'), env_id: 'env-s0', reason: 'idle', lived_seconds: 9 }])
      await serve(ledgerSource(), true, parts())
      const panel = dom((await call('GET', '/environments/part')).text).querySelector('aside.detail')!
      expect(texts(panel as never, 'h2')).toEqual(['Recent activity'])
      // Opened today: env-old1, env-old2, env-a1; the wait of h-1 from its full line to its open line; closed idle today: env-old2, env-other, env-s1.
      expect(texts(panel as never, '.today')).toEqual(['Today: opened 3 · longest wait 1 min 40 s · closed idle 3'])
      const recent = texts(panel as never, 'li')
      expect(recent).toHaveLength(EnvironmentsPanel.RECENT)
      expect(recent.at(-2)).toBe('20 s ago ask factory · asked by h-2')
      expect(recent.at(-1)).toBe('10 s ago close shop · idle, someone was waiting · lived 3 min 20 s')
    } finally {
      if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone
    }
  })

  it('a log that cannot be read is named in the panel; the rest of the page still shows', async () => {
    mkdirSync(join(shop, '.factory', 'environments.jsonl'), { recursive: true })
    await serve(ledgerSource(), true, parts())
    const doc = dom((await call('GET', '/environments/part')).text)
    expect(texts(doc.querySelector('aside.detail') as never, 'p.quiet')).toEqual(['The log of shop could not be read.'])
    expect(doc.querySelectorAll('section[aria-label="Running"] tbody tr')).toHaveLength(2)
    expect(texts(dom((await call('GET', '/environments/part?env=env-a1')).text).querySelector('aside.detail') as never, 'p.quiet')).not.toContain('The log of shop could not be read.')
  })

  it('reads the configured projects too, and no log at all is an empty panel, not an error', async () => {
    rmSync(join(factory, '.factory'), { recursive: true })
    const other = join(root, 'other')
    writeLog(other, [{ ts: ago(30), project: other, event: 'refuse', app: 'web', worktree: join(other, 'w'), holder: 'h-9', reason: 'no definition for web' }])
    await serve(ledgerSource(), true, { logs: new EnvironmentsLogs(ledgerSource(), [other]) })
    const panel = dom((await call('GET', '/environments/part')).text).querySelector('aside.detail')!
    expect(texts(panel as never, 'li')).toEqual(['30 s ago refuse other · no definition for web'])
    expect(panel.querySelector('p.quiet')).toBeNull()
  })

  it('Close passes the request with the shared token to the environment\'s own manager and answers 200 when it closed', async () => {
    const got = await manager(factory, request => ({ state: 'closed', env_id: request.env_id }))
    const shopGot = await manager(shop, () => ({ state: 'closed', env_id: 'x' }))
    await serve(ledgerSource(), true, parts())
    const answer = await post({ env_id: 'env-a1' })
    expect([answer.status, json(answer)]).toEqual([200, { state: 'closed', env_id: 'env-a1' }])
    expect(got).toEqual([{ version: 1, type: 'close', env_id: 'env-a1', token: TOKEN }])
    expect(shopGot).toEqual([])
  })

  it('Close says the manager\'s reason when it refused, and that the server did not answer when it is silent or gone', async () => {
    await manager(factory, () => ({ state: 'refused', reason: 'the copy env-a1 is still starting' }))
    await manager(shop, undefined)
    await serve(ledgerSource(), true, parts(200))
    const refused = await post({ env_id: 'env-a1' })
    expect([refused.status, json(refused)]).toEqual([409, { error: 'the copy env-a1 is still starting' }])
    const silent = await post({ env_id: 'env-b2' })
    expect([silent.status, json(silent)]).toEqual([504, { error: EnvironmentsPage.NOT_ANSWERED }])
    for (const server of sockets.splice(0)) await new Promise<void>(resolve => { server.close(() => { resolve() }) })
    const gone = await post({ env_id: 'env-a1' })
    expect([gone.status, json(gone)]).toEqual([504, { error: EnvironmentsPage.NOT_ANSWERED }])
  })

  it('Close of an environment the ledger does not hold, a body that names none, or without a usable token sends nothing to a manager', async () => {
    const got = await manager(factory, request => ({ state: 'closed', env_id: request.env_id }))
    await serve(ledgerSource(), true, parts())
    const unknown = await post({ env_id: 'env-zz' })
    expect([unknown.status, json(unknown)]).toEqual([409, { error: 'this environment is no longer running' }])
    expect((await post('{ not json')).status).toBe(400)
    expect((await post({ env: 'env-a1' })).status).toBe(400)
    expect((await post('x'.repeat(5000))).status).toBe(413)
    rmSync(tokenFile)
    const tokenless = await post({ env_id: 'env-a1' })
    expect([tokenless.status, json(tokenless)]).toEqual([409, { error: 'there is no usable shared token on this Mac' }])
    expect(got).toEqual([])
  })

  it.each([
    ['not signed in', { cookie: undefined }, 401],
    ['another site\'s Origin', { origin: 'http://evil.example' }, 403],
    ['no Origin', { origin: undefined }, 403],
  ])('Close %s is refused and sends nothing', async (_what, headers, status) => {
    const got = await manager(factory, request => ({ state: 'closed', env_id: request.env_id }))
    await serve(ledgerSource(), true, parts())
    expect((await post({ env_id: 'env-a1' }, headers)).status).toBe(status)
    expect(got).toEqual([])
  })

  it('Close is POST only: a GET is refused with 405 and Allow: POST', async () => {
    await serve(ledgerSource(), true, parts())
    const answer = await call('GET', '/environments/close')
    expect([answer.status, answer.headers.allow]).toEqual([405, 'POST'])
  })

  it('a starting environment has no Close button', () => {
    const ledger = ledgerOnDisk()
    ledger.copies[0]!.state = 'starting'
    const doc = dom(EnvironmentsPage.part({ kind: 'ledger', ledger: ledger as never }, NOW))
    expect(doc.querySelector('button[data-close="env-a1"]')).toBeNull()
    expect(doc.querySelector('button[data-close="env-b2"]')).not.toBeNull()
  })
})

describe('the page in a browser: selecting, keys and Close', () => {
  type Reply = { ok: boolean; status: number; text: () => Promise<string>; json: () => Promise<unknown> }
  const reply = (status: number, body: string): Reply => ({ ok: status < 300, status, text: async () => body, json: async () => JSON.parse(body) as unknown })
  /** The page in a browser with its timers held; `fetch` records each call and answers what `answer` says. */
  function browser(answer: (path: string, init?: { method?: string; body?: string }) => Promise<Reply>) {
    const calls: { path: string; method: string; body?: string }[] = []
    const timers: { fn: () => void; ms: number }[] = []
    const html = new EnvironmentsPage('test-nonce').page({ kind: 'ledger', ledger: sampleLedger() as never }, NOW)
    const window = new JSDOM(html, { runScripts: 'dangerously', url: 'http://127.0.0.1:3083/environments', beforeParse: view => {
      Object.assign(view, { fetch: (path: string, init?: { method?: string; body?: string }) => {
        calls.push({ path, method: init?.method ?? 'GET', ...(init?.body === undefined ? {} : { body: init.body }) })
        return answer(path, init)
      } })
      view.setInterval = ((fn: () => void, ms: number) => { timers.push({ fn, ms }); return timers.length }) as never
    } }).window
    const settle = () => new Promise(resolve => { setTimeout(resolve, 20) })
    const refresh = async () => { timers.find(timer => timer.ms === 5000)!.fn(); await settle() }
    const key = (target: Element, name: string) => { target.dispatchEvent(new window.KeyboardEvent('keydown', { key: name, bubbles: true })) }
    return { window, doc: window.document, calls, refresh, settle, key }
  }
  const part = (edit: (ledger: ReturnType<typeof sampleLedger>) => void = () => {}, selected?: string) => {
    const ledger = sampleLedger(); edit(ledger)
    return EnvironmentsPage.part({ kind: 'ledger', ledger: ledger as never }, NOW, [], selected)
  }

  it('a click selects a row and the refresh asks for it; a second click, or Escape, clears the selection', async () => {
    const { doc, calls, settle, key } = browser(async path => reply(200, part(() => {}, new URL(path, 'http://x').searchParams.get('env') ?? undefined)))
    ;(doc.querySelector('tr[data-env="env-a1"] td') as HTMLElement).click()
    await settle()
    expect(calls.at(-1)!.path).toBe('/environments/part?env=env-a1')
    expect(doc.querySelector('tr[data-env="env-a1"]')!.getAttribute('aria-selected')).toBe('true')
    ;(doc.querySelector('tr[data-env="env-a1"] td') as HTMLElement).click()
    await settle()
    expect(calls.at(-1)!.path).toBe('/environments/part')
    ;(doc.querySelector('tr[data-env="env-b2"] td') as HTMLElement).click()
    await settle()
    key(doc.body, 'Escape')
    await settle()
    expect(calls.map(each => each.path)).toEqual(['/environments/part?env=env-a1', '/environments/part', '/environments/part?env=env-b2', '/environments/part'])
  })

  it('a click on the address opens it and does not select the row', async () => {
    const { doc, calls, settle } = browser(async () => reply(200, part()))
    const link = doc.querySelector('a[data-key="address-env-a1"]') as HTMLElement
    link.addEventListener('click', event => { event.preventDefault() })
    link.click()
    await settle()
    expect(calls).toEqual([])
  })

  it('Up and Down move between rows; Enter selects the focused row', async () => {
    const { doc, calls, settle, key } = browser(async () => reply(200, part()))
    const first = doc.querySelector('tr[data-env="env-b2"]') as HTMLElement
    first.focus()
    key(first, 'ArrowDown')
    expect(doc.activeElement?.getAttribute('data-env')).toBe('env-a1')
    key(doc.activeElement!, 'ArrowUp')
    expect(doc.activeElement?.getAttribute('data-env')).toBe('env-b2')
    key(doc.activeElement!, 'Enter')
    await settle()
    expect(calls.map(each => each.path)).toEqual(['/environments/part?env=env-b2'])
  })

  it('Close posts the environment, reads "Closing…" across refreshes while the row stays, and the row leaves', async () => {
    let rows: 'both' | 'one' = 'both'
    const { doc, calls, refresh, settle } = browser(async (path, init) => {
      if (path === '/environments/close') return reply(200, JSON.stringify({ state: 'closed', env_id: 'env-a1' }))
      return reply(200, part(ledger => { if (rows === 'one') ledger.copies = ledger.copies.filter(copy => copy.env_id !== 'env-a1') }))
    })
    ;(doc.querySelector('button[data-close="env-a1"]') as HTMLButtonElement).click()
    const button = () => doc.querySelector('button[data-close="env-a1"]') as HTMLButtonElement | null
    expect([button()!.disabled, button()!.textContent]).toEqual([true, 'Closing…'])
    await settle()
    expect(calls[0]).toEqual({ path: '/environments/close', method: 'POST', body: JSON.stringify({ env_id: 'env-a1' }) })
    // The close did not select the row.
    expect(calls.slice(1).map(each => each.path)).toEqual(['/environments/part'])
    expect([button()!.disabled, button()!.textContent]).toEqual([true, 'Closing…'])
    rows = 'one'
    await refresh()
    expect(button()).toBeNull()
    expect(doc.querySelector('tr[data-env="env-b2"] button')!.textContent).toBe('Close')
  })

  it.each([
    ['the server does not answer', async () => reply(504, JSON.stringify({ error: EnvironmentsPage.NOT_ANSWERED })), 'Could not close: the server did not answer.'],
    ['the request fails', async () => { throw new TypeError('Failed to fetch') }, 'Could not close: the server did not answer.'],
    ['the manager refuses', async () => reply(409, JSON.stringify({ error: 'the copy env-a1 is still starting' })), 'Could not close: the copy env-a1 is still starting'],
  ])('when %s the button comes back and the row says why, also after a refresh', async (_what, closeAnswer, said) => {
    const { doc, refresh, settle } = browser(async path => path === '/environments/close' ? closeAnswer() : reply(200, part()))
    ;(doc.querySelector('button[data-close="env-a1"]') as HTMLButtonElement).click()
    await settle()
    const button = doc.querySelector('button[data-close="env-a1"]') as HTMLButtonElement
    expect([button.disabled, button.textContent]).toEqual([false, 'Close'])
    expect(doc.querySelector('[data-note="env-a1"]')!.textContent).toBe(said)
    await refresh()
    expect(doc.querySelector('[data-note="env-a1"]')!.textContent).toBe(said)
  })
})

/** The factory's folder, when the environment says where it is: its built contract and its sample ledger are read from it. */
const FACTORY = process.env.ZEES_FACTORY_DIR?.trim() ?? ''
const realTitle = FACTORY === '' ? 'the factory\'s real built contract (SKIPPED: set ZEES_FACTORY_DIR to the factory\'s folder to run it)' : 'the factory\'s real built contract'
describe.skipIf(FACTORY === '')(realTitle, () => {
  const built = () => join(FACTORY, 'lib', 'dist', 'environments.js')
  const sample = () => (JSON.parse(readFileSync(join(FACTORY, 'lib', 'fixtures', 'environments-contract.json'), 'utf8')) as { ledger: Record<string, unknown> }).ledger

  it('reads the factory\'s sample ledger, figures included, from the folder the factory names', async () => {
    writeLedger(sample())
    const read = await EnvironmentsLedger.beside(join(FACTORY, 'lib', 'dist', 'jobLog.js')).read()
    expect(read.kind).toBe('ledger')
    expect(read.kind === 'ledger' && read.ledger.figures).toMatchObject({ keep_free_mib: 2048 })
    expect(EnvironmentsPage.part(read, NOW)).toContain('always kept free 2 GB')
  })

  it('refuses a ledger with a part the contract does not know', async () => {
    writeLedger({ ...sample(), notes: [] })
    expect(await new EnvironmentsLedger(built()).read()).toEqual({ kind: 'broken' })
  })

  it('reads every sample log line of the factory\'s contract, and leaves out a line it refuses', async () => {
    const lines = (JSON.parse(readFileSync(join(FACTORY, 'lib', 'fixtures', 'environments-contract.json'), 'utf8')) as { log: Record<string, unknown>[] }).log
    const project = join(root, 'project')
    mkdirSync(join(project, '.factory'), { recursive: true })
    const broken = { ...lines[0], event: 'restart' }
    writeFileSync(join(project, '.factory', 'environments.jsonl'), [...lines, broken].map(line => JSON.stringify(line)).join('\n') + '\n')
    const [log] = await new EnvironmentsLogs(new EnvironmentsLedger(built())).read([project])
    expect(log).toEqual({ project, lines, unreadable: false })
    expect(lines.map(line => EnvironmentsPanel.text(line as never)).every(text => text !== '')).toBe(true)
  })

  it('sends a close the factory\'s socket contract accepts, to the socket the factory names, and reads its answer', async () => {
    const real = await import(pathToFileURL(built()).href) as {
      EnvironmentSocket: { checkRequest(value: unknown): Record<string, unknown> }; StateFolder: new () => { socketPath(project: string): string }
    }
    const project = join(root, 'project')
    // A short state folder: macOS refuses a socket path over 103 bytes.
    const short = mkdtempSync(join(tmpdir(), 'te-'))
    process.env.ZEES_TEST_ENVIRONMENTS_DIR = short
    const got: Record<string, unknown>[] = []
    const server = createSocketServer(socket => {
      socket.setEncoding('utf8')
      socket.once('data', (chunk: string) => {
        const request = real.EnvironmentSocket.checkRequest(JSON.parse(chunk.split('\n')[0]!))
        got.push(request)
        socket.end(`${JSON.stringify({ state: 'closed', env_id: request.env_id })}\n`)
      })
    })
    await new Promise<void>(resolve => { server.listen(new real.StateFolder().socketPath(project), resolve) })
    try {
      const tokenFile = join(root, 'token')
      writeFileSync(tokenFile, 'tok-0123456789abcdefghijklmnopqrstuvwxyz', { mode: 0o600 })
      const outcome = await new EnvironmentsCloser(new EnvironmentsLedger(built()), new SharedTokenFile(tokenFile)).close(project, 'env-3f9a1c')
      expect(outcome).toEqual({ kind: 'closed' })
      expect(got).toEqual([{ version: 1, type: 'close', env_id: 'env-3f9a1c', token: 'tok-0123456789abcdefghijklmnopqrstuvwxyz' }])
    } finally {
      await new Promise<void>(resolve => { server.close(() => { resolve() }) })
      rmSync(short, { recursive: true, force: true })
    }
  })
})
