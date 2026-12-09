/** The factory's `/fork` route, served by a real HTTP server on loopback, writing into a temporary project. */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { PendingApprovals } from '../src/factory/approvals.ts'
import { AssessRoute, DecisionsFile, StubJudge, type AnswerLog } from '../src/factory/assess.ts'
import { DecisionWriter, FactoryMaskModule } from '../src/factory/decisions.ts'
import { ForkSummary, StandInForkJudge, type ForkJudge, type ForkRequest, type ForkVerdict } from '../src/factory/fork.ts'
import type { JobAnswer } from '../src/factory/job.ts'
import { AskKey, SharedTokenFile } from '../src/factory/token.ts'

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>
interface Route { kind: string; path: string; auth?: string; handler: Handler }
interface Answer { status: number; body: Record<string, unknown> }

const NOW = '2026-12-07T08:09:10.123Z'
const TOKEN = 'test-token_0123456789abcdefghijklmnopqrstuvwxyz'
let root = '', project = '', server: Server | undefined, port = 0
const tokenPath = () => join(root, 'superagent-token')
const maskPath = () => join(root, 'fake-mask.mjs')
/** A stand-in for the factory's built mask file: it marks `reason`, so a test can tell that the written line went through it. */
const MASKED = ' [masked]'
const FAKE_MASK = `export const DecisionMask = { forProject: () => ({ mask: line => ({ ...line, reason: line.reason + ${JSON.stringify(MASKED)} }) }) }\n`
const file = () => join(project, DecisionsFile.FOLDER, DecisionsFile.FILE)
const lines = () => existsSync(file()) ? readFileSync(file(), 'utf8').split('\n').filter(line => line !== '') : []

/** A job log that keeps what it is told. */
class KeptLog implements AnswerLog {
  readonly permissions: JobAnswer[] = []
  readonly forks: { project: string; decisionId: string; summary: string }[] = []
  async answered(answer: JobAnswer): Promise<void> { this.permissions.push(answer) }
  async forkAnswered(project: string, decisionId: string, summary: string): Promise<void> { this.forks.push({ project, decisionId, summary }) }
}

let log = new KeptLog()
let approvals = new PendingApprovals()
async function serve(judge?: ForkJudge, projects: string[] = [project]): Promise<void> {
  const routes = new Map<string, Route>()
  server = createServer((req, res) => { void routes.get(req.url ?? '')!.handler(req, res) })
  await new Promise<void>(resolve => { server!.listen(0, '127.0.0.1', resolve) })
  port = (server.address() as AddressInfo).port
  const ctx = { webServer: { host: '127.0.0.1', port, register: (registered: Route) => { routes.set(registered.path, registered); return () => {} } } }
  new AssessRoute(projects, new SharedTokenFile(tokenPath()), new StubJudge(), () => new Date(NOW), new DecisionWriter(new FactoryMaskModule(maskPath())),
    approvals, undefined, log, judge).register(ctx as never)
}

/** What a worker posts at a fork. */
const forking = (fields: Record<string, unknown> = {}) => ({ request_id: 'fork-1', story: '13.1', question: 'Which store should the cache use?',
  options: [{ id: 'a', summary: 'Keep it in memory' }, { id: 'b', summary: 'Write it to disk' }], plan_ref: 'plan.md#tasks', project, session_id: 's1', ...fields })
