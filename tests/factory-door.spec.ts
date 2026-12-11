/**
 * The door client (`door.ts`, the factory's epic 16 story 10) against a stand-in door: a small HTTP server that answers MCP's JSON-RPC the way the
 * factory's door does (stateless, JSON answers), checks the bearer token, and answers `loop_command` with `{ exit_code, stdout, stderr }`.
 * The real door is proved from inside a real DSH copy by the factory's `mcp/app-containers/dshDoor.containers.ts`.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { DoorClient } from '../src/factory/door.ts'

const TOKEN = 'made-up-door-token-0123456789'

/** What the stand-in door answers for a `loop_command` call, by row name. */
type Answer = { result: Record<string, unknown> } | { status: number }

describe('the door client', () => {
  let server: Server
  let url: string
  let folder: string
  let tokenFile: string
  const seen: { name: unknown; values: unknown; sourceRoot: unknown; authorization: string | undefined }[] = []
  const PROJECT = '/Users/pat/projects/app'
  let answers: Record<string, Answer> = {}

  const text = (value: unknown) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] })

  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = ''
      request.on('data', chunk => { body += chunk })
      request.on('end', () => {
        if (request.headers.authorization !== `Bearer ${TOKEN}`) { response.writeHead(401).end('unauthorized'); return }
        if (request.method !== 'POST') { response.writeHead(405).end(); return }
        const message = JSON.parse(body) as { id?: number; method: string; params?: Record<string, unknown> }
        if (message.id === undefined) { response.writeHead(202).end(); return }
        const reply = (result: unknown) => {
          response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
        }
        if (message.method === 'initialize') {
          reply({ protocolVersion: message.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'stand-in door', version: '0' } })
          return
        }
        if (message.method === 'tools/call') {
          const args = (message.params?.arguments ?? {}) as { name?: unknown; values?: unknown; source_root?: unknown }
          seen.push({ name: args.name, values: args.values, sourceRoot: args.source_root, authorization: request.headers.authorization })
          const answer = answers[String(args.name)] ?? { result: text({ command: args.name, tab: false, exit_code: 0, stdout: 'ok', stderr: '' }) }
          if ('status' in answer) { response.writeHead(answer.status).end('door trouble'); return }
          reply(answer.result)
          return
        }
        reply({})
      })
    })
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`
    folder = mkdtempSync(join(tmpdir(), 'factory-door-'))
    tokenFile = join(folder, 'value')
    writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 })
  })
  afterAll(async () => {
    await new Promise(done => server.close(done))
    rmSync(folder, { recursive: true, force: true })
  })
  beforeEach(() => { seen.length = 0; answers = {} })

  it('sends only the row\'s name, its values and the source root, with the token in the Authorization header, and gives the output of exit 0', async () => {
    answers.status = { result: text({ command: 'status', tab: false, exit_code: 0, stdout: '{"stopped":false}', stderr: '' }) }
    const run = await new DoorClient({ url, tokenFile }).call('status', { run: 'abc' }, 5000, PROJECT)
    expect(run).toEqual({ ok: true, stdout: '{"stopped":false}' })
    expect(seen).toEqual([{ name: 'status', values: { run: 'abc' }, sourceRoot: PROJECT, authorization: `Bearer ${TOKEN}` }])
  })

  it('names the source root with every call, each call its own, so the door of a copy that serves many projects knows where to run', async () => {
    const door = new DoorClient({ url, tokenFile })
    await door.call('list', {}, 5000, '/Users/pat/projects/one')
    await door.call('close', { handle: 'term_x' }, 5000, '/Users/pat/projects/two')
    expect(seen.map(each => [each.name, each.sourceRoot])).toEqual([['list', '/Users/pat/projects/one'], ['close', '/Users/pat/projects/two']])
  })

  it('gives a failed row\'s error text unchanged, so Orca\'s own words still read', async () => {
    answers.close = { result: text({ command: 'close', tab: false, exit_code: 1, stdout: '', stderr: 'terminal_handle_stale\nmore' }) }
    expect(await new DoorClient({ url, tokenFile }).call('close', { handle: 'term_x' }, 5000, PROJECT)).toEqual({ ok: false, error: 'terminal_handle_stale\nmore' })
  })

  it('gives the door\'s refusal words for a row the door refused', async () => {
    answers.init = { result: { ...text('"init" is not a command in the loop runner\'s table'), isError: true } }
    expect(await new DoorClient({ url, tokenFile }).call('init', {}, 5000, PROJECT)).toEqual({ ok: false, error: '"init" is not a command in the loop runner\'s table' })
  })

  it('names the door, never the token, when the door turns the request away or cannot be reached', async () => {
    answers.list = { status: 401 }
    const refused = await new DoorClient({ url, tokenFile }).call('list', {}, 5000, PROJECT)
    expect(refused.ok).toBe(false)
    expect(!refused.ok && refused.error).toContain('the door to the Mac')
    expect(JSON.stringify(refused)).not.toContain(TOKEN)
    const gone = await new DoorClient({ url: 'http://127.0.0.1:9/mcp', tokenFile }).call('list', {}, 5000, PROJECT)
    expect(!gone.ok && gone.error).toContain('the door to the Mac (http://127.0.0.1:9/mcp) did not answer')
  })

  it('refuses without asking the door when its token file is missing or empty', async () => {
    const missing = await new DoorClient({ url, tokenFile: join(folder, 'none') }).call('list', {}, 5000, PROJECT)
    expect(missing).toEqual({ ok: false, error: `the door to the Mac could not be used: its token file ${join(folder, 'none')} could not be read` })
    const empty = join(folder, 'empty')
    writeFileSync(empty, '\n')
    expect(await new DoorClient({ url, tokenFile: empty }).call('list', {}, 5000, PROJECT)).toMatchObject({ ok: false })
    expect(seen).toEqual([])
  })

  it.each([
    ['exit 2 with an error text', { exit_code: 2, stdout: 'out', stderr: ' boom ' }, { ok: false, error: 'boom' }],
    ['exit 2 with output only', { exit_code: 2, stdout: 'out', stderr: '' }, { ok: false, error: 'out' }],
    ['exit 3 with nothing said', { exit_code: 3, stdout: '', stderr: '' }, { ok: false, error: 'exit 3' }],
    ['an answer of another shape', { exit: 0 }, { ok: false, error: 'the door gave an answer that is not { exit_code, stdout, stderr }' }],
  ])('reads %s', (_case, answer, run) => {
    expect(DoorClient.answer(text(answer))).toEqual(run)
  })
})
