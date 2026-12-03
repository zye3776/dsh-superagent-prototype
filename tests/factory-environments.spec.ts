/**
 * The Test environments page (`/environments`): what it shows for a ledger, how it refreshes, and that it is protected exactly as `/review` is.
 * The ledger is read through a stand-in for the factory's built contract (`lib/dist/environments.js`), with the same two exports the page uses; the
 * last block reads the factory's real built file and its sample ledger when `ZEES_FACTORY_DIR` says where the factory is.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JSDOM } from 'jsdom'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EnvironmentsLedger, EnvironmentsPage, EnvironmentsRoute, EnvironmentsView, type LedgerRead, type LedgerSource } from '../src/factory/environments.ts'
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

/** A stand-in for the factory's built contract: `StateFolder` honours `ZEES_TEST_ENVIRONMENTS_DIR`, `Ledger.check` refuses a wrong version or part. */
const FAKE_CONTRACT = `import { join } from 'node:path'
export class StateFolder { ledgerPath() { return join(process.env.ZEES_TEST_ENVIRONMENTS_DIR, 'ledger.json') } }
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
async function serve(ledger: LedgerSource = new EnvironmentsLedger(contract), signedIn = true): Promise<void> {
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
  route = new EnvironmentsRoute(ledger, () => NOW)
  route.register(ctx as never)
  if (signedIn) route.signIn.use(dsh)
}
function call(method: string, path: string, headers: Record<string, string | undefined> = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const all = Object.fromEntries(Object.entries({ host: `127.0.0.1:${port}`, cookie: DSH_COOKIE, ...headers }).filter(([, value]) => value !== undefined))
    const req = request({ host: '127.0.0.1', port, path, method, headers: all as Record<string, string> }, res => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      res.on('end', () => { resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8'), headers: res.headers }) })
    })
    req.on('error', reject)
    req.end()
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
    expect(texts(doc, 'h2')).toEqual(['Memory on this Mac · 16 GB', 'Running', 'Waiting'])
    expect(texts(doc, 'section[aria-label="Running"] th')).toEqual(['Environment', 'Project', 'Address', 'Memory', 'CPU', 'Last used'])
    expect([...doc.querySelectorAll('section[aria-label="Running"] tbody tr')].map(row => texts(row as unknown as Document, 'td'))).toEqual([
      ['webcheckout-fix · idle, closes in 40 s', 'shop', '127.0.0.1:41930', '301 of 512 MiB', '0%', '1 min 20 s ago'],
      ['review-pagestory-3-12 · in use', 'zees-software-factory', '127.0.0.1:41872', '612 of 1024 MiB', '4%', '20 s ago'],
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
})