const keyFor = (session: string) => AskKey.compute(TOKEN, session)
/** Posts a fork with the ask key of its session, unless `headers` replaces it (`undefined` leaves a header out). */
function fork(body: unknown = forking(), headers: Record<string, string | undefined> = {}): Promise<Answer> {
  const session = body !== null && typeof body === 'object' && 'session_id' in body ? String((body as { session_id: unknown }).session_id) : 's1'
  const sent = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
  const all = Object.fromEntries(Object.entries({ [AskKey.HEADER]: keyFor(session), 'content-length': String(sent.length), ...headers })
    .filter(([, value]) => value !== undefined)) as Record<string, string>
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/fork', method: 'POST', headers: all }, res => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      res.on('end', () => {
        try { resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> }) }
        catch (error) { reject(error as Error) }
      })
    })
    req.on('error', reject)
    req.end(sent)
  })
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'factory-fork-'))
  project = join(root, 'project')
  mkdirSync(join(project, DecisionsFile.FOLDER), { recursive: true })
  writeFileSync(tokenPath(), TOKEN)
  chmodSync(tokenPath(), 0o600)
  writeFileSync(maskPath(), FAKE_MASK)
  log = new KeptLog()
  approvals = new PendingApprovals()
})
afterEach(async () => {
  await new Promise<void>(resolve => { server ? server.close(() => { resolve() }) : resolve() })
  server = undefined
  rmSync(root, { recursive: true, force: true })
})

it('answers a fork with the first option, writes one fork decision and tells the job log a fork answer that points at it', async () => {
  await serve()
  const answer = await fork()
  expect(answer.status).toBe(200)
  expect(answer.body).toMatchObject({ request_id: 'fork-1', kind: 'fork', decision: 'approve', choice: 'a', risk: 'low', tier: 3, tier_set_by: 'judge',
    alternative: '', cites: StandInForkJudge.CITES, reads: [], tokens: 0, ts: NOW, project })
  expect(String(answer.body.reason)).toContain('story 13.1')
  expect(String(answer.body.reason).endsWith(MASKED)).toBe(true)
  // The reply is the line as written, masked.
  expect(lines()).toEqual([JSON.stringify(answer.body)])
  expect(log.permissions).toEqual([])
  expect(log.forks).toEqual([{ project, decisionId: answer.body.decision_id,
    summary: 'Fork in story 13.1: Which store should the cache use? | Options: a: Keep it in memory [chosen]; b: Write it to disk' }])
})

it('holds no approval for a fork answer', async () => {
  await serve()
  expect((await fork()).status).toBe(200)
  expect(approvals.claim({ request_key: 'any', session_id: 's1', project, cwd: project, tier: null })).toBeUndefined()
  expect(approvals.size).toBe(0)
})

/** Posts a claim to `/claim` as the factory's hook does: the call's key with the shared token. */
function claim(body: Record<string, unknown>): Promise<Answer> {
  const sent = Buffer.from(JSON.stringify(body))
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: AssessRoute.CLAIM_PATH, method: 'POST',
      headers: { [SharedTokenFile.HEADER]: TOKEN, 'content-length': String(sent.length) } }, res => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      res.on('end', () => {
        try { resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> }) }
        catch (error) { reject(error as Error) }
      })
    })
    req.on('error', reject)
    req.end(sent)
  })
}

it('lets no later permission request through: after a fork that chose an option, /claim holds nothing for that option\'s action (story 13.3)', async () => {
  await serve()
  const answer = await fork()
  expect(answer.body).toMatchObject({ decision: 'approve', choice: 'a' })
  // The hook's claim for the action option a names, in the same session, as it would post it when the worker runs that action.
  for (const fields of [{}, { cwd: project, tier: null }, { cwd: project, tier: 3 }]) {
    const claimed = await claim({ request_id: 'req-a', request_key: 'key-of-option-a-action', session_id: 's1', project, ...fields })
    expect(claimed.status).toBe(200)
    expect(claimed.body).toEqual({ claimed: false, request_id: 'req-a', decision_id: null, project })
  }
  // The fork's own decision id is never handed out as an approval either.
  expect(JSON.stringify(log.permissions)).not.toContain(String(answer.body.decision_id))
  expect(approvals.size).toBe(0)
})

it('refuses a fork without the ask key, with a wrong key, or with the key of another session, and writes nothing', async () => {
  await serve()
  for (const headers of [{ [AskKey.HEADER]: undefined }, { [AskKey.HEADER]: 'wrong' }, { [AskKey.HEADER]: keyFor('s2') },
    { [AskKey.HEADER]: undefined, [SharedTokenFile.HEADER]: TOKEN }]) {
    const answer = await fork(forking(), headers)
    expect(answer.status).toBe(401)
  }
  expect([existsSync(file()), log.forks]).toEqual([false, []])
})

it('answers 503 and writes nothing when its token file is missing, without naming the file (story 13.7)', async () => {
  await serve()
  rmSync(tokenPath())
  const answer = await fork()
  expect([answer.status, answer.body]).toEqual([503, { error: 'The route has no usable token file, so it answers nobody' }])
  expect(JSON.stringify(answer.body)).not.toContain(tokenPath())
  expect([existsSync(file()), log.forks]).toEqual([false, []])
})

it('refuses with 400 a body it cannot read, and writes nothing', async () => {
  await serve()
  const bodies: unknown[] = [
    'not json', [], forking({ question: '' }), forking({ story: undefined }), forking({ plan_ref: ' ' }), forking({ request_id: 7 }),
    forking({ options: [{ id: 'a', summary: 'Only one way' }] }), forking({ options: 'a, b' }),
    forking({ options: [{ id: 'a', summary: 'One' }, { id: 'a', summary: 'Two' }] }),
    forking({ options: [{ id: '', summary: 'One' }, { id: 'b', summary: 'Two' }] }),
    forking({ options: [{ id: 'a', summary: '' }, { id: 'b', summary: 'Two' }] }), forking({ options: [{ id: 'a', summary: 'One' }, null] }),
  ]
  for (const body of bodies) expect((await fork(body)).status).toBe(400)
  expect([existsSync(file()), log.forks]).toEqual([false, []])
})

it('refuses with 403 a project the configuration does not list, and writes nothing', async () => {
  await serve(undefined, [join(root, 'other')])
  expect((await fork()).status).toBe(403)
  expect([existsSync(file()), log.forks]).toEqual([false, []])
})

it('writes the answer of another judge, and marks a fork handed to the owner in the summary', async () => {
  const judge: ForkJudge = { decide: (asked: ForkRequest): ForkVerdict => ({ ...new StandInForkJudge().decide(asked), decision: 'ask_owner', choice: null, risk: 'high', tier: 1 }) }
  await serve(judge)
  const answer = await fork()
  expect(answer.status).toBe(200)
  expect(answer.body).toMatchObject({ decision: 'ask_owner', choice: null })
  expect(log.forks[0]?.summary).toBe('Fork in story 13.1: Which store should the cache use? | Options: a: Keep it in memory; b: Write it to disk | Handed to the owner')
})

it('refuses with 500 and writes nothing when the judge answers something that is not an answer to this fork', async () => {
  const stand = new StandInForkJudge()
  const wrong: ((asked: ForkRequest) => ForkVerdict)[] = [
    asked => ({ ...stand.decide(asked), choice: 'z' }),
    asked => ({ ...stand.decide(asked), choice: null }),
    asked => ({ ...stand.decide(asked), decision: 'ask_owner' }),
    asked => ({ ...stand.decide(asked), kind: 'permission' }),
    asked => ({ ...stand.decide(asked), request_id: 'other' }),
    asked => ({ ...stand.decide(asked), decision: 'deny', choice: null, alternative: 'Do it another way.' }),
  ]
  for (const decide of wrong) {
    await new Promise<void>(resolve => { server ? server.close(() => { resolve() }) : resolve() })
    await serve({ decide })
    expect((await fork()).status).toBe(500)
  }
  expect([existsSync(file()), log.forks]).toEqual([false, []])
})

it('builds the summary with the chosen option marked', () => {
  const request = forking() as unknown as ForkRequest
  expect(ForkSummary.of(request, { decision: 'approve', choice: 'b' })).toBe(
    'Fork in story 13.1: Which store should the cache use? | Options: a: Keep it in memory; b: Write it to disk [chosen]')
})
